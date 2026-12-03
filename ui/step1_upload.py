"""
Step 1: Load design and topographic surfaces (STL/OBJ/PLY/DXF).
Renders the file upload widgets, 3D view, and plan/contour view.
"""
import hashlib
import logging
import os
import tempfile

import numpy as np
import plotly.graph_objects as go
import streamlit as st

from core import load_mesh, get_mesh_bounds, mesh_to_plotly, decimate_mesh
from core.config import DEFAULTS, VISUALIZATION
from ui.plots import draw_sections_on_figure, mesh_to_contour_data
from ui.state import invalidate_analysis_results

logger = logging.getLogger(__name__)


def build_mesh_cache_key(role: str, mesh, filename=None, filesize=None,
                         source_sha256=None) -> tuple:
    """Build a hashable identity key for a mesh decimation cache entry.

    ``st.cache_resource`` excludes underscore-prefixed arguments from its
    hash, so a decimated design mesh and a decimated topo mesh with the
    same ``target_faces`` would collide. The key keeps them apart: it
    carries the role (design vs topo), the source content digest, the mesh
    vertex and face counts and the originating file identity, so the entry
    changes whenever a new file or object is loaded. When no source digest
    is available (legacy / hot reload) the mesh object id is kept as a
    fallback identity.
    """
    vertices = getattr(mesh, 'vertices', None)
    faces = getattr(mesh, 'faces', None)
    source = source_sha256 if source_sha256 is not None else id(mesh)
    return (
        role,
        source,
        len(vertices) if vertices is not None else 0,
        len(faces) if faces is not None else 0,
        filename,
        filesize,
    )


def compute_file_sha256(path: str, chunk_size: int = 1024 * 1024) -> str:
    """SHA-256 hex digest of a file, read in chunks.

    Streams the file so a large STL is not loaded into memory twice: only
    the digest is exposed, never the file content.
    """
    digest = hashlib.sha256()
    with open(path, 'rb') as fh:
        while True:
            chunk = fh.read(chunk_size)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


@st.cache_resource(show_spinner=False)
def _cached_decimate(mesh_cache_key, _mesh, target_faces):
    return decimate_mesh(_mesh, target_faces=target_faces)


def render_step1(config: dict) -> None:
    """Render Paso 1: file upload + 3D and plan visualizations."""
    st.header("📁 Paso 1: Cargar Superficies STL / DXF")

    col1, col2 = st.columns(2)
    with col1:
        st.subheader("🔵 Superficie de Diseño")
        file_design = st.file_uploader(
            "Cargar Diseño (STL, OBJ, PLY, DXF)",
            type=["stl", "obj", "ply", "dxf"], key="design_file")
    with col2:
        st.subheader("🟢 Superficie Topográfica (As-Built)")
        file_topo = st.file_uploader(
            "Cargar Topografía (STL, OBJ, PLY, DXF)",
            type=["stl", "obj", "ply", "dxf"], key="topo_file")

    from ui.instability_upload import render_instability_upload
    render_instability_upload()

    has_meshes = st.session_state.mesh_design is not None and st.session_state.mesh_topo is not None

    if has_meshes:
        st.info("📦 Las superficies ya están cargadas en memoria. Puedes continuar al Paso 2 o subir nuevos archivos para reemplazarlas.")
        if st.button("🧹 Limpiar superficies cargadas", type="secondary"):
            st.cache_resource.clear()
            st.cache_data.clear()
            _clear_surface_state()
            st.session_state.step = 1
            st.rerun()

    # Load meshes if new files are uploaded
    if file_design and file_topo:
        d_changed = (st.session_state.get('mesh_design_file_name') != file_design.name or
                     st.session_state.get('mesh_design_file_size') != file_design.size)
        t_changed = (st.session_state.get('mesh_topo_file_name') != file_topo.name or
                     st.session_state.get('mesh_topo_file_size') != file_topo.size)

        if d_changed or t_changed or not has_meshes:
            _load_meshes(file_design, file_topo)

    if st.session_state.mesh_design is not None and st.session_state.mesh_topo is not None:
        _render_mesh_info()
        _render_3d_fragment()
        _render_contour_fragment(config)


# ---------------------------------------------------------------------------
# Private helpers
# ---------------------------------------------------------------------------

def _clear_surface_state() -> None:
    """Reset every surface mesh entry in session_state.

    Wipes the raw, decimated and high-detail plan meshes together with the
    file identity keys so a stale decimation can never leak across uploads
    or a session cleanup.
    """
    st.session_state.mesh_design = None
    st.session_state.mesh_topo = None
    st.session_state.bounds_design = None
    st.session_state.bounds_topo = None
    st.session_state.decimated_mesh_design = None
    st.session_state.decimated_mesh_topo = None
    st.session_state.plan_mesh_topo = None
    st.session_state.plan_mesh_topo_token = None
    st.session_state.mesh_design_file_name = None
    st.session_state.mesh_design_file_size = None
    st.session_state.mesh_topo_file_name = None
    st.session_state.mesh_topo_file_size = None
    st.session_state.mesh_design_source_sha256 = None
    st.session_state.mesh_topo_source_sha256 = None
    st.session_state['_3d_fig'] = None
    st.session_state['_contour_fig'] = None
    # The surfaces changed: no analysis result survives a cleanup.
    invalidate_analysis_results()


@st.fragment
def _render_3d_fragment() -> None:
    _build_or_get_3d_figure()
    _render_3d_view()


@st.fragment
def _render_contour_fragment(config: dict) -> None:
    _build_or_get_contour_figure(config)
    _render_contour_view(config)


def _render_mesh_info() -> None:
    col1, col2 = st.columns(2)
    with col1:
        bd = st.session_state.bounds_design
        if bd:
            st.success(f"✅ Diseño: {bd['n_faces']:,} caras, {bd['n_vertices']:,} vértices")
            st.caption(
                f"X: [{bd['xmin']:.1f}, {bd['xmax']:.1f}] | "
                f"Y: [{bd['ymin']:.1f}, {bd['ymax']:.1f}] | "
                f"Z: [{bd['zmin']:.1f}, {bd['zmax']:.1f}]")
    with col2:
        bt = st.session_state.bounds_topo
        if bt:
            st.success(f"✅ Topografía Real: {bt['n_faces']:,} caras, {bt['n_vertices']:,} vértices")
            st.caption(
                f"X: [{bt['xmin']:.1f}, {bt['xmax']:.1f}] | "
                f"Y: [{bt['ymin']:.1f}, {bt['ymax']:.1f}] | "
                f"Z: [{bt['zmin']:.1f}, {bt['zmax']:.1f}]")


def _load_meshes(file_design, file_topo) -> None:
    from pathlib import Path

    # New uploads invalidate the lazily built high-detail plan mesh.
    st.session_state.plan_mesh_topo = None
    st.session_state.plan_mesh_topo_token = None

    ext_d = Path(file_design.name).suffix
    ext_t = Path(file_topo.name).suffix
    f_design = f_topo = None
    try:
        with tempfile.NamedTemporaryFile(suffix=ext_d, delete=False) as f:
            f.write(file_design.read())
            f_design = f.name
        with tempfile.NamedTemporaryFile(suffix=ext_t, delete=False) as f:
            f.write(file_topo.read())
            f_topo = f.name

        digest_design = compute_file_sha256(f_design)
        digest_topo = compute_file_sha256(f_topo)

        with st.spinner("Cargando y decimando superficies..."):
            mesh_d = load_mesh(f_design)
            mesh_t = load_mesh(f_topo)
            
            st.session_state.mesh_design = mesh_d
            st.session_state.mesh_topo = mesh_t
            st.session_state.bounds_design = get_mesh_bounds(mesh_d)
            st.session_state.bounds_topo = get_mesh_bounds(mesh_t)

            # Pre-decimate meshes for Plotly 3D visualization. Design and
            # topo pass distinct cache keys so their decimations never
            # collide under the same target face count.
            st.session_state.decimated_mesh_design = _cached_decimate(
                build_mesh_cache_key("design", mesh_d, file_design.name,
                                     file_design.size, digest_design),
                mesh_d, DEFAULTS.target_faces_visual)
            st.session_state.decimated_mesh_topo = _cached_decimate(
                build_mesh_cache_key("topo", mesh_t, file_topo.name,
                                     file_topo.size, digest_topo),
                mesh_t, DEFAULTS.target_faces_visual)

            # Store cache keys
            st.session_state.mesh_design_file_name = file_design.name
            st.session_state.mesh_design_file_size = file_design.size
            st.session_state.mesh_topo_file_name = file_topo.name
            st.session_state.mesh_topo_file_size = file_topo.size
            st.session_state.mesh_design_source_sha256 = digest_design
            st.session_state.mesh_topo_source_sha256 = digest_topo

            # Both new meshes loaded correctly: only now is it safe to drop the
            # analysis derived from the previous surfaces. A failed upload keeps
            # the previous session intact (nothing above invalidated it).
            invalidate_analysis_results()
            # The workflow must never keep step 4 with stale analysis: with
            # sections present the user must re-run analysis (step 3), without
            # them go back to defining sections (step 2). Sections are kept.
            st.session_state.step = 3 if st.session_state.get('sections') else 2

    except Exception as e:
        logger.exception("Failed to load mesh")
        st.error("No se pudo cargar la malla STL/DXF. Revisa la consola para detalles.")
    finally:
        for tmp in (f_design, f_topo):
            if tmp and os.path.exists(tmp):
                os.unlink(tmp)


def _instability_layers() -> tuple[list, str]:
    from ui.instability_state import get_instability_files, instability_token

    return get_instability_files(), instability_token()


def _build_or_get_3d_figure() -> None:
    from ui.instability_traces import instability_plan_traces

    sections = st.session_state.get('sections') or []
    sections_key = tuple((s.name, tuple(s.origin), s.azimuth, s.length) for s in sections)
    instability_files, instability_key = _instability_layers()
    cache_key = (
        id(st.session_state.mesh_design),
        id(st.session_state.mesh_topo),
        sections_key,
        instability_key,
    )

    cached = st.session_state.get('_3d_fig')
    if cached and cached[0] == cache_key:
        return

    md = st.session_state.get('decimated_mesh_design') or _cached_decimate(
        build_mesh_cache_key(
            "design", st.session_state.mesh_design,
            st.session_state.get('mesh_design_file_name'),
            st.session_state.get('mesh_design_file_size'),
            st.session_state.get('mesh_design_source_sha256')),
        st.session_state.mesh_design, DEFAULTS.target_faces_visual)
    mt = st.session_state.get('decimated_mesh_topo') or _cached_decimate(
        build_mesh_cache_key(
            "topo", st.session_state.mesh_topo,
            st.session_state.get('mesh_topo_file_name'),
            st.session_state.get('mesh_topo_file_size'),
            st.session_state.get('mesh_topo_source_sha256')),
        st.session_state.mesh_topo, DEFAULTS.target_faces_visual)
    st.session_state.decimated_mesh_design = md
    st.session_state.decimated_mesh_topo = mt

    fig = go.Figure()
    fig.add_trace(mesh_to_plotly(md, "Diseño", "royalblue", 1.0))
    fig.add_trace(mesh_to_plotly(mt, "Topografía Real", "forestgreen", 1.0))
    fig.add_traces(instability_plan_traces(instability_files))

    if sections:
        bd = st.session_state.bounds_design
        zref = (bd['zmin'] + bd['zmax']) / 2
        draw_sections_on_figure(fig, sections, is_3d=True, zref=zref)

    fig.update_layout(
        scene=dict(
            aspectmode='data',
            xaxis_title='Este (m)', yaxis_title='Norte (m)', zaxis_title='Elevación (m)'),
        height=600, margin=dict(l=0, r=0, t=30, b=0),
        legend=dict(yanchor="top", y=0.99, xanchor="left", x=0.01),
    )
    st.session_state['_3d_fig'] = (cache_key, fig)


def _render_3d_view() -> None:
    with st.expander("🌐 Vista 3D de Superficies", expanded=False):
        cached = st.session_state.get('_3d_fig')
        if not cached:
            return
        st.plotly_chart(cached[1], width="stretch")


def _build_or_get_contour_figure(config: dict) -> None:
    from ui.instability_traces import instability_contour_traces

    grid_ref = config.get('grid_ref', VISUALIZATION.grid_ref)
    contour_surface = st.session_state.get('contour_surf', 'Diseño')
    contour_interval = st.session_state.get('contour_int', 15.0)
    contour_grid = st.session_state.get('contour_grid', VISUALIZATION.contour_resolution)
    instability_files, instability_key = _instability_layers()

    cache_key = (
        id(st.session_state.mesh_design),
        id(st.session_state.mesh_topo),
        grid_ref,
        contour_interval,
        int(contour_grid),
        contour_surface,
        instability_key,
    )

    cached = st.session_state.get('_contour_fig')
    if cached and cached[0] == cache_key:
        return

    fig_contour = go.Figure()

    if contour_surface in ("Diseño", "Ambas"):
        xi, yi, _, _, zig = mesh_to_contour_data(
            st.session_state.mesh_design, int(contour_grid))
        fig_contour.add_trace(go.Contour(
            x=xi, y=yi, z=zig,
            contours=dict(
                start=grid_ref,
                end=float(np.nanmax(zig)) if zig is not None else 100,
                size=contour_interval,
                showlabels=True,
                labelfont=dict(size=9, color='blue'),
                coloring='lines',
            ),
            line=dict(color='royalblue', width=1.0),
            showscale=False, name='Diseño',
            hovertemplate='E: %{x:.1f}<br>N: %{y:.1f}<br>Elev: %{z:.1f}m<extra>Diseño</extra>',
        ))

    if contour_surface in ("Topografía", "Ambas"):
        xi, yi, _, _, zig = mesh_to_contour_data(
            st.session_state.mesh_topo, int(contour_grid))
        fig_contour.add_trace(go.Contour(
            x=xi, y=yi, z=zig,
            contours=dict(
                start=grid_ref,
                end=float(np.nanmax(zig)) if zig is not None else 100,
                size=contour_interval,
                showlabels=True,
                labelfont=dict(size=9, color='green'),
                coloring='lines',
            ),
            line=dict(color='forestgreen', width=1.0),
            showscale=False, name='Topografía',
            hovertemplate='E: %{x:.1f}<br>N: %{y:.1f}<br>Elev: %{z:.1f}m<extra>Topo</extra>',
        ))

    fig_contour.add_traces(instability_contour_traces(instability_files))

    if st.session_state.sections:
        draw_sections_on_figure(fig_contour, st.session_state.sections, is_3d=False)

    fig_contour.update_layout(
        xaxis_title='Este (m)', yaxis_title='Norte (m)',
        yaxis=dict(scaleanchor='x', scaleratio=1),
        height=650, margin=dict(l=60, r=20, t=30, b=40),
        legend=dict(yanchor="top", y=0.99, xanchor="left", x=0.01),
    )
    st.session_state['_contour_fig'] = (cache_key, fig_contour)


def _render_contour_view(config: dict) -> None:
    with st.expander("🗺️ Vista en Planta — Curvas de Nivel", expanded=False):
        contour_cols = st.columns(3)
        contour_cols[0].selectbox(
            "Superficie", ["Diseño", "Topografía", "Ambas"], key="contour_surf")
        contour_cols[1].number_input(
            "Intervalo curvas (m)", value=15.0, min_value=1.0, step=1.0, key="contour_int")
        contour_cols[2].number_input(
            "Resolución grilla", value=VISUALIZATION.contour_resolution, min_value=100, max_value=2000,
            step=100, key="contour_grid")

        cached = st.session_state.get('_contour_fig')
        if not cached:
            return
        st.plotly_chart(cached[1], width="stretch")
