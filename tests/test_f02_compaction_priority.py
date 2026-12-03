"""F02: la compactación del historial conserva conteos y porcentajes.

Cuando una observación JSON de ``query_results`` o ``get_results_summary``
supera el presupuesto, ``_compact_tool_content`` debe conservar los conteos
de bancos y ``pct_by_parameter`` (bloque prioritario, antes de cualquier
otra clave), quitar ``counts_meaning`` y los objetos grandes de
``weighted_score``, y nunca cortar dentro del bloque prioritario.
"""

from __future__ import annotations

import json
from typing import Any

from api.ai_agent_conversations import (
    _COMPACT_MAX_CHARS,
    _COMPACT_SUFFIX,
    _compact_tool_content,
    _dumps_compact,
)
from api.ai_agent_handlers import _COUNTS_MEANING_QUERY, _COUNTS_MEANING_RESULTS

PRIORITY_KEYS = (
    "n_compared_benches",
    "n_truncated_berm_design",
    "n_sections",
    "pct_by_parameter",
)

DEFINITION = (
    "mean of per-section mean bench score; bench score = berm 60 + angle 10 "
    "+ height 30 when CUMPLE. Se promedia cada sección y luego se promedian "
    "las secciones; los bancos sin puntaje no entran en el cálculo."
)


def _serialized(payload: Any) -> str:
    return json.dumps(payload, ensure_ascii=False)


def _query_results_fixture() -> dict[str, Any]:
    """Forma real de ``query_results`` (orden del payload)."""
    return {
        "weighted_score": {
            "global_score": 48.54,
            "n_profiles": 89,
            "n_benches": 156,
            "weights": {"berm": 60, "angle": 10, "height": 30},
            "definition": DEFINITION,
            "by_section": [
                {
                    "section": f"S-{index:02d}",
                    "score": round(30.0 + index * 1.7, 2),
                    "n_benches": 1 + index % 3,
                }
                for index in range(1, 26)
            ],
        },
        "n_total_rows": 226,
        "n_matched_rows": 226,
        "n_compared_benches": 156,
        "n_truncated_berm_design": 65,
        "n_sections": 89,
        "counts_meaning": _COUNTS_MEANING_QUERY,
        "pct_by_parameter": {
            "height": {
                "n_evaluable": 156,
                "pct": {"CUMPLE": 71.2, "FUERA DE TOLERANCIA": 18.6, "NO CUMPLE": 10.3},
            },
            "angle": {
                "n_evaluable": 156,
                "pct": {"CUMPLE": 64.1, "FUERA DE TOLERANCIA": 21.2, "NO CUMPLE": 14.7},
            },
            "berm": {
                "n_evaluable": 156,
                "pct": {"CUMPLE": 58.3, "FUERA DE TOLERANCIA": 25.0, "NO CUMPLE": 16.7},
            },
        },
        "status_by_parameter": {
            "height": {"CUMPLE": 111, "FUERA DE TOLERANCIA": 29, "NO CUMPLE": 16},
            "angle": {"CUMPLE": 100, "FUERA DE TOLERANCIA": 33, "NO CUMPLE": 23},
            "berm": {"CUMPLE": 91, "FUERA DE TOLERANCIA": 39, "NO CUMPLE": 26},
        },
        "filters": {
            "sector": [],
            "section": [],
            "level": [],
            "bench": [],
            "parameter": None,
            "status": None,
        },
        "sections": [
            {"name": f"S-{index:02d}", "n_rows": 2, "worst_status": "CUMPLE"}
            for index in range(1, 31)
        ],
    }


def _results_summary_fixture() -> dict[str, Any]:
    """Forma real de ``get_results_summary`` (orden del payload)."""
    return {
        "n_results": 226,
        "n_compared_benches": 156,
        "counts_meaning": _COUNTS_MEANING_RESULTS,
        "by_section_status": {"CUMPLE": 60, "NO CUMPLE": 20, "FUERA DE TOLERANCIA": 9},
        "by_type": {"MATCH": 156, "MISSING": 40, "EXTRA": 30},
        "by_sector": {"NORTE": 120, "SUR": 106},
        "status_by_parameter": {
            "height": {
                "CUMPLE": 111,
                "FUERA DE TOLERANCIA": 29,
                "NO CUMPLE": 16,
                "NO CONSTRUIDO": 40,
                "-": 30,
            },
            "angle": {
                "CUMPLE": 100,
                "FUERA DE TOLERANCIA": 33,
                "NO CUMPLE": 23,
                "NO CONSTRUIDO": 40,
                "-": 30,
            },
            "berm": {
                "CUMPLE": 91,
                "FUERA DE TOLERANCIA": 39,
                "NO CUMPLE": 26,
                "NO CONSTRUIDO": 40,
                "-": 30,
            },
        },
        "n_sections": 89,
        "sections_shown": 30,
        "sections_truncated": True,
        "sections_order": "score_asc",
        "sections": [
            {
                "name": f"S-{index:02d}",
                "n_rows": 2 + index % 4,
                "worst_status": "NO CUMPLE" if index % 3 == 0 else "CUMPLE",
                "section_score": round(40.0 + index * 1.3, 1),
            }
            for index in range(1, 31)
        ],
        "section_score": {"mean": 61.2, "min": 40.0, "max": 79.9},
    }


def _priority_block(fixture: dict[str, Any]) -> dict[str, Any]:
    return {key: fixture[key] for key in PRIORITY_KEYS}


def test_query_results_keeps_bench_counts_and_percentages() -> None:
    fixture = _query_results_fixture()
    result = _compact_tool_content(_serialized(fixture))

    assert '"n_compared_benches":156' in result
    assert '"n_truncated_berm_design":65' in result
    assert '"n_sections":89' in result
    assert '"pct_by_parameter":' + _dumps_compact(fixture["pct_by_parameter"]) in result


def test_query_results_drops_counts_meaning_and_heavy_score_fields() -> None:
    result = _compact_tool_content(_serialized(_query_results_fixture()))

    for dropped in ("counts_meaning", "by_section", "definition", "weights"):
        assert dropped not in result


def test_results_summary_keeps_bench_count_and_section_count_over_budget() -> None:
    fixture = _results_summary_fixture()
    raw = _serialized(fixture)
    assert len(raw) > _COMPACT_MAX_CHARS

    result = _compact_tool_content(raw)

    assert '"n_compared_benches":156' in result
    assert '"n_sections":89' in result


def test_priority_keys_come_first_then_the_rest_in_payload_order() -> None:
    payload = {
        "ok": True,
        "weighted_score": {"global_score": 60.0},
        "sections": [{"name": "S-01"}],
        "n_sections": 4,
        "pct_by_parameter": {"height": {"n_evaluable": 4, "pct": {"CUMPLE": 75.0}}},
        "n_compared_benches": 12,
        "warnings": ["sin datos"],
    }
    result = _compact_tool_content(_serialized(payload))

    assert list(json.loads(result)) == [
        "ok",
        "n_compared_benches",
        "n_sections",
        "pct_by_parameter",
        "weighted_score",
        "warnings",
    ]


def test_cut_never_falls_inside_the_priority_block() -> None:
    fixture = _query_results_fixture()
    fixture["pct_by_parameter"] = {
        "height": {
            "n_evaluable": 156,
            "pct": {f"ESTADO LARGO NUMERO {index:02d}": 1.0 for index in range(30)},
        }
    }
    raw = _serialized(fixture)
    result = _compact_tool_content(raw)

    assert len(_dumps_compact(_priority_block(fixture))) > _COMPACT_MAX_CHARS
    assert '"pct_by_parameter":' + _dumps_compact(fixture["pct_by_parameter"]) in result
    assert '"n_sections":89' in result


def test_result_length_respects_priority_block_bound() -> None:
    fixture = _query_results_fixture()
    result = _compact_tool_content(_serialized(fixture))
    bound = max(_COMPACT_MAX_CHARS, len(_dumps_compact(_priority_block(fixture))))

    assert len(result) <= bound + len(_COMPACT_SUFFIX)


def test_compaction_is_idempotent_for_query_and_summary() -> None:
    for fixture in (_query_results_fixture(), _results_summary_fixture()):
        once = _compact_tool_content(_serialized(fixture))
        assert _compact_tool_content(once) == once


def test_small_object_with_only_kept_keys_is_returned_unchanged() -> None:
    small = json.dumps(
        {
            "ok": True,
            "n_compared_benches": 156,
            "n_sections": 89,
            "pct_by_parameter": {"height": {"n_evaluable": 0, "pct": {}}},
            "warnings": ["no_results"],
        },
        ensure_ascii=False,
    )
    assert len(small) <= _COMPACT_MAX_CHARS

    assert _compact_tool_content(small) == small


def test_non_json_content_keeps_the_flat_cut() -> None:
    short_text = "texto corto"
    long_text = "a" * 5000

    assert _compact_tool_content(short_text) == short_text
    assert _compact_tool_content(long_text) == "a" * _COMPACT_MAX_CHARS + _COMPACT_SUFFIX
