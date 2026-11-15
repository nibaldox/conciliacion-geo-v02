"""
Results tab: detailed compliance table with sorting and filtering.
"""
from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np
import pandas as pd
import streamlit as st

from ui.filters import apply_comparison_filters
from ui.filter_cache import _ensure_filter_values
from ui.instability_state import get_instability_crossing, get_instability_files

if TYPE_CHECKING:
    from core.instability_crossing import InstabilityCrossingResult

INSTABILITY_FILTER_KEY = "table_filter_instability"
INSTABILITY_FILTER_LABEL = "Solo bancos con inestabilidad"
UNEVALUATED_WARNING_SINGULAR = "Hay 1 fila banco-sección no evaluable; revisa la geometría y las advertencias de las inestabilidades."
UNEVALUATED_WARNING_PLURAL = "Hay {count} filas banco-sección no evaluables; revisa la geometría y las advertencias de las inestabilidades."


def render_tab_table() -> None:
    if not st.session_state.comparison_results:
        return

    sort_option = st.radio(
        "Orden de la tabla:",
        ["Por Sección (Vertical)", "Por Nivel (Horizontal)"],
        horizontal=True, key="table_sort")

    instability_on = bool(get_instability_files())
    comparisons = list(st.session_state.comparison_results)
    if instability_on:
        records = instability_records(comparisons, get_instability_crossing())
        _render_unevaluated_warning(records)
    else:
        records = comparisons

    df = pd.DataFrame(records)
    df = _apply_filters(df, instability_on=instability_on)
    df = _apply_sorting(df, sort_option)

    from ui.labels import DISPLAY_COLUMNS, highlight_status, select_display_columns
    cols_to_keep = select_display_columns(list(df.columns))
    df_display = _format_instability(df[cols_to_keep])
    df_display = df_display.rename(columns=DISPLAY_COLUMNS)
    df_display = _format_numeric(df_display)
    styled = df_display.style.map(
        highlight_status, subset=['Cumpl. H', 'Cumpl. Á', 'Cumpl. B'])
    st.dataframe(styled, width="stretch", height=400)

    _render_proposal_expander(df)


def instability_records(comparisons: list[dict],
                        crossing: InstabilityCrossingResult | None) -> list[dict]:
    flags = {} if crossing is None else {flag.row_index: flag for flag in crossing.bench_flags}
    records = []
    for index, row in enumerate(comparisons):
        flag = flags.get(index)
        records.append({
            **row,
            "instability_affected": None if flag is None else flag.affected,
            "instability_ids": None if flag is None else "; ".join(flag.instability_ids),
            "instability_overlap_m": None if flag is None else flag.overlap_m,
        })
    return records


def filter_instability_affected(records: list[dict]) -> list[dict]:
    return [record for record in records if _is_affected(record.get("instability_affected"))]


def affected_label(value: object) -> str:
    if isinstance(value, (bool, np.bool_)):
        return "Sí" if value else "No"
    return "—"


def ids_label(value: object) -> str:
    return value if isinstance(value, str) else "—"


def overlap_label(value: object) -> str:
    if value is None or pd.isna(value):
        return "—"
    return f"{float(value):.2f}"


def _render_proposal_expander(df: pd.DataFrame) -> None:
    from ui.tabs.profiles.proposal import (
        PROPOSAL_UNAVAILABLE_MESSAGE,
        build_proposed_rows,
        has_proposal,
    )

    rows = df.drop(columns=['sort_level'], errors='ignore').to_dict(
        orient="records")
    if not rows:
        return
    with st.expander("🧪 Propuesta (en validación) — Oficial vs Propuesta",
                     expanded=False):
        if has_proposal(rows):
            st.dataframe(
                pd.DataFrame(build_proposed_rows(rows, include_section=True)),
                use_container_width=True,
                hide_index=True,
            )
        else:
            st.info(PROPOSAL_UNAVAILABLE_MESSAGE)


# ---------------------------------------------------------------------------
# Private helpers
# ---------------------------------------------------------------------------

def _render_unevaluated_warning(records: list[dict]) -> None:
    unevaluated = sum(record["instability_affected"] is None for record in records)
    if unevaluated == 1:
        st.warning(UNEVALUATED_WARNING_SINGULAR)
    elif unevaluated:
        st.warning(UNEVALUATED_WARNING_PLURAL.format(count=unevaluated))


def _render_filter_widgets(instability_on: bool) -> tuple[dict[str, list], bool]:
    """Render the Excel-style filter multiselects and return active filter set.

    Pure UI helper (streamlit-coupled). The actual filtering is done
    by ui.filters.apply_comparison_filters to keep a single source of
    truth shared with the AI agent tab.
    """
    with st.expander("🔎 Filtros (Excel-style)", expanded=False):
        cols_filter = st.columns(4)
        fv = _ensure_filter_values()

        sel_sectors = cols_filter[0].multiselect(
            "Filtrar por Sector:", fv['sectors'], default=[], key="table_filter_sector")
        sel_levels = cols_filter[1].multiselect(
            "Filtrar por Nivel (Cota):", fv['levels'], default=[], key="table_filter_level")
        sel_sections = cols_filter[2].multiselect(
            "Filtrar por Sección:", fv['sections'], default=[], key="table_filter_section")
        sel_benches = cols_filter[3].multiselect(
            "Filtrar por Banco:", fv['benches'], default=[], key="table_filter_bench")
        only_instability = _render_instability_filter(instability_on)
    active = {
        "sector": list(sel_sectors),
        "level": list(sel_levels),
        "section": list(sel_sections),
        "bench": list(sel_benches),
    }
    return active, only_instability


def _render_instability_filter(instability_on: bool) -> bool:
    if not instability_on:
        st.session_state.pop(INSTABILITY_FILTER_KEY, None)
        return False
    return bool(st.checkbox(INSTABILITY_FILTER_LABEL, value=False, key=INSTABILITY_FILTER_KEY))


def _apply_filters(df: pd.DataFrame, *, instability_on: bool) -> pd.DataFrame:
    active, only_instability = _render_filter_widgets(instability_on)
    filtered_dicts = apply_comparison_filters(
        df.to_dict(orient="records"), active
    )
    if only_instability:
        filtered_dicts = filter_instability_affected(filtered_dicts)
    return pd.DataFrame(filtered_dicts) if filtered_dicts else df.iloc[0:0]


def _apply_sorting(df: pd.DataFrame, sort_option: str) -> pd.DataFrame:
    df['sort_level'] = pd.to_numeric(df['level'], errors='coerce').fillna(-9999)

    if "Por Nivel" in sort_option:
        df = df.sort_values(by=['sort_level', 'section'], ascending=[False, True])
        ordered = ['sector', 'level', 'section', 'bench_num']
    else:
        df = df.sort_values(by=['section', 'sort_level'], ascending=[True, False])
        ordered = ['sector', 'section', 'bench_num', 'level']

    rest = [c for c in df.columns if c not in ordered + ['sort_level', 'sort_bench']]
    return df[ordered + rest]


def _format_instability(df: pd.DataFrame) -> pd.DataFrame:
    formatters = {
        "instability_affected": affected_label,
        "instability_ids": ids_label,
        "instability_overlap_m": overlap_label,
    }
    out = df.copy()
    for column, formatter in formatters.items():
        if column in out.columns:
            out[column] = out[column].map(formatter)
    return out


def _format_numeric(df: pd.DataFrame) -> pd.DataFrame:
    numeric_cols = [
        'H. Diseño', 'H. Real', 'Desv. H',
        'Á. Diseño', 'Á. Real', 'Desv. Á',
        'B. Diseño', 'B. Real', 'B. Mínima',
        'B. Derrame', 'B. Efectiva',
        'Δ Cresta', 'Δ Pata',
    ]
    for col in numeric_cols:
        if col in df.columns:
            df[col] = df[col].apply(
                lambda x: f"{x:.2f}" if isinstance(x, (int, float)) and x is not None else x)
    return df


def _is_affected(value: object) -> bool:
    return isinstance(value, (bool, np.bool_)) and bool(value)
