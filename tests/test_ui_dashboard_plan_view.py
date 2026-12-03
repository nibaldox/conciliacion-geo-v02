"""Tests for ui.tabs.dashboard_plan_view (compliance plan view helpers)."""
import contextlib
import copy
import inspect

import numpy as np
import plotly.graph_objects as go
import pytest
import trimesh

from core.instability_import import import_instability_dxf
from core.section_cutter import ProfileResult, SectionLine
from tests.support import instability_dxf as synthetic
from ui.instability_traces import INSTABILITY_LEGEND_NAME
from ui.tabs.dashboard_plan_view import (
    _face_hillshade,
    build_plan_view_figure,
    build_topo_profile_map,
    compute_section_status,
    drape_section_profile,
    ensure_plan_mesh_topo,
    plan_high_detail_needed,
    select_plan_mesh,
)


def _synthetic_topo():
    return trimesh.creation.box(extents=[10.0, 10.0, 5.0])


def _sections():
    return [
        SectionLine(name="S01", origin=np.array([0.0, 0.0]), azimuth=0.0,
                    length=20.0, sector="Norte"),
        SectionLine(name="S02", origin=np.array([0.0, 5.0]), azimuth=90.0,
                    length=20.0, sector="Sur"),
    ]


def _status():
    return {
        "S01": {"score": 82.0, "cumple": True},
        "S02": {"score": 45.0, "cumple": False},
    }


def _topo_profile(distances=None, elevations=None):
    return ProfileResult(
        distances=np.array(
            distances if distances is not None else [-3.0, -1.0, 0.0, 1.0, 3.0]),
        elevations=np.array(
            elevations if elevations is not None else [1.0, 1.5, 2.0, 1.8, 1.2]),
    )


def _status_rows():
    return [
        {"section": "S01", "type": "MATCH", "bench_score": 82.0,
         "section_score": 82.0},
        {"section": "S02", "type": "MATCH", "bench_score": 45.0,
         "section_score": 45.0},
    ]


def _surface_traces(fig):
    return [t for t in fig.data if t.type == "mesh3d"]


def _empty_topo():
    return trimesh.Trimesh(vertices=[], faces=[])


def _nan_topo():
    mesh = _synthetic_topo()
    verts = np.asarray(mesh.vertices, dtype=float).copy()
    verts[0, 2] = np.nan
    mesh.vertices = verts
    return mesh


def _inf_topo():
    mesh = _synthetic_topo()
    verts = np.asarray(mesh.vertices, dtype=float).copy()
    verts[0, 2] = np.inf
    mesh.vertices = verts
    return mesh


def _out_of_range_faces_topo():
    base = _synthetic_topo()
    faces = np.asarray(base.faces, dtype=int).copy()
    faces[0, 0] = 9999
    return trimesh.Trimesh(vertices=base.vertices, faces=faces, process=False)


def _profile_traces(fig):
    return [t for t in fig.data if t.type == "scatter3d"
            and t.hovertemplate and "Puntaje de logro" in t.hovertemplate]


def _legend_traces(fig):
    return [t for t in fig.data if t.showlegend]


def _big_topo():
    return trimesh.creation.icosphere(subdivisions=3, radius=25.0)


def _source_token(mesh):
    return (id(mesh), len(mesh.vertices), len(mesh.faces))


# ---------------------------------------------------------------------------
# Surface: Mesh3d from the real topo STL
# ---------------------------------------------------------------------------

class TestSurfaceTrace:
    def test_surface_is_mesh3d_with_face_indices(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        surfaces = _surface_traces(fig)
        assert len(surfaces) == 1
        mesh = surfaces[0]
        assert len(mesh.x) == 8
        assert mesh.i is not None and len(mesh.i) == 12
        assert mesh.j is not None and len(mesh.j) == 12
        assert mesh.k is not None and len(mesh.k) == 12

    def test_no_contour_or_heatmap_traces(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        types = [t.type for t in fig.data]
        assert "contour" not in types
        assert "heatmap" not in types

    def test_mesh_uses_per_face_grayscale_intensity(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        surface = _surface_traces(fig)[0]
        assert surface.intensity is not None
        assert len(surface.intensity) == len(surface.i)
        assert surface.intensitymode == "cell"
        assert surface.cmin == 0.0
        assert surface.cmax == 1.0
        assert surface.showscale is False

    def test_mesh_colorscale_is_grayscale_only(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        surface = _surface_traces(fig)[0]
        assert surface.colorscale is not None
        for _, color in surface.colorscale:
            assert color.startswith('#') and len(color) == 7
            assert color[1:3] == color[3:5] == color[5:7]

    def test_mesh_colorscale_stops_are_exact_positions(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        surface = _surface_traces(fig)[0]
        assert [pos for pos, _ in surface.colorscale] == [0.0, 0.5, 1.0]

    def test_mesh_colorscale_is_ascending_light_gray(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        surface = _surface_traces(fig)[0]
        assert surface.colorscale is not None
        values = []
        for _, color in surface.colorscale:
            assert color.startswith('#') and len(color) == 7
            assert color[1:3] == color[3:5] == color[5:7]
            values.append(int(color[1:3], 16))
        assert values == sorted(values)
        assert values[0] >= 0x60, "shadow stop must not be darker than #606060"
        assert values[1] >= 0xB0, "mid stop must be at least #B0B0B0"
        assert values[-1] < 0xFF, "top stop must stay below pure white"

    def test_mesh_has_no_flat_color_override(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        surface = _surface_traces(fig)[0]
        assert surface.color is None

    def test_mesh_flatshading_true(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        surface = _surface_traces(fig)[0]
        assert surface.flatshading is True

    def test_mesh_lighting_reveals_relief(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        light = _surface_traces(fig)[0].lighting
        assert light.ambient <= 0.5
        assert light.diffuse >= 0.8
        assert light.specular <= 0.15
        assert light.roughness >= 0.6

    def test_mesh_lateral_lightposition(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        position = _surface_traces(fig)[0].lightposition
        assert position.x != 0 or position.y != 0

    def test_mesh_hover_labels_and_hidden_scale_legend(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        surface = _surface_traces(fig)[0]
        assert "Este" in surface.hovertemplate
        assert "Norte" in surface.hovertemplate
        assert "Elevación" in surface.hovertemplate
        assert surface.showscale is False
        assert surface.showlegend is False
        assert surface.opacity == 1.0


# ---------------------------------------------------------------------------
# _face_hillshade: pure per-face grayscale intensity
# ---------------------------------------------------------------------------

class TestFaceHillshade:
    def _mesh_from_arrays(self, verts, faces):
        return trimesh.Trimesh(vertices=verts, faces=faces, process=False)

    def test_output_length_matches_face_count(self):
        mesh = _synthetic_topo()
        intensity = _face_hillshade(mesh.vertices, mesh.faces)

        assert len(intensity) == len(mesh.faces)
        assert isinstance(intensity, np.ndarray)

    def test_output_finite_and_in_unit_interval(self):
        mesh = _synthetic_topo()
        intensity = _face_hillshade(mesh.vertices, mesh.faces)

        assert np.isfinite(intensity).all()
        assert intensity.min() >= 0.0
        assert intensity.max() <= 1.0

    def test_different_normal_orientations_yield_different_intensity(self):
        verts = np.array([
            [0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0],   # horizontal up
            [0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [1.0, 0.0, 1.0],   # vertical xz
        ])
        faces = np.array([[0, 1, 2], [3, 4, 5]])

        intensity = _face_hillshade(verts, faces)

        assert intensity[0] != intensity[1]

    def test_horizontal_levels_at_different_elevation_differ_subtly(self):
        verts = np.array([
            [0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0],   # low bench
            [0.0, 0.0, 5.0], [1.0, 0.0, 5.0], [0.0, 1.0, 5.0],   # high bench
        ])
        faces = np.array([[0, 1, 2], [3, 4, 5]])

        intensity = _face_hillshade(verts, faces)

        assert intensity[1] != intensity[0]
        assert abs(intensity[1] - intensity[0]) < 0.5

    def test_inverted_winding_does_not_break_or_nan(self):
        verts = np.array([
            [0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0],
            [0.0, 0.0, 1.0], [1.0, 0.0, 1.0], [0.0, 1.0, 1.0],
        ])
        faces = np.array([[0, 1, 2], [3, 4, 5]])

        inverted = np.array([[0, 2, 1], [5, 4, 3]])

        intensity = _face_hillshade(verts, inverted)

        assert np.isfinite(intensity).all()
        assert intensity.min() >= 0.0
        assert intensity.max() <= 1.0

    def test_inverted_winding_yields_robust_direction(self):
        verts = np.array([
            [0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0],
        ])
        faces_fwd = np.array([[0, 1, 2]])
        faces_inv = np.array([[0, 2, 1]])

        a = _face_hillshade(verts, faces_fwd)
        b = _face_hillshade(verts, faces_inv)

        assert abs(float(a[0] - b[0])) < 1e-6

    def test_degenerate_face_yields_finite_value(self):
        verts = np.array([
            [0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [2.0, 0.0, 0.0],   # collinear
        ])
        faces = np.array([[0, 1, 2]])

        intensity = _face_hillshade(verts, faces)

        assert np.isfinite(intensity).all()
        assert 0.0 <= intensity[0] <= 1.0


# ---------------------------------------------------------------------------
# Camera / layout: exact top-down orthographic plan view
# ---------------------------------------------------------------------------

class TestCameraAndLayout:
    def test_top_down_orthographic_camera(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        cam = fig.layout.scene.camera
        assert cam.projection.type == "orthographic"
        assert cam.up.to_plotly_json() == dict(x=0.0, y=1.0, z=0.0)
        assert cam.eye.z > cam.center.z
        assert abs(cam.eye.x - cam.center.x) < 1e-9
        assert abs(cam.eye.y - cam.center.y) < 1e-9

    def test_camera_normalized_for_large_coordinates(self):
        mesh = _synthetic_topo()
        mesh.apply_translation([93378.6, 20810.2, 3046.1])
        fig = build_plan_view_figure(mesh, _sections(), _status())

        cam = fig.layout.scene.camera
        assert cam.center.to_plotly_json() == dict(x=0.0, y=0.0, z=0.0)
        assert cam.eye.x == 0.0
        assert cam.eye.y == 0.0
        assert cam.eye.z > 0.0

    def test_axes_titled_and_z_hidden(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        scene = fig.layout.scene
        assert scene.xaxis.title.text == "Este (m)"
        assert scene.yaxis.title.text == "Norte (m)"
        assert scene.zaxis.visible is False

    def test_height_and_aspectmode(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        assert fig.layout.height >= 650
        assert fig.layout.scene.aspectmode == "data"

    def test_title_reflects_stl_topo_and_compliance(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        assert "STL Topográfico Real" in fig.layout.title.text
        assert "Cumplimiento por Perfil" in fig.layout.title.text


# ---------------------------------------------------------------------------
# Profiles: Scatter3d lines over the mesh, colored by status
# ---------------------------------------------------------------------------

class TestProfileTraces:
    def test_profiles_are_lines_without_persistent_text(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        profiles = _profile_traces(fig)
        assert len(profiles) == 2
        for trace in profiles:
            assert trace.mode == "lines"
            assert trace.text is None

    def test_profile_draped_on_real_elevations_when_mapping_provided(self):
        mesh = _synthetic_topo()
        prof = _topo_profile()
        fig = build_plan_view_figure(mesh, _sections(), _status(),
                                     profiles_by_name={"S01": prof})

        zmax = float(mesh.vertices[:, 2].max())
        trace = _profile_traces(fig)[0]
        assert trace.name == "S01"
        assert len(trace.z) == len(prof.elevations)
        assert len(set(float(v) for v in trace.z)) > 1, "draped Z must not be constant"
        # Synthetic box zspan = 5.0 -> offset = max(5*0.001, 0.05) = 0.05
        assert np.allclose(np.asarray(trace.z, dtype=float),
                           prof.elevations + 0.05)
        assert float(np.max(trace.z)) < zmax + 1.0, "draped profile must sit on the topo"

    def test_legacy_fallback_without_mapping_keeps_flat_overlay(self):
        mesh = _synthetic_topo()
        fig = build_plan_view_figure(mesh, _sections(), _status())

        zmax = float(mesh.vertices[:, 2].max())
        for trace in _profile_traces(fig):
            assert len(trace.x) == 2
            assert float(trace.z[0]) == float(trace.z[1])
            assert float(trace.z[0]) > zmax

    def test_profile_hover_includes_score_and_state(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        by_name = {t.name: t for t in _profile_traces(fig)}
        cumple_hover = by_name["S01"].hovertemplate
        assert "S01" in cumple_hover
        assert "Puntaje de logro: 82.0/100" in cumple_hover
        assert "Estado: CUMPLE" in cumple_hover
        assert "Azimut" in cumple_hover
        assert "Sector" in cumple_hover
        assert cumple_hover.endswith("<extra></extra>")

        no_cumple_hover = by_name["S02"].hovertemplate
        assert "Puntaje de logro: 45.0/100" in no_cumple_hover
        assert "Estado: NO CUMPLE" in no_cumple_hover

    def test_profile_colors_by_status(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        by_name = {t.name: t for t in _profile_traces(fig)}
        assert by_name["S01"].line.color == "#2E7D32"
        assert by_name["S02"].line.color == "#C62828"

    def test_profiles_have_no_legend(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        assert all(t.showlegend is False for t in _profile_traces(fig))

    def test_omits_sections_missing_from_status(self):
        sections = _sections()
        status = {"S01": {"score": 82.0, "cumple": True}}
        fig = build_plan_view_figure(_synthetic_topo(), sections, status)

        profiles = _profile_traces(fig)
        assert [t.name for t in profiles] == ["S01"]
        assert all("NO CUMPLE" not in t.hovertemplate for t in profiles)


# ---------------------------------------------------------------------------
# build_topo_profile_map: name-based matching of canonical topo profiles
# ---------------------------------------------------------------------------

class TestBuildTopoProfileMap:
    def test_maps_by_name_with_subset_and_different_order(self):
        s01 = SectionLine(name="S01", origin=np.array([0.0, 0.0]),
                          azimuth=0.0, length=20.0, sector="Norte")
        s02 = SectionLine(name="S02", origin=np.array([0.0, 5.0]),
                          azimuth=90.0, length=20.0, sector="Sur")
        s03 = SectionLine(name="S03", origin=np.array([5.0, 5.0]),
                          azimuth=45.0, length=20.0, sector="Este")
        # Global order is S01, S02, S03 but only S03 + S01 were processed
        # (subset, different order). Positional zip with the global list
        # would wrongly bind p3 -> S01; name matching must not.
        processed = [s03, s01]
        p1 = _topo_profile()
        p3 = _topo_profile(distances=np.array([-4.0, 4.0]),
                           elevations=np.array([2.0, 2.0]))

        mapping = build_topo_profile_map(processed, [p3, p1])

        assert set(mapping) == {"S01", "S03"}
        assert mapping["S01"] is p1
        assert mapping["S03"] is p3
        assert "S02" not in mapping

    def test_ignores_none_profiles(self):
        s01 = SectionLine(name="S01", origin=np.array([0.0, 0.0]),
                          azimuth=0.0, length=20.0)
        s02 = SectionLine(name="S02", origin=np.array([0.0, 5.0]),
                          azimuth=90.0, length=20.0)
        p1 = _topo_profile()

        mapping = build_topo_profile_map([s01, s02], [p1, None])

        assert mapping == {"S01": p1}

    def test_ignores_entries_without_name(self):
        unnamed = SectionLine(name="", origin=np.array([0.0, 0.0]),
                              azimuth=0.0, length=20.0)
        nonamed = SectionLine(name=None, origin=np.array([1.0, 1.0]),
                              azimuth=0.0, length=20.0)
        s01 = SectionLine(name="S01", origin=np.array([2.0, 2.0]),
                          azimuth=0.0, length=20.0)
        p1 = _topo_profile()

        mapping = build_topo_profile_map([unnamed, nonamed, s01],
                                         [_topo_profile(), _topo_profile(), p1])

        assert mapping == {"S01": p1}

    def test_tolerates_shorter_profiles_list(self):
        s01 = SectionLine(name="S01", origin=np.array([0.0, 0.0]),
                          azimuth=0.0, length=20.0)
        s02 = SectionLine(name="S02", origin=np.array([0.0, 5.0]),
                          azimuth=90.0, length=20.0)
        s03 = SectionLine(name="S03", origin=np.array([5.0, 5.0]),
                          azimuth=45.0, length=20.0)
        p1 = _topo_profile()

        mapping = build_topo_profile_map([s01, s02, s03], [p1])

        assert mapping == {"S01": p1}

    def test_tolerates_longer_profiles_list(self):
        s01 = SectionLine(name="S01", origin=np.array([0.0, 0.0]),
                          azimuth=0.0, length=20.0)
        first, second, third = _topo_profile(), _topo_profile(), _topo_profile()

        mapping = build_topo_profile_map([s01], [first, second, third])

        assert list(mapping) == ["S01"]
        assert mapping["S01"] is first

    def test_empty_inputs_return_empty_mapping(self):
        assert build_topo_profile_map(None, None) == {}
        assert build_topo_profile_map([], []) == {}


# ---------------------------------------------------------------------------
# drape_section_profile: vectorized 3D polyline over the real topo cut
# ---------------------------------------------------------------------------

class TestDrapeSectionProfile:
    def _section(self, az=0.0, origin=(100.0, 200.0), length=40.0,
                 length_up=None, length_down=None):
        return SectionLine(name="S01", origin=np.array(origin, dtype=float),
                           azimuth=az, length=length, sector="Norte",
                           length_up=length_up, length_down=length_down)

    def test_azimuth_0_with_negative_and_positive_distances(self):
        sec = self._section(az=0.0)
        prof = _topo_profile(distances=np.array([-5.0, 0.0, 5.0]),
                             elevations=np.array([10.0, 12.0, 14.0]))

        x, y, z = drape_section_profile(sec, prof, z_offset=0.25)

        assert np.allclose(x, [100.0, 100.0, 100.0])
        assert np.allclose(y, [195.0, 200.0, 205.0])
        assert np.allclose(z, [10.25, 12.25, 14.25])

    def test_azimuth_90_with_negative_and_positive_distances(self):
        sec = self._section(az=90.0)
        prof = _topo_profile(distances=np.array([-5.0, 0.0, 5.0]),
                             elevations=np.array([10.0, 12.0, 14.0]))

        x, y, z = drape_section_profile(sec, prof)

        assert np.allclose(x, [95.0, 100.0, 105.0])
        assert np.allclose(y, [200.0, 200.0, 200.0])
        assert np.allclose(z, [10.0, 12.0, 14.0])

    def test_zero_offset_by_default(self):
        sec = self._section(az=0.0)
        prof = _topo_profile(distances=np.array([0.0, 2.0]),
                             elevations=np.array([7.0, 9.0]))

        _, _, z = drape_section_profile(sec, prof)

        assert np.allclose(z, [7.0, 9.0])

    def test_preserves_real_clipped_extremes(self):
        # Mesh edge clips the cut: real distances span [-8.2, 21.7] although
        # the nominal section half-length is 20. The drape must keep the real
        # range, never extend back to +-half_len.
        sec = self._section(az=0.0, length=40.0)
        prof = _topo_profile(distances=np.array([-8.2, 0.0, 21.7]),
                             elevations=np.array([5.0, 6.0, 4.0]))

        _, y, z = drape_section_profile(sec, prof, z_offset=0.1)

        assert np.allclose(y, [200.0 - 8.2, 200.0, 200.0 + 21.7])
        assert np.allclose(z, [5.1, 6.1, 4.1])
        assert not np.allclose(y[0], 200.0 - 20.0)
        assert not np.allclose(y[-1], 200.0 + 20.0)

    def test_respects_asymmetric_length_up_down(self):
        sec = self._section(az=90.0, length=40.0, length_up=30.0,
                            length_down=10.0)
        prof = _topo_profile(distances=np.array([-10.0, 0.0, 30.0]),
                             elevations=np.array([3.0, 4.0, 5.0]))

        x, _, _ = drape_section_profile(sec, prof)

        assert np.allclose(x, [90.0, 100.0, 130.0])

    def test_offset_only_applies_to_elevations(self):
        sec = self._section(az=90.0)
        prof = _topo_profile(distances=np.array([-2.0, 2.0]),
                             elevations=np.array([1.0, 3.0]))

        x, y, z = drape_section_profile(sec, prof, z_offset=0.5)

        assert np.allclose(x, [98.0, 102.0])
        assert np.allclose(y, [200.0, 200.0])
        assert np.allclose(z, [1.5, 3.5])

    def test_rejects_nan_distances(self):
        sec = self._section()
        prof = _topo_profile(distances=np.array([0.0, np.nan]),
                             elevations=np.array([1.0, 2.0]))

        assert drape_section_profile(sec, prof) is None

    def test_rejects_inf_elevations(self):
        sec = self._section()
        prof = _topo_profile(distances=np.array([0.0, 1.0]),
                             elevations=np.array([1.0, np.inf]))

        assert drape_section_profile(sec, prof) is None

    def test_rejects_length_mismatch(self):
        sec = self._section()
        prof = _topo_profile(distances=np.array([0.0, 1.0, 2.0]),
                             elevations=np.array([1.0, 2.0]))

        assert drape_section_profile(sec, prof) is None

    def test_rejects_single_sample(self):
        sec = self._section()
        prof = _topo_profile(distances=np.array([0.0]),
                             elevations=np.array([1.0]))

        assert drape_section_profile(sec, prof) is None

    def test_rejects_empty_arrays(self):
        sec = self._section()
        prof = _topo_profile(distances=np.array([]), elevations=np.array([]))

        assert drape_section_profile(sec, prof) is None

    def test_rejects_2d_arrays(self):
        sec = self._section()
        prof = ProfileResult(
            distances=np.array([[0.0, 1.0], [2.0, 3.0]]),
            elevations=np.array([[1.0, 2.0], [3.0, 4.0]]))

        assert drape_section_profile(sec, prof) is None

    def test_returns_none_for_none_inputs(self):
        sec = self._section()
        prof = _topo_profile()

        assert drape_section_profile(None, prof) is None
        assert drape_section_profile(sec, None) is None
        assert drape_section_profile(None, None) is None


# ---------------------------------------------------------------------------
# Draped figure: profiles_by_name turns profiles into 3D polylines on the topo
# ---------------------------------------------------------------------------

class TestDrapedProfileTraces:
    def _fig(self, mapping, mesh=None, sections=None, status=None):
        return build_plan_view_figure(
            mesh if mesh is not None else _synthetic_topo(),
            sections if sections is not None else _sections(),
            status if status is not None else _status(),
            profiles_by_name=mapping)

    def test_valid_profile_uses_all_points_with_real_z_plus_offset(self):
        prof = _topo_profile()
        fig = self._fig({"S01": prof})

        traces = _profile_traces(fig)
        assert [t.name for t in traces] == ["S01"]
        trace = traces[0]
        assert len(trace.x) == 5
        assert len(trace.y) == 5
        assert len(trace.z) == 5
        assert len(set(float(v) for v in trace.z)) > 1
        # Synthetic box zspan = 5.0 -> offset = max(5*0.001, 0.05) = 0.05
        assert np.allclose(np.asarray(trace.z, dtype=float),
                           prof.elevations + 0.05)
        # S01 azimuth 0: x stays at origin, y follows the distances
        assert np.allclose(np.asarray(trace.x, dtype=float), 0.0)
        assert np.allclose(np.asarray(trace.y, dtype=float), prof.distances)

    def test_azimuth_90_section_follows_x_axis(self):
        prof = _topo_profile(distances=np.array([-1.0, 1.0, 3.0]),
                             elevations=np.array([2.0, 2.5, 2.2]))
        fig = self._fig({"S02": prof})

        trace = _profile_traces(fig)[0]
        assert trace.name == "S02"
        assert np.allclose(np.asarray(trace.x, dtype=float), prof.distances)
        assert np.allclose(np.asarray(trace.y, dtype=float), 5.0)

    def test_empty_mapping_draws_no_floating_lines(self):
        fig = self._fig({})

        assert _profile_traces(fig) == []

    def test_missing_profile_is_omitted_not_floating(self):
        prof = _topo_profile()
        fig = self._fig({"S02": prof})

        assert [t.name for t in _profile_traces(fig)] == ["S02"]

    def test_invalid_profile_is_omitted_not_floating(self):
        bad = ProfileResult(distances=np.array([0.0, 1.0]),
                            elevations=np.array([np.nan, 2.0]))
        fig = self._fig({"S01": bad})

        assert _profile_traces(fig) == []

    def test_offset_fallback_0_05_without_renderable_mesh(self):
        prof = _topo_profile()
        fig = build_plan_view_figure(None, _sections(), _status(),
                                     profiles_by_name={"S01": prof})

        trace = _profile_traces(fig)[0]
        assert np.allclose(np.asarray(trace.z, dtype=float),
                           prof.elevations + 0.05)

    def test_draped_hover_colors_and_legend_intact(self):
        fig = self._fig({"S01": _topo_profile(), "S02": _topo_profile()})

        profiles = {t.name: t for t in _profile_traces(fig)}
        assert profiles["S01"].line.color == "#2E7D32"
        assert profiles["S02"].line.color == "#C62828"
        assert profiles["S01"].line.width == 6
        assert "Puntaje de logro: 82.0/100" in profiles["S01"].hovertemplate
        assert "Estado: CUMPLE" in profiles["S01"].hovertemplate
        assert "Estado: NO CUMPLE" in profiles["S02"].hovertemplate
        assert profiles["S01"].showlegend is False
        legends = _legend_traces(fig)
        assert len(legends) == 2
        assert {t.name for t in legends} == {"Cumple", "No cumple"}


# ---------------------------------------------------------------------------
# Legend: exactly two dummy traces Cumple / No cumple
# ---------------------------------------------------------------------------

class TestLegend:
    def test_exactly_two_legend_traces(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        legends = _legend_traces(fig)
        assert len(legends) == 2
        assert {t.name for t in legends} == {"Cumple", "No cumple"}

    def test_legend_trace_colors(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        by_name = {t.name: t for t in _legend_traces(fig)}
        assert by_name["Cumple"].line.color == "#2E7D32"
        assert by_name["No cumple"].line.color == "#C62828"

    def test_legend_traces_carry_a_single_none_point(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        for trace in _legend_traces(fig):
            assert list(trace.x) == [None]
            assert list(trace.y) == [None]
            assert list(trace.z) == [None]

    def test_legend_traces_are_lines_with_visible_width(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        for trace in _legend_traces(fig):
            assert trace.mode == "lines"
            assert trace.line is not None
            assert trace.line.width > 0

    def test_legend_traces_have_hover_disabled(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status())

        for trace in _legend_traces(fig):
            assert trace.hoverinfo == "none"


# ---------------------------------------------------------------------------
# compute_section_status: MATCH-only mean with canonical section_score
# ---------------------------------------------------------------------------

class TestComputeSectionStatus:
    def _row(self, section, score, type_="MATCH", section_score=None):
        row = {"section": section, "type": type_, "bench_score": score}
        if section_score is not None:
            row["section_score"] = section_score
        return row

    def test_mean_of_bench_score_rounded_one_decimal(self):
        results = [
            self._row("A", 80.0),
            self._row("A", 66.0),
        ]

        status = compute_section_status(results)

        assert status["A"]["score"] == 73.0
        assert status["A"]["cumple"] is True

    def test_only_match_rows_participate(self):
        results = [
            self._row("C", 90.0),
            self._row("C", 0.0, type_="MISSING"),
            self._row("C", 0.0, type_="EXTRA"),
        ]

        status = compute_section_status(results)

        assert status["C"]["score"] == 90.0

    def test_canonical_section_score_when_coherent(self):
        results = [
            self._row("A", 80.0, section_score=95.0),
            self._row("A", 60.0, section_score=95.0),
        ]

        status = compute_section_status(results)

        assert status["A"]["score"] == 95.0

    def test_fallback_to_mean_when_canonical_incoherent(self):
        results = [
            self._row("G", 80.0, section_score=95.0),
            self._row("G", 80.0, section_score=10.0),
        ]

        status = compute_section_status(results)

        assert status["G"]["score"] == 80.0

    def test_fallback_to_mean_when_one_row_missing_section_score(self):
        results = [
            self._row("H", 80.0, section_score=95.0),
            self._row("H", 60.0),
        ]

        status = compute_section_status(results)

        assert status["H"]["score"] == 70.0
        assert status["H"]["cumple"] is True

    def test_threshold_cumple_at_70(self):
        status = compute_section_status([self._row("E", 70.0)])
        assert status["E"]["score"] == 70.0
        assert status["E"]["cumple"] is True

        status = compute_section_status([self._row("F", 69.0)])
        assert status["F"]["score"] == 69.0
        assert status["F"]["cumple"] is False

    def test_ignores_rows_without_match(self):
        results = [
            self._row("M", 0.0, type_="MISSING"),
            self._row("M", 0.0, type_="EXTRA"),
        ]

        assert compute_section_status(results) == {}

    def test_omits_section_when_only_nan_bench_score(self):
        status = compute_section_status([self._row("A", np.nan)])

        assert "A" not in status

    def test_omits_section_when_only_nan_section_score(self):
        status = compute_section_status([self._row("A", np.nan, section_score=np.nan)])

        assert "A" not in status

    def test_fallback_uses_only_finite_bench_scores(self):
        results = [
            self._row("A", 80.0),
            self._row("A", np.nan),
            self._row("A", 60.0),
        ]

        status = compute_section_status(results)

        assert status["A"]["score"] == 70.0
        assert status["A"]["cumple"] is True

    def test_canonical_requires_all_finite_section_scores(self):
        results = [
            self._row("A", 80.0, section_score=95.0),
            self._row("A", 60.0, section_score=np.nan),
        ]

        status = compute_section_status(results)

        assert status["A"]["score"] == 70.0

    def test_nan_section_score_falls_back_to_finite_bench(self):
        results = [
            self._row("A", 80.0, section_score=np.nan),
            self._row("A", 60.0, section_score=np.nan),
        ]

        status = compute_section_status(results)

        assert status["A"]["score"] == 70.0
        assert status["A"]["cumple"] is True

    def test_omitted_nan_section_is_not_painted_red(self):
        results = [self._row("A", np.nan)]
        status = compute_section_status(results)
        sections = [SectionLine(name="A", origin=np.array([0.0, 0.0]),
                                azimuth=0.0, length=20.0, sector="Norte")]
        fig = build_plan_view_figure(_synthetic_topo(), sections, status)

        assert _profile_traces(fig) == []


# ---------------------------------------------------------------------------
# select_plan_mesh: full > high-detail plan > decimated, never design
# ---------------------------------------------------------------------------

class TestSelectPlanMesh:
    def test_returns_full_when_under_cap(self):
        full = _synthetic_topo()
        decimated = _synthetic_topo()

        assert select_plan_mesh(full, decimated) is full

    def test_returns_decimated_when_over_cap(self):
        full = _synthetic_topo()
        decimated = _synthetic_topo()

        assert select_plan_mesh(full, decimated, max_full_faces=6) is decimated

    def test_returns_none_when_over_cap_without_decimated(self):
        full = _synthetic_topo()

        assert select_plan_mesh(full, None, max_full_faces=6) is None

    def test_returns_none_when_no_topo_even_with_decimated(self):
        assert select_plan_mesh(None, _synthetic_topo()) is None

    def test_returns_none_when_both_none(self):
        assert select_plan_mesh(None, None) is None

    def test_returns_none_for_empty_mesh(self):
        assert select_plan_mesh(_empty_topo(), None) is None

    def test_returns_none_for_empty_mesh_even_with_renderable_decimated(self):
        assert select_plan_mesh(_empty_topo(), _synthetic_topo()) is None

    def test_returns_none_for_nan_vertices(self):
        assert select_plan_mesh(_nan_topo(), None) is None

    def test_returns_none_for_inf_vertices(self):
        assert select_plan_mesh(_inf_topo(), None) is None

    def test_returns_none_for_out_of_range_face_indices(self):
        assert select_plan_mesh(_out_of_range_faces_topo(), None) is None

    def test_default_full_limit_is_plan_full_face_limit(self):
        from ui.tabs.dashboard_plan_view import PLAN_FULL_FACE_LIMIT
        assert PLAN_FULL_FACE_LIMIT == 500_000

        full = _synthetic_topo()
        assert select_plan_mesh(full, None) is full

    def test_prefers_plan_high_detail_over_decimated_when_over_cap(self):
        full = _synthetic_topo()
        plan = _synthetic_topo()
        decimated = _synthetic_topo()

        assert select_plan_mesh(full, decimated, plan, max_full_faces=6) is plan
        assert select_plan_mesh(full, decimated, None, max_full_faces=6) is decimated

    def test_never_returns_design_mesh_as_fallback(self):
        design_like = _synthetic_topo()

        assert select_plan_mesh(None, design_like, plan_mesh_topo=design_like) is None
        assert select_plan_mesh(_empty_topo(), design_like, plan_mesh_topo=design_like) is None


# ---------------------------------------------------------------------------
# ensure_plan_mesh_topo / plan_high_detail_needed: lazy high-detail plan mesh
# ---------------------------------------------------------------------------

class TestEnsurePlanMeshTopo:
    def test_returns_full_when_under_limit_without_decimating(self, monkeypatch):
        import ui.tabs.dashboard_plan_view as dpv

        session = {}
        calls = []

        def fake_decimate(mesh, target_faces=None):
            calls.append(target_faces)
            return mesh

        monkeypatch.setattr(dpv, "decimate_mesh", fake_decimate)

        topo = _synthetic_topo()
        assert dpv.ensure_plan_mesh_topo(topo, session, full_face_limit=100) is topo
        assert calls == []
        assert session.get('plan_mesh_topo') is None

    def test_returns_none_for_missing_or_invalid_topo(self, monkeypatch):
        import ui.tabs.dashboard_plan_view as dpv

        monkeypatch.setattr(dpv, "decimate_mesh", lambda mesh, target_faces=None: mesh)
        assert dpv.ensure_plan_mesh_topo(None, {}) is None
        assert dpv.ensure_plan_mesh_topo(_empty_topo(), {}) is None
        assert dpv.ensure_plan_mesh_topo(_nan_topo(), {}) is None

    def test_builds_high_detail_once_and_reuses(self, monkeypatch):
        import ui.tabs.dashboard_plan_view as dpv

        topo = _big_topo()
        calls = []

        def fake_decimate(mesh, target_faces=None):
            calls.append(target_faces)
            out = trimesh.Trimesh(vertices=mesh.vertices.copy(),
                                  faces=mesh.faces.copy(), process=False)
            out._plan_tag = "high-detail"
            return out

        monkeypatch.setattr(dpv, "decimate_mesh", fake_decimate)

        session = {}
        first = dpv.ensure_plan_mesh_topo(topo, session,
                                          full_face_limit=50, target_faces=30)
        second = dpv.ensure_plan_mesh_topo(topo, session,
                                           full_face_limit=50, target_faces=30)

        assert getattr(first, "_plan_tag", None) == "high-detail"
        assert first is second
        assert calls == [30]
        assert session.get('plan_mesh_topo') is first
        assert session.get('plan_mesh_topo_token') == _source_token(topo)

    def test_stale_token_rebuilds(self, monkeypatch):
        import ui.tabs.dashboard_plan_view as dpv

        calls = []

        def fake_decimate(mesh, target_faces=None):
            calls.append(target_faces)
            out = trimesh.Trimesh(vertices=mesh.vertices.copy(),
                                  faces=mesh.faces.copy(), process=False)
            out._plan_tag = "high-detail"
            return out

        monkeypatch.setattr(dpv, "decimate_mesh", fake_decimate)

        session = {}
        topo_a = _big_topo()
        first = dpv.ensure_plan_mesh_topo(topo_a, session,
                                          full_face_limit=50, target_faces=30)

        topo_b = _big_topo()
        second = dpv.ensure_plan_mesh_topo(topo_b, session,
                                           full_face_limit=50, target_faces=30)

        assert calls == [30, 30]
        assert second is not first
        assert session.get('plan_mesh_topo') is second
        assert session.get('plan_mesh_topo_token') == _source_token(topo_b)

    def test_returns_none_when_decimation_fails(self, monkeypatch):
        import ui.tabs.dashboard_plan_view as dpv

        def boom(mesh, target_faces=None):
            raise RuntimeError("decimation failed")

        monkeypatch.setattr(dpv, "decimate_mesh", boom)

        session = {}
        result = dpv.ensure_plan_mesh_topo(_big_topo(), session,
                                           full_face_limit=50, target_faces=30)

        assert result is None
        assert session.get('plan_mesh_topo') is None
        assert session.get('plan_mesh_topo_token') is None

    def test_returns_none_when_high_detail_not_renderable(self, monkeypatch):
        import ui.tabs.dashboard_plan_view as dpv

        def empty(mesh, target_faces=None):
            return _empty_topo()

        monkeypatch.setattr(dpv, "decimate_mesh", empty)

        assert dpv.ensure_plan_mesh_topo(_big_topo(), {},
                                         full_face_limit=50, target_faces=30) is None


class TestPlanHighDetailNeeded:
    def test_false_when_no_renderable_topo(self):
        assert plan_high_detail_needed(None, {}) is False
        assert plan_high_detail_needed(_empty_topo(), {}) is False

    def test_false_when_full_under_limit(self, monkeypatch):
        import ui.tabs.dashboard_plan_view as dpv

        monkeypatch.setattr(dpv, "PLAN_FULL_FACE_LIMIT", 100)
        assert plan_high_detail_needed(_synthetic_topo(), {}) is False

    def test_true_when_full_over_limit_and_nothing_cached(self, monkeypatch):
        import ui.tabs.dashboard_plan_view as dpv

        monkeypatch.setattr(dpv, "PLAN_FULL_FACE_LIMIT", 50)
        assert plan_high_detail_needed(_big_topo(), {}) is True

    def test_false_when_cached_plan_matches_token(self, monkeypatch):
        import ui.tabs.dashboard_plan_view as dpv

        monkeypatch.setattr(dpv, "PLAN_FULL_FACE_LIMIT", 50)
        topo = _big_topo()
        session = {
            'plan_mesh_topo': _synthetic_topo(),
            'plan_mesh_topo_token': _source_token(topo),
        }
        assert plan_high_detail_needed(topo, session) is False

    def test_true_when_cached_token_is_stale(self, monkeypatch):
        import ui.tabs.dashboard_plan_view as dpv

        monkeypatch.setattr(dpv, "PLAN_FULL_FACE_LIMIT", 50)
        topo = _big_topo()
        session = {
            'plan_mesh_topo': _synthetic_topo(),
            'plan_mesh_topo_token': _source_token(_big_topo()),
        }
        assert plan_high_detail_needed(topo, session) is True

    def test_true_when_cached_plan_is_not_renderable(self, monkeypatch):
        import ui.tabs.dashboard_plan_view as dpv

        monkeypatch.setattr(dpv, "PLAN_FULL_FACE_LIMIT", 50)
        topo = _big_topo()
        session = {'plan_mesh_topo': _empty_topo(), 'plan_mesh_topo_token': _source_token(topo)}
        assert plan_high_detail_needed(topo, session) is True


# ---------------------------------------------------------------------------
# build_plan_view_figure with no mesh: no fabricated surface
# ---------------------------------------------------------------------------

class TestBuildWithoutMesh:
    def test_no_surface_and_profiles_still_drawn(self):
        fig = build_plan_view_figure(None, _sections(), _status())

        assert _surface_traces(fig) == []
        assert len(_profile_traces(fig)) == 2
        assert len(_legend_traces(fig)) == 2

    def test_handles_none_sections(self):
        fig = build_plan_view_figure(_synthetic_topo(), [], {})

        assert len(_surface_traces(fig)) == 1
        assert len(_legend_traces(fig)) == 2


# ---------------------------------------------------------------------------
# build_plan_view_figure with invalid mesh: no crash, no Mesh3d, z=0 profiles
# ---------------------------------------------------------------------------

class TestBuildWithInvalidMesh:
    def test_empty_mesh_no_crash_no_surface(self):
        fig = build_plan_view_figure(_empty_topo(), _sections(), _status())

        assert _surface_traces(fig) == []
        assert len(_profile_traces(fig)) == 2
        assert len(_legend_traces(fig)) == 2

    def test_empty_mesh_profiles_at_z0(self):
        fig = build_plan_view_figure(_empty_topo(), _sections(), _status())

        for trace in _profile_traces(fig):
            assert list(trace.z) == [0.0, 0.0]

    def test_nan_vertices_no_crash_no_surface(self):
        fig = build_plan_view_figure(_nan_topo(), _sections(), _status())

        assert _surface_traces(fig) == []
        assert len(_profile_traces(fig)) == 2
        for trace in _profile_traces(fig):
            assert list(trace.z) == [0.0, 0.0]

    def test_inf_vertices_no_crash_no_surface(self):
        fig = build_plan_view_figure(_inf_topo(), _sections(), _status())

        assert _surface_traces(fig) == []
        assert len(_profile_traces(fig)) == 2
        for trace in _profile_traces(fig):
            assert list(trace.z) == [0.0, 0.0]

    def test_out_of_range_faces_no_crash_no_surface(self):
        fig = build_plan_view_figure(_out_of_range_faces_topo(), _sections(), _status())

        assert _surface_traces(fig) == []
        assert len(_profile_traces(fig)) == 2


# ---------------------------------------------------------------------------
# Adapter behaviour (no Streamlit server needed)
# ---------------------------------------------------------------------------

class _FakeSession:
    def __init__(self, data):
        self.data = data

    def get(self, key, default=None):
        return self.data.get(key, default)

    def __getitem__(self, key):
        return self.data[key]

    def __setitem__(self, key, value):
        self.data[key] = value


class _FakeSt:
    def __init__(self, session_data):
        self.session_state = _FakeSession(session_data)
        self.warnings = []
        self.infos = []
        self.subheaders = []
        self.charts = []
        self.spinners = []

    def subheader(self, text):
        self.subheaders.append(text)

    def warning(self, msg):
        self.warnings.append(msg)

    def info(self, msg):
        self.infos.append(msg)

    def plotly_chart(self, fig, use_container_width=None):
        self.charts.append(fig)

    @contextlib.contextmanager
    def spinner(self, text):
        self.spinners.append(text)
        yield


class TestRenderPlanView:
    def _render(self, monkeypatch, session_data, results=None):
        import ui.tabs.dashboard as dashboard

        st = _FakeSt(session_data)
        monkeypatch.setattr(dashboard, "st", st)
        dashboard._render_plan_view(results or [], {})
        return st

    def test_warns_when_no_topo_mesh(self, monkeypatch):
        st = self._render(monkeypatch, {
            "sections": _sections(),
            "mesh_topo": None,
            "decimated_mesh_topo": None,
        })

        assert st.warnings
        assert st.charts
        assert "STL Topográfico Real" in st.charts[0].layout.title.text

    def test_keeps_no_sections_guard(self, monkeypatch):
        st = self._render(monkeypatch, {})

        assert st.infos
        assert st.charts == []

    def test_adapter_drapes_profiles_by_name_from_processed_sections(self, monkeypatch):
        prof_s02 = _topo_profile(distances=np.array([-2.0, 0.0, 2.0]),
                                 elevations=np.array([1.0, 2.0, 1.5]))
        processed_s02 = SectionLine(name="S02", origin=np.array([0.0, 5.0]),
                                    azimuth=90.0, length=20.0, sector="Sur")
        st = self._render(monkeypatch, {
            "sections": _sections(),
            "mesh_topo": _synthetic_topo(),
            "decimated_mesh_topo": None,
            "processed_sections": [processed_s02],
            "profiles_topo": [prof_s02],
        }, results=_status_rows())

        fig = st.charts[0]
        profiles = {t.name: t for t in _profile_traces(fig)}
        assert list(profiles) == ["S02"]
        assert len(profiles["S02"].z) == 3
        # Synthetic box zspan = 5.0 -> offset = 0.05
        assert np.allclose(np.asarray(profiles["S02"].z, dtype=float),
                           prof_s02.elevations + 0.05)
        # S02 azimuth 90: x follows distances, y stays at origin
        assert np.allclose(np.asarray(profiles["S02"].x, dtype=float),
                           prof_s02.distances)
        assert np.allclose(np.asarray(profiles["S02"].y, dtype=float), 5.0)

    def test_adapter_omits_sections_without_processed_profile(self, monkeypatch):
        prof_s01 = _topo_profile()
        processed_s01 = SectionLine(name="S01", origin=np.array([0.0, 0.0]),
                                    azimuth=0.0, length=20.0, sector="Norte")
        st = self._render(monkeypatch, {
            "sections": _sections(),
            "mesh_topo": _synthetic_topo(),
            "decimated_mesh_topo": None,
            "processed_sections": [processed_s01],
            "profiles_topo": [prof_s01],
        }, results=_status_rows())

        profiles = {t.name: t for t in _profile_traces(st.charts[0])}
        assert list(profiles) == ["S01"]
        assert "S02" not in profiles

    def test_adapter_without_profiles_draws_no_floating_lines(self, monkeypatch):
        st = self._render(monkeypatch, {
            "sections": _sections(),
            "mesh_topo": _synthetic_topo(),
            "decimated_mesh_topo": None,
        }, results=_status_rows())

        assert _profile_traces(st.charts[0]) == []

    def test_adapter_never_cuts_mesh_during_render(self, monkeypatch):
        import core.section_cutter as section_cutter

        def boom(*args, **kwargs):
            raise AssertionError("cut_mesh_with_section must not run during plan render")

        monkeypatch.setattr(section_cutter, "cut_mesh_with_section", boom)

        st = self._render(monkeypatch, {
            "sections": _sections(),
            "mesh_topo": _synthetic_topo(),
            "decimated_mesh_topo": None,
            "processed_sections": [SectionLine(name="S01", origin=np.array([0.0, 0.0]),
                                              azimuth=0.0, length=20.0, sector="Norte")],
            "profiles_topo": [_topo_profile()],
        }, results=_status_rows())

        assert st.charts
        assert len(_profile_traces(st.charts[0])) == 1

    def test_renders_surface_when_mesh_available(self, monkeypatch):
        st = self._render(monkeypatch, {
            "sections": _sections(),
            "mesh_topo": _synthetic_topo(),
            "decimated_mesh_topo": None,
        })

        assert not st.warnings
        assert len(st.charts) == 1
        fig = st.charts[0]
        assert [t.type for t in fig.data].count("mesh3d") == 1

    def test_warns_when_topo_mesh_is_unrenderable(self, monkeypatch):
        st = self._render(monkeypatch, {
            "sections": _sections(),
            "mesh_topo": _empty_topo(),
            "decimated_mesh_topo": None,
        })

        assert st.warnings
        assert any("geometría renderizable" in w for w in st.warnings)
        assert len(st.charts) == 1
        fig = st.charts[0]
        assert [t.type for t in fig.data].count("mesh3d") == 0

    def test_warns_when_nan_topo_mesh_is_unrenderable(self, monkeypatch):
        st = self._render(monkeypatch, {
            "sections": _sections(),
            "mesh_topo": _nan_topo(),
            "decimated_mesh_topo": None,
        })

        assert st.warnings
        assert any("geometría renderizable" in w for w in st.warnings)
        assert [t.type for t in st.charts[0].data].count("mesh3d") == 0


# ---------------------------------------------------------------------------
# Adapter lazy high-detail plan mesh (hot reload / big STL)
# ---------------------------------------------------------------------------

class TestRenderPlanViewHighDetail:
    def _render(self, monkeypatch, session_data, results=None):
        import ui.tabs.dashboard as dashboard

        st = _FakeSt(session_data)
        monkeypatch.setattr(dashboard, "st", st)
        dashboard._render_plan_view(results or [], {})
        return st

    def _big_session(self):
        return {
            "sections": _sections(),
            "mesh_topo": _big_topo(),
            "decimated_mesh_topo": None,
        }

    def test_builds_high_detail_lazily_with_spanish_spinner(self, monkeypatch):
        import ui.tabs.dashboard_plan_view as dpv

        monkeypatch.setattr(dpv, "PLAN_FULL_FACE_LIMIT", 50)
        monkeypatch.setattr(dpv, "PLAN_TARGET_FACES", 30)
        calls = []

        def fake_decimate(mesh, target_faces=None):
            calls.append(target_faces)
            out = trimesh.Trimesh(vertices=mesh.vertices.copy(),
                                  faces=mesh.faces.copy(), process=False)
            out._plan_tag = "high-detail"
            return out

        monkeypatch.setattr(dpv, "decimate_mesh", fake_decimate)

        session_data = self._big_session()
        st = self._render(monkeypatch, session_data)

        assert calls == [30]
        assert st.spinners and "Preparando superficie" in st.spinners[0]
        plan = st.session_state.data.get('plan_mesh_topo')
        assert getattr(plan, "_plan_tag", None) == "high-detail"
        assert (st.session_state.data.get('plan_mesh_topo_token')
                == _source_token(session_data['mesh_topo']))

    def test_reuses_cached_high_detail_on_second_rerun(self, monkeypatch):
        import ui.tabs.dashboard_plan_view as dpv

        monkeypatch.setattr(dpv, "PLAN_FULL_FACE_LIMIT", 50)
        monkeypatch.setattr(dpv, "PLAN_TARGET_FACES", 30)
        calls = []

        def fake_decimate(mesh, target_faces=None):
            calls.append(target_faces)
            out = trimesh.Trimesh(vertices=mesh.vertices.copy(),
                                  faces=mesh.faces.copy(), process=False)
            out._plan_tag = "high-detail"
            return out

        monkeypatch.setattr(dpv, "decimate_mesh", fake_decimate)

        session_data = self._big_session()
        first = self._render(monkeypatch, session_data)
        plan = first.session_state.data.get('plan_mesh_topo')
        assert calls == [30]

        second = self._render(monkeypatch, session_data)

        assert calls == [30]
        assert second.session_state.data.get('plan_mesh_topo') is plan
        assert second.spinners == []

    def test_stale_token_rebuilds_after_hot_reload(self, monkeypatch):
        import ui.tabs.dashboard_plan_view as dpv

        monkeypatch.setattr(dpv, "PLAN_FULL_FACE_LIMIT", 50)
        monkeypatch.setattr(dpv, "PLAN_TARGET_FACES", 30)
        calls = []

        def fake_decimate(mesh, target_faces=None):
            calls.append(target_faces)
            out = trimesh.Trimesh(vertices=mesh.vertices.copy(),
                                  faces=mesh.faces.copy(), process=False)
            out._plan_tag = "high-detail"
            return out

        monkeypatch.setattr(dpv, "decimate_mesh", fake_decimate)

        session_data = self._big_session()
        first = self._render(monkeypatch, session_data)
        first_plan = first.session_state.data.get('plan_mesh_topo')
        assert calls == [30]

        session_data['mesh_topo'] = _big_topo()
        second = self._render(monkeypatch, session_data)

        assert calls == [30, 30]
        plan = second.session_state.data.get('plan_mesh_topo')
        assert plan is not first_plan
        assert second.session_state.data.get('plan_mesh_topo_token') == _source_token(session_data['mesh_topo'])

    def test_falls_back_to_decimated_when_high_detail_fails(self, monkeypatch):
        import ui.tabs.dashboard_plan_view as dpv

        monkeypatch.setattr(dpv, "PLAN_FULL_FACE_LIMIT", 50)
        monkeypatch.setattr(dpv, "PLAN_TARGET_FACES", 30)

        def boom(mesh, target_faces=None):
            raise RuntimeError("decimation failed")

        monkeypatch.setattr(dpv, "decimate_mesh", boom)

        decimated = _synthetic_topo()
        st = self._render(monkeypatch, {
            "sections": _sections(),
            "mesh_topo": _big_topo(),
            "decimated_mesh_topo": decimated,
        })

        assert st.session_state.data.get('plan_mesh_topo') is None
        fig = st.charts[0]
        surface = _surface_traces(fig)
        assert len(surface) == 1
        assert len(surface[0].x) == len(decimated.vertices)

    def test_never_renders_design_mesh_when_high_detail_fails(self, monkeypatch):
        import ui.tabs.dashboard_plan_view as dpv

        monkeypatch.setattr(dpv, "PLAN_FULL_FACE_LIMIT", 50)
        monkeypatch.setattr(dpv, "PLAN_TARGET_FACES", 30)

        def boom(mesh, target_faces=None):
            raise RuntimeError("decimation failed")

        monkeypatch.setattr(dpv, "decimate_mesh", boom)

        design = _synthetic_topo()
        st = self._render(monkeypatch, {
            "sections": _sections(),
            "mesh_design": design,
            "mesh_topo": _big_topo(),
            "decimated_mesh_topo": None,
        })

        assert _surface_traces(st.charts[0]) == []

    def test_uses_decimated_topo_never_design_when_high_detail_fails(self, monkeypatch):
        import ui.tabs.dashboard_plan_view as dpv

        monkeypatch.setattr(dpv, "PLAN_FULL_FACE_LIMIT", 50)
        monkeypatch.setattr(dpv, "PLAN_TARGET_FACES", 30)

        def boom(mesh, target_faces=None):
            raise RuntimeError("decimation failed")

        monkeypatch.setattr(dpv, "decimate_mesh", boom)

        design = _synthetic_topo()
        fallback = _big_topo()
        st = self._render(monkeypatch, {
            "sections": _sections(),
            "mesh_design": design,
            "mesh_topo": fallback,
            "decimated_mesh_topo": fallback,
        })

        surface = _surface_traces(st.charts[0])
        assert len(surface) == 1
        assert len(surface[0].x) == len(fallback.vertices)
        assert len(surface[0].x) != len(design.vertices)


# ---------------------------------------------------------------------------
# Instability layer: kw-only instability_files on build_plan_view_figure
# ---------------------------------------------------------------------------

def _real_f9():
    return import_instability_dxf(str(synthetic.synthetic_f9_path()))


def _instability_outlines(fig):
    return [t for t in fig.data if t.type == "scatter3d" and t.name == INSTABILITY_LEGEND_NAME]


def _instability_meshes(fig):
    return [t for t in fig.data if t.type == "mesh3d" and t.name == INSTABILITY_LEGEND_NAME]


class TestInstabilityLayer:
    def test_signature_keeps_profiles_positional_and_files_keyword_only(self):
        params = inspect.signature(build_plan_view_figure).parameters
        assert params["profiles_by_name"].kind is inspect.Parameter.POSITIONAL_OR_KEYWORD
        assert params["profiles_by_name"].default is None
        assert params["instability_files"].kind is inspect.Parameter.KEYWORD_ONLY
        assert params["instability_files"].default is None

    def test_profiles_by_name_still_accepted_positionally(self):
        prof_s02 = _topo_profile(distances=np.array([-2.0, 0.0, 2.0]),
                                 elevations=np.array([1.0, 2.0, 1.5]))
        s02 = SectionLine(name="S02", origin=np.array([0.0, 5.0]), azimuth=90.0,
                          length=20.0, sector="Sur")
        fig = build_plan_view_figure(_synthetic_topo(), [s02],
                                     {"S02": {"score": 45.0, "cumple": False}},
                                     {"S02": prof_s02})

        assert [t.name for t in _profile_traces(fig)] == ["S02"]

    @pytest.mark.parametrize("files", [None, []])
    def test_absent_or_empty_instabilities_give_identical_figure(self, files):
        base = build_plan_view_figure(_synthetic_topo(), _sections(), _status(),
                                      profiles_by_name={})
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status(),
                                     profiles_by_name={}, instability_files=files)

        assert fig.to_json() == base.to_json()
        assert not any(t.name == INSTABILITY_LEGEND_NAME for t in fig.data)

    @pytest.mark.parametrize("source", synthetic.SOURCES)
    def test_real_f9_draws_one_outline_and_mesh_per_polygon_with_one_legend(self, source):
        imported = import_instability_dxf(str(synthetic.source_path(source, "F9")))
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status(),
                                     profiles_by_name={}, instability_files=[imported])

        outlines = _instability_outlines(fig)
        meshes = _instability_meshes(fig)
        assert len(imported.polygons) == 5
        assert len(outlines) == 5 and len(meshes) == 5
        assert sum(1 for t in outlines if t.showlegend) == 1
        assert [t.name for t in fig.data if t.showlegend] == [
            INSTABILITY_LEGEND_NAME, "Cumple", "No cumple"]

    def test_instabilities_are_drawn_over_the_surface(self):
        fig = build_plan_view_figure(_synthetic_topo(), _sections(), _status(),
                                     profiles_by_name={}, instability_files=[_real_f9()])

        names = [t.name for t in fig.data]
        assert fig.data[0].type == "mesh3d"
        assert names.index(INSTABILITY_LEGEND_NAME) > 0

    @pytest.mark.parametrize("extent_z,offset", [(5.0, 0.05), (5000.0, 5.0)])
    def test_z_offset_follows_surface_offset(self, extent_z, offset):
        imported = _real_f9()
        mesh = trimesh.creation.box(extents=[10.0, 10.0, extent_z])
        fig = build_plan_view_figure(mesh, _sections(), _status(), profiles_by_name={},
                                     instability_files=[imported])

        all_expected = []
        for poly, outline in zip(imported.polygons, _instability_outlines(fig)):
            expected = [v[2] + offset for v in poly.vertices]
            all_expected.extend(expected)
            assert np.allclose(np.asarray(outline.z, dtype=float)[:-1], expected)
        for mesh_trace in _instability_meshes(fig):
            z = np.asarray(mesh_trace.z, dtype=float)
            assert np.all(np.min(np.abs(z[:, None] - np.asarray(all_expected)[None, :]), axis=1) < 1e-9)

    def test_missing_mesh_uses_default_offset(self):
        imported = _real_f9()
        fig = build_plan_view_figure(None, _sections(), _status(), profiles_by_name={},
                                     instability_files=[imported])

        for poly, outline in zip(imported.polygons, _instability_outlines(fig)):
            assert np.allclose(np.asarray(outline.z, dtype=float)[:-1],
                               [v[2] + 0.05 for v in poly.vertices])

    def test_instabilities_leave_status_and_profile_traces_untouched(self):
        profiles = {"S01": _topo_profile(), "S02": _topo_profile(
            distances=np.array([-2.0, 0.0, 2.0]), elevations=np.array([1.0, 2.0, 1.5]))}
        status = _status()
        before = copy.deepcopy(status)
        without = build_plan_view_figure(_synthetic_topo(), _sections(), status, profiles)
        with_files = build_plan_view_figure(_synthetic_topo(), _sections(), status, profiles,
                                            instability_files=[_real_f9()])

        assert status == before
        profile_key = [(list(t.x), list(t.y), list(t.z), t.line.color, t.hovertemplate)
                       for t in _profile_traces(without)]
        assert profile_key and profile_key == [
            (list(t.x), list(t.y), list(t.z), t.line.color, t.hovertemplate)
            for t in _profile_traces(with_files)]
