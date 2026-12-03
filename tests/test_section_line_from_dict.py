"""``section_line_from_dict`` / ``configured_section_lines`` (W2-04).

The helper must build exactly what ``process._section_from_dict`` builds, so the
wire, the section key and the plan-grid bounds of a stored section agree with
the cutter the pipeline uses.
"""
from __future__ import annotations

import logging
import math

import numpy as np
import pytest

from api.routers import process
from core.report_surface import sections_bounds
from core.section_cutter import (
    SectionLine,
    configured_section_lines,
    section_line_from_dict,
    section_wire,
)

DICTS = {
    "full": {
        "name": "S-1", "origin": [100.5, 200.25], "azimuth": 45.0, "length": 120.0,
        "length_up": 70.0, "length_down": 30.0, "sector": "A",
    },
    "no_length": {"name": "S-2", "origin": [1.0, 2.0], "azimuth": 10.0},
    "length_only": {"name": "S-3", "origin": [1.0, 2.0], "azimuth": 10.0, "length": 90},
    "up_down_only": {"name": "S-4", "origin": [3.0, 4.0], "azimuth": 0.0, "length_up": 40, "length_down": 60},
    "up_none": {"name": "S-5", "origin": [3.0, 4.0], "azimuth": 5.0, "length": 77.0,
                "length_up": None, "length_down": 20.0},
    "int_origin": {"name": "S-6", "origin": [1000, 2000], "azimuth": 90, "length": 150},
    "tuple_origin": {"name": "S-7", "origin": (10, 20), "azimuth": 1.5, "length": 10},
    "az_370": {"name": "S-8", "origin": [5.0, 6.0], "azimuth": 370.0, "length": 100.0},
    "az_negative_zero": {"name": "S-9", "origin": [5.0, 6.0], "azimuth": -0.0, "length": 100.0},
    "az_string": {"name": "S-10", "origin": [5.0, 6.0], "azimuth": "30", "length": "80"},
    "no_sector": {"name": "S-11", "origin": [5.0, 6.0], "azimuth": 15.0, "length": 100.0},
    "sector_none": {"name": "S-12", "origin": [5.0, 6.0], "azimuth": 15.0, "length": 100.0, "sector": None},
    "extra_keys": {"name": "S-13", "origin": [5.0, 6.0], "azimuth": 15.0, "length": 100.0, "file_name": "x.dxf"},
}


def _same(a: SectionLine, b: SectionLine) -> None:
    assert a.name == b.name
    assert isinstance(a.origin, np.ndarray)
    assert a.origin.dtype == b.origin.dtype
    assert a.origin.shape == b.origin.shape
    assert np.array_equal(a.origin, b.origin)
    assert type(a.azimuth) is type(b.azimuth)
    assert a.azimuth == b.azimuth
    assert math.copysign(1.0, a.azimuth) == math.copysign(1.0, b.azimuth)
    assert a.length == b.length
    assert a.sector == b.sector
    assert a.file_name == b.file_name
    assert a.length_up == b.length_up
    assert a.length_down == b.length_down


@pytest.mark.parametrize("label", sorted(DICTS))
def test_matches_process_section_from_dict(label: str) -> None:
    d = DICTS[label]
    _same(section_line_from_dict(d), process._section_from_dict(d))


@pytest.mark.parametrize("label", sorted(DICTS))
def test_wire_and_key_match_process(label: str) -> None:
    d = DICTS[label]
    assert section_wire(section_line_from_dict(d)) == section_wire(process._section_from_dict(d))


def test_azimuth_is_not_normalized_and_keeps_sign_of_zero() -> None:
    assert section_line_from_dict(DICTS["az_370"]).azimuth == 370.0
    assert math.copysign(1.0, section_line_from_dict(DICTS["az_negative_zero"]).azimuth) == -1.0


def test_origin_dtype_is_not_forced() -> None:
    assert section_line_from_dict(DICTS["int_origin"]).origin.dtype.kind == "i"
    assert section_line_from_dict(DICTS["full"]).origin.dtype.kind == "f"


def test_length_defaults_to_200_and_up_down_override_it() -> None:
    assert section_line_from_dict(DICTS["no_length"]).length == 200.0
    line = section_line_from_dict(DICTS["full"])
    assert line.length == 100.0  # SectionLine recomputes length_up + length_down


def test_missing_sector_is_empty_string() -> None:
    assert section_line_from_dict(DICTS["no_sector"]).sector == ""


@pytest.mark.parametrize(
    "bad",
    [{}, {"name": "x"}, {"name": "x", "origin": [1.0, 2.0]}, {"name": "x", "origin": [1.0, 2.0], "azimuth": "n"},
     {"name": "x", "origin": [1.0, 2.0], "azimuth": 1.0, "length": None}],
)
def test_malformed_raises_like_process(bad: dict) -> None:
    with pytest.raises((KeyError, TypeError, ValueError)) as ours:
        section_line_from_dict(bad)
    with pytest.raises(type(ours.value)):
        process._section_from_dict(bad)


def test_configured_section_lines_keeps_order_and_skips_malformed(caplog) -> None:
    good_a, good_b = DICTS["full"], DICTS["int_origin"]
    items = [good_a, {"name": "roto"}, "texto", None, 5, {"name": "o", "origin": [1.0, 2.0], "azimuth": "norte"}, good_b]
    with caplog.at_level(logging.WARNING):
        lines = configured_section_lines(items)
    assert [ln.name for ln in lines] == ["S-1", "S-6"]
    assert len([r for r in caplog.records if r.levelno == logging.WARNING]) == 5


def test_configured_section_lines_handles_empty_and_none() -> None:
    assert configured_section_lines([]) == []
    assert configured_section_lines(None) == []


def test_bounds_over_section_lines_use_up_plus_down_length() -> None:
    d = dict(DICTS["full"])  # length 120 but up + down = 100
    from_dict = sections_bounds([d])
    from_line = sections_bounds(configured_section_lines([d]))
    assert from_dict != from_line
    assert from_line is not None
    # Symmetric about the origin with half = (up + down) / 2 = 50 m, plus 30 m margin per side.
    assert from_line[2] - from_line[0] == pytest.approx(100.0 * math.sin(math.radians(45.0)) + 60.0)
