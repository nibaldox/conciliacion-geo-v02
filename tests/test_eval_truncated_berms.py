"""T02 (H-05, contrato C2): ``query_results`` cuenta bancos con berma de diseño truncada.

Regla espejo de ``isTruncatedBermDesign`` (web/.../dashboard/coverageSelectors.ts):
fila MATCH cuyo ``berm_design`` es un número finito menor que el umbral. El umbral
es ``berm_min`` de la fila si es finito; si no, la tolerancia de la sesión
``berm_width.min`` y, si falta, el valor por defecto de ``core.config`` (7.0).
"""

from __future__ import annotations

import json
from typing import Any, Dict, List

import pytest

import api.database as db
from api.ai_agent_conversations import compact_messages
from api.ai_agent_handlers import READ_HANDLERS
from core.ai_v2.agent.catalog import openai_tools
from core.ai_v2.agent.loop import _OBSERVATION_PRESERVE_KEYS, _observation_content
from core.ai_v2.agent.models import ResultQueryArgs
from core.compliance_status import STATUS_CUMPLE

_MISSING = object()
_COUNT_KEY = "n_truncated_berm_design"


@pytest.fixture(autouse=True)
def _isolated(api_isolated_db):
    yield api_isolated_db


def _row(
    section: str,
    bench_num: int,
    *,
    row_type: str = "MATCH",
    berm_design: Any = None,
    berm_min: Any = _MISSING,
    level: str = "1000",
) -> Dict[str, Any]:
    """Fila de comparación con forma de producción (mismo esquema que test_eval_pct_denominators)."""
    row: Dict[str, Any] = {
        "section": section,
        "sector": "A",
        "bench_num": bench_num,
        "bench_num_topo": bench_num,
        "type": row_type,
        "level": level,
        "height_status": STATUS_CUMPLE,
        "angle_status": STATUS_CUMPLE,
        "berm_status": STATUS_CUMPLE,
        "section_status": STATUS_CUMPLE,
        "section_score": 80.0,
        "berm_design": berm_design,
    }
    if berm_min is not _MISSING:
        row["berm_min"] = berm_min
    return row


def _seed(rows: List[Dict[str, Any]]) -> str:
    sid = db.create_session()
    db.save_results(sid, rows)
    return sid


async def _query(sid: str, **kwargs: Any) -> Dict[str, Any]:
    return await READ_HANDLERS["query_results"](sid, ResultQueryArgs(**kwargs))


@pytest.mark.asyncio
class TestTruncatedBermDesignCount:
    async def test_counts_matched_rows_below_their_own_berm_min(self):
        sid = _seed(
            [
                _row("S-01", 1, berm_design=2.2, berm_min=7.0),
                _row("S-01", 2, berm_design=8.0, berm_min=7.0),
                _row("S-02", 3, berm_design=6.9, berm_min=7.0),
            ]
        )
        query = await _query(sid)
        assert query[_COUNT_KEY] == 2

    async def test_missing_berm_min_uses_session_then_core_default(self):
        sid = _seed(
            [
                _row("S-01", 1, berm_design=5.0),
                _row("S-01", 2, berm_design=5.0, berm_min=None),
            ]
        )
        # Sin tolerancias guardadas: 7.0 por defecto de core.config.
        assert (await _query(sid))[_COUNT_KEY] == 2

        db.save_settings(sid, {"tolerances": {"berm_width": {"min": 4.0}}})
        assert (await _query(sid))[_COUNT_KEY] == 0

    async def test_row_berm_min_beats_session_tolerance(self):
        sid = _seed([_row("S-01", 1, berm_design=5.0, berm_min=7.0)])
        db.save_settings(sid, {"tolerances": {"berm_width": {"min": 4.0}}})
        assert (await _query(sid))[_COUNT_KEY] == 1

    async def test_missing_and_extra_rows_never_count(self):
        sid = _seed(
            [
                _row("S-01", 1, row_type="MISSING", berm_design=2.0, berm_min=7.0),
                _row("S-02", 2, row_type="EXTRA", berm_design=1.0, berm_min=7.0),
                _row("S-03", 3, berm_design=2.0, berm_min=7.0),
            ]
        )
        query = await _query(sid)
        assert query[_COUNT_KEY] == 1
        assert query["n_compared_benches"] == 1

    async def test_non_finite_and_boolean_design_values_are_ignored(self):
        sid = _seed(
            [
                _row("S-01", 1, berm_design=None, berm_min=7.0),
                _row("S-01", 2, berm_design=True, berm_min=7.0),
                _row("S-01", 3, berm_design=float("nan"), berm_min=7.0),
                _row("S-01", 4, berm_design=float("inf"), berm_min=7.0),
                _row("S-01", 5, berm_design=float("-inf"), berm_min=7.0),
                _row("S-01", 6, berm_design=2.0, berm_min=7.0),
            ]
        )
        assert (await _query(sid))[_COUNT_KEY] == 1

    async def test_level_filter_counts_only_filtered_rows(self):
        sid = _seed(
            [
                _row("S-01", 1, berm_design=2.0, berm_min=7.0, level="1000"),
                _row("S-02", 2, berm_design=3.0, berm_min=7.0, level="2000"),
                _row("S-03", 3, berm_design=8.0, berm_min=7.0, level="1000"),
            ]
        )
        assert (await _query(sid, level=["1000"]))[_COUNT_KEY] == 1
        assert (await _query(sid))[_COUNT_KEY] == 2

    async def test_counts_meaning_explains_the_key_and_rows_vs_sections(self):
        sid = _seed([_row("S-01", 1, berm_design=2.0, berm_min=7.0)])
        meaning = (await _query(sid))["counts_meaning"]
        assert _COUNT_KEY in meaning
        assert "bancos comparados" in meaning
        assert "secciones" in meaning

    async def test_catalog_describes_count_and_compared_denominator(self):
        tools = {t["function"]["name"]: t["function"] for t in openai_tools()}
        description = tools["query_results"]["description"]
        assert _COUNT_KEY in description
        assert (
            "precomputed percentages over the evaluable compared benches (MATCH rows"
            in description
        )


class TestTruncatedBermDesignSurvivesCompaction:
    def test_key_is_in_observation_preserve_keys(self):
        assert _COUNT_KEY in _OBSERVATION_PRESERVE_KEYS

    @pytest.mark.asyncio
    async def test_observation_content_keeps_count(self):
        sid = _seed(
            [
                _row("S-01", 1, berm_design=2.0, berm_min=7.0),
                _row("S-02", 2, berm_design=3.0, berm_min=7.0),
            ]
        )
        observation = await _query(sid)
        assert json.loads(_observation_content(observation))[_COUNT_KEY] == 2

    @pytest.mark.asyncio
    async def test_history_compaction_keeps_count(self):
        sid = _seed(
            [
                _row("S-01", 1, berm_design=2.0, berm_min=7.0),
                _row("S-02", 2, berm_design=3.0, berm_min=7.0),
                _row("S-03", 3, berm_design=8.0, berm_min=7.0),
            ]
        )
        observation = await _query(sid)
        messages = [
            {"role": "system", "content": "sistema"},
            {"role": "user", "content": "¿cuántos bancos tienen berma truncada?"},
            {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {
                        "id": "q-1",
                        "type": "function",
                        "function": {"name": "query_results", "arguments": "{}"},
                    }
                ],
            },
            {
                "role": "tool",
                "tool_call_id": "q-1",
                "content": _observation_content(observation),
            },
            {"role": "assistant", "content": "respuesta uno"},
            {"role": "user", "content": "otra pregunta"},
            {"role": "assistant", "content": "respuesta dos"},
            {"role": "user", "content": "última pregunta"},
            {"role": "assistant", "content": "respuesta final"},
        ]
        compacted = compact_messages(messages)
        # La compactación corta a 600 caracteres y añade "...[compacted]": no es JSON
        # válido, así que se verifica el par clave/valor serializado.
        content = compacted[3]["content"]
        assert f'"{_COUNT_KEY}":2' in content
