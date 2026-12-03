"""F3.9 — public plan-grid spec (C8), grid -> PlanSurface and legacy adapter."""
import numpy as np
import pytest
import trimesh

from core.report_surface import (
    PlanGridSpec,
    PlanSurface,
    PlanSurfacePoints,
    plan_grid_spec,
    plan_surface_from_grid,
    plan_surface_from_mesh,
    sections_bounds,
)

X0, Y0 = 93_000.0, 20_400.0


def _plane_z(x, y):
    return 0.25 * (x - X0) - 0.4 * (y - Y0) + 3100.0


def _mesh(size_x=400.0, size_y=300.0):
    """Two triangles per cell of a coarse lattice: not a convex square only."""
    xs = np.linspace(X0, X0 + size_x, 5)
    ys = np.linspace(Y0, Y0 + size_y, 4)
    grid_x, grid_y = np.meshgrid(xs, ys)
    xy = np.column_stack([grid_x.ravel(), grid_y.ravel()])
    vertices = np.column_stack([xy, _plane_z(xy[:, 0], xy[:, 1]) + 0.3 * np.sin(xy[:, 0] / 17.0)])
    faces = []
    for j in range(len(ys) - 1):
        for i in range(len(xs) - 1):
            a = j * len(xs) + i
            faces.append([a, a + 1, a + len(xs) + 1])
            faces.append([a, a + len(xs) + 1, a + len(xs)])
    return trimesh.Trimesh(vertices=vertices, faces=np.array(faces), process=False)


def _sections():
    return [
        {"name": "S-1", "origin": [X0 + 100.0, Y0 + 80.0], "azimuth": 30.0, "length": 120.0},
        {"name": "S-2", "origin": [X0 + 260.0, Y0 + 190.0], "azimuth": 120.0, "length": 90.0},
    ]


class TestPlanGridSpec:
    def test_matches_mesh_grid(self):
        mesh = _mesh()
        bounds = sections_bounds(_sections())
        spec = plan_grid_spec(bounds)
        surface = plan_surface_from_mesh(mesh, bounds=bounds)
        assert isinstance(spec, PlanGridSpec)
        assert spec.x0 == surface.x[0]
        assert spec.y0 == surface.y[0]
        assert spec.cell_m == surface.cell_m
        assert (spec.ny, spec.nx) == surface.z.shape
        assert spec.bounds == tuple(bounds)
        assert spec.max_nodes == 250_000

    def test_matches_mesh_grid_with_small_budget(self):
        mesh = _mesh()
        bounds = sections_bounds(_sections())
        spec = plan_grid_spec(bounds, max_nodes=500)
        surface = plan_surface_from_mesh(mesh, bounds=bounds, max_nodes=500)
        assert spec.cell_m == surface.cell_m
        assert (spec.ny, spec.nx) == surface.z.shape
        assert spec.nx * spec.ny <= 500
        assert spec.max_nodes == 500

    def test_none_without_bounds(self):
        assert plan_grid_spec(None) is None
        assert plan_grid_spec(sections_bounds([])) is None

    @pytest.mark.parametrize("bounds", [
        (0.0, 0.0, float("nan"), 1.0), (0.0, 0.0, float("inf"), 1.0), (5.0, 0.0, 1.0, 1.0),
        (0.0, 5.0, 1.0, 1.0),
    ])
    def test_none_for_invalid_bounds(self, bounds):
        assert plan_grid_spec(bounds) is None

    def test_does_not_import_api(self):
        import subprocess
        import sys
        code = "import sys; import core.report_surface; sys.exit(any(m == 'api' or m.startswith('api.') for m in sys.modules))"
        assert subprocess.run([sys.executable, "-c", code]).returncode == 0


class TestPlanSurfaceFromGrid:
    def test_reproduces_mesh_surface_exactly(self):
        bounds = sections_bounds(_sections())
        expected = plan_surface_from_mesh(_mesh(), bounds=bounds)
        spec = plan_grid_spec(bounds)
        assert np.isnan(expected.z).any() and np.isfinite(expected.z).any()
        # the browser sends f32 flat rows: feed float64 to keep the check exact
        surface = plan_surface_from_grid(spec.x0, spec.y0, spec.cell_m, spec.nx, spec.ny, expected.z.ravel())
        assert isinstance(surface, PlanSurface)
        np.testing.assert_array_equal(surface.x, expected.x)
        np.testing.assert_array_equal(surface.y, expected.y)
        np.testing.assert_array_equal(surface.z, expected.z)
        assert surface.cell_m == expected.cell_m

    def test_accepts_f32_and_2d_input(self):
        z = np.array([[1.0, np.nan, 3.0], [4.0, 5.0, np.nan]], dtype="<f4")
        surface = plan_surface_from_grid(10.0, 20.0, 0.5, 3, 2, z)
        assert surface.z.shape == (2, 3)
        assert surface.z.dtype == np.float64
        np.testing.assert_array_equal(surface.x, [10.0, 10.5, 11.0])
        np.testing.assert_array_equal(surface.y, [20.0, 20.5])
        np.testing.assert_array_equal(np.isnan(surface.z), np.isnan(z))
        assert surface.z[1, 1] == 5.0

    def test_does_not_alias_input(self):
        z = np.ones(6)
        surface = plan_surface_from_grid(0.0, 0.0, 1.0, 3, 2, z)
        z[:] = 7.0
        assert np.all(surface.z == 1.0)

    @pytest.mark.parametrize("fill", [np.nan])
    def test_none_when_all_nan(self, fill):
        assert plan_surface_from_grid(0.0, 0.0, 1.0, 3, 2, np.full(6, fill)) is None

    def test_none_when_all_non_finite(self):
        assert plan_surface_from_grid(0.0, 0.0, 1.0, 2, 1, [np.nan, np.nan]) is None

    def test_size_mismatch_raises(self):
        with pytest.raises(ValueError):
            plan_surface_from_grid(0.0, 0.0, 1.0, 3, 2, np.zeros(5))

    @pytest.mark.parametrize("args", [(0.0, 0.0, 0.0, 2, 2), (0.0, 0.0, 1.0, 0, 2), (0.0, 0.0, 1.0, 2, 0)])
    def test_invalid_geometry_raises(self, args):
        with pytest.raises(ValueError):
            plan_surface_from_grid(*args, np.zeros(4))

    @pytest.mark.parametrize("value", [float("nan"), float("inf"), float("-inf")])
    def test_x0_must_be_finite(self, value):
        with pytest.raises(ValueError):
            plan_surface_from_grid(value, 0.0, 1.0, 3, 2, np.zeros(6))

    @pytest.mark.parametrize("value", [float("nan"), float("inf"), float("-inf")])
    def test_y0_must_be_finite(self, value):
        with pytest.raises(ValueError):
            plan_surface_from_grid(0.0, value, 1.0, 3, 2, np.zeros(6))

    @pytest.mark.parametrize("bad", [float("inf"), float("-inf")])
    def test_infinite_z_raises_flat(self, bad):
        z = np.array([1.0, bad, 3.0, 4.0, 5.0, 6.0])
        with pytest.raises(ValueError):
            plan_surface_from_grid(0.0, 0.0, 1.0, 3, 2, z)

    @pytest.mark.parametrize("bad", [float("inf"), float("-inf")])
    def test_infinite_z_raises_2d(self, bad):
        z = np.array([[1.0, 2.0, 3.0], [4.0, bad, 6.0]])
        with pytest.raises(ValueError):
            plan_surface_from_grid(0.0, 0.0, 1.0, 3, 2, z)

    def test_infinite_z_raises_f32(self):
        z = np.array([1.0, np.inf, 3.0, 4.0, 5.0, 6.0], dtype="<f4")
        with pytest.raises(ValueError):
            plan_surface_from_grid(0.0, 0.0, 1.0, 3, 2, z)

    def test_transposed_2d_shape_raises(self):
        # (nx, ny) = (3, 2) has the same size as (ny, nx) = (2, 3); it must not be silently reordered
        z = np.arange(6, dtype=float).reshape(3, 2)
        with pytest.raises(ValueError):
            plan_surface_from_grid(0.0, 0.0, 1.0, 3, 2, z)

    @pytest.mark.parametrize("shape", [(6, 1), (1, 6), (2, 3, 1), (1, 2, 3)])
    def test_wrong_shape_raises(self, shape):
        z = np.arange(6, dtype=float).reshape(shape)
        with pytest.raises(ValueError):
            plan_surface_from_grid(0.0, 0.0, 1.0, 3, 2, z)

    def test_scalar_z_raises(self):
        with pytest.raises(ValueError):
            plan_surface_from_grid(0.0, 0.0, 1.0, 1, 1, np.float64(2.0))

    def test_flat_z_is_row_major_by_y(self):
        surface = plan_surface_from_grid(0.0, 0.0, 1.0, 3, 2, np.arange(6.0))
        assert surface.z[1, 0] == 3.0
        assert surface.z[0, 2] == 2.0


class TestPlanSurfacePoints:
    def test_vertices_are_finite_nodes(self):
        z = np.array([[1.0, np.nan, 3.0], [4.0, 5.0, np.nan]])
        surface = plan_surface_from_grid(10.0, 20.0, 2.0, 3, 2, z)
        points = PlanSurfacePoints(surface)
        assert points.vertices.shape == (4, 3)
        assert np.isfinite(points.vertices).all()
        assert {tuple(v) for v in points.vertices.tolist()} == {
            (10.0, 20.0, 1.0), (14.0, 20.0, 3.0), (10.0, 22.0, 4.0), (12.0, 22.0, 5.0),
        }

    def test_faces_absent(self):
        surface = plan_surface_from_grid(0.0, 0.0, 1.0, 1, 1, [2.0])
        assert not hasattr(PlanSurfacePoints(surface), "faces")

    def test_create_plan_view_image_accepts_adapter(self):
        from core.report_generator import create_plan_view_image
        from core.section_cutter import SectionLine

        bounds = sections_bounds(_sections())
        spec = plan_grid_spec(bounds)
        expected = plan_surface_from_mesh(_mesh(), bounds=bounds)
        surface = plan_surface_from_grid(spec.x0, spec.y0, spec.cell_m, spec.nx, spec.ny, expected.z)
        sections = [
            SectionLine(name=s["name"], origin=np.array(s["origin"]), azimuth=s["azimuth"], length=s["length"])
            for s in _sections()
        ]
        comparisons = [
            {"section": s.name, "type": "MATCH", "bench_score": 90.0, "section_score": 90.0}
            for s in sections
        ]
        image = create_plan_view_image(comparisons, sections, mesh_topo=PlanSurfacePoints(surface))
        assert image is not None
        data = image.getvalue()
        assert data.startswith(b"\x89PNG") and len(data) > 1000
