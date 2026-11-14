"""Parsing of instability DXF file names (INES_F<phase>_B<bench>_M<pattern>.dxf)."""

from __future__ import annotations

import os
import re

IMPORTER_VERSION = "instability-dxf.v1"

_SEPARATORS = re.compile(r"[_\-\s]+")
_PHASE = re.compile(r"F[0-9]+", re.IGNORECASE)
_BENCH = re.compile(r"B[0-9]{3,5}", re.IGNORECASE)
_PATTERN = re.compile(r"M[0-9]+", re.IGNORECASE)


def parse_instability_filename(name: str) -> dict:
    empty = {"phase": None, "bench_level": None, "pattern_ids": ()}
    if not isinstance(name, str) or not name:
        return empty
    base = re.split(r"[\\/]", name)[-1]
    stem = os.path.splitext(base)[0]
    phase = None
    bench_level = None
    pattern_ids: list[str] = []
    for token in _SEPARATORS.split(stem):
        if not token:
            continue
        if phase is None and _PHASE.fullmatch(token):
            phase = token.upper()
        elif bench_level is None and _BENCH.fullmatch(token):
            bench_level = float(token[1:])
        elif _PATTERN.fullmatch(token):
            pattern_ids.append(token.upper())
    return {
        "phase": phase,
        "bench_level": bench_level,
        "pattern_ids": tuple(pattern_ids),
    }
