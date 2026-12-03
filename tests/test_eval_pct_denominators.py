"""C1 (T01): ``pct_by_parameter`` de ``query_results`` usa solo bancos MATCH.

Las filas MISSING (banco de diseño no construido) y EXTRA (banco topográfico
sin diseño) no son mediciones del banco y no deben entrar en el denominador
de los porcentajes de cumplimiento que ve el modelo. ``status_by_parameter``
sí sigue contando todas las filas filtradas.
"""

from __future__ import annotations

from typing import Any, Dict

import pytest

import api.database as db
from api.ai_agent_handlers import READ_HANDLERS
from core.ai_v2.agent.models import ResultQueryArgs
from core.compliance_status import STATUS_CUMPLE, STATUS_FUERA, STATUS_NO_CUMPLE


def _row(
    section: str,
    sector: str,
    bench_num: int,
    row_type: str,
    height_status: str,
    berm_status: str,
    angle_status: Any = STATUS_CUMPLE,
    level: str = "1000",
) -> Dict[str, Any]:
    """Fila de comparación con forma de producción (mismo esquema que test_ai_agent_handlers)."""
    return {
        "section": section,
        "sector": sector,
        "bench_num": bench_num,
        "bench_num_topo": bench_num,
        "type": row_type,
        "level": level,
        "height_status": height_status,
        "angle_status": angle_status,
        "berm_status": berm_status,
        "section_status": height_status,
        "section_score": 50.0,
        "delta_crest": 0.5 if height_status == STATUS_CUMPLE else 2.0,
        "delta_toe": -0.8 if height_status == STATUS_CUMPLE else 0.0,
    }


@pytest.mark.asyncio
class TestPctDenominatorIsComparedBenches:
    async def test_pct_uses_only_match_rows_while_status_counts_all(self, api_isolated_db):
        session_id = db.create_session()
        db.save_results(
            session_id,
            [
                _row("S-01", "A", 1, "MATCH", STATUS_CUMPLE, STATUS_CUMPLE),
                _row("S-01", "A", 2, "MATCH", STATUS_CUMPLE, STATUS_NO_CUMPLE),
                _row("S-02", "A", 3, "MATCH", STATUS_NO_CUMPLE, STATUS_NO_CUMPLE),
                _row("S-03", "B", 4, "MISSING", STATUS_NO_CUMPLE, STATUS_NO_CUMPLE),
                _row("S-03", "B", 5, "MISSING", STATUS_NO_CUMPLE, STATUS_NO_CUMPLE),
                _row("S-04", "A", 6, "EXTRA", STATUS_FUERA, STATUS_CUMPLE),
            ],
        )
        query = await READ_HANDLERS["query_results"](session_id, ResultQueryArgs())

        assert query["n_matched_rows"] == 6
        assert query["n_compared_benches"] == 3

        height = query["pct_by_parameter"]["height"]
        assert height == {
            "n_evaluable": 3,
            "pct": {STATUS_CUMPLE: 66.7, STATUS_NO_CUMPLE: 33.3},
        }

        berm = query["pct_by_parameter"]["berm"]
        assert berm == {
            "n_evaluable": 3,
            "pct": {STATUS_CUMPLE: 33.3, STATUS_NO_CUMPLE: 66.7},
        }

        assert query["status_by_parameter"]["height"] == {
            STATUS_CUMPLE: 2,
            STATUS_NO_CUMPLE: 3,
            STATUS_FUERA: 1,
        }
        assert sum(query["status_by_parameter"]["height"].values()) == 6

    async def test_pct_is_empty_when_session_has_only_missing_rows(self, api_isolated_db):
        session_id = db.create_session()
        db.save_results(
            session_id,
            [
                _row("S-01", "A", 1, "MISSING", STATUS_NO_CUMPLE, STATUS_NO_CUMPLE),
                _row("S-01", "A", 2, "MISSING", STATUS_NO_CUMPLE, STATUS_NO_CUMPLE),
            ],
        )
        query = await READ_HANDLERS["query_results"](session_id, ResultQueryArgs())

        assert query["n_compared_benches"] == 0
        assert query["pct_by_parameter"]["height"] == {"n_evaluable": 0, "pct": {}}
        assert query["pct_by_parameter"]["berm"] == {"n_evaluable": 0, "pct": {}}
        assert query["status_by_parameter"]["height"] == {STATUS_NO_CUMPLE: 2}
