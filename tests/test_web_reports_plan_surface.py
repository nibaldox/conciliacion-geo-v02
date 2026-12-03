"""F3.8: los escritores web (Word, PDF e imágenes) usan la grilla de planta local.

Con ``plan_inputs["plan_surface"]`` (``PlanSurface`` que entrega el exporte de una
sesión con topografía local) el informe usa esa superficie y no vuelve a derivarla
de una malla. Sin ella, el camino de malla sigue igual que antes.
"""

from dataclasses import replace

import numpy as np
import pytest

from core import web_images_report, web_pdf_report, web_word_report
from core.report_surface import plan_grid_spec, plan_surface_from_grid, sections_bounds
from tests.test_web_pdf_report import _sample_data

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
WRITERS = ("word", "pdf", "images")


def _module(writer):
    return {"word": web_word_report, "pdf": web_pdf_report, "images": web_images_report}[writer]


def _build(writer, data):
    builders = {
        "word": web_word_report.build_word_report,
        "pdf": web_pdf_report.build_pdf_report,
        "images": web_images_report.build_images_zip,
    }
    return builders[writer](data)


def _stored_surface(sections):
    """Grid built the way the export builds it: spec from the sections, then the z values."""
    spec = plan_grid_spec(sections_bounds(sections))
    assert spec is not None
    xs = spec.x0 + np.arange(spec.nx) * spec.cell_m
    ys = spec.y0 + np.arange(spec.ny) * spec.cell_m
    grid_x, grid_y = np.meshgrid(xs, ys)
    z = 100.0 + 0.05 * (grid_x - spec.x0) + 0.02 * (grid_y - spec.y0)
    return plan_surface_from_grid(spec.x0, spec.y0, spec.cell_m, spec.nx, spec.ny, z)


def _with_plan_inputs(data, **entries):
    return replace(data, plan_inputs={**data.plan_inputs, **entries})


class _Spy:
    """Records what the writer hands to the mesh, relief and plan-figure helpers.

    Every spy delegates to the real function, so the report is still rendered.
    """

    def __init__(self, module, monkeypatch):
        self.mesh_calls = []
        self.relief_inputs = []
        self.figure_surfaces = []
        real_mesh = module.plan_surface_from_mesh
        real_relief = module.shaded_relief
        real_plan = module.dashboard_plan_png

        def mesh_spy(mesh, *, bounds=None, **kwargs):
            self.mesh_calls.append((mesh, bounds))
            return real_mesh(mesh, bounds=bounds, **kwargs)

        def relief_spy(surface):
            self.relief_inputs.append(surface)
            return real_relief(surface)

        def plan_spy(sections, statuses, **kwargs):
            self.figure_surfaces.append(kwargs.get("surface"))
            return real_plan(sections, statuses, **kwargs)

        monkeypatch.setattr(module, "plan_surface_from_mesh", mesh_spy)
        monkeypatch.setattr(module, "shaded_relief", relief_spy)
        monkeypatch.setattr(module, "dashboard_plan_png", plan_spy)


def _assert_report_bytes(writer, output):
    if writer == "images":
        import zipfile

        with zipfile.ZipFile(output) as archive:
            names = archive.namelist()
            assert web_images_report.PLAN_NAME in names
            assert archive.read(web_images_report.PLAN_NAME).startswith(PNG_SIGNATURE)
        return
    magic = b"PK" if writer == "word" else b"%PDF"
    assert output.getvalue().startswith(magic)


@pytest.mark.parametrize("writer", WRITERS)
def test_stored_plan_surface_is_used_without_deriving_from_a_mesh(writer, monkeypatch):
    data = _sample_data()
    stored = _stored_surface(data.plan_inputs["sections"])
    data = _with_plan_inputs(data, mesh_topo=None, plan_surface=stored)
    spy = _Spy(_module(writer), monkeypatch)

    output = _build(writer, data)

    assert spy.mesh_calls == []
    assert spy.relief_inputs and all(surface is stored for surface in spy.relief_inputs)
    assert spy.figure_surfaces and all(surface is stored for surface in spy.figure_surfaces)
    _assert_report_bytes(writer, output)


@pytest.mark.parametrize("writer", WRITERS)
def test_stored_plan_surface_wins_over_a_mesh_still_in_inputs(writer, monkeypatch):
    data = _sample_data()
    stored = _stored_surface(data.plan_inputs["sections"])
    data = _with_plan_inputs(data, mesh_topo=object(), plan_surface=stored)
    spy = _Spy(_module(writer), monkeypatch)

    _build(writer, data)

    assert spy.mesh_calls == []
    assert spy.figure_surfaces and all(surface is stored for surface in spy.figure_surfaces)


@pytest.mark.parametrize("writer", WRITERS)
def test_without_stored_surface_the_mesh_path_is_unchanged(writer, monkeypatch):
    data = _sample_data()
    mesh = object()
    data = _with_plan_inputs(data, mesh_topo=mesh)
    assert "plan_surface" not in data.plan_inputs
    spy = _Spy(_module(writer), monkeypatch)

    _build(writer, data)

    assert len(spy.mesh_calls) == 1
    called_mesh, called_bounds = spy.mesh_calls[0]
    assert called_mesh is mesh
    assert called_bounds == sections_bounds(data.plan_inputs["sections"])
    # plan_surface_from_mesh cannot read a bare object: it returns None, so no relief and no surface.
    assert spy.relief_inputs == []
    assert spy.figure_surfaces and all(surface is None for surface in spy.figure_surfaces)


@pytest.mark.parametrize("writer", WRITERS)
def test_no_plan_surface_and_no_mesh_draws_the_plan_without_relief(writer, monkeypatch):
    data = _with_plan_inputs(_sample_data(), mesh_topo=None)
    spy = _Spy(_module(writer), monkeypatch)

    _build(writer, data)

    assert spy.mesh_calls == []
    assert spy.relief_inputs == []
    assert all(surface is None for surface in spy.figure_surfaces)
