"""Build Plotly traces for mapped slope instabilities."""
from __future__ import annotations

from collections.abc import Iterable
from typing import Any

import numpy as np
import plotly.graph_objects as go
import shapely

from core.instability_import import InstabilityFile, InstabilityPolygon, plan_geometry

INSTABILITY_COLOR = "#D81B60"
INSTABILITY_LEGEND_NAME = "Inestabilidades"
INSTABILITY_LEGEND_GROUP = "instabilities"


def _hover(polygon: InstabilityPolygon, file: InstabilityFile) -> str:
    bench = f"{polygon.declared_bench_level:.0f}" if polygon.declared_bench_level is not None else "sin dato"
    patterns = ", ".join(file.pattern_ids) or "sin dato"
    return (f"<b>{polygon.instability_id}</b><br>Banco: {bench}<br>"
            f"Mallas: {patterns}<br>Área en planta: {polygon.plan_area_m2:.1f} m²<br>"
            f"Cota: {polygon.z_min:.1f} a {polygon.z_max:.1f} m<extra></extra>")


def _mesh(polygon: InstabilityPolygon, z_offset: float) -> go.Mesh3d | None:
    originals = np.asarray(polygon.vertices, dtype=float)
    triangles = shapely.constrained_delaunay_triangles(plan_geometry(polygon))
    coordinates: list[tuple[float, float, float]] = []
    indices: dict[tuple[float, float], int] = {}
    faces: list[tuple[int, int, int]] = []
    for triangle in triangles.geoms:
        face = []
        for x, y in list(triangle.exterior.coords)[:3]:
            key = (x, y)
            if key not in indices:
                nearest = int(np.argmin(np.sum((originals[:, :2] - [x, y]) ** 2, axis=1)))
                indices[key] = len(coordinates)
                coordinates.append((x, y, float(originals[nearest, 2] + z_offset)))
            face.append(indices[key])
        if len(set(face)) == 3 and triangle.area > 0:
            faces.append(tuple(face))
    if not faces:
        return None
    x, y, z = zip(*coordinates)
    i, j, k = zip(*faces)
    return go.Mesh3d(x=x, y=y, z=z, i=i, j=j, k=k, color=INSTABILITY_COLOR,
                     opacity=0.35, hoverinfo="skip", showlegend=False, flatshading=True,
                     name=INSTABILITY_LEGEND_NAME, legendgroup=INSTABILITY_LEGEND_GROUP)


def instability_plan_traces(files: Iterable[InstabilityFile] | None, *, z_offset: float = 0.0) -> list:
    traces = []
    for file in files if files is not None else ():
        for polygon in file.polygons:
            vertices = np.asarray(polygon.vertices, dtype=float)
            if not len(vertices) or not np.isfinite(vertices).all() or not np.isfinite(vertices[:, 2] + z_offset).all():
                continue
            ring = np.concatenate((vertices, vertices[:1]))
            traces.append(go.Scatter3d(
                x=ring[:, 0].tolist(), y=ring[:, 1].tolist(), z=(ring[:, 2] + z_offset).tolist(),
                mode="lines", line=dict(color=INSTABILITY_COLOR, width=5),
                hovertemplate=_hover(polygon, file), name=INSTABILITY_LEGEND_NAME,
                legendgroup=INSTABILITY_LEGEND_GROUP, showlegend=not traces,
            ))
            mesh = _mesh(polygon, z_offset)
            if mesh is not None:
                traces.append(mesh)
    return traces


def instability_contour_traces(files: Iterable[InstabilityFile] | None) -> list:
    traces = []
    for file in files if files is not None else ():
        for polygon in file.polygons:
            vertices = np.asarray(polygon.vertices, dtype=float)
            if not len(vertices) or not np.isfinite(vertices).all():
                continue
            ring = np.concatenate((vertices, vertices[:1]))
            traces.append(go.Scatter(
                x=ring[:, 0].tolist(), y=ring[:, 1].tolist(), mode="lines", fill="toself",
                line=dict(color=INSTABILITY_COLOR, width=2), fillcolor="rgba(216, 27, 96, 0.25)",
                hovertemplate=_hover(polygon, file), name=INSTABILITY_LEGEND_NAME,
                legendgroup=INSTABILITY_LEGEND_GROUP, showlegend=not traces,
            ))
    return traces


def add_instability_profile_band(fig: go.Figure, crossings_for_section: Iterable[Any] | None) -> None:
    added = False
    for crossing in crossings_for_section if crossings_for_section is not None else ():
        start, end, z_min, z_max = crossing.d_start, crossing.d_end, crossing.z_min, crossing.z_max
        if not np.isfinite([start, end, z_min, z_max]).all():
            continue
        fig.add_trace(go.Scatter(
            x=[start, end, end, start, start], y=[z_min, z_min, z_max, z_max, z_min],
            mode="lines", fill="toself", fillcolor="rgba(216, 27, 96, 0.18)",
            line=dict(color=INSTABILITY_COLOR, width=1, dash="dot"),
            hovertemplate=(f"<b>{crossing.instability_id}</b><br>"
                           f"Tramo en la sección: {crossing.length_m:.1f} m<br>"
                           f"Cota: {z_min:.1f} a {z_max:.1f} m<extra></extra>"),
            name=INSTABILITY_LEGEND_NAME, legendgroup=INSTABILITY_LEGEND_GROUP,
            showlegend=not added,
        ))
        added = True
