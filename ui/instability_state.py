"""Streamlit state and cache for bench-level slope instability crossings."""
from __future__ import annotations

import hashlib
import json
import math
import numbers
from typing import TYPE_CHECKING, Any, Iterable

import numpy as np
import streamlit as st

from ui.state import clear_instability_crossing
from ui.state_keys import StateKey as K

if TYPE_CHECKING:
    from core.instability_crossing import InstabilityCrossingResult
    from core.instability_import import InstabilityFile

_PROCESSED_SECTIONS = "processed_sections"
_PROFILE_FIGS = "_profile_figs"
_FIG_3D = "_3d_fig"
_FIG_CONTOUR = "_contour_fig"
_FILE_FIELDS = ("source_file", "sha256", "declared_units", "phase", "declared_bench_level",
                "bench_level_source", "pattern_ids", "skipped", "warnings")
_POLYGON_FIELDS = ("instability_id", "source_file", "layer", "index", "vertices", "z_min", "z_max",
                   "plan_area_m2", "declared_bench_level")
_ROW_FIELDS = ("section", "bench_num", "type", "level")
_GEOMETRY_FIELDS = ("crest_distance", "toe_distance", "crest_elevation", "toe_elevation")
_SECTION_FIELDS = ("azimuth", "length", "length_up", "length_down")


def get_instability_files() -> list:
    files = st.session_state.get(K.INSTABILITY_FILES)
    return [] if files is None else list(files)


def set_instability_files(files: Iterable[InstabilityFile] | None) -> None:
    st.session_state[K.INSTABILITY_FILES] = [] if files is None else list(files)
    clear_instability_crossing()
    st.session_state[_PROFILE_FIGS] = {}
    st.session_state[_FIG_3D] = None
    st.session_state[_FIG_CONTOUR] = None


def instability_token() -> str:
    files = get_instability_files()
    return _digest(_files_payload(files)) if files else ""


def get_instability_crossing() -> InstabilityCrossingResult | None:
    from core.instability_crossing import build_instability_crossing

    files = get_instability_files()
    comparisons = st.session_state.get(K.COMPARISON_RESULTS)
    if not files or not comparisons:
        clear_instability_crossing()
        return None
    sections = _crossing_sections()
    token = _crossing_token(sections, comparisons, files)
    cached = st.session_state.get(K.INSTABILITY_CROSSING)
    if cached is not None and st.session_state.get(K.INSTABILITY_CROSSING_TOKEN) == token:
        return cached
    result = build_instability_crossing(sections, comparisons, files)
    st.session_state[K.INSTABILITY_CROSSING_TOKEN] = token
    st.session_state[K.INSTABILITY_CROSSING] = result
    return result


def _crossing_sections() -> list:
    processed = st.session_state.get(_PROCESSED_SECTIONS)
    if processed is not None:
        return list(processed)
    return list(st.session_state.get(K.SECTIONS) or [])


def _crossing_token(sections: list, comparisons: list, files: list) -> str:
    from core.config import INSTABILITY

    snapshot = {
        "files": _files_payload(files),
        "sections": [_section_payload(section) for section in sections],
        "rows": [_row_payload(row) for row in comparisons],
        "tolerances": [INSTABILITY.elevation_tolerance_m, INSTABILITY.bench_level_tolerance_m],
    }
    return _digest(snapshot)


def _files_payload(files: list) -> list:
    return [_file_payload(file) for file in files]


def _file_payload(file: Any) -> dict:
    payload = {field: getattr(file, field, None) for field in _FILE_FIELDS}
    payload["polygons"] = [{field: getattr(polygon, field, None) for field in _POLYGON_FIELDS}
                           for polygon in getattr(file, "polygons", None) or ()]
    return payload


def _origin_xy(origin: Any) -> tuple[Any, Any]:
    try:
        return origin[0], origin[1]
    except (TypeError, IndexError, KeyError):
        return None, None


def _section_payload(section: Any) -> list:
    x, y = _origin_xy(getattr(section, "origin", None))
    return [getattr(section, "name", None), x, y, *(getattr(section, field, None) for field in _SECTION_FIELDS)]


def _row_payload(row: Any) -> list:
    row = row if isinstance(row, dict) else {}
    bench = row.get("bench_real")
    if bench is None:
        bench = row.get("bench_design")
    return [row.get(field) for field in _ROW_FIELDS] + [getattr(bench, field, None) for field in _GEOMETRY_FIELDS]


def _canonical(value: Any) -> Any:
    if value is None or isinstance(value, str):
        return value
    if isinstance(value, (bool, np.bool_)):
        return bool(value)
    if isinstance(value, numbers.Integral):
        return int(value)
    if isinstance(value, numbers.Real):
        number = float(value)
        return number if math.isfinite(number) else {"__nonfinite__": repr(number)}
    if isinstance(value, dict):
        return {str(key): _canonical(item) for key, item in value.items()}
    if isinstance(value, np.ndarray):
        return _canonical(value.tolist())
    if isinstance(value, (list, tuple)):
        return [_canonical(item) for item in value]
    return str(value)


def _digest(payload: Any) -> str:
    encoded = json.dumps(_canonical(payload), sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


__all__ = [
    "get_instability_crossing",
    "get_instability_files",
    "instability_token",
    "set_instability_files",
]
