"""Opciones de detección de una sesión: una sola lectura de ``settings["process"]``.

El pipeline (``POST /process``) y el mapa de calor (``GET /meshes/{id}/horizontal-deviation``)
construyen las mismas opciones con :func:`detection_options_from_settings`, de modo que un
ajuste guardado (resolución, umbrales de cara y berma, ancho máximo de berma y de banco único)
no pueda tener efecto en uno y no en el otro. Vive en ``api/`` y no importa routers.

Un valor guardado no finito, no numérico o ≤ 0 (y una resolución fuera de
``[MIN_PROFILE_RESOLUTION_M, MAX_PROFILE_RESOLUTION_M]``) es un 422
``invalid_detection_setting: <ajuste>``, nunca un 500.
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
    "cutter_resolution",
    "detection_options_from_settings",
    "extract_parameters_options",
]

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


def detection_options_from_settings(process_settings: Optional[Mapping[str, Any]]) -> dict:
    """``vars(DETECTION)`` with the session's ``process`` settings applied.

    ``process_settings`` is the saved ``process`` block (the pipeline passes it already merged
    with the per-run overrides). Keys that are absent keep the ``core.config`` default; unknown
    keys are ignored. Raises ``HTTPException(422)`` for an invalid value.
    """
    options = vars(DETECTION).copy()
    settings = process_settings or {}
    for setting_key, option_key in DETECTION_SETTING_MAP.items():
        if setting_key not in settings:
            continue
        value = _positive_finite(setting_key, settings[setting_key])
        if setting_key == "resolution" and not MIN_PROFILE_RESOLUTION_M <= value <= MAX_PROFILE_RESOLUTION_M:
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
