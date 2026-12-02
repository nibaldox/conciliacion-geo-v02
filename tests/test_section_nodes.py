"""F1.1: el cortador de secciones se parte en etapa A (nodos) y etapa B (terminado).

La función ``legacy_cut_mesh_with_section_diagnostics`` de este archivo es una
copia literal de ``cut_mesh_with_section_diagnostics`` en ``31f7c57`` (líneas
48-225 de ``core/section_cutter.py``). Es el oráculo de «el resultado heredado
no cambia».
"""

from __future__ import annotations

import json
import os
from pathlib import Path

import numpy as np
import pytest
import trimesh

from api import topo_local_contract as contract
from core.section_cutter import (
    NodeCut,
    ProfileCutDiagnostics,
    ProfileResult,
    SectionLine,
    azimuth_to_direction,
    cut_mesh_with_section_diagnostics,
    cut_section_nodes,
    finish_profile_from_nodes,
    section_wire,
)

# --------------------------------------------------------------------------
# Oráculo: código heredado, copiado sin cambios (solo el nombre de la función)
# --------------------------------------------------------------------------

def legacy_cut_mesh_with_section_diagnostics(
    mesh: trimesh.Trimesh,
    section: SectionLine,
) -> ProfileCutDiagnostics:
    """
    Cut a mesh with a vertical plane defined by a SectionLine.
    Returns a ProfileResult with distances and elevations, or None.
    """
    direction = azimuth_to_direction(section.azimuth)

    # Plane normal (perpendicular to direction in XY plane)
    plane_normal = np.array([direction[1], -direction[0], 0.0])
    plane_origin = np.array([section.origin[0], section.origin[1], 0.0])

    try:
        lines = trimesh.intersections.mesh_plane(
            mesh, plane_normal, plane_origin
        )
    except (ValueError, np.linalg.LinAlgError, AttributeError):
        return ProfileCutDiagnostics(None, ("section_cut_error",))

    if lines is None or len(lines) == 0:
        return ProfileCutDiagnostics(None, ("no_section_intersection",))

    if getattr(section, 'length_up', None) is not None and getattr(section, 'length_down', None) is not None:
        lower_distance = -float(section.length_down)
        upper_distance = float(section.length_up)
    else:
        half_length = float(section.length) / 2.0
        lower_distance = -half_length
        upper_distance = half_length

    def section_distance(point: np.ndarray) -> float:
        return float(np.dot(point[:2] - section.origin[:2], direction))

    clipped_lines = []
    for segment in np.asarray(lines, dtype=float):
        first_point = np.asarray(segment[0], dtype=float)
        second_point = np.asarray(segment[1], dtype=float)
        first_distance = section_distance(first_point)
        second_distance = section_distance(second_point)
        delta_distance = second_distance - first_distance
        if abs(delta_distance) < 1.0e-12:
            if lower_distance <= first_distance <= upper_distance:
                clipped_lines.append((first_point, second_point))
            continue
        start_fraction = max(0.0, min(1.0, (lower_distance - first_distance) / delta_distance))
        end_fraction = max(0.0, min(1.0, (upper_distance - first_distance) / delta_distance))
        if start_fraction > end_fraction:
            start_fraction, end_fraction = end_fraction, start_fraction
        if max(first_distance, second_distance) < lower_distance or min(first_distance, second_distance) > upper_distance:
            continue
        clipped_lines.append((
            first_point + start_fraction * (second_point - first_point),
            first_point + end_fraction * (second_point - first_point),
        ))
    lines = np.asarray(clipped_lines, dtype=float)
    if len(lines) == 0:
        return ProfileCutDiagnostics(None, ("no_section_intersection",))

    endpoint_tolerance = 1.0e-3
    nodes: list[np.ndarray] = []
    buckets: dict[tuple[int, int, int], list[int]] = {}

    def node_for(point: np.ndarray) -> int:
        key = tuple(int(round(float(value) / endpoint_tolerance)) for value in point)
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for dz in (-1, 0, 1):
                    neighbor = (key[0] + dx, key[1] + dy, key[2] + dz)
                    for node_id in buckets.get(neighbor, ()):
                        if float(np.linalg.norm(nodes[node_id] - point)) <= endpoint_tolerance:
                            return node_id
        node_id = len(nodes)
        nodes.append(np.asarray(point, dtype=float))
        buckets.setdefault(key, []).append(node_id)
        return node_id

    edges: set[tuple[int, int]] = set()
    for segment in np.asarray(lines, dtype=float):
        first = node_for(segment[0])
        second = node_for(segment[1])
        if first != second:
            edges.add((min(first, second), max(first, second)))
    if not edges:
        return ProfileCutDiagnostics(None, ("insufficient_section_points",))

    adjacency: dict[int, set[int]] = {}
    for first, second in edges:
        adjacency.setdefault(first, set()).add(second)
        adjacency.setdefault(second, set()).add(first)

    components: list[set[int]] = []
    unseen = set(adjacency)
    while unseen:
        seed = unseen.pop()
        component = {seed}
        pending = [seed]
        while pending:
            current = pending.pop()
            for neighbor in adjacency[current] & unseen:
                unseen.remove(neighbor)
                component.add(neighbor)
                pending.append(neighbor)
        components.append(component)
    if len(components) != 1:
        return ProfileCutDiagnostics(None, ("disconnected_profile_components",))

    if any(len(neighbors) > 2 for neighbors in adjacency.values()):
        return ProfileCutDiagnostics(None, ("ambiguous_profile_geometry",))
    endpoints = [node_id for node_id, neighbors in adjacency.items() if len(neighbors) == 1]
    if len(endpoints) != 2:
        return ProfileCutDiagnostics(None, ("ambiguous_profile_geometry",))

    start = min(endpoints, key=lambda node_id: section_distance(nodes[node_id]))
    ordered_nodes = [start]
    previous = None
    current = start
    while True:
        following = [node_id for node_id in adjacency[current] if node_id != previous]
        if not following:
            break
        if len(following) != 1:
            return ProfileCutDiagnostics(None, ("ambiguous_profile_geometry",))
        next_node = following[0]
        if next_node in ordered_nodes:
            return ProfileCutDiagnostics(None, ("ambiguous_profile_geometry",))
        ordered_nodes.append(next_node)
        previous, current = current, next_node
    if len(ordered_nodes) != len(adjacency):
        return ProfileCutDiagnostics(None, ("ambiguous_profile_geometry",))

    ordered_points = [nodes[node_id] for node_id in ordered_nodes]
    profile_distances = np.round(
        np.asarray([section_distance(point) for point in ordered_points]), 3
    )
    profile_elevations = np.asarray([point[2] for point in ordered_points])

    if len(profile_distances) < 2:
        return ProfileCutDiagnostics(None, ("insufficient_section_points",))
    from core.config import DETECTION
    resolution = float(DETECTION.profile_resolution)
    if not np.isfinite(resolution) or resolution < 0:
        resolution = 0.0
    repair_limit = min(resolution, max(0.0, float(DETECTION.max_profile_reversal_repair)))
    highest_distance = float(profile_distances[0])
    reversal_normalized = False
    for index in range(1, len(profile_distances)):
        current_distance = float(profile_distances[index])
        if current_distance < highest_distance:
            excursion = highest_distance - current_distance
            if excursion > repair_limit + endpoint_tolerance:
                return ProfileCutDiagnostics(None, ("ambiguous_profile_geometry",))
            profile_distances[index] = highest_distance
            reversal_normalized = reversal_normalized or excursion > endpoint_tolerance + 1.0e-9
        else:
            highest_distance = current_distance

    dense_distances = [float(profile_distances[0])]
    dense_elevations = [float(profile_elevations[0])]
    for index in range(len(profile_distances) - 1):
        d0 = float(profile_distances[index])
        d1 = float(profile_distances[index + 1])
        z0 = float(profile_elevations[index])
        z1 = float(profile_elevations[index + 1])
        span = d1 - d0
        steps = max(1, int(np.ceil(span / resolution))) if resolution > 0 else 1
        for step in range(1, steps + 1):
            fraction = step / steps
            dense_distances.append(d0 + fraction * span)
            dense_elevations.append(z0 + fraction * (z1 - z0))

    profile = ProfileResult(
        distances=np.asarray(dense_distances, dtype=float),
        elevations=np.asarray(dense_elevations, dtype=float),
    )
    warnings = ("minor_profile_reversal_normalized",) if reversal_normalized else ()
    return ProfileCutDiagnostics(profile, warnings)



# --------------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------------

AZIMUTHS = [0.0, 30.0, 45.0, 60.0, 90.0, 120.0, 150.0, 180.0, 210.0, 270.0, 315.0, 24.19]


def _assert_same_diagnostics(new: ProfileCutDiagnostics, old: ProfileCutDiagnostics) -> None:
    assert tuple(new.warnings) == tuple(old.warnings)
    if old.profile is None:
        assert new.profile is None
        return
    assert new.profile is not None
    assert np.array_equal(new.profile.distances, old.profile.distances)
    assert np.array_equal(new.profile.elevations, old.profile.elevations)


# --------------------------------------------------------------------------
# (1) Equivalencia con el código heredado
# --------------------------------------------------------------------------


@pytest.mark.parametrize("fixture_name", ["pit_mesh_design", "pit_mesh_asbuilt"])
def test_diagnostics_identical_to_legacy_on_pit_meshes(fixture_name, request):
    mesh = request.getfixturevalue(fixture_name)
    compared = 0
    for azimuth in AZIMUTHS:
        section = SectionLine(
            name=f"A{azimuth}", origin=np.array([250.0, 250.0]), azimuth=azimuth, length=400.0
        )
        _assert_same_diagnostics(
            cut_mesh_with_section_diagnostics(mesh, section),
            legacy_cut_mesh_with_section_diagnostics(mesh, section),
        )
        compared += 1
    assert compared == 12


def test_diagnostics_identical_to_legacy_asymmetric_and_failures(pit_mesh_asbuilt):
    asym = SectionLine(
        name="asym", origin=np.array([250.0, 250.0]), azimuth=75.0, length=0.0,
        length_up=120.0, length_down=30.0,
    )
    far = SectionLine(name="far", origin=np.array([5000.0, 5000.0]), azimuth=0.0, length=100.0)
    outside = SectionLine(  # el plano corta la malla pero la ventana no
        name="outside", origin=np.array([250.0, 250.0]), azimuth=0.0, length=10.0,
        length_up=-100.0, length_down=-60.0,
    )
    for section in (asym, far, outside):
        _assert_same_diagnostics(
            cut_mesh_with_section_diagnostics(pit_mesh_asbuilt, section),
            legacy_cut_mesh_with_section_diagnostics(pit_mesh_asbuilt, section),
        )


# --------------------------------------------------------------------------
# (2) Etapa A
# --------------------------------------------------------------------------


def test_cut_section_nodes_ok_returns_rounded_distances(pit_mesh_asbuilt):
    section = SectionLine(name="S", origin=np.array([250.0, 250.0]), azimuth=30.0, length=400.0)
    cut = cut_section_nodes(pit_mesh_asbuilt, section)
    assert isinstance(cut, NodeCut)
    assert cut.warnings == ()
    assert cut.distances.dtype == np.float64 and cut.elevations.dtype == np.float64
    assert cut.distances.shape == cut.elevations.shape and len(cut.distances) >= 2
    assert np.array_equal(cut.distances, np.round(cut.distances, 3))
    assert np.all(np.isfinite(cut.distances)) and np.all(np.isfinite(cut.elevations))


def test_cut_section_nodes_failure_has_empty_arrays_and_stage_a_warning(pit_mesh_asbuilt):
    far = SectionLine(name="far", origin=np.array([5000.0, 5000.0]), azimuth=0.0, length=100.0)
    cut = cut_section_nodes(pit_mesh_asbuilt, far)
    assert cut.warnings == ("no_section_intersection",)
    assert cut.distances.shape == (0,) and cut.elevations.shape == (0,)


def test_diagnostics_is_finish_of_nodes(pit_mesh_asbuilt):
    section = SectionLine(name="S", origin=np.array([250.0, 250.0]), azimuth=120.0, length=400.0)
    cut = cut_section_nodes(pit_mesh_asbuilt, section)
    composed = finish_profile_from_nodes(cut.distances, cut.elevations)
    _assert_same_diagnostics(composed, cut_mesh_with_section_diagnostics(pit_mesh_asbuilt, section))


# --------------------------------------------------------------------------
# (3) Etapa B
# --------------------------------------------------------------------------


def _readonly(values) -> np.ndarray:
    arr = np.array(values, dtype=np.float64)
    arr.setflags(write=False)
    return arr


def test_finish_minor_reversal_is_normalized():
    d = _readonly([0.0, 1.0, 0.95, 2.0])
    z = _readonly([10.0, 11.0, 12.0, 13.0])
    result = finish_profile_from_nodes(d, z)
    assert result.warnings == ("minor_profile_reversal_normalized",)
    assert result.profile is not None
    assert np.all(np.diff(result.profile.distances) >= 0.0)
    # el tramo retrocedido queda plano en 1.0 (se asigna highest_distance)
    assert result.profile.distances[0] == 0.0 and result.profile.distances[-1] == 2.0


def test_finish_large_reversal_is_ambiguous():
    d = _readonly([0.0, 1.0, 0.7, 2.0])
    z = _readonly([10.0, 11.0, 12.0, 13.0])
    result = finish_profile_from_nodes(d, z)
    assert result.profile is None
    assert result.warnings == ("ambiguous_profile_geometry",)


def test_finish_tiny_reversal_has_no_warning():
    d = _readonly([0.0, 1.0, 0.9995, 2.0])
    z = _readonly([10.0, 11.0, 12.0, 13.0])
    result = finish_profile_from_nodes(d, z)
    assert result.warnings == ()
    assert result.profile is not None


def test_finish_does_not_mutate_inputs_and_accepts_readonly():
    d_in = [0.0, 1.0, 0.95, 2.0]
    d = np.array(d_in)
    z = np.array([1.0, 2.0, 3.0, 4.0])
    finish_profile_from_nodes(d, z)
    assert d.tolist() == d_in and z.tolist() == [1.0, 2.0, 3.0, 4.0]
    ro = np.frombuffer(np.array(d_in, dtype="<f8").tobytes(), dtype="<f8")
    assert not ro.flags.writeable
    result = finish_profile_from_nodes(ro, np.frombuffer(z.astype("<f8").tobytes(), dtype="<f8"))
    assert result.profile is not None


def test_finish_densifies_to_resolution():
    result = finish_profile_from_nodes([0.0, 1.0], [0.0, 10.0])
    assert result.profile is not None and result.warnings == ()
    assert len(result.profile.distances) == 11  # 1 m / 0,1 m + punto inicial
    assert result.profile.elevations[-1] == 10.0
    coarse = finish_profile_from_nodes([0.0, 1.0], [0.0, 10.0], resolution=0.5)
    assert len(coarse.profile.distances) == 3
    none = finish_profile_from_nodes([0.0, 1.0], [0.0, 10.0], resolution=0.0)
    assert len(none.profile.distances) == 2


def test_finish_repair_limit_override():
    d, z = [0.0, 1.0, 0.7, 2.0], [0.0, 1.0, 2.0, 3.0]
    assert finish_profile_from_nodes(d, z).profile is None
    relaxed = finish_profile_from_nodes(d, z, repair_limit=0.5)
    assert relaxed.profile is not None
    assert relaxed.warnings == ("minor_profile_reversal_normalized",)


@pytest.mark.parametrize(
    "d,z",
    [
        ([0.0], [1.0]),
        ([], []),
        ([0.0, 1.0, 2.0], [1.0, 2.0]),
        ([0.0, np.nan], [1.0, 2.0]),
        ([0.0, 1.0], [1.0, np.inf]),
        ([[0.0, 1.0]], [[1.0, 2.0]]),
    ],
)
def test_finish_validates_inputs(d, z):
    with pytest.raises(ValueError):
        finish_profile_from_nodes(d, z)


# --------------------------------------------------------------------------
# (4) section_wire
# --------------------------------------------------------------------------


def test_section_wire_symmetric():
    s = SectionLine(name="S-01", origin=np.array([100.5, 200.25]), azimuth=24.19, length=30.0)
    wire = section_wire(s)
    d = azimuth_to_direction(24.19)
    assert wire["dx"] == float(d[0]) and wire["dy"] == float(d[1])
    assert wire["lower"] == -15.0 and wire["upper"] == 15.0
    assert wire["name"] == "S-01" and wire["origin"] == [100.5, 200.25]
    assert wire["section_key"] == contract.section_key(
        (100.5, 200.25), wire["dx"], wire["dy"], -15.0, 15.0
    )
    assert json.loads(json.dumps(wire)) == wire  # JSON puro


def test_section_wire_asymmetric_and_azimuth_not_normalized():
    s = SectionLine(name="S", origin=np.array([0.0, 0.0]), azimuth=400.0, length=0.0,
                    length_up=20.0, length_down=5.0)
    wire = section_wire(s)
    assert (wire["lower"], wire["upper"]) == (-5.0, 20.0)
    d = azimuth_to_direction(400.0)
    assert (wire["dx"], wire["dy"]) == (float(d[0]), float(d[1]))
    d40 = azimuth_to_direction(40.0)
    assert (wire["dx"], wire["dy"]) != (float(d40[0]), float(d40[1]))  # sin `% 360`


def test_section_wire_matches_cutter_window(pit_mesh_asbuilt):
    s = SectionLine(name="S", origin=np.array([250.0, 250.0]), azimuth=60.0, length=0.0,
                    length_up=50.0, length_down=20.0)
    wire = section_wire(s)
    cut = cut_section_nodes(pit_mesh_asbuilt, s)
    assert cut.distances.min() >= wire["lower"] - 1e-6
    assert cut.distances.max() <= wire["upper"] + 1e-6


# --------------------------------------------------------------------------
# (5) Datos reales (se salta sin TOPO_REAL_DIR)
# --------------------------------------------------------------------------

_REAL = os.environ.get("TOPO_REAL_DIR")


@pytest.fixture(scope="module")
def real_data():
    if not _REAL:
        pytest.skip("TOPO_REAL_DIR no definido")
    base = Path(_REAL)
    topo, sections_json = base / "topo.stl", base / "sections.json"
    if not topo.is_file() or not sections_json.is_file():
        pytest.skip("faltan topo.stl o sections.json en TOPO_REAL_DIR")
    from core.mesh_handler import load_mesh

    mesh = load_mesh(str(topo))
    sections = [
        SectionLine(
            name=d["name"], origin=np.array(d["origin"]), azimuth=float(d["azimuth"]),
            length=float(d.get("length", 200)), sector=d.get("sector", ""),
            length_up=d.get("length_up"), length_down=d.get("length_down"),
        )
        for d in json.loads(sections_json.read_text())
    ]
    cuts = [cut_section_nodes(mesh, s) for s in sections]
    return mesh, sections, cuts


def test_real_stage_a_counts(real_data):
    _, sections, cuts = real_data
    assert len(sections) == 92
    ok = [c for c in cuts if not c.warnings]
    failed = [c for c in cuts if c.warnings]
    assert (len(ok), len(failed)) == (92, 0)
    counts = [len(c.distances) for c in cuts]
    assert sum(counts) == 4441
    assert round(float(np.mean(counts)), 2) == 48.27
    assert max(counts) == 60


def test_real_stage_b_counts_and_legacy_parity(real_data):
    mesh, sections, cuts = real_data
    finished = [finish_profile_from_nodes(c.distances, c.elevations) for c in cuts]
    valid = [r for r in finished if r.profile is not None]
    ambiguous = [s.name for s, r in zip(sections, finished)
                 if r.profile is None and r.warnings == ("ambiguous_profile_geometry",)]
    minor = [r for r in finished if r.warnings == ("minor_profile_reversal_normalized",)]
    assert len(valid) == 89
    assert ambiguous == ["S-19", "S-53", "S-80"]
    assert len(minor) == 9
    assert sum(len(r.profile.distances) for r in valid) == 28948
    for section, composed in zip(sections, finished):
        _assert_same_diagnostics(composed, legacy_cut_mesh_with_section_diagnostics(mesh, section))
        _assert_same_diagnostics(composed, cut_mesh_with_section_diagnostics(mesh, section))


def test_finish_rejects_huge_span_without_looping():
    # ataque F68B-02: distancias finitas pero gigantes
    import time

    from core.section_cutter import ProfileDensificationError

    t0 = time.perf_counter()
    with pytest.raises(ProfileDensificationError):
        finish_profile_from_nodes([0.0, 1.0e9], [0.0, 1.0])
    assert time.perf_counter() - t0 < 1.0


def test_finish_rejects_non_finite_span():
    from core.section_cutter import ProfileDensificationError

    with pytest.raises(ProfileDensificationError):
        finish_profile_from_nodes([-1.0e308, 1.0e308], [0.0, 1.0])  # d1 - d0 = inf
    with pytest.raises(ProfileDensificationError):
        finish_profile_from_nodes([-1.0e308, 0.0, 1.0e308], [0.0, 1.0, 2.0])  # 2.º tramo finito, suma inf
    # un retroceso enorme no es densificación: sigue siendo geometría ambigua
    reversed_ = finish_profile_from_nodes([0.0, 1.0, 1.0e308, -1.0e308], [0.0, 1.0, 2.0, 3.0])
    assert reversed_.profile is None and reversed_.warnings == ("ambiguous_profile_geometry",)


def test_densification_error_is_a_value_error():
    from core.section_cutter import MAX_DENSE_POINTS, ProfileDensificationError

    assert issubclass(ProfileDensificationError, ValueError)
    assert MAX_DENSE_POINTS >= 2 * 20000 / 0.1  # ventana máx. 2 × 10 000 m a 0,1 m


def test_finish_accepts_the_widest_legitimate_window():
    # 20 000 m (2 × 10 000 m, tope del contrato de secciones) a 0,1 m → 200 001 puntos
    result = finish_profile_from_nodes([-10000.0, 10000.0], [0.0, 1.0])
    assert result.profile is not None and len(result.profile.distances) == 200_001
