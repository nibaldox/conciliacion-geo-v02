"""
Settings router — process settings and tolerance management.

Endpoints:
    GET  /settings   Return current settings merged with core defaults
    PUT  /settings   Update process and tolerance settings
"""

import math
from typing import Any, Dict, Optional

from fastapi import APIRouter, HTTPException, Request

import api.database as db
from api._async_db import run_db
import api.schemas as schemas
from core.config import BLAST, DETECTION, TOLERANCES as DEFAULT_TOLERANCES

router = APIRouter(prefix="/settings", tags=["settings"])


def _get_default_settings() -> dict:
    """Return default settings from core.config."""
    return {
        "process": {
            "resolution": DETECTION.profile_resolution,
            "face_threshold": DETECTION.face_threshold,
            "berm_threshold": DETECTION.berm_threshold,
        },
        "tolerances": {
            "bench_height": {
                "neg": DEFAULT_TOLERANCES.bench_height.get("neg", 2.0)
                if isinstance(DEFAULT_TOLERANCES.bench_height, dict)
                else DEFAULT_TOLERANCES.bench_height["neg"],
                "pos": DEFAULT_TOLERANCES.bench_height.get("pos", 2.0)
                if isinstance(DEFAULT_TOLERANCES.bench_height, dict)
                else DEFAULT_TOLERANCES.bench_height["pos"],
            },
            "face_angle": {
                "neg": DEFAULT_TOLERANCES.face_angle.get("neg", 5.0)
                if isinstance(DEFAULT_TOLERANCES.face_angle, dict)
                else DEFAULT_TOLERANCES.face_angle["neg"],
                "pos": DEFAULT_TOLERANCES.face_angle.get("pos", 5.0)
                if isinstance(DEFAULT_TOLERANCES.face_angle, dict)
                else DEFAULT_TOLERANCES.face_angle["pos"],
            },
            "berm_width": {
                "min": DEFAULT_TOLERANCES.berm_width.get("min", 7.0)
                if isinstance(DEFAULT_TOLERANCES.berm_width, dict)
                else DEFAULT_TOLERANCES.berm_width["min"],
            },
            "inter_ramp_angle": {
                "neg": DEFAULT_TOLERANCES.inter_ramp_angle.get("neg", 3.0)
                if isinstance(DEFAULT_TOLERANCES.inter_ramp_angle, dict)
                else DEFAULT_TOLERANCES.inter_ramp_angle["neg"],
                "pos": DEFAULT_TOLERANCES.inter_ramp_angle.get("pos", 2.0)
                if isinstance(DEFAULT_TOLERANCES.inter_ramp_angle, dict)
                else DEFAULT_TOLERANCES.inter_ramp_angle["pos"],
            },
            "overall_angle": {
                "neg": DEFAULT_TOLERANCES.overall_angle.get("neg", 2.0)
                if isinstance(DEFAULT_TOLERANCES.overall_angle, dict)
                else DEFAULT_TOLERANCES.overall_angle["neg"],
                "pos": DEFAULT_TOLERANCES.overall_angle.get("pos", 2.0)
                if isinstance(DEFAULT_TOLERANCES.overall_angle, dict)
                else DEFAULT_TOLERANCES.overall_angle["pos"],
            },
            "crest_toe_deviation": {
                "neg": DEFAULT_TOLERANCES.crest_toe_deviation.get("neg", 1.0)
                if isinstance(DEFAULT_TOLERANCES.crest_toe_deviation, dict)
                else DEFAULT_TOLERANCES.crest_toe_deviation["neg"],
                "pos": DEFAULT_TOLERANCES.crest_toe_deviation.get("pos", 1.0)
                if isinstance(DEFAULT_TOLERANCES.crest_toe_deviation, dict)
                else DEFAULT_TOLERANCES.crest_toe_deviation["pos"],
            },
        },
        "blast": {
            "rock_density_tm3": BLAST.rock_density_tm3,
            "height_fallback_m": BLAST.height_fallback_m,
            "sector_density": {},
        },
    }


# ---------------------------------------------------------------------------
# GET /settings
# ---------------------------------------------------------------------------


def _merged_settings_sync(session_id: str) -> Dict[str, Any]:
    """Return the session's stored settings deep-merged over core defaults.

    Shared by ``GET /settings`` and the agent ``get_settings`` tool. Only the
    ``process``/``tolerances``/``blast`` blocks of the defaults come back; any
    other stored key (e.g. ``blast_holes``) is never part of the result.
    """
    defaults = _get_default_settings()

    stored = db.get_settings(session_id)
    if not stored:
        return defaults

    # Deep merge: stored overrides defaults
    merged: Dict[str, Any] = {}
    for key in defaults:
        if key in stored:
            if isinstance(defaults[key], dict):
                # A corrupt (null / non-mapping) stored block is not exposed: the defaults stand.
                merged[key] = (
                    {**defaults[key], **stored[key]} if isinstance(stored[key], dict) else defaults[key]
                )
            else:
                merged[key] = stored[key]
        else:
            merged[key] = defaults[key]

    return merged


@router.get("")
async def get_settings(request: Request):
    """
    Return current settings merged with core defaults.

    DB values override defaults; any missing key falls back to the
    corresponding value from core.config.
    """
    session_id = await run_db(db.get_or_create_session, request.state.session_id)
    return await run_db(_merged_settings_sync, session_id)


# ---------------------------------------------------------------------------
# PUT /settings
# ---------------------------------------------------------------------------


@router.put("")
async def update_settings(request: Request, body: schemas.SettingsUpdate):
    """
    Update process, tolerance, and blast settings.

    Accepts partial updates — only keys present in the body are changed;
    other settings retain their current values. The ``blast`` block carries
    per-session drill & blast tunables (rock density ρ, height fallback)
    that drive the per-mass powder factor on ``GET /process/blast-correlation``.
    """
    session_id = await run_db(db.get_or_create_session, request.state.session_id)

    # Get existing settings or defaults
    existing = (await run_db(db.get_settings, session_id)) or _get_default_settings()

    # Merge incoming body into existing settings. ``exclude_unset=True``
    # keeps only fields the client actually sent, so a partial PUT (e.g.
    # ``{blast: {rock_density_tm3}}``) does not clobber previously stored
    # sibling keys with Pydantic schema defaults.
    body_dict = (
        body.model_dump(exclude_unset=True)
        if hasattr(body, "model_dump")
        else body.dict(exclude_unset=True)
    )

    if "process" in body_dict and body_dict["process"] is not None:
        if not isinstance(existing.get("process"), dict):  # missing, null or corrupt: start over
            existing["process"] = {}
        existing["process"].update(body_dict["process"])

    if "tolerances" in body_dict and body_dict["tolerances"] is not None:
        if not isinstance(existing.get("tolerances"), dict):  # missing, null or corrupt: start over
            existing["tolerances"] = {}
        incoming_tolerances = body_dict["tolerances"]
        incoming_crest_toe = incoming_tolerances.get("crest_toe_deviation")
        if isinstance(incoming_crest_toe, dict):
            for _key in ("neg", "pos"):
                if _key not in incoming_crest_toe:
                    raise HTTPException(
                        400, "crest_toe_deviation requires 'neg' and 'pos' values"
                    )
                try:
                    value = float(incoming_crest_toe[_key])
                except (TypeError, ValueError):
                    raise HTTPException(
                        400, f"crest_toe_deviation['{_key}'] must be a finite number"
                    )
                if not math.isfinite(value) or value < 0:
                    raise HTTPException(
                        400,
                        f"crest_toe_deviation['{_key}'] must be finite and >= 0",
                    )
        existing["tolerances"].update(incoming_tolerances)

    if "blast" in body_dict and body_dict["blast"] is not None:
        if not isinstance(existing.get("blast"), dict):  # missing, null or corrupt: start over
            existing["blast"] = {}
        # Reject non-positive sector densities up front: a ρ of 0/negative
        # would divide-by-zero inside compute_powder_factor. Keep the merge
        # wholesale (the web sends the full map on apply).
        incoming_blast = body_dict["blast"]
        if isinstance(incoming_blast.get("sector_density"), dict):
            for _sector, _rho in incoming_blast["sector_density"].items():
                try:
                    rho_val = float(_rho)
                except (TypeError, ValueError):
                    raise HTTPException(400, f"Invalid density for sector '{_sector}'")
                if not math.isfinite(rho_val) or rho_val <= 0:
                    raise HTTPException(400, f"Density for sector '{_sector}' must be positive")
        existing["blast"].update(incoming_blast)

    await run_db(db.save_settings, session_id, existing)

    return {"message": "Settings updated", "settings": existing}
