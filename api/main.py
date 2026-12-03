"""
FastAPI application for Geotechnical Reconciliation (modular).
Routes are split across api/routers/ — this file wires them together.
"""

import asyncio
import errno
import logging
import os
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional

try:  # POSIX only: the cross-process startup lock (R29 F68D-01); Windows falls back to the worker count
    import fcntl
except ImportError:  # pragma: no cover - exercised by monkeypatching ``fcntl`` to ``None``
    fcntl = None  # type: ignore[assignment]

from fastapi import FastAPI, Request, Response
from fastapi.middleware.cors import CORSMiddleware

import api.database as db
from api.database import init_db, reset_stale_process_runs, cleanup_old_sessions, open_sentinel, close_sentinel, vacuum_if_fragmented
from api import dxf_uploads
from api._async_db import run_db
from api.ai_agent_conversations import CONVERSATION_TTL_HOURS
from api.middleware import install_health_endpoints, install_middleware
from api.middleware_auth import install_api_key_auth
from api.middleware_ratelimit import install_rate_limiter
from api.routers import ai, blast, instabilities, mapping, meshes, sections, process, export, settings, simulations, session, topo_local, topo_local_upload
from core.config import DEFAULTS, DEPLOY, STORAGE_MAINTENANCE

logger = logging.getLogger(__name__)

AI_CONVERSATION_CLEANUP_INTERVAL_S = 6 * 60 * 60
"""Period between background purges of expired AI conversations (6 hours)."""

# ── Logging setup (plain text locally, JSON in production) ────────────
logging.basicConfig(
    level=getattr(logging, DEPLOY.log_level.upper(), logging.INFO),
    format="%(asctime)s %(levelname)s %(name)s [%(funcName)s] %(message)s"
    if DEPLOY.log_format == "plain"
    else '{"ts":"%(asctime)s","lvl":"%(levelname)s","name":"%(name)s","msg":"%(message)s"}',
)


# ---------------------------------------------------------------------------
# Observability — Sentry (opt-in via SENTRY_DSN)
# ---------------------------------------------------------------------------
#
# The Sentry SDK is imported lazily so environments without the
# dependency still work. When SENTRY_DSN is unset (the default for
# local dev), this is a no-op. Set the env var in Render / CI to
# enable error capture + performance monitoring.

_SENTRY_DSN = os.environ.get("SENTRY_DSN", "").strip()
if _SENTRY_DSN:
    try:
        import sentry_sdk
        from sentry_sdk.integrations.fastapi import FastApiIntegration
        from sentry_sdk.integrations.starlette import StarletteIntegration

        sentry_sdk.init(
            dsn=_SENTRY_DSN,
            environment=os.environ.get("SENTRY_ENVIRONMENT", "production"),
            release=os.environ.get("SENTRY_RELEASE", "conciliacion-api@dev"),
            traces_sample_rate=float(os.environ.get("SENTRY_TRACES_SAMPLE_RATE", "0.1")),
            # Don't send PII (the user's mesh filenames contain
            # project names that the maintainer may not want
            # shared with Sentry's third-party processor).
            send_default_pii=False,
            integrations=[
                FastApiIntegration(),
                StarletteIntegration(),
            ],
        )
        logger.info("Sentry enabled (dsn host: %s)", _SENTRY_DSN.split("@")[-1])
    except ImportError:
        logger.warning("SENTRY_DSN set but sentry-sdk not installed; pip install sentry-sdk[fastapi]")
    except Exception as exc:  # noqa: BLE001 - best-effort telemetry init
        logger.warning("Failed to init Sentry: %s", exc)
else:
    logger.info("Sentry disabled (SENTRY_DSN not set)")


# ---------------------------------------------------------------------------
# Lifespan: init DB on startup, cleanup on shutdown
# ---------------------------------------------------------------------------

async def cleanup_pending_imports(stop: asyncio.Event):
    while not stop.is_set():
        try:
            await asyncio.wait_for(stop.wait(), timeout=60)
        except TimeoutError:
            pass
        if stop.is_set():
            break
        try:
            await run_db(dxf_uploads.cleanup_expired)
        except Exception:
            logger.exception("Pending-import cleanup failed; continuing")


async def cleanup_ai_conversations_periodic(stop: asyncio.Event):
    while not stop.is_set():
        try:
            await asyncio.wait_for(
                stop.wait(), timeout=AI_CONVERSATION_CLEANUP_INTERVAL_S
            )
        except TimeoutError:
            pass
        if stop.is_set():
            break
        try:
            await run_db(db.delete_old_ai_conversations, CONVERSATION_TTL_HOURS)
        except Exception:
            logger.exception("AI conversation purge failed; continuing")


async def _run_startup_vacuum() -> None:
    config = STORAGE_MAINTENANCE
    if not config.vacuum_on_startup:
        return
    try:
        result = await run_db(
            vacuum_if_fragmented,
            config.vacuum_min_free_ratio,
            config.vacuum_min_free_mb,
        )
    except Exception:
        logger.warning("Startup VACUUM raised; continuing startup", exc_info=True)
        return
    if result.get("status") == "failed":
        logger.warning("Startup VACUUM failed: %s", result)
    else:
        logger.info("Startup VACUUM: %s", result)


LIFESPAN_LOCK_SUFFIX = ".lifespan.lock"
"""Lock file next to the database shared by every server process that serves it."""

_LOCK_SHARED_WAIT_S = 10.0


def _lifespan_lock_path() -> Path:
    return Path(str(db.DB_PATH) + LIFESPAN_LOCK_SUFFIX)


def _reset_orphan_process_runs() -> None:
    """No pipeline thread of THIS process survives a restart: release what a previous one left busy."""
    try:
        count = reset_stale_process_runs()
        if count:
            logger.warning("Startup reset %d orphan running/processing session(s) to idle", count)
    except Exception:
        logger.exception("Startup process-status reset failed; continuing startup")


# flock errors that mean "another process holds the lock". Any other error means the filesystem
# cannot lock at all (NFSv3 without lockd, some FUSE/CIFS mounts, no lock support): no wait helps.
_LOCK_CONTENTION_ERRNOS = frozenset({errno.EAGAIN, errno.EWOULDBLOCK, errno.EACCES})


def _is_lock_contention(exc: OSError) -> bool:
    return isinstance(exc, BlockingIOError) or exc.errno in _LOCK_CONTENTION_ERRNOS


def _open_lifespan_lock() -> int:
    """Open the lock file read-write, or read-only when it already exists without write permission.

    ``flock`` locks through a read-only descriptor too, so a non-writable lock file (R30 F68E-02)
    must not disable the cross-process lock.
    """
    path = _lifespan_lock_path()
    try:
        return os.open(path, os.O_RDWR | os.O_CREAT, 0o644)
    except PermissionError:
        if not path.exists():
            raise
    logger.info("Lifespan lock file %s is not writable; locking it read-only", path)
    return os.open(path, os.O_RDONLY)


def _reset_without_cross_process_lock() -> None:
    """No lock proves that no other server process is alive: reset only with a single worker."""
    workers = DEPLOY.workers
    if workers <= 1:
        _reset_orphan_process_runs()
    else:
        logger.warning(
            "Startup reset of orphan runs skipped: no cross-process lock and %d workers configured", workers
        )


def _acquire_lifespan_lock() -> Optional[int]:
    """Take the startup lock, reset orphan runs only if no other server process is alive, keep it shared.

    The reset frees every busy session, which is only right when no other process serving
    the same database can own a live run (several uvicorn workers, an overlapped restart on
    a shared Docker volume; R29 F68D-01). So: an exclusive non-blocking ``flock`` on
    ``<DB_PATH>.lifespan.lock``; only the process that gets it resets, then it downgrades
    to a shared lock and keeps the descriptor open for the whole lifespan (the kernel
    drops it on exit or crash, so no stale lock survives). A process that does not get it
    does not reset and only takes the shared lock. Returns the descriptor to pass to
    :func:`_release_lifespan_lock`; ``None`` when no lock is held.

    Without ``fcntl`` (Windows), when the lock file cannot be opened, or when the filesystem
    refuses ``flock`` (R30 F68E-01: ``ENOLCK``, ``EOPNOTSUPP``, ...; only ``EAGAIN``,
    ``EWOULDBLOCK`` and ``EACCES`` mean a peer holds it), the reset runs only if a single
    worker is configured, and nothing waits for a peer.
    """
    fd: Optional[int] = None
    if fcntl is not None:
        try:
            fd = _open_lifespan_lock()
        except OSError:
            logger.warning("Cannot open the lifespan lock file %s", _lifespan_lock_path(), exc_info=True)
    if fd is None or fcntl is None:
        _reset_without_cross_process_lock()
        return None
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as exc:
        if not _is_lock_contention(exc):
            os.close(fd)
            logger.warning(
                "The lifespan lock %s cannot be locked on this filesystem (%s); no cross-process lock",
                _lifespan_lock_path(),
                exc,
            )
            _reset_without_cross_process_lock()
            return None
        logger.info(
            "Orphan runs not reset at startup: another server process holds %s",
            _lifespan_lock_path(),
        )
    else:
        _reset_orphan_process_runs()
    try:
        _lock_shared(fd)
    except BaseException:
        os.close(fd)
        raise
    return fd


def _lock_shared(fd: int) -> None:
    """Downgrade/take the shared lock; wait briefly for a peer that is mid-reset (exclusive).

    Only contention is waited for: a filesystem that refuses locks gives up at once.
    """
    assert fcntl is not None
    deadline = time.monotonic() + _LOCK_SHARED_WAIT_S
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
            return
        except OSError as exc:
            if not _is_lock_contention(exc):
                logger.warning("Could not take the shared lifespan lock (%s); continuing without it", exc)
                return
            if time.monotonic() >= deadline:
                logger.warning("Could not take the shared lifespan lock; continuing without it")
                return
            time.sleep(0.05)


def _release_lifespan_lock(fd: Optional[int]) -> None:
    if fd is None:
        return
    try:
        os.close(fd)  # closing the descriptor releases the flock
    except OSError:
        logger.warning("Could not close the lifespan lock", exc_info=True)


async def _run_startup_session_cleanup() -> None:
    try:
        count = await run_db(cleanup_old_sessions)
        logger.info("Startup session cleanup deleted %d sessions", count)
    except Exception:
        logger.exception("Startup session cleanup failed; continuing startup")


@asynccontextmanager
async def lifespan(app: FastAPI):
    init_db()
    lock_fd = _acquire_lifespan_lock()
    stop_cleanup = asyncio.Event()
    cleanup_task = None
    ai_conversations_task = None

    try:
        await _run_startup_session_cleanup()
        await _run_startup_vacuum()
        open_sentinel()
        await run_db(db.delete_old_ai_conversations, CONVERSATION_TTL_HOURS)
        cleanup_task = asyncio.create_task(cleanup_pending_imports(stop_cleanup))
        ai_conversations_task = asyncio.create_task(
            cleanup_ai_conversations_periodic(stop_cleanup)
        )
        yield
    finally:
        try:
            stop_cleanup.set()
            if cleanup_task is not None:
                await cleanup_task
            if ai_conversations_task is not None:
                await ai_conversations_task
            await run_db(dxf_uploads.cleanup_all)
            deleted = await run_db(cleanup_old_sessions)
            logger.info("Shutdown session cleanup deleted %d sessions", deleted)
        finally:
            try:
                close_sentinel()
            finally:
                _release_lifespan_lock(lock_fd)


app = FastAPI(
    title="Conciliación Geotécnica API",
    version="2.0.0",
    description="API para análisis de conciliación geotécnica: Diseño vs As-Built",
    lifespan=lifespan,
)


# ---------------------------------------------------------------------------
# Session middleware: X-Session-ID header → request.state.session_id
# ---------------------------------------------------------------------------

@app.middleware("http")
async def session_middleware(request: Request, call_next):
    session_id = request.headers.get("X-Session-ID")
    if not session_id:
        session_id = str(uuid.uuid4())
    request.state.session_id = session_id
    response: Response = await call_next(request)
    response.headers["X-Session-ID"] = session_id
    return response


# ---------------------------------------------------------------------------
# Body-size guard: reject oversized payloads before routers see them
# ---------------------------------------------------------------------------

_MAX_UPLOAD_BYTES = DEFAULTS.max_upload_mb * 1024 * 1024
_TOPO_LOCAL_PREFIX = "/api/v1/topo/local/"


@app.middleware("http")
async def body_size_middleware(request: Request, call_next):
    """Reject requests whose Content-Length exceeds max_upload_mb.

    Acts as a defense-in-depth check; FastAPI/Starlette will still enforce
    per-route limits via its own mechanisms.

    ``/api/v1/topo/local/`` is exempt: its routes read ``max_profile_body_mb`` on
    every request and answer ``profile_body_too_large`` in the C13 format.
    """
    if request.url.path.startswith(_TOPO_LOCAL_PREFIX):
        return await call_next(request)
    cl = request.headers.get("content-length")
    if cl and cl.isdigit() and int(cl) > _MAX_UPLOAD_BYTES:
        from fastapi.responses import JSONResponse

        return JSONResponse(
            status_code=413,
            content={
                "detail": (
                    f"Payload too large: {int(cl) / (1024 * 1024):.1f} MB "
                    f"exceeds limit of {DEFAULTS.max_upload_mb} MB"
                )
            },
        )
    return await call_next(request)


# ---------------------------------------------------------------------------
# CORS
# ---------------------------------------------------------------------------
# Default allow-list covers local dev (Streamlit :8501, Vite :5173, docker
# :80). Production deployments should set the CONCILIACION_CORS_ORIGINS env
# var to a comma-separated list of allowed origins. We do NOT use a wildcard
# with credentials=True — browsers reject that combination and it is also a
# CSRF risk.
_DEFAULT_CORS_ORIGINS = [
    "http://localhost:5173",
    "http://localhost:8501",
    "http://localhost:3000",
    "http://127.0.0.1:5173",
    "http://127.0.0.1:8501",
    "http://127.0.0.1:3000",
]
_cors_env = DEPLOY.cors_origins_env
_allow_origins = (
    [o.strip() for o in _cors_env.split(",") if o.strip()]
    if _cors_env
    else _DEFAULT_CORS_ORIGINS
)

install_api_key_auth(app)

app.add_middleware(
    CORSMiddleware,
    allow_origins=_allow_origins,
    allow_credentials=True,
    # Restrict methods to the ones actually used by the app (Web + Electron).
    # Wildcard "*" was a CSRF surface even with credentials restricted.
    allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"],
    # Restrict headers to what the frontend sends. Wildcard allowed arbitrary
    # client-defined headers which can be abused for cache-poisoning or
    # request-smuggling.
    allow_headers=[
        "Content-Type",
        "Authorization",
        "X-Session-ID",
        "X-API-Key",
        "Accept",
        "Origin",
        "Referer",
        "If-Match",
    ],
    expose_headers=[
        "X-Session-ID",
        "X-Conversation-Id",
        "Content-Disposition",
        "X-Export-Filters-Applied",
        "Retry-After",
    ],
)



# ---------------------------------------------------------------------------
# Health check (kept here — lightweight, no router needed)
# ---------------------------------------------------------------------------

@app.get("/api/v1/health")
def health():
    return {"status": "ok", "version": "2.0.0"}


# ---------------------------------------------------------------------------
# Production middleware (additive — request ID, access log, /ready /live,
# rate limiting). All opt-in via env vars; defaults preserve the original
# behaviour of local dev and the Streamlit workflow.
# ---------------------------------------------------------------------------

install_middleware(app, logger)
install_health_endpoints(
    app,
    is_ready=lambda: True,  # always ready when DB is up (init_db ran in lifespan)
)
install_rate_limiter(app)


# ---------------------------------------------------------------------------
# Routers — all mounted under /api/v1
# ---------------------------------------------------------------------------

app.include_router(meshes.router, prefix="/api/v1")
app.include_router(sections.router, prefix="/api/v1")
app.include_router(process.router, prefix="/api/v1")
app.include_router(blast.router, prefix="/api/v1")
app.include_router(export.router, prefix="/api/v1")
app.include_router(settings.router, prefix="/api/v1")
app.include_router(mapping.router, prefix="/api/v1")
app.include_router(ai.router, prefix="/api/v1")
app.include_router(simulations.router, prefix="/api/v1")
app.include_router(session.router, prefix="/api/v1")
app.include_router(instabilities.router, prefix="/api/v1")
app.include_router(topo_local.router, prefix="/api/v1")
app.include_router(topo_local_upload.router, prefix="/api/v1")


# ---------------------------------------------------------------------------
# Static mount: serve the React build at / when web/dist/ exists.
# This is the "portable" mode (Electron + sidecar) where the same process
# serves both the API and the SPA. Dev workflow (Vite on :5173) is
# unaffected because the React dev server runs separately.
# ---------------------------------------------------------------------------

from pathlib import Path
from fastapi.staticfiles import StaticFiles

_web_dist = Path(__file__).parent.parent / "web" / "dist"
if _web_dist.exists():
    app.mount("/", StaticFiles(directory=str(_web_dist), html=True), name="web")
