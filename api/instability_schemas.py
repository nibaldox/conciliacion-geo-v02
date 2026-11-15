"""Strict HTTP schemas for instability files, overlays, row bindings and storage states.

Pydantic v2 models only: no FastAPI, database or Streamlit imports. Every model forbids
unknown keys, rejects booleans where numbers are expected and never accepts NaN or Inf.
Fields have no defaults, so a missing key is a validation error instead of a fabricated value.
Validation messages are Spanish because they reach API users.
"""

from __future__ import annotations

import math
import re
import uuid
from typing import Annotated, Any, Literal

from pydantic import (
    AfterValidator,
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    StrictBool,
    StrictFloat,
    StrictInt,
    StrictStr,
    TypeAdapter,
    model_validator,
)

from api.instability_adapter import comparison_row_key

STORAGE_SCHEMA_VERSION = "instability-storage.v1"
MAX_MANIFEST_ENTRIES = 16
MIN_UNITS = 1
MAX_UNITS = 24

_HEX64 = re.compile(r"[0-9a-f]{64}")
_SUMMARY_METRICS = (
    "n_files", "n_instabilities", "plan_area_m2_total", "n_sections_crossed", "n_benches_affected",
    "n_benches_evaluated", "n_unsampled", "mean_bench_score_affected", "mean_bench_score_unaffected",
)


def _finite_number(value: Any) -> Any:
    """Reject bool and non-finite floats before the strict numeric union sees them."""
    if isinstance(value, bool):
        raise ValueError("booleano no admitido como número")
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError("número no finito")
    return value


def _non_negative(value: Any) -> Any:
    if value < 0:
        raise ValueError("debe ser mayor o igual que cero")
    return value


def _optional_non_negative(value: Any) -> Any:
    return None if value is None else _non_negative(value)


def _canonical_uuid(value: str) -> str:
    try:
        canonical = str(uuid.UUID(value))
    except ValueError as exc:
        raise ValueError("debe ser UUID canónico") from exc
    if canonical != value:
        raise ValueError("debe ser UUID canónico en minúsculas con guiones")
    return value


def _hex64(value: str) -> str:
    if not _HEX64.fullmatch(value):
        raise ValueError("debe ser hexadecimal minúscula de 64 caracteres")
    return value


def _units(value: int | None) -> int | None:
    if value is not None and not MIN_UNITS <= value <= MAX_UNITS:
        raise ValueError("unidades fuera de 1..24")
    return value


def _closed_ring(ring: list) -> list:
    if len(ring) < 4:
        raise ValueError("anillo con menos de 4 coordenadas")
    if ring[0] != ring[-1]:
        raise ValueError("anillo no cerrado")
    return ring


FiniteNumber = Annotated[StrictFloat | StrictInt, BeforeValidator(_finite_number)]
NonNegativeFinite = Annotated[FiniteNumber, AfterValidator(_non_negative)]
NonNegativeFiniteOrNone = Annotated[FiniteNumber | None, AfterValidator(_optional_non_negative)]
NonNegativeInt = Annotated[StrictInt, Field(ge=0)]
CountOrNone = Annotated[StrictInt | None, AfterValidator(_optional_non_negative)]
CanonicalUuid = Annotated[StrictStr, AfterValidator(_canonical_uuid)]
Hex64 = Annotated[StrictStr, AfterValidator(_hex64)]
Units = Annotated[StrictInt | None, AfterValidator(_units)]
XY = tuple[FiniteNumber, FiniteNumber]
XYZ = tuple[FiniteNumber, FiniteNumber, FiniteNumber]
Ring = Annotated[list[XY], AfterValidator(_closed_ring)]

BenchLevelSource = Literal["filename", "user"]
StorageState = Literal["CURRENT", "STALE", "NOT_AVAILABLE"]
EvaluationState = Literal["EVALUATED", "UNEVALUABLE", "AMBIGUOUS"]
SummaryStatus = Literal["AVAILABLE", "NOT_AVAILABLE"]


class _StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


# ---------------------------------------------------------------------------
# Manifest sent with uploads
# ---------------------------------------------------------------------------


class InstabilityManifestEntry(_StrictModel):
    units: Units
    bench_level: FiniteNumber | None


class InstabilityManifest(_StrictModel):
    entries: list[InstabilityManifestEntry] = Field(min_length=1, max_length=MAX_MANIFEST_ENTRIES)


MANIFEST_ENTRIES_ADAPTER = TypeAdapter(
    Annotated[list[InstabilityManifestEntry], Field(min_length=1, max_length=MAX_MANIFEST_ENTRIES)]
)


def parse_manifest_entries(payload: Any) -> list[InstabilityManifestEntry]:
    """Validate the raw JSON manifest array without wrapping it in an HTTP object."""
    return MANIFEST_ENTRIES_ADAPTER.validate_python(payload)


# ---------------------------------------------------------------------------
# Stored files
# ---------------------------------------------------------------------------


class InstabilityVersions(_StrictModel):
    importer: StrictStr
    crossing: StrictStr
    storage: StrictStr


class InstabilitySkipped(_StrictModel):
    entity_type: StrictStr
    layer: StrictStr
    reason: StrictStr


class InstabilityFileSummary(_StrictModel):
    id: CanonicalUuid
    source_file: StrictStr
    sha256: Hex64
    size_bytes: NonNegativeInt
    importer_version: StrictStr
    import_options: InstabilityManifestEntry
    phase: StrictStr | None
    pattern_ids: list[StrictStr]
    declared_units: StrictInt
    declared_bench_level: FiniteNumber | None
    bench_level_source: BenchLevelSource | None
    n_polygons: NonNegativeInt
    plan_area_m2_total: NonNegativeFinite
    warnings: list[StrictStr]
    skipped: list[InstabilitySkipped]
    uploaded_at: StrictStr | None


class InstabilityFilesResponse(_StrictModel):
    revision: Hex64
    files: list[InstabilityFileSummary]


# ---------------------------------------------------------------------------
# Plan and visual overlays
# ---------------------------------------------------------------------------


class InstabilityPlanPart(_StrictModel):
    exterior: Ring
    holes: list[Ring]


class InstabilityMesh(_StrictModel):
    vertices: list[XYZ] = Field(min_length=3)
    faces: list[tuple[StrictInt, StrictInt, StrictInt]] = Field(min_length=1)

    @model_validator(mode="after")
    def _faces_reference_existing_distinct_vertices(self) -> InstabilityMesh:
        count = len(self.vertices)
        for face in self.faces:
            if len(set(face)) != 3:
                raise ValueError("cara con índices repetidos")
            if any(not 0 <= index < count for index in face):
                raise ValueError("índice de cara fuera de rango")
        return self


class InstabilityPolygonOverlay(_StrictModel):
    file_id: CanonicalUuid
    instability_id: StrictStr
    source_file: StrictStr
    layer: StrictStr
    index: Annotated[StrictInt, Field(ge=1)]
    phase: StrictStr | None
    pattern_ids: list[StrictStr]
    declared_bench_level: FiniteNumber | None
    z_min: FiniteNumber
    z_max: FiniteNumber
    plan_area_m2: NonNegativeFinite
    vertices: list[XYZ] = Field(min_length=3)
    plan_parts: list[InstabilityPlanPart]
    mesh: InstabilityMesh | None

    @model_validator(mode="after")
    def _z_range_is_ordered(self) -> InstabilityPolygonOverlay:
        if self.z_min > self.z_max:
            raise ValueError("z_min mayor que z_max")
        return self


class InstabilityOverlayResponse(_StrictModel):
    revision: Hex64
    polygons: list[InstabilityPolygonOverlay]


# ---------------------------------------------------------------------------
# Crossings, bench flags and row bindings
# ---------------------------------------------------------------------------


class InstabilityCrossing(_StrictModel):
    section: StrictStr
    instability_id: StrictStr
    d_start: FiniteNumber
    d_end: FiniteNumber
    length_m: NonNegativeFinite
    z_min: FiniteNumber
    z_max: FiniteNumber

    @model_validator(mode="after")
    def _ranges_are_ordered(self) -> InstabilityCrossing:
        if self.d_start > self.d_end:
            raise ValueError("d_start mayor que d_end")
        if self.z_min > self.z_max:
            raise ValueError("z_min mayor que z_max")
        return self


class InstabilityBenchFlag(_StrictModel):
    row_index: NonNegativeInt
    row_key: StrictStr
    section: StrictStr
    bench_num: StrictInt
    row_type: StrictStr
    level: StrictStr
    affected: StrictBool
    instability_ids: list[StrictStr]
    overlap_m: NonNegativeFiniteOrNone
    declared_level_matches: StrictBool | None

    @model_validator(mode="after")
    def _hit_fields_agree_with_affected(self) -> InstabilityBenchFlag:
        if self.affected and (not self.instability_ids or self.overlap_m is None):
            raise ValueError("banco afectado sin cara o traslape")
        if not self.affected and (self.instability_ids or self.overlap_m is not None):
            raise ValueError("banco no afectado con cara o traslape")
        return self


class InstabilityRowIdentity(_StrictModel):
    section: StrictStr | None
    type: StrictStr | None
    bench_num: StrictInt | None
    bench_num_topo: StrictInt | None
    level: StrictStr | FiniteNumber | None


class InstabilityRowBinding(_StrictModel):
    row_index: NonNegativeInt
    row_key: StrictStr
    identity: InstabilityRowIdentity
    evaluation_state: EvaluationState

    @model_validator(mode="after")
    def _row_key_is_canonical_identity(self) -> InstabilityRowBinding:
        if self.row_key != comparison_row_key(self.identity.model_dump()):
            raise ValueError("row_key no coincide con la identidad canónica de la fila")
        return self


class InstabilitySummary(_StrictModel):
    status: SummaryStatus
    n_files: CountOrNone
    n_instabilities: CountOrNone
    plan_area_m2_total: NonNegativeFiniteOrNone
    n_sections_crossed: CountOrNone
    n_benches_affected: CountOrNone
    n_benches_evaluated: CountOrNone
    n_unsampled: CountOrNone
    mean_bench_score_affected: FiniteNumber | None
    mean_bench_score_unaffected: FiniteNumber | None

    @model_validator(mode="after")
    def _not_available_has_no_metrics(self) -> InstabilitySummary:
        if self.status == "NOT_AVAILABLE" and any(getattr(self, name) is not None for name in _SUMMARY_METRICS):
            raise ValueError("resumen NOT_AVAILABLE no puede tener métricas")
        return self


# ---------------------------------------------------------------------------
# Storage state (GET /crossing and POST /recompute)
# ---------------------------------------------------------------------------


class InstabilityStorageResponse(_StrictModel):
    storage_state: StorageState
    reasons: list[StrictStr]
    files_revision: Hex64
    analysis_revision: Hex64 | None
    fingerprint: Hex64 | None
    summary: InstabilitySummary | None
    bench_flags: list[InstabilityBenchFlag] | None
    crossings: list[InstabilityCrossing] | None
    row_bindings: list[InstabilityRowBinding] | None
    unsampled_instability_ids: list[StrictStr]
    warnings: list[StrictStr]
    versions: InstabilityVersions

    @model_validator(mode="after")
    def _payload_matches_storage_state(self) -> InstabilityStorageResponse:
        if self.storage_state == "CURRENT":
            if self.analysis_revision is None or self.fingerprint is None:
                raise ValueError("CURRENT requiere analysis_revision y fingerprint")
            if self.summary is None or self.summary.status != "AVAILABLE":
                raise ValueError("CURRENT requiere resumen AVAILABLE")
            if self.bench_flags is None or self.crossings is None or self.row_bindings is None:
                raise ValueError("CURRENT requiere flags, cruces y bindings")
            return self
        if any(value is not None for value in (self.fingerprint, self.summary, self.bench_flags,
                                               self.crossings, self.row_bindings)):
            raise ValueError(f"{self.storage_state} no publica instantánea vigente")
        if self.unsampled_instability_ids:
            raise ValueError(f"{self.storage_state} no publica inestabilidades sin muestrear")
        return self


# ---------------------------------------------------------------------------
# Preview and error envelopes
# ---------------------------------------------------------------------------


class InstabilityIssue(_StrictModel):
    index: NonNegativeInt
    source_file: StrictStr | None
    code: StrictStr
    message: StrictStr


class InstabilityPreviewFile(_StrictModel):
    index: NonNegativeInt
    file: InstabilityFileSummary | None
    overlay: list[InstabilityPolygonOverlay] | None
    issues: list[InstabilityIssue]
    can_apply: StrictBool

    @model_validator(mode="after")
    def _overlay_belongs_to_file_and_apply_needs_polygons(self) -> InstabilityPreviewFile:
        if self.overlay is not None and self.file is None:
            raise ValueError("overlay sin archivo")
        if self.file is not None and self.overlay is not None:
            if len(self.overlay) != self.file.n_polygons:
                raise ValueError("overlay no coincide con n_polygons del archivo")
            if any(polygon.file_id != self.file.id for polygon in self.overlay):
                raise ValueError("overlay de otro file_id")
        if self.can_apply and (self.file is None or not self.overlay):
            raise ValueError("aplicar requiere archivo y al menos un polígono")
        return self


class InstabilityPreviewResponse(_StrictModel):
    files: list[InstabilityPreviewFile]
    issues: list[InstabilityIssue]
    can_apply: StrictBool

    @model_validator(mode="after")
    def _apply_requires_every_file_to_apply(self) -> InstabilityPreviewResponse:
        if self.can_apply and (not self.files or not all(item.can_apply for item in self.files)):
            raise ValueError("aplicar requiere lote no vacío con todos los archivos aplicables")
        return self


class InstabilityErrorResponse(_StrictModel):
    code: StrictStr
    message: StrictStr
    issues: list[InstabilityIssue]
