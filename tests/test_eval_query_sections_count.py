"""T02-c: ``query_results`` reports the real section count and keeps it in history.

``sections`` is a truncated list (``_MAX_SECTION_ENTRIES`` and the 4.000-byte
fit of ``_fit_query_payload``), so the copilot must read ``n_sections`` to know
how many distinct sections pass the filter; counting ``sections`` is wrong.
"""

from __future__ import annotations

import json
from typing import Any, Dict, List

import pytest

import api.database as db
from api.ai_agent_conversations import compact_messages
from api.ai_agent_handlers import _COUNTS_MEANING_QUERY, READ_HANDLERS
from core.ai_v2.agent.loop import _OBSERVATION_PRESERVE_KEYS, _observation_content
from core.ai_v2.agent.models import ResultQueryArgs
from core.compliance_status import STATUS_CUMPLE

_SECTIONS_KEY = "n_sections"
_BERM_KEY = "n_truncated_berm_design"
_COUNTS_MEANING_MAX_BYTES = 330


@pytest.fixture(autouse=True)
def _isolated(api_isolated_db):
    yield api_isolated_db


def _row(
    section: str,
    bench_num: int,
    *,
    row_type: str = "MATCH",
    section_score: float = 80.0,
) -> Dict[str, Any]:
    """Fila de comparación con forma de producción (mismo esquema que test_eval_truncated_berms)."""
    return {
        "section": section,
        "sector": "A",
        "bench_num": bench_num,
        "bench_num_topo": bench_num,
        "type": row_type,
        "level": "1000",
        "height_status": STATUS_CUMPLE,
        "angle_status": STATUS_CUMPLE,
        "berm_status": STATUS_CUMPLE,
        "section_status": STATUS_CUMPLE,
        "section_score": section_score,
        "berm_design": None,
    }


def _seed(rows: List[Dict[str, Any]]) -> str:
    sid = db.create_session()
    db.save_results(sid, rows)
    return sid


async def _query(sid: str, **kwargs: Any) -> Dict[str, Any]:
    return await READ_HANDLERS["query_results"](sid, ResultQueryArgs(**kwargs))


@pytest.mark.asyncio
class TestNSectionsCount:
    async def test_counts_distinct_sections_not_rows(self):
        sid = _seed(
            [
                _row("S-01", 1),
                _row("S-01", 2),
                _row("S-02", 3),
                _row("S-02", 4),
                _row("S-03", 5),
            ]
        )
        query = await _query(sid)
        assert query[_SECTIONS_KEY] == 3
        assert query["n_matched_rows"] == 5

    async def test_counts_all_sections_even_when_list_is_capped(self):
        sid = _seed([_row(f"S-{index:03d}", index) for index in range(1, 41)])
        query = await _query(sid)
        assert query[_SECTIONS_KEY] == 40
        assert len(query["sections"]) <= 30

    async def test_section_filter_counts_only_filtered_sections(self):
        sid = _seed(
            [
                _row("S-01", 1),
                _row("S-02", 2),
                _row("S-03", 3),
                _row("S-04", 4),
                _row("S-05", 5),
            ]
        )
        query = await _query(sid, section=["S-01", "S-02"])
        assert query[_SECTIONS_KEY] == 2

    async def test_missing_and_extra_rows_still_count_their_section(self):
        sid = _seed(
            [
                _row("S-01", 1, row_type="MISSING"),
                _row("S-02", 2, row_type="EXTRA"),
            ]
        )
        query = await _query(sid)
        assert query[_SECTIONS_KEY] == 2
        assert query["n_compared_benches"] == 0

    async def test_budget_keeps_at_least_27_section_entries(self):
        # Guarda contra más pérdida. Medido con puntajes no redondos (100·i/7):
        # 29 entradas antes de T02 (9a1d61d), 26 con T02 (b57add7), 27 con T02-c.
        # Los puntajes no redondos alargan cada entrada, como en producción.
        sid = _seed(
            [
                _row(f"S-{index:03d}", index, section_score=100.0 * index / 7)
                for index in range(1, 121)
            ]
        )
        query = await _query(sid)
        assert len(query["sections"]) >= 27, len(query["sections"])
        assert query[_SECTIONS_KEY] == 120


class TestCountsMeaningText:
    def test_counts_meaning_fits_the_byte_budget(self):
        size = len(_COUNTS_MEANING_QUERY.encode("utf-8"))
        assert size <= _COUNTS_MEANING_MAX_BYTES, size

    def test_counts_meaning_names_sections_and_berm_count(self):
        assert _SECTIONS_KEY in _COUNTS_MEANING_QUERY
        assert _BERM_KEY in _COUNTS_MEANING_QUERY

    def test_counts_meaning_drops_the_wrong_advice_about_sections(self):
        assert "usa la lista" not in _COUNTS_MEANING_QUERY
        assert "para contar secciones" not in _COUNTS_MEANING_QUERY


@pytest.mark.asyncio
class TestNSectionsSurvivesHistory:
    async def test_key_is_in_observation_preserve_keys(self):
        assert _SECTIONS_KEY in _OBSERVATION_PRESERVE_KEYS

    async def test_observation_content_keeps_count(self):
        sid = _seed([_row("S-01", 1), _row("S-02", 2), _row("S-03", 3)])
        observation = await _query(sid)
        assert json.loads(_observation_content(observation))[_SECTIONS_KEY] == 3

    async def test_history_compaction_keeps_count(self):
        sid = _seed([_row("S-01", 1), _row("S-02", 2), _row("S-03", 3)])
        observation = await _query(sid)
        messages = [
            {"role": "system", "content": "sistema"},
            {"role": "user", "content": "¿cuántas secciones hay con el filtro?"},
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
        # La compactación corta a 600 caracteres: se verifica el par serializado.
        content = compacted[3]["content"]
        assert f'"{_SECTIONS_KEY}":3' in content
