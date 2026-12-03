"""
Results tab: compliance dashboard — simplified CUMPLE / NO CUMPLE.

Design principles:
- Binary status: CUMPLE or NO CUMPLE (no "FUERA DE TOLERANCIA").
- Clear KPIs: % cumplimiento por parámetro + promedio real.
- Map: dónde se cumple y dónde no (por sector).
"""
import math

import pandas as pd
import plotly.graph_objects as go
import plotly.express as px
import streamlit as st

from core import summarize_proposed
from ui.filter_cache import _ensure_filter_values
from ui.filters import apply_comparison_filters, collect_active_filters_from_session_state
from ui.tabs.blast_correlation.data import resolve_achievement_tolerances
from ui.tabs.blast_correlation.renderers import format_achievement_caption
from ui.tabs.dashboard_achievement import (
    achievement_pct_color,
    build_achievement_histograms,
    build_achievement_summary,
    build_parameter_breakdown_rows,
    build_sector_rows,
)
from ui.tabs.profiles.proposal import PROPOSAL_UNAVAILABLE_MESSAGE, has_proposal


def _finite_number(value) -> bool:
    if value is None or isinstance(value, bool):
        return False
    try:
        number = float(value)
    except (TypeError, ValueError):
        return False
    return math.isfinite(number)


def render_tab_dashboard(config: dict) -> None:
    results = st.session_state.comparison_results
    if not results:
        return

    with st.expander("🔎 Filtros", expanded=False):
        cols_filter = st.columns(4)
        fv = _ensure_filter_values()

        cols_filter[0].multiselect(
            "Filtrar por Sector:", fv['sectors'], default=[], key="dash_filter_sector")
        cols_filter[1].multiselect(
            "Filtrar por Nivel (Cota):", fv['levels'], default=[], key="dash_filter_level")
        cols_filter[2].multiselect(
            "Filtrar por Sección:", fv['sections'], default=[], key="dash_filter_section")
        cols_filter[3].multiselect(
            "Filtrar por Banco:", fv['benches'], default=[], key="dash_filter_bench")

    active = collect_active_filters_from_session_state(prefix="dash_filter")
    filtered_results = apply_comparison_filters(list(results), active)

    if not filtered_results:
        st.warning("⚠️ No hay resultados que coincidan con los filtros seleccionados.")
        return

    ct_tol = resolve_achievement_tolerances(
        (config or {}).get('tolerances', {}).get('crest_toe_deviation'))

    _render_global_kpi(filtered_results)
    _render_instability_summary(results)
    _render_proposal_kpi(filtered_results)
    _render_achievement_kpi(filtered_results, ct_tol)
    st.divider()
    _render_parameter_breakdown(filtered_results, ct_tol)
    st.divider()
    _render_sector_compliance_map(filtered_results, ct_tol)
    st.divider()
    _render_plan_view(filtered_results, config)
    st.divider()
    _render_deviation_histograms(filtered_results, config, ct_tol)


# ---------------------------------------------------------------------------
# Section 1: Global KPI
# ---------------------------------------------------------------------------

def _render_global_kpi(results) -> None:
    """Tarjeta grande con el cumplimiento global.

    El cumplimiento global es el promedio de los scores por perfil
    (section_score), donde cada perfil ya tiene un score ponderado
    (berma=60, ángulo=20, altura=20).
    """
    # Agrupar scores por sección
    section_scores: dict[str, list[float]] = {}
    n_bench_match = 0
    for r in results:
        sec_name = r.get('section', '')
        if sec_name not in section_scores:
            section_scores[sec_name] = []
        if r.get('type') == 'MATCH':
            n_bench_match += 1
            bench_score = r.get('bench_score')
            if _finite_number(bench_score):
                section_scores[sec_name].append(float(bench_score))

    # Score por sección = promedio de bench_score de sus bancos
    per_section_scores: list[float] = []
    for sec_name, scores in section_scores.items():
        if scores:
            per_section_scores.append(sum(scores) / len(scores))

    # Score global = promedio simple de los scores por sección
    global_score = (sum(per_section_scores) / len(per_section_scores)
                    if per_section_scores else None)
    pct = global_score  # Ya está en escala 0-100
    n_bench_evaluable = sum(len(scores) for scores in section_scores.values())

    # Contadores binarios para las tarjetas (cumple/no cumple por perfil)
    total_cumple = sum(1 for s in per_section_scores if s >= 70)
    no_cumple = len(per_section_scores) - total_cumple

    st.subheader("📊 Cumplimiento Global")
    st.caption(f"Promedio ponderado de {len(per_section_scores)} perfiles "
               f"(berma=60, ángulo=20, altura=20) · "
               f"{n_bench_evaluable} de {n_bench_match} bancos evaluables")

    cols = st.columns([1, 1, 1])
    has_score = pct is not None
    color = ("#888888" if not has_score
             else "green" if pct >= 70 else "orange" if pct >= 50 else "red")
    card_value = f"{pct:.1f}" if has_score else "sin dato"

    with cols[0]:
        st.markdown(
            f"<div style='text-align:center; padding:1.2rem; "
            f"background:rgba(0,140,60,0.1); border-radius:12px; border:2px solid {color};'>"
            f"<div style='font-size:{'3rem' if has_score else '1.6rem'}; font-weight:800; color:{color};'>"
            f"{card_value}</div>"
            f"<div style='font-size:0.9rem; color:#888;'>Score Global / 100</div>"
            f"</div>",
            unsafe_allow_html=True,
        )

    with cols[1]:
        st.markdown(
            f"<div style='text-align:center; padding:1.2rem; "
            f"background:rgba(0,100,0,0.08); border-radius:12px;'>"
            f"<div style='font-size:2.2rem; font-weight:700; color:green;'>"
            f"{total_cumple}</div>"
            f"<div style='font-size:0.9rem; color:#888;'>Perfiles CUMPLE (≥70)</div>"
            f"</div>",
            unsafe_allow_html=True,
        )

    with cols[2]:
        st.markdown(
            f"<div style='text-align:center; padding:1.2rem; "
            f"background:rgba(180,0,0,0.08); border-radius:12px;'>"
            f"<div style='font-size:2.2rem; font-weight:700; color:#B22222;'>"
            f"{no_cumple}</div>"
            f"<div style='font-size:0.9rem; color:#888;'>Perfiles NO CUMPLE</div>"
            f"</div>",
            unsafe_allow_html=True,
        )


# ---------------------------------------------------------------------------
# Section 1-bis: Resumen global de inestabilidades (informativo)
# ---------------------------------------------------------------------------

_INSTABILITY_WARNING_TEXT = {
    "INSTABILITY_NOT_SAMPLED": "inestabilidad no muestreada por ninguna sección",
    "ROW_WITHOUT_BENCH_GEOMETRY": "fila sin geometría de banco",
    "DECLARED_BENCH_LEVEL_MISMATCH": "discrepancia de banco declarado",
    "FLAT_INSTABILITY_GEOMETRY": "huellas sin rango Z suficiente: se muestran en planta, pero no permiten evaluar la afectación vertical",
    "UNEVALUABLE_FLAT_FOOTPRINT": "huella plana no evaluable: se muestra en planta, sin evaluar la afectación vertical de sus bancos",
}


def _instability_card(label: str, value: str, color: str = "#D81B60") -> None:
    st.markdown(
        f"<div style='text-align:center; padding:0.9rem; "
        f"background:rgba(216,27,96,0.08); border-radius:12px;'>"
        f"<div style='font-size:1.7rem; font-weight:700; color:{color};'>"
        f"{value}</div>"
        f"<div style='font-size:0.85rem; color:#888;'>{label}</div>"
        f"</div>",
        unsafe_allow_html=True,
    )


def _score_text(value) -> str:
    return f"{float(value):.1f}" if _finite_number(value) else "—"


def _render_instability_summary(comparisons) -> None:
    """Resumen de inestabilidades sobre el análisis completo, sin filtros.

    Solo informativo: no modifica el cumplimiento ni las filas recibidas.
    Sin archivos cargados no dibuja nada; con archivos pero sin análisis
    disponible muestra «no evaluado», nunca ceros.
    """
    from core.instability_crossing import summarize_instability_crossing
    from ui.instability_state import get_instability_crossing, get_instability_files

    files = get_instability_files()
    if not files:
        return
    result = get_instability_crossing()
    summary = summarize_instability_crossing(result, comparisons, files)

    st.subheader("🪨 Resumen global de inestabilidades")
    st.caption("Sobre el análisis completo, no sobre el filtrado del panel. "
               "Informativo: no modifica el cumplimiento.")
    if result is None or summary['status'] != 'AVAILABLE':
        st.info("Inestabilidades cargadas: análisis no evaluado todavía.")
        return

    cols = st.columns(4)
    with cols[0]:
        _instability_card("Archivos", f"{summary['n_files']}")
    with cols[1]:
        _instability_card("Polígonos", f"{summary['n_instabilities']}")
    with cols[2]:
        _instability_card("Área en planta (suma de huellas)",
                          f"{summary['plan_area_m2_total']:.1f} m²")
    with cols[3]:
        _instability_card("Secciones cruzadas", f"{summary['n_sections_crossed']}")

    cols = st.columns(3)
    with cols[0]:
        _instability_card("Filas banco-sección afectadas / evaluadas",
                          f"{summary['n_benches_affected']} de {summary['n_benches_evaluated']}")
    with cols[1]:
        _instability_card("Score medio afectados", _score_text(summary['mean_bench_score_affected']))
    with cols[2]:
        _instability_card("Score medio no afectados", _score_text(summary['mean_bench_score_unaffected']))

    st.caption("Filas banco-sección: incluye geometría de diseño cuando falta banco real; "
               "no equivale al total de bancos físicos.")
    st.caption("Área en planta: suma de huellas de los polígonos; no es área de talud ni unión.")
    if result.unsampled_instability_ids:
        st.caption("Sin secciones: " + ", ".join(result.unsampled_instability_ids))
    if result.warnings:
        st.warning("Advertencias de inestabilidades: "
                   + "; ".join(_INSTABILITY_WARNING_TEXT.get(code, code) for code in result.warnings)
                   + ".")


# ---------------------------------------------------------------------------
# Section 1a: Propuesta (en validación) — guided measurement, parallel KPI
# ---------------------------------------------------------------------------

def _render_proposal_kpi(results) -> None:
    """KPI «Propuesta (en validación)» junto al oficial, nunca 0 sin datos."""
    st.subheader("🧪 Propuesta (en validación)")
    if not has_proposal(results):
        st.info(PROPOSAL_UNAVAILABLE_MESSAGE)
        return

    summary = summarize_proposed(results)
    coverage = summary.get('coverage') or {}
    score = summary.get('proposed_global_score')
    n_evaluable = coverage.get('n_evaluable', 0)
    n_design = coverage.get('n_design_benches', 0)
    debt = summary.get('excavation_debt_area_m2')
    floor_counts = summary.get('floor_status_counts') or {}

    def _card(label, value, color="#888888"):
        st.markdown(
            f"<div style='text-align:center; padding:0.9rem; "
            f"background:rgba(123,31,162,0.08); border-radius:12px;'>"
            f"<div style='font-size:1.7rem; font-weight:700; color:{color};'>"
            f"{value}</div>"
            f"<div style='font-size:0.85rem; color:#888;'>{label}</div>"
            f"</div>",
            unsafe_allow_html=True,
        )

    score_color = ("#888888" if score is None
                   else "green" if score >= 70
                   else "orange" if score >= 50 else "#B22222")
    cols = st.columns(4)
    with cols[0]:
        _card("Puntaje global propuesta / 100",
              "sin dato" if score is None else f"{score:.1f}", score_color)
    with cols[1]:
        _card("Cobertura", f"{n_evaluable} de {n_design}", "#1565C0")
    with cols[2]:
        _card("Bancos partidos", f"{summary.get('n_split_benches', 0)}", "#6A1B9A")
    with cols[3]:
        debt_value = "sin dato" if debt is None else f"{float(debt):.1f}"
        _card("Deuda de excavación (m² en sección)", debt_value, "#E65100")

    floor_parts = []
    for status, label in (("CUMPLE", "CUMPLE"),
                          ("FUERA DE TOLERANCIA", "FUERA DE TOLERANCIA"),
                          ("NO CUMPLE", "NO CUMPLE"),
                          ("-", "sin medir")):
        n = floor_counts.get(status, 0)
        if n:
            floor_parts.append(f"{label}: {n}")
    floor_text = " · ".join(floor_parts) if floor_parts else "sin dato"
    st.caption(
        f"Cobertura: {n_evaluable} de {n_design} bancos de diseño evaluables · "
        f"Piso local (tolerancia ±0,5 m): {floor_text} · "
        "Los valores oficiales no cambian; la propuesta está en validación."
    )


# ---------------------------------------------------------------------------
# Section 1b: Logro Diseño — Cresta, Pata y Berma (métrica separada)
# ---------------------------------------------------------------------------

def _render_achievement_kpi(results, ct_tol: dict) -> None:
    """KPIs de Logro Diseño: global (parcial) + % estricto por elemento."""
    st.subheader("🎯 Logro Diseño — Cresta, Pata y Berma")
    summary = build_achievement_summary(results, ct_tol)
    if summary is None:
        st.info("Sin datos de logro evaluables (se requieren desviaciones de "
                "cresta/pata o estado de berma).")
        return

    def _card(label, pct, denom, color):
        value = "—" if denom == 0 else f"{pct}%"
        st.markdown(
            f"<div style='text-align:center; padding:1rem; "
            f"background:rgba(0,100,0,0.08); border-radius:12px;'>"
            f"<div style='font-size:2rem; font-weight:700; color:{color};'>"
            f"{value}</div>"
            f"<div style='font-size:0.85rem; color:#888;'>{label}</div>"
            f"</div>",
            unsafe_allow_html=True,
        )

    cols = st.columns(4)
    with cols[0]:
        pct = summary["global"]
        color = "green" if pct >= 70 else "orange" if pct >= 50 else "#B22222"
        _card("Logro Diseño Global (parcial)", pct, 1, color)
    with cols[1]:
        _card("Cresta CUMPLE estricto", summary["crest_pct"], summary["crest_denom"], achievement_pct_color(summary["crest_pct"], summary["crest_denom"]))
    with cols[2]:
        _card("Pata CUMPLE estricto", summary["toe_pct"], summary["toe_denom"], achievement_pct_color(summary["toe_pct"], summary["toe_denom"]))
    with cols[3]:
        _card("Berma CUMPLE estricto", summary["berm_pct"], summary["berm_denom"], achievement_pct_color(summary["berm_pct"], summary["berm_denom"]))

    coverage = summary.get("coverage") or {}
    n_available = coverage.get("n_available") or {}
    weight = coverage.get("weight_available_mean")
    weight_value = None
    if weight is not None:
        try:
            weight_value = float(weight)
        except (TypeError, ValueError):
            weight_value = None
    with_data = [label for key, label in (("crest", "cresta"), ("toe", "pata"), ("berm", "berma"))
                 if n_available.get(key)]
    without_data = [label for key, label in (("crest", "cresta"), ("toe", "pata"), ("berm", "berma"))
                    if not n_available.get(key)]
    partes = [f"{coverage.get('n_evaluable', 0)} de {coverage.get('n_rows', 0)} bancos evaluables"]
    if weight_value is not None:
        partes.append(f"peso disponible {weight_value:.2f} de 1.00")
    if with_data:
        partes.append("con dato: " + ", ".join(with_data))
    if without_data:
        partes.append("sin dato: " + ", ".join(without_data))
    st.caption("Cobertura logro diseño · " + " · ".join(partes))

    st.caption(
        format_achievement_caption(summary["ct_tol"])
        + " · El score global da 50% de crédito a FUERA DE TOLERANCIA; "
        "las tarjetas por elemento cuentan sólo CUMPLE estricto."
    )


# ---------------------------------------------------------------------------
# Section 2: Parameter breakdown (% cumplimiento + promedio real)
# ---------------------------------------------------------------------------

def _render_parameter_breakdown(results, ct_tol: dict) -> None:
    """Tabla clara: por cada parámetro, % cumplimiento y promedio real."""
    st.subheader("📋 Detalle por Parámetro")

    rows = build_parameter_breakdown_rows(results, ct_tol)
    df = pd.DataFrame(rows)
    st.dataframe(
        df,
        use_container_width=True,
        hide_index=True,
        column_config={
            '% Cumplimiento': st.column_config.TextColumn(width='small'),
        },
    )

    # Bar chart: CUMPLE vs NO CUMPLE (sin "FUERA DE TOLERANCIA")
    fig = go.Figure()
    fig.add_trace(go.Bar(
        name='CUMPLE', x=[r['Parámetro'] for r in rows],
        y=[r['Cumple'] for r in rows],
        marker_color='#2E7D32', text=[r['% Cumplimiento'] for r in rows],
        textposition='inside',
    ))
    fig.add_trace(go.Bar(
        name='NO CUMPLE', x=[r['Parámetro'] for r in rows],
        y=[r['No Cumple'] for r in rows],
        marker_color='#C62828', text=[str(v) for v in [r['No Cumple'] for r in rows]],
        textposition='inside',
    ))
    fig.update_layout(
        barmode='stack',
        title="Cumplimiento por Parámetro (binario)",
        height=300,
        margin=dict(l=20, r=20, t=40, b=20),
        legend=dict(orientation="h", yanchor="bottom", y=1.02, xanchor="right", x=1),
        showlegend=True,
    )
    st.plotly_chart(fig, use_container_width=True)


# ---------------------------------------------------------------------------
# Section 3: Sector compliance map (dónde se cumple, dónde no)
# ---------------------------------------------------------------------------

def _render_sector_compliance_map(results, ct_tol: dict) -> None:
    """Mapa por sector: cumplimiento geotécnico y Logro Diseño separados."""
    st.subheader("🗺️ Cumplimiento por Sector")

    sector_rows = build_sector_rows(results, ct_tol)
    if not sector_rows:
        st.info("No hay datos de sector disponibles.")
        return

    df_sectors = pd.DataFrame(sector_rows)
    df_disp = df_sectors.copy()
    df_disp["Logro Diseño (%)"] = df_disp["Logro Diseño (%)"].map(
        lambda v: "Sin datos" if v is None else v)
    st.dataframe(df_disp, use_container_width=True, hide_index=True)

    # Barras agrupadas: dos métricas separadas, nunca promediadas
    fig = go.Figure()
    fig.add_trace(go.Bar(
        name='Cumplimiento Geotécnico (%)',
        x=df_sectors['Sector'], y=df_sectors['% Cumplimiento'],
        marker_color='#2E7D32', textposition='outside',
        text=[f"{v:.0f}%" for v in df_sectors['% Cumplimiento']],
    ))
    logro = df_sectors[df_sectors['Logro Diseño (%)'].notna()]
    fig.add_trace(go.Bar(
        name='Logro Diseño (%)',
        x=logro['Sector'], y=logro['Logro Diseño (%)'],
        marker_color='#1565C0', textposition='outside',
        text=[f"{v:.0f}%" for v in logro['Logro Diseño (%)']],
    ))
    fig.update_layout(
        barmode='group',
        title="Cumplimiento Geotécnico vs Logro Diseño por Sector",
        yaxis_title="%", yaxis_range=[0, 105],
        height=380,
        margin=dict(l=20, r=20, t=40, b=20),
        legend=dict(orientation="h", yanchor="bottom", y=1.02, xanchor="right", x=1),
    )
    fig.add_hline(y=70, line_dash="dash", line_color="green",
                  annotation_text="Meta 70%", annotation_position="top left")
    st.plotly_chart(fig, use_container_width=True)


# ---------------------------------------------------------------------------
# Section 4: Plan view (perfiles en planta verde/rojo)
# ---------------------------------------------------------------------------

def _render_plan_view(results, config: dict) -> None:
    """Vista en planta: topografía STL real (Mesh3d gris) + perfiles por score.

    Fondo: malla STL de topografía real en gris neutro, con el máximo
    detalle razonable (full hasta 500k caras; high-detail 250k por encima).
    Líneas: cada perfil como segmento 3D verde (CUMPLE) o rojo (NO CUMPLE).

    Score por sección = media de bench_score (MATCH) o section_score
    canónico; verde si score >= 70, rojo si < 70.
    """
    from contextlib import nullcontext

    from ui.instability_state import get_instability_files
    from ui.tabs.dashboard_plan_view import (
        build_plan_view_figure,
        build_topo_profile_map,
        compute_section_status,
        ensure_plan_mesh_topo,
        plan_high_detail_needed,
        select_plan_mesh,
    )

    st.subheader("🗺️ Plano de Cumplimiento por Perfil")

    sections = st.session_state.get('sections', [])
    if not sections:
        st.info("No hay secciones disponibles para dibujar el plano.")
        return

    section_status = compute_section_status(results)

    mesh_topo = st.session_state.get('mesh_topo')
    decimated_mesh_topo = st.session_state.get('decimated_mesh_topo')

    spinner = (st.spinner("Preparando superficie de detalle...")
               if plan_high_detail_needed(mesh_topo, st.session_state)
               else nullcontext())
    with spinner:
        plan_mesh_topo = ensure_plan_mesh_topo(mesh_topo, st.session_state)

    mesh = select_plan_mesh(mesh_topo, decimated_mesh_topo, plan_mesh_topo)

    if mesh_topo is None:
        st.warning("⚠️ No hay STL topográfico real cargado; no se dibuja la superficie.")
    elif mesh is None:
        st.warning(
            "⚠️ La topografía no contiene geometría renderizable "
            "o no hay una malla optimizada disponible."
        )

    # Drape the compliance profiles on the real topographic surface using
    # the canonical cuts already computed in step 3 (profiles_topo in
    # parallel with processed_sections). No mesh cut is repeated here; a
    # section without a canonical profile is simply not drawn.
    profiles_topo = st.session_state.get('profiles_topo') or []
    processed_sections = st.session_state.get('processed_sections') or []
    profiles_by_name = build_topo_profile_map(processed_sections, profiles_topo)

    fig = build_plan_view_figure(mesh, sections, section_status,
                                 profiles_by_name=profiles_by_name,
                                 instability_files=get_instability_files())
    st.plotly_chart(fig, use_container_width=True)


# ---------------------------------------------------------------------------
# Section 5: Deviation histograms
# ---------------------------------------------------------------------------

def _render_deviation_histograms(results, config: dict, ct_tol: dict) -> None:
    """Histogramas de desviación con líneas de tolerancia."""
    st.subheader("📈 Distribución de Desviaciones")

    tol = config['tolerances']
    col1, col2, col3 = st.columns(3)

    with col1:
        devs_h = [r['height_dev'] for r in results if r['height_dev'] is not None]
        fig_h = go.Figure(go.Histogram(x=devs_h, nbinsx=15, marker_color='royalblue'))
        fig_h.update_layout(title="Desv. Altura (m)", height=300,
                            xaxis_title="Desviación (m)", yaxis_title="Frecuencia",
                            margin=dict(l=20, r=10, t=40, b=20))
        fig_h.add_vrect(
            x0=-tol['bench_height']['neg'], x1=tol['bench_height']['pos'],
            fillcolor="green", opacity=0.1, layer="below",
            annotation_text="CUMPLE", annotation_position="top left",
        )
        st.plotly_chart(fig_h, use_container_width=True)

    with col2:
        devs_a = [r['angle_dev'] for r in results if r['angle_dev'] is not None]
        fig_a = go.Figure(go.Histogram(x=devs_a, nbinsx=15, marker_color='forestgreen'))
        fig_a.update_layout(title="Desv. Ángulo (°)", height=300,
                            xaxis_title="Desviación (°)", yaxis_title="Frecuencia",
                            margin=dict(l=20, r=10, t=40, b=20))
        fig_a.add_vrect(
            x0=-tol['face_angle']['neg'], x1=tol['face_angle']['pos'],
            fillcolor="green", opacity=0.1, layer="below",
            annotation_text="CUMPLE", annotation_position="top left",
        )
        st.plotly_chart(fig_a, use_container_width=True)

    with col3:
        berm_vals = [r['berm_real'] for r in results
                     if r['berm_real'] is not None and r['berm_real'] > 0]
        if berm_vals:
            fig_b = go.Figure(go.Histogram(x=berm_vals, nbinsx=15, marker_color='#FF7F0E'))
            fig_b.update_layout(title="Ancho Berma (m)", height=300,
                                xaxis_title="Ancho (m)", yaxis_title="Frecuencia",
                                margin=dict(l=20, r=10, t=40, b=20))
            fig_b.add_vline(
                x=config['min_berm_width'], line_dash="dash", line_color="red",
                annotation_text="Mínimo", annotation_position="top right",
            )
            st.plotly_chart(fig_b, use_container_width=True)

    # Segunda fila: Δ Cresta y Δ Pata (Logro Diseño, tolerancia firmada)
    # ct_tol se resuelve una única vez en render_tab_dashboard y se propaga.
    hist_specs = build_achievement_histograms(results, ct_tol)
    cols_delta = st.columns(2)
    for col, spec in zip(cols_delta, hist_specs):
        with col:
            if not spec["values"]:
                st.info(f"Sin datos de {spec['title']}.")
                continue
            fig_d = go.Figure(go.Histogram(
                x=spec["values"], nbinsx=15, marker_color='#1565C0'))
            fig_d.update_layout(title=spec["title"], height=300,
                                xaxis_title="Desviación (m)", yaxis_title="Frecuencia",
                                margin=dict(l=20, r=10, t=40, b=20))
            fig_d.add_vrect(
                x0=spec["x0"], x1=spec["x1"],
                fillcolor="green", opacity=0.1, layer="below",
                annotation_text="CUMPLE", annotation_position="top left",
            )
            st.plotly_chart(fig_d, use_container_width=True)
