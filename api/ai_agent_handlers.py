"""Read-tool handlers for the AI agent (plan sections 4.1, 5.3 and 8-T1).

Each handler implements exactly one READ tool of
``core.ai_v2.agent.catalog`` over ``api.database`` and the router-internal
computation helpers of ``api.routers.process``. No self-HTTP, no writes:
every handler is strictly read-only against SQLite.

Conventions shared by all handlers:

- ``session_id`` is supplied by the caller (middleware context); it is
  never read from the model arguments.
- Return values are small JSON-safe dicts with stable keys: SQL counts,
  per-row status tallies and compact per-item summaries. Meshes, blobs,
  point arrays and full comparison rows never leave the database.
- Unbounded lists are capped (worst entries first) with explicit
  truncation flags so output size stays bounded on real sessions.
- Not-found lookups return ``{"found": False, ...}`` instead of raising,
  so the agent loop can surface a readable tool result.

The ``api.routers.process`` computation helpers are imported lazily
inside the handlers that use them: a module-level import would create a
collection cycle (``api.routers`` imports ``ai`` at package init, and
``ai.py`` imports this module back).
"""
from __future__ import annotations

import asyncio
import json
import logging
import math
import sqlite3
from collections import Counter
from datetime import date
from typing import Any, Awaitable, Callable, Dict, List, Optional, Tuple, TypeVar

import api.database as db
import numpy as np
from fastapi import HTTPException
from core.ai_v2.agent.catalog import TOOL_CATALOG
from core.ai_v2.agent.models import (
    AchievementFilterArgs,
    BlastCorrelationArgs,
    BlastDamageArgs,
    MeshIdArgs,
    NoArgs,
    ResultQueryArgs,
    SectionIdArgs,
    ToolRisk,
)
from core.compliance_status import (
    STATUS_CUMPLE,
    STATUS_FUERA,
    STATUS_NO_CUMPLE,
    STATUS_RAMPA_OK,
)
from core.config import TOLERANCES
from core.report_data import compute_dashboard_weighted_score
from core.report_levels import BENCH_TYPES, assign_nominal_levels

Handler = Callable[[str, Any], Awaitable[Dict[str, Any]]]

_logger = logging.getLogger(__name__)

_MAX_SECTION_ENTRIES = 30
_MAX_LIST_ENTRIES = 50
_MAX_PAYLOAD_BYTES = 4096
_NO_SCOREABLE_BENCHES_WARNING = "no hay bancos MATCH puntuables con los filtros aplicados"

_UNMEASURED_KEY = "sin_medir"

_SECTIONS_ORDER = "score_asc"
_COMPARED_TYPE = "MATCH"
_COUNTS_MEANING_RESULTS = (
    "n_results = filas de resultado (todas las clasificaciones: comparados, "
    "no construidos, extra…); n_compared_benches = bancos comparados (MATCH)"
)
_COUNTS_MEANING_QUERY = (
    "n_matched_rows = filas del filtro (comparados, no construidos, extra); "
    "n_compared_benches = bancos comparados (MATCH); n_truncated_berm_design = "
    "bancos comparados con berma de diseño cortada por la sección (no implica "
    "defecto constructivo); n_sections = secciones distintas del filtro "
    "(sections viene recortada: no la cuentes)."
)

_STATUS_FIELDS: Tuple[str, ...] = (
    "section_status",
    "height_status",
    "angle_status",
    "berm_status",
)
_GROUP_FIELDS: Tuple[str, ...] = ("sector", "type")
_ALL_FIELDS: Tuple[str, ...] = _STATUS_FIELDS + _GROUP_FIELDS

_STATUS_RANK: Dict[str, int] = {
    STATUS_NO_CUMPLE: 3,
    STATUS_FUERA: 2,
    STATUS_CUMPLE: 1,
    STATUS_RAMPA_OK: 1,
}


def _status_rank(status: Any) -> int:
    """Severity rank used to order sections worst-first."""
    if not isinstance(status, str):
        return 0
    return _STATUS_RANK.get(status, 0)


_RANK_TO_STATUS: Dict[int, Optional[str]] = {
    3: STATUS_NO_CUMPLE,
    2: STATUS_FUERA,
    1: STATUS_CUMPLE,
    0: None,
}


def _rank_to_status(rank: Any) -> Optional[str]:
    """Inverse of :func:`_status_rank` for SQL aggregate results."""
    if rank is None:
        return None
    return _RANK_TO_STATUS.get(int(rank))


def _json_key(value: Any) -> str:
    """JSON-safe counter key; missing statuses become ``sin_medir``."""
    if value is None:
        return _UNMEASURED_KEY
    return str(value)


def _bench_strings(benches: Any) -> Optional[List[str]]:
    """Render integer bench filter values as the table's string form."""
    if not benches:
        return None
    return [str(bench) for bench in benches]


def _rounded(value: Any, digits: int) -> Any:
    """Round float measurements for output; ints and nulls pass through."""
    if isinstance(value, bool) or not isinstance(value, float):
        return value
    return round(value, digits)


def _level_sort_key(level: str) -> Tuple[int, float, str]:
    """Numeric levels ascending first; non-numeric levels after, by text."""
    try:
        return (0, float(level), "")
    except (TypeError, ValueError):
        return (1, 0.0, level)


def _pct_entry(counter: Counter) -> Dict[str, Any]:
    """Percentages over the compared benches (MATCH rows) only.

    The denominator is the count of compared rows whose status is evaluable
    (not ``-``/empty/None). MISSING and EXTRA rows must be excluded by the
    caller: their status is not a measurement of the bench.
    """
    counts = {
        key: n
        for key, n in counter.items()
        if n and key is not None and key != "-" and key != ""
    }
    n_evaluable = sum(counts.values())
    if n_evaluable == 0:
        return {"n_evaluable": 0, "pct": {}}
    pct = {
        _json_key(key): round(n * 100.0 / n_evaluable, 1)
        for key, n in counts.items()
    }
    return {"n_evaluable": n_evaluable, "pct": pct}


_PARAMETER_STATUS_FIELDS: Dict[str, str] = {
    "height": "height_status",
    "angle": "angle_status",
    "berm": "berm_status",
}
_MAX_LEVEL_ENTRIES = 60
_TOLERANCE_UNITS: Dict[str, str] = {
    "bench_height": "m",
    "face_angle": "deg",
    "berm_width": "m",
    "inter_ramp_angle": "deg",
    "overall_angle": "deg",
    "crest_toe_deviation": "m",
}
_TOLERANCE_BOUND_KEYS: Tuple[str, ...] = ("neg", "pos", "min")
_PROCESS_SETTING_KEYS: Tuple[str, ...] = ("resolution", "face_threshold", "berm_threshold")
_BLAST_SETTING_KEYS: Tuple[str, ...] = ("rock_density_tm3", "height_fallback_m")
_CLASSIFICATION_RULES: Dict[str, str] = {
    "bench_height": "CUMPLE si la desviación está dentro de −neg/+pos; FUERA DE TOLERANCIA hasta 1,5× ese límite; NO CUMPLE sobre 1,5×",
    "face_angle": "CUMPLE si la desviación está dentro de −neg/+pos; FUERA DE TOLERANCIA hasta 1,5× ese límite; NO CUMPLE sobre 1,5×",
    "berm_width": "CUMPLE si el ancho real es mayor o igual al mínimo; NO CUMPLE si es menor; sin banda FUERA DE TOLERANCIA",
    "crest_toe_deviation": "Desplazamiento de cresta y pata en el cumplimiento propuesto: misma regla de 1,5× que la altura",
    "inter_ramp_angle": "Informativo: se reporta en el Excel y no clasifica bancos",
    "overall_angle": "Informativo: se reporta en el Excel y no clasifica bancos",
}


ResultT = TypeVar("ResultT")


async def _run_off_loop(func: Callable[..., ResultT], *args: Any) -> ResultT:
    """Run a router-internal sync computation off the event loop."""
    return await asyncio.to_thread(func, *args)


# ---------------------------------------------------------------------------
# Session meshes (compact DB rows only — never trimesh)
# ---------------------------------------------------------------------------


def _mesh_summary(row: Dict[str, Any]) -> Dict[str, Any]:
    """Compact JSON-safe projection of one mesh row (persisted or the local topo row)."""
    return {
        "id": row["id"],
        "type": row["type"],
        "filename": row["filename"],
        "n_vertices": row["n_vertices"],
        "n_faces": row["n_faces"],
        "bounds": row["bounds"],
    }


# ---------------------------------------------------------------------------
# Results aggregation (SQL json_extract with bounded-iteration fallback)
# ---------------------------------------------------------------------------


def _sql_counters(conn: sqlite3.Connection, session_id: str) -> Dict[str, Counter]:
    """Per-field status/group tallies via GROUP BY json_extract."""
    counters: Dict[str, Counter] = {}
    for field in _ALL_FIELDS:
        rows = conn.execute(
            "SELECT json_extract(data, '$." + field + "') AS value, COUNT(*) AS n "
            "FROM results WHERE session_id = ? GROUP BY value",
            (session_id,),
        ).fetchall()
        counter: Counter = Counter()
        for row in rows:
            counter[row["value"]] += row["n"]
        counters[field] = counter
    return counters


def _sql_sections(
    conn: sqlite3.Connection,
    session_id: str,
) -> Dict[str, Dict[str, Any]]:
    """Per-section row count, worst status rank and score via one GROUP BY."""
    rows = conn.execute(
        "SELECT json_extract(data, '$.section') AS name, COUNT(*) AS n_rows, "
        "MAX(CASE "
        "WHEN json_extract(data, '$.section_status') = ? THEN 3 "
        "WHEN json_extract(data, '$.section_status') = ? THEN 2 "
        "WHEN json_extract(data, '$.section_status') IN (?, ?) THEN 1 "
        "ELSE 0 END) AS worst_rank, "
        "MAX(json_extract(data, '$.section_score')) AS score "
        "FROM results WHERE session_id = ? GROUP BY name",
        (
            STATUS_NO_CUMPLE,
            STATUS_FUERA,
            STATUS_CUMPLE,
            STATUS_RAMPA_OK,
            session_id,
        ),
    ).fetchall()
    sections: Dict[str, Dict[str, Any]] = {}
    for row in rows:
        name = _json_key(row["name"])
        sections[name] = {
            "n_rows": int(row["n_rows"]),
            "worst_rank": int(row["worst_rank"]) if row["worst_rank"] is not None else 0,
            "score": row["score"],
        }
    return sections


def _results_from_sql(session_id: str) -> Optional[Tuple[Dict[str, Counter], Dict[str, Dict[str, Any]]]]:
    """Aggregate results with SQL json_extract; None when JSON1 is absent."""
    conn = db.get_connection()
    try:
        counters = _sql_counters(conn, session_id)
        sections = _sql_sections(conn, session_id)
        return counters, sections
    except sqlite3.OperationalError:
        return None
    finally:
        conn.close()


def _absorb_row(
    fields: Dict[str, Any],
    counters: Dict[str, Counter],
    sections: Dict[str, Dict[str, Any]],
) -> None:
    """Fold one row's extracted status fields into the tallies."""
    for field in _ALL_FIELDS:
        counters[field][fields.get(field)] += 1
    name = _json_key(fields.get("section"))
    entry = sections.setdefault(name, {"n_rows": 0, "worst_rank": 0, "score": None})
    entry["n_rows"] += 1
    rank = _status_rank(fields.get("section_status"))
    entry["worst_rank"] = max(entry["worst_rank"], rank)
    score = fields.get("section_score")
    if isinstance(score, (int, float)):
        current = entry["score"]
        entry["score"] = score if current is None else max(current, score)


def _results_from_rows(
    session_id: str,
    section: Optional[str] = None,
) -> Tuple[Dict[str, Counter], Dict[str, Dict[str, Any]]]:
    """Bounded fallback: stream rows one by one, keep only status fields.

    Only the small status/group fields and the score are extracted per
    row; the rest of each payload is discarded immediately.
    """
    counters: Dict[str, Counter] = {field: Counter() for field in _ALL_FIELDS}
    sections: Dict[str, Dict[str, Any]] = {}
    conn = db.get_connection()
    try:
        if section is None:
            cursor = conn.execute(
                "SELECT data FROM results WHERE session_id = ?", (session_id,)
            )
        else:
            cursor = conn.execute(
                "SELECT data FROM results WHERE session_id = ? AND section_name = ?",
                (session_id, section),
            )
        for row in cursor:
            payload = json.loads(row["data"])
            fields = {field: payload.get(field) for field in _ALL_FIELDS}
            fields["section"] = payload.get("section")
            fields["section_score"] = payload.get("section_score")
            _absorb_row(fields, counters, sections)
    finally:
        conn.close()
    return counters, sections


def _aggregate_results(
    session_id: str,
    section: Optional[str] = None,
) -> Tuple[Dict[str, Counter], Dict[str, Dict[str, Any]]]:
    """Aggregate tallies via SQL, falling back to bounded iteration."""
    if section is None:
        aggregated = _results_from_sql(session_id)
        if aggregated is not None:
            return aggregated
    return _results_from_rows(session_id, section=section)


def _section_rank_key(item: Tuple[str, Dict[str, Any]]) -> Tuple[int, float, int, str]:
    """Worst score first (None last), then worst status, then name."""
    name, entry = item
    score = entry.get("score")
    if isinstance(score, bool) or not isinstance(score, (int, float)) or not math.isfinite(score):
        return (1, 0.0, -entry["worst_rank"], name)
    return (0, float(score), -entry["worst_rank"], name)


def _compared_count_sql(session_id: str) -> int:
    """Number of MATCH result rows (compared benches) of the session."""
    conn = db.get_connection()
    try:
        try:
            row = conn.execute(
                "SELECT COUNT(*) AS n FROM results WHERE session_id = ? "
                "AND json_extract(data, '$.type') = ?",
                (session_id, _COMPARED_TYPE),
            ).fetchone()
            return int(row["n"])
        except sqlite3.OperationalError:
            count = 0
            for raw in conn.execute(
                "SELECT data FROM results WHERE session_id = ?", (session_id,)
            ):
                if json.loads(raw["data"]).get("type") == _COMPARED_TYPE:
                    count += 1
            return count
    finally:
        conn.close()


def _section_compliance(
    session_id: str,
    section_name: str,
) -> Dict[str, Any]:
    """Worst status + score of one section, from its comparison rows only."""
    counters, sections = _aggregate_results(session_id, section=section_name)
    entry = sections.get(_json_key(section_name))
    score = entry["score"] if entry else None
    worst_rank = entry["worst_rank"] if entry else 0
    return {
        "worst_status": _rank_to_status(worst_rank),
        "section_score": score,
        "n_rows": entry["n_rows"] if entry else 0,
    }


# ---------------------------------------------------------------------------
# Handlers
# ---------------------------------------------------------------------------


async def get_workflow_state(session_id: str, args: NoArgs) -> Dict[str, Any]:
    """Aggregate session state from SQL counts and small JSON columns."""
    status = db.get_process_status(session_id)
    n_results = db.get_results_count(session_id)
    n_compared = _compared_count_sql(session_id) if n_results else 0
    sections = db.get_sections(session_id)
    meshes = db.get_all_meshes_with_local(session_id)
    design = next((m for m in meshes if m["type"] == "design"), None)
    topo = next((m for m in meshes if m["type"] == "topo"), None)
    return {
        "n_sections": len(sections),
        "n_results": n_results,
        "n_compared_benches": n_compared,
        "counts_meaning": _COUNTS_MEANING_RESULTS,
        "process_status": status["status"],
        "has_design_mesh": design is not None,
        "has_topo_mesh": topo is not None,
        "process_detail": {
            "current_section": status["current_section"],
            "total_sections": status["total_sections"],
            "completed_sections": status["completed_sections"],
        },
        "design_mesh_id": design["id"] if design else None,
        "topo_mesh_id": topo["id"] if topo else None,
        "ready_for_reconciliation": design is not None and topo is not None and len(sections) > 0,
    }


async def list_meshes(session_id: str, args: NoArgs) -> Dict[str, Any]:
    """List the session's persisted mesh rows without BLOB data."""
    meshes = db.get_all_meshes_with_local(session_id)
    return {
        "n_meshes": len(meshes),
        "meshes": [_mesh_summary(row) for row in meshes],
    }


async def get_mesh_info(session_id: str, args: MeshIdArgs) -> Dict[str, Any]:
    """Compact info for one mesh; scoped to the session for isolation."""
    meshes = db.get_all_meshes_with_local(session_id)
    row = next((m for m in meshes if m["id"] == args.mesh_id), None)
    if row is None:
        return {"found": False, "mesh_id": args.mesh_id}
    summary = _mesh_summary(row)
    summary["found"] = True
    return summary


async def list_sections(session_id: str, args: NoArgs) -> Dict[str, Any]:
    """Compact per-section summaries from the small sessions JSON list."""
    sections = db.get_sections(session_id)
    entries: List[Dict[str, Any]] = []
    for index, sec in enumerate(sections):
        entries.append(
            {
                "id": str(index),
                "name": sec.get("name"),
                "sector": sec.get("sector", ""),
                "origin": sec.get("origin"),
                "azimuth": sec.get("azimuth"),
                "length": sec.get("length"),
                "length_up": sec.get("length_up"),
                "length_down": sec.get("length_down"),
            }
        )
    shown = entries[:_MAX_LIST_ENTRIES]
    return {
        "n_sections": len(sections),
        "sections_shown": len(shown),
        "sections_truncated": len(shown) < len(entries),
        "sections": shown,
    }


async def get_results_summary(session_id: str, args: NoArgs) -> Dict[str, Any]:
    """Aggregate comparison results: counts per status, sector and section.

    ``pct_by_parameter`` and ``n_truncated_berm_design`` use the same helpers
    and inputs as ``query_results`` without filters (F07).
    """
    from api.routers.process import _filter_comparisons
    from api.routers.settings import _merged_settings_sync

    counters, sections = _aggregate_results(session_id)
    ranked = sorted(sections.items(), key=_section_rank_key)
    shown = ranked[:_MAX_SECTION_ENTRIES]
    scores = [
        entry["score"]
        for entry in sections.values()
        if isinstance(entry["score"], (int, float))
    ]
    score_stats: Optional[Dict[str, float]] = None
    if scores:
        score_stats = {
            "mean": round(sum(scores) / len(scores), 1),
            "min": round(min(scores), 1),
            "max": round(max(scores), 1),
        }
    rows = await _run_off_loop(db.get_results, session_id)
    unfiltered = _filter_comparisons(rows, None, None, None, None)
    merged = await _run_off_loop(_merged_settings_sync, session_id)
    section_status = counters["section_status"]
    return {
        "n_results": sum(section_status.values()),
        "n_compared_benches": counters["type"].get(_COMPARED_TYPE, 0),
        "n_truncated_berm_design": _count_truncated_berm_design(
            unfiltered, _session_berm_min(merged)
        ),
        "pct_by_parameter": _pct_by_parameter(unfiltered),
        "counts_meaning": _COUNTS_MEANING_RESULTS,
        "by_section_status": {_json_key(k): v for k, v in section_status.items()},
        "by_type": {_json_key(k): v for k, v in counters["type"].items()},
        "by_sector": {_json_key(k): v for k, v in counters["sector"].items()},
        "status_by_parameter": {
            "height": {_json_key(k): v for k, v in counters["height_status"].items()},
            "angle": {_json_key(k): v for k, v in counters["angle_status"].items()},
            "berm": {_json_key(k): v for k, v in counters["berm_status"].items()},
        },
        "n_sections": len(sections),
        "sections_shown": len(shown),
        "sections_truncated": len(shown) < len(ranked),
        "sections_order": _SECTIONS_ORDER,
        "sections": [
            {
                "name": name,
                "n_rows": entry["n_rows"],
                "worst_status": _rank_to_status(entry["worst_rank"]),
                "section_score": entry["score"],
            }
            for name, entry in shown
        ],
        "section_score": score_stats,
    }


def _settings_view(merged: Dict[str, Any]) -> Dict[str, Any]:
    """Project merged settings onto the agent payload, critical keys first."""
    raw_tolerances = merged.get("tolerances") or {}
    tolerances: Dict[str, Any] = {}
    for key, unit in _TOLERANCE_UNITS.items():
        entry = raw_tolerances.get(key)
        bounds = (
            {bound: entry[bound] for bound in _TOLERANCE_BOUND_KEYS if bound in entry}
            if isinstance(entry, dict)
            else {}
        )
        tolerances[key] = {**bounds, "unit": unit}
    payload: Dict[str, Any] = {
        "ok": True,
        "tolerances": tolerances,
        "classification_rules": dict(_CLASSIFICATION_RULES),
    }
    raw_process = merged.get("process")
    if not isinstance(raw_process, dict):  # None or a corrupt saved block: nothing to project
        raw_process = {}
    process = {key: raw_process[key] for key in _PROCESS_SETTING_KEYS if key in raw_process}
    if process:
        payload["process"] = process
    raw_blast = merged.get("blast") or {}
    blast = {key: raw_blast[key] for key in _BLAST_SETTING_KEYS if key in raw_blast}
    if blast:
        payload["blast"] = blast
    return payload


async def get_settings(session_id: str, args: NoArgs) -> Dict[str, Any]:
    """Detection settings and compliance tolerances, as ``GET /settings`` merges them.

    Reuses the router's ``_merged_settings_sync`` so the agent and the REST
    endpoint cannot drift. Only the tolerance bounds, the process knobs and
    the two blast tunables are projected; hole lists never leave the database.
    """
    from api.routers.settings import _merged_settings_sync

    merged = await _run_off_loop(_merged_settings_sync, session_id)
    return _settings_view(merged)


_DH_CATEGORIES = {
    "within_tolerance": "dentro de tolerancia",
    "underbreak_minor": "leve",
    "underbreak_moderate": "moderado",
    "underbreak_severe": "severo",
    "overbreak_minor": "leve",
    "overbreak_moderate": "moderado",
    "overbreak_severe": "severo",
}
_DH_STATUSES = {
    "missing": "Sin cruce único",
    "ambiguous": "Cruce ambiguo",
    "horizontal_segment": "Tramo horizontal",
}


def _finite_number(value: Any) -> Optional[float]:
    if (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
    ):
        return value
    return None


def _horizontal_deviation_digest(hd: Optional[dict]) -> dict:
    if not isinstance(hd, dict):
        return {"available": False, "reason": "perfil de diseño o topografía no disponible"}
    points = hd.get("points") or []
    counts = Counter(p.get("category", "") for p in points)
    original = hd.get("summary") or {}
    source_thresholds = hd.get("thresholds") or {}
    thresholds = {
        k: _finite_number(source_thresholds.get(k))
        for k in ("within", "moderate", "severe")
    }
    def label(value: Optional[float]) -> str:
        return str(value).replace(".", ",") if value is not None else "?"

    within, moderate, severe = (
        label(thresholds[k]) for k in ("within", "moderate", "severe")
    )
    rows = []
    samples = sorted(
        hd.get("samples") or [],
        key=lambda s: (s.get("design_bench_num") or 0, s.get("height_above_toe") or 0),
    )
    for sample in samples:
        bench = sample.get("design_bench_num")
        deviation = _finite_number(sample.get("deviation"))
        height = _finite_number(sample.get("height_above_toe"))
        if deviation is None:
            value = None
            meaning = "sin medición"
            severity = _DH_STATUSES.get(sample.get("status"), "Sin medición")
        else:
            value = round(deviation, 2)
            meaning = (
                "faltante" if deviation < 0 else
                "sobreexcavación" if deviation > 0 else "sin desviación"
            )
            severity = _DH_CATEGORIES.get(sample.get("category"), "sin clasificar")
        rows.append([bench, round(height, 1) if height is not None else None,
                     value, meaning, severity])
    maximum = _finite_number(original.get("max_abs_deviation"))
    return {
        "available": True,
        "convention": (
            "dH: desplazamiento horizontal de la cara real vs diseño a igual cota. "
            "Negativo = FALTANTE (cara real delante del diseño, roca por excavar). "
            "Positivo = SOBREEXCAVACIÓN (cara real detrás del diseño, dentro del macizo)."
        ),
        "unit": "m",
        "thresholds_m": thresholds,
        "severity_ranges": (
            f"dentro de tolerancia ≤{within} m; leve {within}–{moderate} m; "
            f"moderado {moderate}–{severe} m; severo >{severe} m"
        ),
        "summary": {
            "scope": "vértices de la topografía sobre caras de diseño",
            "measured": _finite_number(original.get("measured")),
            "total": _finite_number(original.get("total")),
            "within_percent": _finite_number(original.get("within_percent")),
            "max_abs_m": round(maximum, 2) if maximum is not None else None,
            "n_faltante": sum(v for k, v in counts.items() if k.startswith("underbreak_")),
            "n_sobreexcavacion": sum(v for k, v in counts.items() if k.startswith("overbreak_")),
            "n_dentro_tolerancia": counts["within_tolerance"],
        },
        "benches_total": len({row[0] for row in rows}),
        "samples_total": len(samples),
        "rows_shown": len(rows),
        "truncated": False,
        "columns": ["bench", "h_m", "dH_m", "meaning", "severity"],
        "columns_note": "severity: dentro de tolerancia/leve/moderado/severo; en filas sin medición contiene el motivo",
        "rows": rows,
    }


def _fit_profile_deviation(payload: dict) -> dict:
    digest = payload["horizontal_deviation"]
    if digest.get("available"):
        from core.ai_v2.agent.loop import _dumps_safe

        while digest["rows"] and len(_dumps_safe(payload)) > 4000:
            last_bench = digest["rows"][-1][0]
            while digest["rows"] and digest["rows"][-1][0] == last_bench:
                digest["rows"].pop()
            digest["rows_shown"] = len(digest["rows"])
            digest["truncated"] = True
    return payload


async def get_profile(session_id: str, args: SectionIdArgs) -> Dict[str, Any]:
    """One section summarized via the router's own profile computation."""
    from api.routers.process import _build_profile_payload_sync

    try:
        index = int(args.section_id)
    except ValueError:
        return {"found": False, "section_id": args.section_id, "error": "invalid_section_id"}
    sections = db.get_sections(session_id)
    if index < 0 or index >= len(sections):
        return {"found": False, "section_id": args.section_id, "error": "section_id_out_of_range"}
    try:
        payload = await _run_off_loop(_build_profile_payload_sync, session_id, sections[index])
    except HTTPException as exc:
        detail = exc.detail
        if isinstance(detail, dict) and detail.get("code") == "topo_profiles_missing":
            return {
                "found": False,
                "section_id": args.section_id,
                "error": "topo_profiles_missing",
                "missing": [str(name) for name in detail.get("missing") or []],
            }
        return {
            "found": False,
            "section_id": args.section_id,
            "error": "profile_unavailable",
            "detail": str(exc.detail)[:200],
        }
    compliance = _section_compliance(session_id, sections[index].get("name", ""))
    warnings = payload.get("profile_warnings") or {}
    design_points = len((payload.get("design") or {}).get("distances", []))
    topo_points = len((payload.get("topo") or {}).get("distances", []))
    return _fit_profile_deviation({
        "found": True,
        "section_id": args.section_id,
        "name": payload.get("section_name"),
        "sector": payload.get("sector"),
        "origin": payload.get("origin"),
        "azimuth": payload.get("azimuth"),
        "n_points_design": design_points,
        "n_points_topo": topo_points,
        "n_benches_design": len(payload.get("benches_design") or []),
        "n_benches_topo": len(payload.get("benches_topo") or []),
        "floor_elevation": payload.get("floor_elevation"),
        "crest_elevation_max": payload.get("crest_elevation_max"),
        "n_warnings_design": len(warnings.get("design") or []),
        "n_warnings_topo": len(warnings.get("topo") or []),
        "worst_status": compliance["worst_status"],
        "section_score": compliance["section_score"],
        "horizontal_deviation": _horizontal_deviation_digest(payload.get("horizontal_deviation")),
    })


def _dashboard_weighted_score_sync(
    session_id: str,
    sectors: Optional[List[str]],
    sections: Optional[List[str]],
    levels: Optional[List[str]],
    benches: Optional[List[str]],
) -> Dict[str, Any]:
    """Dashboard weighted score over the same filtered rows the router uses."""
    from api.routers.process import _filter_comparisons

    rows = db.get_results(session_id)
    filtered = _filter_comparisons(rows, sectors, sections, levels, benches)
    return compute_dashboard_weighted_score(filtered)


async def get_design_achievement(session_id: str, args: AchievementFilterArgs) -> Dict[str, Any]:
    """Logro Diseño summary via the router's computation, compacted.

    Accepts ``NoArgs`` too (all filters default to None via ``getattr``)
    for call sites predating the filtered signature. ``global_score`` is
    the LOGRO DE DISEÑO (0.4 crest + 0.3 toe + 0.3 berm over evaluable
    rows); ``weighted_score`` carries the separate dashboard weighted
    score over the same filtered rows.
    """
    from api.routers.process import _build_design_achievement_sync

    sector = getattr(args, "sector", None)
    section = getattr(args, "section", None)
    level = getattr(args, "level", None)
    bench = _bench_strings(getattr(args, "bench", None))
    response = await _run_off_loop(
        _build_design_achievement_sync,
        session_id,
        sector,
        section,
        level,
        bench,
    )
    weighted_score = await _run_off_loop(
        _dashboard_weighted_score_sync,
        session_id,
        sector,
        section,
        level,
        bench,
    )
    summary = response.get("summary") or {}
    sectors = [
        {
            "sector": entry.get("sector"),
            "n_evaluable": entry.get("n_evaluable"),
            "global_score": entry.get("global_score"),
            "crest_pct": entry.get("crest_pct"),
            "toe_pct": entry.get("toe_pct"),
            "berm_pct": entry.get("berm_pct"),
        }
        for entry in response.get("sectors") or []
    ]
    return {
        "score_kind": "logro_diseno",
        "n_total_rows": response.get("n_total_rows"),
        "status": (response.get("metadata") or {}).get("status"),
        "global_score": summary.get("global_score"),
        "n_total": summary.get("n_total"),
        "n_evaluable": summary.get("n_evaluable"),
        "coverage": summary.get("coverage"),
        "crest_pct": summary.get("crest_pct"),
        "toe_pct": summary.get("toe_pct"),
        "berm_pct": summary.get("berm_pct"),
        "delta_crest_mean": summary.get("delta_crest_mean"),
        "delta_toe_mean": summary.get("delta_toe_mean"),
        "tolerances": response.get("tolerances"),
        "tolerances_source": response.get("tolerances_source"),
        "weighted_score": weighted_score,
        "sectors": sectors,
        "warnings": response.get("warnings"),
    }


async def get_proposed_compliance(session_id: str, args: AchievementFilterArgs) -> Dict[str, Any]:
    """Proposed-parameters compliance summary via the router's helper.

    Accepts ``NoArgs`` too (all filters default to None via ``getattr``)
    for call sites predating the filtered signature.
    """
    from api.routers.process import _build_proposed_compliance_sync

    response = await _run_off_loop(
        _build_proposed_compliance_sync,
        session_id,
        getattr(args, "sector", None),
        getattr(args, "section", None),
        getattr(args, "level", None),
        _bench_strings(getattr(args, "bench", None)),
    )
    payload = response.model_dump()
    out: Dict[str, Any] = {
        "proposal_status": payload.get("proposal_status"),
        "n_total_rows": payload.get("n_total_rows"),
        "n_proposal_rows": payload.get("n_proposal_rows"),
        "n_failed_rows": payload.get("n_failed_rows"),
        "n_not_computed_rows": payload.get("n_not_computed_rows"),
        "floor_tolerance_source": payload.get("floor_tolerance_source"),
        "warnings": payload.get("warnings"),
    }
    summary = payload.get("summary")
    if summary is not None:
        coverage = summary.get("coverage") or {}
        by_section = summary.get("by_section") or {}
        ranked = sorted(
            by_section.items(),
            key=lambda item: -(item[1].get("proposed_section_score") if isinstance(item[1].get("proposed_section_score"), (int, float)) else -1.0),
        )
        shown = ranked[:_MAX_SECTION_ENTRIES]
        out["summary"] = {
            "proposed_global_score": summary.get("proposed_global_score"),
            "n_rows": summary.get("n_rows"),
            "n_evaluable": summary.get("n_evaluable"),
            "n_not_excavated": summary.get("n_not_excavated"),
            "n_unmeasured": summary.get("n_unmeasured"),
            "n_split_benches": summary.get("n_split_benches"),
            "excavation_debt_area_m2": summary.get("excavation_debt_area_m2"),
            "floor_status_counts": summary.get("floor_status_counts"),
            "coverage": {
                "n_evaluable": coverage.get("n_evaluable"),
                "n_design_benches": coverage.get("n_design_benches"),
                "ratio": coverage.get("ratio"),
            },
            "per_sections_shown": len(shown),
            "per_sections_truncated": len(shown) < len(by_section),
            "per_section_scores": {name: entry.get("proposed_section_score") for name, entry in shown},
        }
    else:
        out["summary"] = None
    return out


_BLAST_NO_DATA_MESSAGE = "La sesión no tiene pozos de tronadura cargados."
_BLAST_NO_RESULTS_MESSAGE = (
    "No hay resultados de conciliación: ejecuta el procesamiento antes de correlacionar la tronadura."
)
_BLAST_FAILED_MESSAGE = "No se pudo calcular la tronadura para esta sesión."
_BLAST_UNKNOWN_POLICY = "Explosivo desconocido: sin energía, nunca se asume ANFO"
_BLAST_DENSITY_UNIT = "t/m³"
_BLAST_DENSITY_SAVED_SOURCE = "settings.blast.rock_density_tm3"
_BLAST_DENSITY_DEFAULT_SOURCE = "core.config default"
_BLAST_BENCH_UNIT = "m"
_BLAST_METRE_UNIT = "m"
_BLAST_MAX_WARNINGS = 10
_BLAST_PAYLOAD_BUDGET = 3900
_BLAST_PF_UNIT = "g/t"
_BLAST_ENERGY_UNIT = "fracción 0–1"
_BLAST_KG_UNIT = "kg"
_BLAST_FIT_MIN_SAMPLES = 5
_BLAST_MAX_POINTS = 12


def _finite_positive(value: Any) -> Optional[float]:
    """Return ``value`` as a float when it is a finite number above zero."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    if math.isfinite(number) and number > 0.0:
        return number
    return None


def _blast_density(settings: Dict[str, Any]) -> Tuple[Dict[str, Any], List[str]]:
    """Rock density exactly as the correlation pipeline receives it.

    ``GET /process/blast-correlation`` forwards ``blast.rock_density_tm3``
    unchanged (``api/routers/process.py:1401-1409``). A stored finite positive
    value is used and reported SAVED. An absent value makes the core fall back
    to ``core.config`` BLAST (DEFAULT, ``MISSING_DENSITY``). A present but
    unusable value (zero, negative, non-numeric) yields a PF that is NaN, so it
    is reported INVALID with no value.
    """
    from core.config import BLAST

    default = float(BLAST.rock_density_tm3)
    blast = settings.get("blast")
    raw = blast.get("rock_density_tm3") if isinstance(blast, dict) else None
    if raw is None:
        return (
            {
                "value": default,
                "unit": _BLAST_DENSITY_UNIT,
                "status": "DEFAULT",
                "source": _BLAST_DENSITY_DEFAULT_SOURCE,
            },
            ["MISSING_DENSITY"],
        )
    stored = _finite_positive(raw)
    if stored is None:
        return (
            {
                "value": None,
                "unit": _BLAST_DENSITY_UNIT,
                "status": "INVALID",
                "source": _BLAST_DENSITY_SAVED_SOURCE,
            },
            ["INVALID_DENSITY", "MISSING_DENSITY"],
        )
    density = {
        "value": stored,
        "unit": _BLAST_DENSITY_UNIT,
        "status": "SAVED",
        "source": _BLAST_DENSITY_SAVED_SOURCE,
    }
    return density, (["DENSITY_EQUALS_DEFAULT"] if stored == default else [])


def _sector_density_sectors(settings: Dict[str, Any]) -> Tuple[set, bool]:
    """Sectors with a saved per-sector density, and whether any override exists."""
    blast = settings.get("blast")
    raw = blast.get("sector_density") if isinstance(blast, dict) else None
    if not isinstance(raw, dict) or not raw:
        return set(), False
    sectors = {str(sector) for sector, rho in raw.items() if _finite_positive(rho) is not None}
    return sectors, True


def _blast_bench_height(holes: List[Any]) -> Tuple[Dict[str, Any], List[str]]:
    """Bench height from the per-hole event attributes, read-only."""
    values = set()
    statuses = set()
    sources = set()
    confirmed = True
    for hole in holes:
        record = hole if isinstance(hole, dict) else {}
        value = _finite_positive(record.get("bench_height_m"))
        if value is None:
            statuses.add("MISSING")
            confirmed = False
            continue
        values.add(value)
        status = record.get("bench_height_status")
        statuses.add(status if isinstance(status, str) else "MISSING")
        source = record.get("bench_height_source")
        sources.add(source if isinstance(source, str) else "")
        if record.get("bench_height_user_confirmed") is not True or record.get("bench_height_assumption_flag") is True:
            confirmed = False
    warnings: List[str] = []
    if "MISSING" in statuses:
        warnings.append("MISSING_BENCH_HEIGHT")
    if len(values) > 1:
        warnings.append("MIXED_BENCH_HEIGHT")
    if not values:
        return {
            "value": None,
            "unit": _BLAST_BENCH_UNIT,
            "status": "MISSING",
            "source": "",
            "user_confirmed": False,
        }, warnings
    single_value = len(values) == 1
    bench = {
        "value": next(iter(values)) if single_value else None,
        "unit": _BLAST_BENCH_UNIT,
        "status": next(iter(statuses)) if single_value and len(statuses) == 1 else "MIXED",
        "source": next(iter(sources)) if len(sources) == 1 else "MIXED",
        "user_confirmed": confirmed and single_value,
    }
    return bench, warnings


def _blast_summary_sync(session_id: str) -> Dict[str, Any]:
    """Compact, audited digest of the session's holes (runs off the event loop)."""
    from api.routers.blast import blast_summary_payload

    settings = db.get_settings(session_id) or {}
    holes = settings.get("blast_holes")
    if not isinstance(holes, list) or not holes:
        return {"ok": False, "error": "no_blast_data", "message": _BLAST_NO_DATA_MESSAGE}
    report = blast_summary_payload(settings)
    density, density_warnings = _blast_density(settings)
    bench, bench_warnings = _blast_bench_height(holes)
    geometry = settings.get("geometry_configuration")
    geometry = geometry if isinstance(geometry, dict) else {}
    explosive_counts: Counter = Counter(
        hole.get("explosive_status") if isinstance(hole, dict) else None for hole in holes
    )
    unknown_holes = sum(explosive_counts[key] for key in (None, "", "UNKNOWN"))
    consolidation = report.get("consolidation_report") or {}
    conflicts = consolidation.get("conflicts")
    footprint = report.get("footprint_report") or {}
    codes: List[str] = list(density_warnings)
    codes.extend(bench_warnings)
    for entry in settings.get("event_warnings") or []:
        code = entry.get("warning_code") if isinstance(entry, dict) else None
        if isinstance(code, str) and code and code not in codes:
            codes.append(code)
    return {
        "ok": True,
        "data_status": report.get("data_status"),
        "n_holes": report.get("n_holes"),
        "rock_density": density,
        "bench_height": bench,
        "inclination": {
            "convention": geometry.get("inclination_convention"),
            "sign": geometry.get("inclination_sign_convention"),
            "unit": geometry.get("inclination_unit"),
            "user_confirmed": geometry.get("geometry_user_confirmed") is True,
        },
        "explosives": {
            "unknown_holes": unknown_holes,
            "unvalidated_reference_holes": explosive_counts.get("UNVALIDATED_REFERENCE", 0),
            "unknown_policy": _BLAST_UNKNOWN_POLICY,
        },
        "dedup": {
            "rows_in": consolidation.get("rows_in"),
            "exact_copies_removed": consolidation.get("exact_copies_removed"),
            "holes_with_decks": consolidation.get("holes_with_decks"),
            "conflicts": len(conflicts) if isinstance(conflicts, list) else None,
        },
        "footprint": {
            "mode": footprint.get("mode"),
            "n_estimated": footprint.get("n_estimated"),
            "n_user": footprint.get("n_user"),
            "n_missing": footprint.get("n_missing"),
        },
        "warnings": codes[:_BLAST_MAX_WARNINGS],
    }


async def get_blast_summary(session_id: str, args: NoArgs) -> Dict[str, Any]:
    """Blast digest over the shared settings blob, bounded by the blast slots."""
    from api._async_db import run_blast_limited

    return await run_blast_limited(_blast_summary_sync, session_id)


def _round_or_none(value: Any, digits: int) -> Optional[float]:
    """Round a finite number for output; NaN, None and non-numbers become None."""
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return round(number, digits) if math.isfinite(number) else None


def _json_bytes(payload: Any) -> int:
    return len(json.dumps(payload, ensure_ascii=False).encode("utf-8"))


def _blast_tolerance(requested: Optional[float]) -> Dict[str, Any]:
    """Inclusion radius actually applied by the REST helpers, with its origin."""
    from core.config import DEFAULTS

    if requested is None:
        return {
            "value": float(DEFAULTS.blast_correlation_radius_m),
            "unit": _BLAST_METRE_UNIT,
            "status": "DEFAULT",
            "source": "core.config DEFAULTS.blast_correlation_radius_m",
        }
    return {
        "value": float(requested),
        "unit": _BLAST_METRE_UNIT,
        "status": "REQUESTED",
        "source": "tool arg",
    }


def _density_context(settings: Dict[str, Any]) -> Tuple[Dict[str, Any], List[str], set]:
    density, warnings = _blast_density(settings)
    sector_sectors, overridden = _sector_density_sectors(settings)
    if overridden:
        warnings = warnings + ["SECTOR_DENSITY_OVERRIDE"]
    return density, warnings, sector_sectors


def _pf_density_status(density: Dict[str, Any], sector_sectors: set) -> str:
    status = density["status"]
    if status == "SAVED":
        return "RHO_SAVED"
    if status == "INVALID":
        return "RHO_INVALID"
    return "RHO_MIXED" if sector_sectors else "RHO_DEFAULT"


def _voronoi_row_status(row: Any, density_saved: bool, sector_sectors: set) -> str:
    """Per-section Voronoi status; never VALID unless the row's density was saved.

    With the density not user-provided the value is MISSING_DENSITY, followed by
    any other blocking status the REST row reports (for example MISSING_FOOTPRINT).
    """
    if int(row.num_wells) == 0:
        return "NO_DATA"
    counts = row.pf_voronoi_bench_status_counts or {}
    if density_saved or row.sector in sector_sectors:
        if not counts:
            return "NO_DATA"
        ordered = sorted(counts.items(), key=lambda item: (-int(item[1]), str(item[0])))
        return ",".join(f"{key}:{int(value)}" for key, value in ordered)
    others = sorted({str(key) for key in counts} - {"VALID", "MISSING_DENSITY"})
    return ",".join(["MISSING_DENSITY", *others])


def _correlation_row(row: Any, density_saved: bool, sector_sectors: set) -> Dict[str, Any]:
    return {
        "section": row.section_name,
        "wells": int(row.num_wells),
        "kg": _round_or_none(row.total_kg, 1),
        "pf_g_per_ton": _round_or_none(row.pf_g_per_ton_avg, 1),
        "pf_voronoi_g_per_ton": _round_or_none(row.pf_voronoi_bench_g_per_ton_section, 1),
        "pf_voronoi_status": _voronoi_row_status(row, density_saved, sector_sectors),
        "energy_coverage_fraction": _round_or_none(row.energy_coverage_kg_fraction, 3),
        "over_break": _round_or_none(row.avg_over_break, 2),
        "under_break": _round_or_none(row.avg_under_break, 2),
    }


def _correlation_digest(response: Any, settings: Dict[str, Any], requested_tolerance: Optional[float]) -> Dict[str, Any]:
    density, density_warnings, sector_sectors = _density_context(settings)
    density_saved = density["status"] == "SAVED"
    rows = sorted(response.rows, key=lambda row: (-int(row.num_wells), row.section_name))
    wells_total = sum(int(row.num_wells) for row in rows)
    kg_known = all(row.total_kg is not None for row in rows)
    warnings = list(density_warnings)
    if rows and wells_total == 0:
        warnings.append("NO_HOLES_IN_TOLERANCE")
    base: Dict[str, Any] = {
        "ok": True,
        "data_status": response.data_status,
        "tolerance": _blast_tolerance(requested_tolerance),
        "magnitudes": {
            "rock_density": density,
            "pf_g_per_ton": {
                "unit": _BLAST_PF_UNIT,
                "status": _pf_density_status(density, sector_sectors),
                "source": "section mean of 1000*kg/(B*S*H*rho); B*S from design columns or knn proxy",
            },
            "pf_voronoi_g_per_ton": {
                "unit": _BLAST_PF_UNIT,
                "status": "PER_SECTION" if density_saved else "MISSING_DENSITY",
                "source": "section value of 1000*kg/(voronoi_area*bench_height*rho)",
            },
            "energy_coverage_fraction": {
                "unit": _BLAST_ENERGY_UNIT,
                "status": "PER_SECTION",
                "source": "kg-weighted share with known explosive energy; UNKNOWN explosives are not covered",
            },
            "over_break": {
                "unit": _BLAST_METRE_UNIT,
                "status": "PER_SECTION",
                "source": "mean of positive delta_crest (delta_toe without crest); positive = over-excavation; null without comparison rows",
            },
            "under_break": {
                "unit": _BLAST_METRE_UNIT,
                "status": "PER_SECTION",
                "source": "mean of negative deltas; negative = debt",
            },
            "kg": {
                "unit": _BLAST_KG_UNIT,
                "status": "PER_SECTION",
                "source": "sum of projected hole charges; null when any charge is unknown",
            },
        },
        "warnings": warnings[:_BLAST_MAX_WARNINGS],
        "n_sections": int(response.n_sections),
        "n_sections_with_holes": sum(1 for row in rows if int(row.num_wells) > 0),
        "wells_total": wells_total,
        "kg_total": round(sum(float(row.total_kg) for row in rows), 1) if kg_known else None,
        "temporal_filter": {
            key: value for key, value in (response.temporal_filter or {}).items() if key != "policy"
        },
        "rows": [],
        "rows_omitted": len(rows),
    }
    shown: List[Dict[str, Any]] = []
    for row in rows:
        entry = _correlation_row(row, density_saved, sector_sectors)
        candidate = dict(base, rows=shown + [entry], rows_omitted=len(rows) - len(shown) - 1)
        if _json_bytes(candidate) > _BLAST_PAYLOAD_BUDGET:
            break
        shown.append(entry)
    base["rows"] = shown
    base["rows_omitted"] = len(rows) - len(shown)
    return base


def _damage_fit_status(fit: Any, points: List[Any]) -> Tuple[str, Optional[float]]:
    """Fit status and rounded p-value of the PF↔damage model.

    ``FIT`` when the REST helper returned a fit. Without one, fewer than
    ``_BLAST_FIT_MIN_SAMPLES`` points is ``INSUFFICIENT_SAMPLES``; enough points
    with no significant fit is ``NOT_SIGNIFICANT``, and its p-value comes from
    the core fit over the same samples.
    """
    from core.blast_model import fit_powder_factor_damage_model

    if fit is not None:
        return "FIT", _round_or_none(fit.p_value, 4)
    if len(points) < _BLAST_FIT_MIN_SAMPLES:
        return "INSUFFICIENT_SAMPLES", None
    model = fit_powder_factor_damage_model(
        np.asarray([point.pf_g_per_ton for point in points], dtype=float),
        np.asarray([point.over_break for point in points], dtype=float),
        min_samples=_BLAST_FIT_MIN_SAMPLES,
    )
    return "NOT_SIGNIFICANT", _round_or_none(model["p_value"], 4)


def _damage_digest(response: Any, settings: Dict[str, Any], requested_tolerance: Optional[float]) -> Dict[str, Any]:
    density, density_warnings, sector_sectors = _density_context(settings)
    points = list(response.points)
    fit = response.fit
    warnings = list(density_warnings)
    if not points:
        warnings.append("NO_DAMAGE_POINTS")
    fit_payload = None
    if fit is not None:
        fit_payload = {
            "beta0_m": fit.beta0,
            "beta1_m_per_gt": fit.beta1,
            "r_squared": fit.r_squared,
            "p_value": fit.p_value,
            "n": fit.n,
            "confidence": fit.confidence,
            "ci_beta1_low_m_per_gt": fit.ci_beta1_low,
            "ci_beta1_high_m_per_gt": fit.ci_beta1_high,
        }
    fit_status, p_value = _damage_fit_status(fit, points)
    base: Dict[str, Any] = {
        "ok": True,
        "data_status": response.data_status,
        "fit_status": fit_status,
        "n": len(points),
        "p_value": p_value,
        "n_points": len(points),
        "min_samples": _BLAST_FIT_MIN_SAMPLES,
        "tolerance": _blast_tolerance(requested_tolerance),
        "magnitudes": {
            "rock_density": density,
            "pf_g_per_ton": {
                "unit": _BLAST_PF_UNIT,
                "status": _pf_density_status(density, sector_sectors),
                "source": "section mean of 1000*kg/(B*S*H*rho); x of the fit",
            },
            "over_break": {
                "unit": _BLAST_METRE_UNIT,
                "status": "PER_SECTION",
                "source": "mean of positive delta_crest per section; y of the fit",
            },
        },
        "fit": fit_payload,
        "temporal_filter": {
            key: value for key, value in (response.temporal_filter or {}).items() if key != "policy"
        },
        "warnings": warnings[:_BLAST_MAX_WARNINGS],
        "points": [],
        "points_omitted": len(points),
    }
    shown: List[Dict[str, Any]] = []
    for point in points[:_BLAST_MAX_POINTS]:
        entry = {
            "section": point.section_name,
            "pf_g_per_ton": _round_or_none(point.pf_g_per_ton, 1),
            "over_break": _round_or_none(point.over_break, 2),
        }
        candidate = dict(base, points=shown + [entry], points_omitted=len(points) - len(shown) - 1)
        if _json_bytes(candidate) > _BLAST_PAYLOAD_BUDGET:
            break
        shown.append(entry)
    base["points"] = shown
    base["points_omitted"] = len(points) - len(shown)
    return base


def _blast_results_guard(session_id: str) -> Optional[Dict[str, Any]]:
    """Shared precondition of both blast digests: holes, then sections and results."""
    settings = db.get_settings(session_id) or {}
    holes = settings.get("blast_holes")
    if not isinstance(holes, list) or not holes:
        return {"ok": False, "error": "no_blast_data", "message": _BLAST_NO_DATA_MESSAGE}
    if not db.get_sections(session_id) or db.get_results_count(session_id) < 1:
        return {"ok": False, "error": "no_results", "message": _BLAST_NO_RESULTS_MESSAGE}
    return None


def _blast_correlation_sync(session_id: str, tolerance: Optional[float], survey_date: Optional[date]) -> Dict[str, Any]:
    from api.routers.process import _build_blast_correlation_sync

    guard = _blast_results_guard(session_id)
    if guard is not None:
        return guard
    settings = db.get_settings(session_id) or {}
    response = _build_blast_correlation_sync(session_id, tolerance, survey_date)
    return _correlation_digest(response, settings, tolerance)


def _blast_damage_sync(session_id: str, tolerance: Optional[float], survey_date: Optional[date]) -> Dict[str, Any]:
    from api.routers.process import _build_damage_model_sync

    guard = _blast_results_guard(session_id)
    if guard is not None:
        return guard
    settings = db.get_settings(session_id) or {}
    response = _build_damage_model_sync(session_id, tolerance, survey_date)
    return _damage_digest(response, settings, tolerance)


async def get_blast_correlation(session_id: str, args: BlastCorrelationArgs) -> Dict[str, Any]:
    """Per-section blast↔geotech digest from ``GET /process/blast-correlation``."""
    from api._async_db import run_blast_limited

    try:
        return await run_blast_limited(_blast_correlation_sync, session_id, args.tolerance, args.survey_date)
    except Exception:
        _logger.exception("Agent blast correlation failed")
        return {"ok": False, "error": "blast_failed", "message": _BLAST_FAILED_MESSAGE}


async def get_blast_damage_model(session_id: str, args: BlastDamageArgs) -> Dict[str, Any]:
    """Over-break versus PF fit digest from the damage-model REST helper."""
    from api._async_db import run_blast_limited

    try:
        return await run_blast_limited(_blast_damage_sync, session_id, args.tolerance, args.survey_date)
    except Exception:
        _logger.exception("Agent blast damage model failed")
        return {"ok": False, "error": "blast_failed", "message": _BLAST_FAILED_MESSAGE}


_PAYLOAD_LIST_FLOORS = (("sections", 8), ("levels", 12), ("rows", 10))


def _payload_size(payload: Dict[str, Any]) -> int:
    return len(json.dumps(payload, ensure_ascii=False).encode("utf-8"))


def _fit_query_payload(payload: Dict[str, Any]) -> Dict[str, Any]:
    """Fit the observation, preserving nominal levels ahead of detail lists."""
    limit = min(_MAX_PAYLOAD_BYTES, 4000)
    if _payload_size(payload) < limit:
        return payload
    weighted = payload.get("weighted_score")
    if isinstance(weighted, dict):
        weighted.pop("by_section", None)
    for key in ("levels", "rows", "sections"):
        entries = payload.get(key)
        while isinstance(entries, list) and entries and _payload_size(payload) >= limit:
            entries.pop()
            if key == "levels":
                payload["levels_truncated"] = True
    nominal = payload.get("nominal_levels", {})
    while _payload_size(payload) >= limit and nominal:
        sector = next(reversed(nominal))
        entries = nominal[sector]
        if entries:
            entries.pop()
        if not entries:
            del nominal[sector]
        payload["nominal_levels_truncated"] = True
    for key in ("filters", "by_type", "by_section_status", "status_by_parameter", "pct_by_parameter"):
        value = payload.get(key)
        while isinstance(value, dict) and value and _payload_size(payload) >= limit:
            value.pop(next(reversed(value)))
    return payload


def _session_berm_min(merged: Dict[str, Any]) -> float:
    """Session minimum berm: the stored tolerance, else the core default."""
    tolerances = merged.get("tolerances") or {}
    berm = tolerances.get("berm_width") or {}
    stored = _finite_number(berm.get("min"))
    return float(stored if stored is not None else TOLERANCES.berm_width["min"])


def _count_truncated_berm_design(rows: List[Dict[str, Any]], session_min: float) -> int:
    """Compared rows whose design berm is below their minimum (Dashboard rule).

    Mirrors ``isTruncatedBermDesign`` (web coverageSelectors.ts): a MATCH row
    counts when its ``berm_design`` is a finite number below the row's own
    finite ``berm_min``, or below ``session_min`` when the row has none.
    """
    count = 0
    for row in rows:
        if row.get("type") != _COMPARED_TYPE:
            continue
        design = _finite_number(row.get("berm_design"))
        if design is None:
            continue
        threshold = _finite_number(row.get("berm_min"))
        if threshold is None:
            threshold = session_min
        if design < threshold:
            count += 1
    return count


def _pct_by_parameter(rows: List[Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
    """Per-parameter percentages over the compared (MATCH) rows of ``rows``.

    Shared by ``query_results`` and ``get_results_summary`` so both report the
    same denominator; MISSING and EXTRA rows never enter it.
    """
    compared_counters: Dict[str, Counter] = {
        status_field: Counter() for status_field in _PARAMETER_STATUS_FIELDS.values()
    }
    for row in rows:
        if row.get("type") == _COMPARED_TYPE:
            for status_field, compared in compared_counters.items():
                compared[row.get(status_field)] += 1
    return {
        param: _pct_entry(compared_counters[status_field])
        for param, status_field in _PARAMETER_STATUS_FIELDS.items()
    }


async def query_results(session_id: str, args: ResultQueryArgs) -> Dict[str, Any]:
    """Filtered READ over the session's comparison rows (UI table filters).

    Dimensions (level / bench / sector / section) reuse the exact web
    table semantics via ``_filter_comparisons``; ``parameter`` + ``status``
    additionally keep rows whose parameter status equals ``status``. The
    available levels are always reported from ALL session rows so the
    agent can discover which levels exist. ``weighted_score`` carries the
    dashboard's global weighted score (the UI figure) computed over the
    filtered rows so the model never has to compute it itself.
    ``pct_by_parameter`` returns
    precomputed percentages over the evaluable compared benches (MATCH rows
    whose status is not ``-``, empty or None) so the model never has to
    compute them itself; MISSING and EXTRA rows never enter that denominator.
    """
    from api.routers.process import _filter_comparisons
    from api.routers.settings import _merged_settings_sync

    rows = await _run_off_loop(db.get_results, session_id)
    unfiltered_count = len(rows)
    filtered = _filter_comparisons(
        rows,
        args.sector,
        args.section,
        args.level,
        _bench_strings(args.bench),
    )
    if args.parameter and args.status is not None:
        status_field = _PARAMETER_STATUS_FIELDS[args.parameter]
        filtered = [
            row for row in filtered if _json_key(row.get(status_field)) == args.status
        ]
    merged = await _run_off_loop(_merged_settings_sync, session_id)
    n_truncated_berm = _count_truncated_berm_design(filtered, _session_berm_min(merged))

    counters: Dict[str, Counter] = {field: Counter() for field in _ALL_FIELDS}
    sections: Dict[str, Dict[str, Any]] = {}
    for row in filtered:
        fields = {field: row.get(field) for field in _ALL_FIELDS}
        fields["section"] = row.get("section")
        fields["section_score"] = row.get("section_score")
        _absorb_row(fields, counters, sections)
    ranked = sorted(sections.items(), key=_section_rank_key)
    shown = ranked[:_MAX_SECTION_ENTRIES]

    level_counter: Counter = Counter()
    for row in rows:
        level_counter[_json_key(row.get("level"))] += 1
    levels = [
        {"level": level, "n_rows": n_rows}
        for level, n_rows in sorted(
            level_counter.items(), key=lambda item: _level_sort_key(item[0])
        )[:_MAX_LEVEL_ENTRIES]
    ]

    nominal_levels: Dict[str, List[Dict[str, Any]]] = {}
    for row in filtered:
        if row.get("type") in BENCH_TYPES:
            sector = row.get("sector")
            name = "" if sector is None or not str(sector).strip() else str(sector)
            nominal_levels.setdefault(name, [])
    assignment = assign_nominal_levels(filtered)
    for level in sorted(assignment.levels, key=lambda item: item.elevation, reverse=True):
        nominal_levels.setdefault(level.sector, []).append({
            "label": level.label,
            "min": round(level.min_level, 1),
            "max": round(level.max_level, 1),
            "n": level.n_rows,
        })

    rows_out: Optional[List[Dict[str, Any]]] = None
    if args.include_rows:
        rows_out = [
            {
                "section": _json_key(row.get("section")),
                "bench_num": row.get("bench_num"),
                "level": _json_key(row.get("level")),
                "type": _json_key(row.get("type")),
                "height_design": _rounded(row.get("height_design"), 2),
                "height_real": _rounded(row.get("height_real"), 2),
                "height_dev": _rounded(row.get("height_dev"), 2),
                "height_status": _json_key(row.get("height_status")),
                "angle_design": _rounded(row.get("angle_design"), 1),
                "angle_real": _rounded(row.get("angle_real"), 1),
                "angle_dev": _rounded(row.get("angle_dev"), 1),
                "angle_status": _json_key(row.get("angle_status")),
                "berm_design": _rounded(row.get("berm_design"), 2),
                "berm_real": _rounded(row.get("berm_real"), 2),
                "berm_dev": _rounded(row.get("berm_dev"), 2),
                "berm_status": _json_key(row.get("berm_status")),
                "bench_score": _rounded(row.get("bench_score"), 2),
            }
            for row in filtered[: args.row_limit]
        ]

    weighted_score = compute_dashboard_weighted_score(filtered)

    warnings: List[str] = []
    if unfiltered_count == 0:
        warnings.append("no_results")
    elif not filtered:
        warnings.append("all_rows_filtered_out")
    elif weighted_score["global_score"] is None:
        warnings.append(_NO_SCOREABLE_BENCHES_WARNING)

    payload = {
        "weighted_score": weighted_score,
        "n_total_rows": unfiltered_count,
        "n_matched_rows": len(filtered),
        "n_compared_benches": counters["type"].get(_COMPARED_TYPE, 0),
        "n_truncated_berm_design": n_truncated_berm,
        "n_sections": len(ranked),
        "counts_meaning": _COUNTS_MEANING_QUERY,
        "sections_order": _SECTIONS_ORDER,
        "pct_by_parameter": _pct_by_parameter(filtered),
        "status_by_parameter": {
            "height": {
                _json_key(key): value
                for key, value in counters["height_status"].items()
            },
            "angle": {
                _json_key(key): value
                for key, value in counters["angle_status"].items()
            },
            "berm": {
                _json_key(key): value
                for key, value in counters["berm_status"].items()
            },
        },
        "filters": {
            "sector": list(args.sector or []),
            "section": list(args.section or []),
            "level": list(args.level or []),
            "bench": list(args.bench or []),
            "parameter": args.parameter,
            "status": args.status,
        },
        "levels_truncated": len(level_counter) > _MAX_LEVEL_ENTRIES,
        "nominal_levels": nominal_levels,
        "by_type": {_json_key(key): value for key, value in counters["type"].items()},
        "by_section_status": {
            _json_key(key): value for key, value in counters["section_status"].items()
        },
        "sections": [
            {
                "name": name,
                "n_rows": entry["n_rows"],
                "worst_status": _rank_to_status(entry["worst_rank"]),
                "section_score": entry["score"],
            }
            for name, entry in shown
        ],
        "levels": levels,
        "rows": rows_out,
        "units": {"height": "m", "angle": "deg", "berm": "m"},
        "warnings": warnings,
    }
    return _fit_query_payload(payload)


_HANDLERS: Dict[str, Handler] = {
    "get_workflow_state": get_workflow_state,
    "list_meshes": list_meshes,
    "get_mesh_info": get_mesh_info,
    "list_sections": list_sections,
    "get_results_summary": get_results_summary,
    "get_settings": get_settings,
    "get_profile": get_profile,
    "get_design_achievement": get_design_achievement,
    "get_proposed_compliance": get_proposed_compliance,
    "query_results": query_results,
    "get_blast_summary": get_blast_summary,
    "get_blast_correlation": get_blast_correlation,
    "get_blast_damage_model": get_blast_damage_model,
}

READ_HANDLERS: Dict[str, Handler] = {
    name: _HANDLERS[name]
    for name, spec in TOOL_CATALOG.items()
    if spec.risk is ToolRisk.READ
}


__all__ = [
    "READ_HANDLERS",
    "get_blast_summary",
    "get_design_achievement",
    "get_mesh_info",
    "get_profile",
    "get_proposed_compliance",
    "get_results_summary",
    "get_settings",
    "get_workflow_state",
    "list_meshes",
    "list_sections",
    "query_results",
]
