"""Fuente de topografía del servidor: malla completa o perfiles guardados (F3.2).

Los routers de proceso y exporte no leen la malla topo directamente: piden un
:class:`TopoSource` y cortan con ``source.cut(section)``.

* :class:`MeshTopoSource` corta la malla del servidor (camino heredado).
* :class:`StoredTopoSource` reconstruye el perfil denso desde los nodos de la
  etapa A que subió el navegador (``topo_profiles``) con
  ``finish_profile_from_nodes`` (etapa B), con paridad ≤ 1e-9 m frente a la malla.

Ambas devuelven ``ProfileCutDiagnostics``, igual que ``cut_mesh_with_section_diagnostics``.
Si faltan perfiles se lanza :class:`TopoProfilesMissing` (HTTP 409, C13); los
callers llaman ``require_sections`` **antes** de abrir el pool de hilos o de
marcar la sesión como ``processing`` para que el error llegue al cliente.
"""

from __future__ import annotations

import importlib
from types import MappingProxyType
from typing import Any, Callable, Iterable, Mapping, Optional, Protocol, Sequence, Union, runtime_checkable

import numpy as np
import trimesh
from fastapi import HTTPException

import api.database as db
from api.topo_local_contract import CUTTER_VERSION
from core.section_cutter import (
    ProfileCutDiagnostics,
    ProfileDensificationError,
    ProfileResult,
    SectionLine,
    finish_profile_from_nodes,
    section_wire,
)

#: Cortador por defecto de :class:`MeshTopoSource` (``"modulo:atributo"``).
DEFAULT_CUTTER = "core.section_cutter:cut_mesh_with_section_diagnostics"

Cutter = Union[str, Callable[[trimesh.Trimesh, SectionLine], ProfileCutDiagnostics]]


class TopoProfilesMissing(HTTPException):
    """Faltan perfiles locales para algunas secciones (C13, 409)."""

    def __init__(self, missing: Iterable[str]) -> None:
        names = list(missing)
        super().__init__(status_code=409, detail={"code": "topo_profiles_missing", "missing": names})
        self.missing = names


@runtime_checkable
class TopoSource(Protocol):
    """Origen del perfil de la topografía para una sección."""

    def cut(self, section: SectionLine) -> ProfileCutDiagnostics:
        ...

    def require_sections(self, sections: Sequence[SectionLine]) -> None:
        """Valida de una vez todas las secciones; lanza :class:`TopoProfilesMissing`."""
        ...


def _resolve_cutter(cutter: Cutter) -> Callable[[trimesh.Trimesh, SectionLine], ProfileCutDiagnostics]:
    """Resuelve el cortador en este instante (respeta ``monkeypatch.setattr``)."""
    if callable(cutter):
        return cutter
    module_name, _, attr = cutter.partition(":")
    if not module_name or not attr:
        raise ValueError(f"cutter must be a callable or 'module:attribute', got {cutter!r}")
    return getattr(importlib.import_module(module_name), attr)


class MeshTopoSource:
    """Corta la malla topo del servidor.

    ``cutter`` es un ``"modulo:atributo"`` que se resuelve **en cada llamada** (los
    monkeypatches de ``process.cut_mesh_with_section_diagnostics`` o de
    ``core.section_cutter`` siguen funcionando) o un callable ``(mesh, section)``;
    un router puede pasar ``lambda m, s: cut_mesh_with_section_diagnostics(m, s)``
    para resolver el nombre en su propio módulo.
    """

    def __init__(
        self,
        mesh: trimesh.Trimesh,
        cutter: Optional[Cutter] = None,
        resolution: Optional[float] = None,
    ) -> None:
        self.mesh = mesh
        self.cutter: Cutter = DEFAULT_CUTTER if cutter is None else cutter
        #: Paso de densificación (``process.resolution``). ``None`` = el del cortador
        #: (``DETECTION.profile_resolution``) y se llama con ``(mesh, section)`` como siempre.
        self.resolution = resolution

    @property
    def uses_default_cutter(self) -> bool:
        return self.cutter == DEFAULT_CUTTER

    def cut(self, section: SectionLine) -> ProfileCutDiagnostics:
        cutter = _resolve_cutter(self.cutter)
        if self.resolution is None:
            return cutter(self.mesh, section)
        return cutter(self.mesh, section, resolution=self.resolution)

    def require_sections(self, sections: Sequence[SectionLine]) -> None:
        return None  # la malla siempre puede cortar cualquier sección


class StoredTopoSource:
    """Perfiles guardados (nodos de la etapa A) de la topografía local de la sesión.

    Precarga **una vez** todas las filas vigentes de ``topo_profiles`` (huella
    registrada y ``cutter_version`` actual) en un mapa de solo lectura: ``cut`` no
    toca la base de datos, así que es seguro desde los hilos del pipeline. Las
    filas de otra versión del cortador o de otra huella cuentan como ausentes.
    """

    def __init__(
        self,
        session_id: str,
        *,
        cutter_version: str = CUTTER_VERSION,
        resolution: Optional[float] = None,
    ) -> None:
        record = db.get_topo_local(session_id)
        if record is None:
            raise HTTPException(status_code=404, detail={"code": "topo_local_not_registered"})
        self.session_id = session_id
        self.topo_sha256: str = record["sha256"]
        self.cutter_version = cutter_version
        #: Paso de densificación de la etapa B (``process.resolution``); ``None`` = el del cortador.
        #: Los nodos guardados no dependen de él: el navegador solo envía nodos.
        self.resolution = resolution
        rows = db.get_topo_profiles(session_id, self.topo_sha256, None, cutter_version=cutter_version)
        self.profiles: Mapping[str, Mapping[str, Any]] = MappingProxyType(dict(rows))
        for row in rows.values():
            for name in ("distances", "elevations"):
                row[name].flags.writeable = False

    def _missing(self, sections: Iterable[SectionLine]) -> list[str]:
        missing: dict[str, None] = {}
        for sec in sections:
            if section_wire(sec)["section_key"] not in self.profiles:
                missing.setdefault(sec.name, None)
        return list(missing)

    def require_sections(self, sections: Sequence[SectionLine]) -> None:
        missing = self._missing(sections)  # todas, antes de que haya trabajo en curso
        if missing:
            raise TopoProfilesMissing(missing)

    def cut(self, section: SectionLine) -> ProfileCutDiagnostics:
        row = self.profiles.get(section_wire(section)["section_key"])
        if row is None:
            raise TopoProfilesMissing([section.name])
        if row["status"] != "ok":
            return ProfileCutDiagnostics(None, tuple(row["warnings"]))
        # Copias propias: el cortador puede mutar y el arreglo guardado es de solo lectura.
        try:
            return finish_profile_from_nodes(
                np.array(row["distances"], dtype=float, copy=True),
                np.array(row["elevations"], dtype=float, copy=True),
                resolution=self.resolution,
            )
        except ProfileDensificationError:
            # Nodos con distancias absurdas (span no finito o gigante): la sección cuenta
            # como un corte fallido, igual que un fallo de la etapa A; nunca 500 ni bucle.
            return ProfileCutDiagnostics(None, ("section_cut_error",))


def cut_both(
    design_mesh: trimesh.Trimesh, topo_source: TopoSource, section: SectionLine
) -> tuple[Optional[ProfileResult], Optional[ProfileResult]]:
    """Equivalente de ``core.cut_both_surfaces`` con la topo tomada de una fuente.

    Devuelve ``(perfil_diseño, perfil_topo)``. Si ``topo_source.resolution`` no es ``None``
    (``process.resolution``), el diseño se corta con ese paso y la topo con
    ``topo_source.cut`` (que usa el mismo): ambos perfiles quedan al paso del pipeline. Con
    ``None`` es exactamente lo de siempre: con una :class:`MeshTopoSource` de cortador por
    defecto delega en ``core.cut_both_surfaces`` (resuelto por nombre en cada llamada, para
    respetar los monkeypatches de las pruebas existentes) y el diseño se corta sin ``resolution``.
    """
    import core

    resolution = getattr(topo_source, "resolution", None)
    if resolution is not None:
        topo_cut = topo_source.cut(section)  # si faltan perfiles, falla antes de cortar el diseño
        return core.cut_mesh_with_section(design_mesh, section, resolution=resolution), topo_cut.profile
    if isinstance(topo_source, MeshTopoSource) and topo_source.uses_default_cutter:
        return core.cut_both_surfaces(design_mesh, topo_source.mesh, section)
    topo_cut = topo_source.cut(section)  # si faltan perfiles, falla antes de cortar el diseño
    return core.cut_mesh_with_section(design_mesh, section), topo_cut.profile


def resolve_topo_source(
    session_id: str,
    load_mesh: Callable[[], trimesh.Trimesh],
    cutter: Optional[Cutter] = None,
    resolution: Optional[float] = None,
) -> TopoSource:
    """Precedencia: malla del servidor > registro local.

    ``load_mesh`` es la ``_load_mesh_from_db`` del router (cerrada sobre la sesión y
    ``'topo'``). Solo el 400 «topo mesh not uploaded» con registro local activa
    :class:`StoredTopoSource`; cualquier otro error se propaga igual que hoy.
    ``resolution`` (``process.resolution``) es el paso de densificación de ambas fuentes.
    """
    try:
        return MeshTopoSource(load_mesh(), cutter, resolution)
    except HTTPException as exc:
        if exc.status_code == 400 and exc.detail == "topo mesh not uploaded" and db.get_topo_local(session_id):
            return StoredTopoSource(session_id, resolution=resolution)
        raise
