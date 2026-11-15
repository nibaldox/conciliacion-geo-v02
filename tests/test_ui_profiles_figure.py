"""Tests for ui.tabs.profiles.figure (pure Plotly figure builder)."""
import numpy as np
import plotly.graph_objects as go
import pytest

from core.instability_crossing import SectionCrossing
from ui.tabs.profiles.figure import build_profile_figure


class _FakeSection:
    def __init__(self, name="S01", sector="Test"):
        self.name = name
        self.sector = sector


class _FakeProfile:
    def __init__(self, distances, elevations):
        self.distances = np.asarray(distances, dtype=float)
        self.elevations = np.asarray(elevations, dtype=float)


def _default_config():
    return {"grid_height": 10, "grid_ref": 0, "tolerances": {"bench_height": {"pos": 1.5}}}


class TestBuildProfileFigure:
    def test_returns_figure(self):
        section = _FakeSection()
        pd_prof = _FakeProfile([0.0, 10.0], [100.0, 85.0])
        pt_prof = _FakeProfile([0.0, 10.0], [99.0, 84.0])

        fig = build_profile_figure(0, section, pd_prof, pt_prof, config=_default_config())

        assert isinstance(fig, go.Figure)

    def test_includes_design_and_topo_traces(self):
        section = _FakeSection()
        pd_prof = _FakeProfile([0.0, 10.0], [100.0, 85.0])
        pt_prof = _FakeProfile([0.0, 10.0], [99.0, 84.0])

        fig = build_profile_figure(0, section, pd_prof, pt_prof, config=_default_config())

        names = [t.name for t in fig.data]
        assert "Diseño" in names
        assert "Topografía Real" in names

    def test_sets_title_and_axes(self):
        section = _FakeSection("S42", "SectorA")
        pd_prof = _FakeProfile([0.0, 10.0], [100.0, 85.0])
        pt_prof = _FakeProfile([0.0, 10.0], [99.0, 84.0])

        fig = build_profile_figure(0, section, pd_prof, pt_prof, config=_default_config())

        assert "S42" in fig.layout.title.text
        assert "SectorA" in fig.layout.title.text
        assert fig.layout.xaxis.title.text == "Distancia (m)"
        assert fig.layout.yaxis.title.text == "Elevación (m)"

    def test_sector_areas_appends_traces(self):
        section = _FakeSection()
        pd_prof = _FakeProfile([0.0, 10.0], [100.0, 85.0])
        pt_prof = _FakeProfile([0.0, 10.0], [101.0, 86.0])

        fig = build_profile_figure(
            0, section, pd_prof, pt_prof,
            config=_default_config(),
            show_sector_areas=True,
        )

        assert any("Sector" in (t.name or "") for t in fig.data)


def _crossing(section, d_start, d_end, instability_id="F12-1"):
    return SectionCrossing(section, instability_id, d_start, d_end, d_end - d_start, 100.0, 110.0)


def _band_traces(fig):
    return [trace for trace in fig.data if trace.legendgroup == "instabilities"]


class TestInstabilityBand:
    @staticmethod
    def _build(section_name="S01", **kwargs):
        return build_profile_figure(
            0, _FakeSection(section_name), _FakeProfile([0.0, 10.0], [100.0, 85.0]),
            _FakeProfile([0.0, 10.0], [99.0, 84.0]), config=_default_config(), **kwargs)

    def test_flag_off_is_identical_to_legacy_call_even_with_crossings(self):
        legacy = self._build()

        off = self._build(show_instabilities=False, instability_crossings=[_crossing("S01", 1.0, 4.0)])

        assert off.to_json() == legacy.to_json()
        assert _band_traces(off) == []

    @pytest.mark.parametrize("crossings", [None, ()])
    def test_flag_on_without_crossings_is_identical_to_legacy_call(self, crossings):
        legacy = self._build()

        on = self._build(show_instabilities=True, instability_crossings=crossings)

        assert on.to_json() == legacy.to_json()

    def test_flag_on_draws_band_only_for_current_section(self):
        crossings = [_crossing("S01", 1.0, 4.0), _crossing("S02", 20.0, 30.0)]

        fig = self._build("S01", show_instabilities=True, instability_crossings=crossings)

        bands = _band_traces(fig)
        assert len(bands) == 1
        assert list(bands[0].x) == [1.0, 4.0, 4.0, 1.0, 1.0]
        drawn = [value for trace in fig.data for value in (trace.x if trace.x is not None else ())]
        assert 30.0 not in drawn

    def test_flag_on_draws_one_band_per_crossing_of_current_section(self):
        crossings = [_crossing("S01", 1.0, 4.0), _crossing("S01", 6.0, 8.0, "F12-2")]

        fig = self._build("S01", show_instabilities=True, instability_crossings=crossings)

        bands = _band_traces(fig)
        assert [list(band.x)[:2] for band in bands] == [[1.0, 4.0], [6.0, 8.0]]
        assert [band.showlegend for band in bands] == [True, False]

    def test_flag_on_keeps_design_and_topography_traces(self):
        fig = self._build("S01", show_instabilities=True, instability_crossings=[_crossing("S01", 1.0, 4.0)])

        names = [trace.name for trace in fig.data]
        assert "Diseño" in names
        assert "Topografía Real" in names
