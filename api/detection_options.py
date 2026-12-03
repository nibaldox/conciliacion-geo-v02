"""Opciones de detección de una sesión: una sola lectura de ``settings["process"]``.

El pipeline (``POST /process``) y el mapa de calor (``GET /meshes/{id}/horizontal-deviation``)
construyen las mismas opciones con :func:`detection_options_from_settings`, de modo que un
ajuste guardado (resolución, umbrales de cara y berma, ancho máximo de berma y de banco único)
no pueda tener efecto en uno y no en el otro. Vive en ``api/`` y no importa routers.

Un valor guardado no finito, no numérico o ≤ 0 (una resolución fuera de
``[MIN_PROFILE_RESOLUTION_M, MAX_PROFILE_RESOLUTION_M]``, un umbral de cara o de berma > 90°)
es un 422 ``invalid_detection_setting: <ajuste>``, nunca un 500. Un bloque ``process`` ausente o
``None`` son los valores por defecto; uno que no es un mapa (texto, número, lista) es un 422
``invalid_detection_setting: process``.
"""

from __future__ import annotations

import math
from typing import Any, Mapping, Optional

from fastapi import HTTPException

from core.config import DETECTION
from core.section_cutter import MAX_PROFILE_RESOLUTION_M, MIN_PROFILE_RESOLUTION_M

__all__ = [
    "DETECTION_SETTING_MAP",
    "MAX_PROFILE_RESOLUTION_M",
    "MIN_PROFILE_RESOLUTION_M",
    "MAX_THRESHOLD_DEG",
    "cutter_resolution",
    "detection_options_from_settings",
    "extract_parameters_options",
    "saved_process_settings",
]

#: Upper bound (degrees) of ``face_threshold`` and ``berm_threshold``: the schema, the agent and
#: the CLI bound them to (0, 90], and a stored value is held to the same limit.
MAX_THRESHOLD_DEG = 90.0
_ANGLE_SETTINGS = frozenset({"face_threshold", "berm_threshold"})

#: ``settings["process"]`` key -> key of ``vars(DETECTION)``.
DETECTION_SETTING_MAP = {
    "resolution": "profile_resolution",
    "face_threshold": "face_threshold",
    "berm_threshold": "berm_threshold",
    "max_berm_width": "max_berm_width",
    "max_single_bench_width": "max_single_bench_width",
}


def _invalid(setting_key: str) -> HTTPException:
    return HTTPException(422, f"invalid_detection_setting: {setting_key}")


def _positive_finite(setting_key: str, raw: Any) -> float:
    if isinstance(raw, bool):  # ``float(True)`` is 1.0: a flag is not a width
        raise _invalid(setting_key)
    try:
        value = float(raw)
    except (TypeError, ValueError):
        raise _invalid(setting_key) from None
    if not math.isfinite(value) or value <= 0:
        raise _invalid(setting_key)
    return value


def saved_process_settings(settings: Any) -> Mapping[str, Any]:
    """The ``process`` block of a session's saved ``settings`` (``{}`` when there is none).

    ``None`` (settings or block) means "defaults". Anything else that is not a mapping is
    a 422 ``invalid_detection_setting: process``: the blob is JSON and can hold whatever
    was written straight into the database.
    """
    if settings is None:
        return {}
    if not isinstance(settings, Mapping):
        raise _invalid("process")
    block = settings.get("process")
    if block is None:
        return {}
    if not isinstance(block, Mapping):
        raise _invalid("process")
    return block


def detection_options_from_settings(process_settings: Optional[Mapping[str, Any]]) -> dict:
    """``vars(DETECTION)`` with the session's ``process`` settings applied.

    ``process_settings`` is the saved ``process`` block (the pipeline passes it already merged
    with the per-run overrides). ``None`` is the defaults; keys that are absent keep the
    ``core.config`` default; unknown keys are ignored. Raises ``HTTPException(422)`` for an
    invalid value or a block that is not a mapping.
    """
    options = vars(DETECTION).copy()
    if process_settings is None:
        return options
    if not isinstance(process_settings, Mapping):
        raise _invalid("process")
    settings = process_settings
    for setting_key, option_key in DETECTION_SETTING_MAP.items():
        if setting_key not in settings:
            continue
        value = _positive_finite(setting_key, settings[setting_key])
        if setting_key == "resolution" and not MIN_PROFILE_RESOLUTION_M <= value <= MAX_PROFILE_RESOLUTION_M:
            raise _invalid(setting_key)
        if setting_key in _ANGLE_SETTINGS and value > MAX_THRESHOLD_DEG:
            raise _invalid(setting_key)
        options[option_key] = value
    return options


def cutter_resolution(options: Mapping[str, Any]) -> Optional[float]:
    """Densification step to hand the cutters, or ``None`` when it is the cutter's own default.

    ``None`` means "do not pass it": the cutters then use ``DETECTION.profile_resolution`` through
    exactly the call they always had (``cutter(mesh, section)``), which keeps the default path
    byte-identical and the router-level monkeypatches of the cutters (two positional arguments)
    valid. A session that saved another step gets it on every cut.
    """
    value = options.get("profile_resolution")
    if value is None or float(value) == DETECTION.profile_resolution:
        return None
    return float(value)


def extract_parameters_options(options: Mapping[str, Any]) -> dict:
    """Keyword arguments of ``core.extract_parameters`` taken from ``options``.

    Always keywords: ``extract_parameters`` has ``design_benches`` between the thresholds and
    ``max_single_bench_width``, so positional calls are fragile.
    """
    return {
        "resolution": float(options["profile_resolution"]),
        "face_threshold": float(options["face_threshold"]),
        "berm_threshold": float(options["berm_threshold"]),
        "max_berm_width": float(options["max_berm_width"]),
        "max_single_bench_width": float(options["max_single_bench_width"]),
    }
