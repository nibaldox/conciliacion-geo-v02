"""F07 (A1-07): ``get_results_summary`` da los mismos porcentajes y bermas truncadas que ``query_results`` sin filtros.

Sesión sintética aislada (``api_isolated_db``). ``pct_by_parameter`` usa solo las
filas MATCH (bancos comparados); ``status_by_parameter`` sigue contando todas las
filas, incluidas MISSING y EXTRA.
"""
from __future__ import annotations

from typing import Any, Dict, List

import pytest

import api.database as db
from api.ai_agent_handlers import get_results_summary, query_results
from core.ai_v2.agent.models import NoArgs, ResultQueryArgs
from core.compliance_status import STATUS_CUMPLE, STATUS_FUERA, STATUS_NO_CUMPLE

_PCT_KEY = "pct_by_parameter"
_BERM_KEY = "n_truncated_berm_design"
_UNMEASURED = "-"


@pytest.fixture(autouse=True)
def _isolated(api_isolated_db):
    yield api_isolated_db


def _row(
    section: str,
    bench_num: int,
    *,
    row_type: str = "MATCH",
    height: str = STATUS_CUMPLE,
    angle: str = STATUS_CUMPLE,
    berm: str = STATUS_CUMPLE,
    berm_design: Any = None,
    berm_min: Any = None,
) -> Dict[str, Any]:
    """Fila de comparación con forma de producción (mismo patrón que test_b1_query_results)."""
    return {
        "section": section,
        "sector": "A",
        "bench_num": bench_num,
        "bench_num_topo": bench_num,
        "type": row_type,
        "level": "1000",
        "height_status": height,
        "angle_status": angle,
        "berm_status": berm,
        "section_status": height,
        "section_score": 60.0,
        "berm_design": berm_design,
        "berm_min": berm_min,
    }


def _seed_session() -> str:
    """Cuatro bancos MATCH (dos con berma truncada) más una MISSING y una EXTRA."""
    sid = db.create_session()
    db.save_results(
        sid,
        [
            _row(
                "S-01", 1, height=STATUS_CUMPLE, angle=STATUS_CUMPLE,
                berm=STATUS_NO_CUMPLE, berm_design=2.2, berm_min=7.0,
            ),
            _row(
                "S-01", 2, height=STATUS_NO_CUMPLE, angle=STATUS_FUERA,
                berm=STATUS_CUMPLE, berm_design=8.0, berm_min=7.0,
            ),
            # Sin berm_min: el umbral es el de la sesión (7.0 por defecto): truncada.
            _row(
                "S-02", 3, height=STATUS_CUMPLE, angle=_UNMEASURED,
                berm=_UNMEASURED, berm_design=5.0, berm_min=None,
            ),
            _row(
                "S-02", 4, height=STATUS_FUERA, angle=STATUS_CUMPLE,
                berm=STATUS_CUMPLE, berm_design=None, berm_min=None,
            ),
            _row(
                "S-03", 5, row_type="MISSING", height=STATUS_NO_CUMPLE,
                angle=STATUS_NO_CUMPLE, berm=STATUS_NO_CUMPLE,
                berm_design=1.0, berm_min=7.0,
            ),
            _row(
                "S-03", 6, row_type="EXTRA", height=STATUS_FUERA,
                angle=STATUS_CUMPLE, berm=STATUS_CUMPLE,
                berm_design=1.0, berm_min=7.0,
            ),
        ],
    )
    return sid


@pytest.mark.asyncio
class TestSummaryMatchesQueryWithoutFilters:
    async def test_pct_by_parameter_equals_query(self):
        sid = _seed_session()
        summary = await get_results_summary(sid, NoArgs())
        query = await query_results(sid, ResultQueryArgs())
        assert summary[_PCT_KEY] == query[_PCT_KEY]

    async def test_truncated_berm_count_equals_query_and_is_positive(self):
        sid = _seed_session()
        summary = await get_results_summary(sid, NoArgs())
        query = await query_results(sid, ResultQueryArgs())
        assert summary[_BERM_KEY] == query[_BERM_KEY]
        assert summary[_BERM_KEY] > 0

    async def test_truncated_berm_count_follows_session_tolerance(self):
        sid = _seed_session()
        db.save_settings(sid, {"tolerances": {"berm_width": {"min": 4.0}}})
        summary = await get_results_summary(sid, NoArgs())
        query = await query_results(sid, ResultQueryArgs())
        assert summary[_BERM_KEY] == query[_BERM_KEY] == 1

    async def test_new_keys_sit_right_after_n_compared_benches(self):
        sid = _seed_session()
        summary = await get_results_summary(sid, NoArgs())
        keys = list(summary)
        start = keys.index("n_compared_benches")
        assert keys[start + 1 : start + 4] == [_BERM_KEY, _PCT_KEY, "counts_meaning"]

    async def test_status_by_parameter_still_counts_every_row(self):
        sid = _seed_session()
        summary = await get_results_summary(sid, NoArgs())
        height_total = sum(summary["status_by_parameter"]["height"].values())
        assert height_total == summary["n_results"] == 6
        assert height_total > summary["n_compared_benches"] == 4

    async def test_empty_session_matches_query(self):
        sid = db.create_session()
        summary = await get_results_summary(sid, NoArgs())
        query = await query_results(sid, ResultQueryArgs())
        assert summary[_PCT_KEY] == query[_PCT_KEY]
        assert summary[_BERM_KEY] == query[_BERM_KEY] == 0
        assert summary[_PCT_KEY] == {
            "height": {"n_evaluable": 0, "pct": {}},
            "angle": {"n_evaluable": 0, "pct": {}},
            "berm": {"n_evaluable": 0, "pct": {}},
        }
        assert summary["n_results"] == 0
        assert summary["n_compared_benches"] == 0
        assert summary["sections"] == []
