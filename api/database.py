import sqlite3
import json
import uuid
import zlib
import tempfile
import os
import threading
import time
from collections import OrderedDict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, Optional, List, Dict, Any, Tuple

import numpy as np
import trimesh
from core import load_mesh
from core.config import DEPLOY
from api.byte_cache import ByteBudget, ByteLruCache, trimesh_nbytes

from api.topo_local_contract import PlanGrid, TopoLocalError, TopoLocalRegister, TpfItem
from api.topo_local_keys import configured_section_wires, expected_plan_grid

_DATA_DIR = Path(
    os.environ.get(
        "CONCILIACION_DATA_DIR",
        Path(__file__).parent.parent / "data",
    )
)
DB_PATH = _DATA_DIR / "conciliacion.db"


#: Seconds a connection waits for another writer before ``database is locked`` (sqlite3's
#: own default is 5). The server is one process with a thread pool, and several write
#: transactions are legitimately long (a mesh streamed into a blob, the one-shot results
#: commit, VACUUM): 5 s turned a plain wait into a 500 on the progress/status writes of a
#: running analysis, whose failure used to leave the session at ``running``. 30 s covers
#: those without hiding a real deadlock for long; the write transactions that depend on
#: the request payload (``save_topo_profiles``) were shortened instead of raising it more.
SQLITE_BUSY_TIMEOUT_S = DEPLOY.sqlite_busy_timeout_s


def get_connection() -> sqlite3.Connection:
    """Get a connection to the SQLite database."""
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(DB_PATH), timeout=DEPLOY.sqlite_busy_timeout_s)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


_MIB = 2**20


def _maintenance_result(
    status: str,
    reason: str,
    started: float,
    size_before_mb: Optional[float] = None,
    size_after_mb: Optional[float] = None,
    free_ratio: Optional[float] = None,
    free_mb: Optional[float] = None,
) -> Dict[str, Any]:
    return {
        "status": status,
        "reason": reason,
        "size_before_mb": size_before_mb,
        "size_after_mb": size_after_mb,
        "free_ratio": free_ratio,
        "free_mb": free_mb,
        "duration_s": round(time.perf_counter() - started, 3),
    }


def _threshold_skip_reason(
    free_ratio: float, free_mb: float, min_free_ratio: float, min_free_mb: float
) -> Optional[str]:
    if free_ratio < min_free_ratio:
        return "below_free_ratio_threshold"
    if free_mb < min_free_mb:
        return "below_free_mb_threshold"
    return None


def vacuum_if_fragmented(min_free_ratio: float, min_free_mb: float) -> Dict[str, Any]:
    """Compact the database when free pages exceed both thresholds.

    Runs ``VACUUM`` followed by ``wal_checkpoint(TRUNCATE)`` so the WAL file
    is truncated too. Never raises: SQLite and OS errors are reported as
    ``status="failed"`` with the exception class name as ``reason``.
    """
    started = time.perf_counter()
    path = Path(DB_PATH)
    if not path.exists():
        return _maintenance_result("skipped", "no_database", started)
    measured: Dict[str, float] = {}
    try:
        conn = get_connection()
        try:
            page_size = conn.execute("PRAGMA page_size").fetchone()[0]
            page_count = conn.execute("PRAGMA page_count").fetchone()[0]
            freelist_count = conn.execute("PRAGMA freelist_count").fetchone()[0]
            size_before_mb = os.path.getsize(path) / _MIB
            free_ratio = freelist_count / page_count if page_count else 0.0
            free_mb = freelist_count * page_size / _MIB
            measured.update(size_before_mb=size_before_mb, free_ratio=free_ratio, free_mb=free_mb)
            skip_reason = _threshold_skip_reason(free_ratio, free_mb, min_free_ratio, min_free_mb)
            if skip_reason is not None:
                return _maintenance_result(
                    "skipped",
                    skip_reason,
                    started,
                    size_before_mb=size_before_mb,
                    size_after_mb=size_before_mb,
                    free_ratio=free_ratio,
                    free_mb=free_mb,
                )
            conn.execute("VACUUM")
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
        finally:
            conn.close()
        size_after_mb = os.path.getsize(path) / _MIB
    except (sqlite3.Error, OSError) as exc:
        return _maintenance_result("failed", type(exc).__name__, started, **measured)
    return _maintenance_result(
        "vacuumed",
        "free_space_above_threshold",
        started,
        size_before_mb=measured["size_before_mb"],
        size_after_mb=size_after_mb,
        free_ratio=measured["free_ratio"],
        free_mb=measured["free_mb"],
    )


_SENTINEL_LOCK = threading.Lock()
_sentinel: Optional[sqlite3.Connection] = None
_sentinel_path: Optional[Path] = None


def open_sentinel() -> sqlite3.Connection:
    """Open (and keep) a process-wide connection bound to the current DB_PATH.

    Holding one connection open for the whole API lifespan prevents the
    last per-request connection from triggering ``sqlite3WalClose`` ->
    checkpoint (fsync) on every request, which on btrfs held the write
    lock past the busy timeout. Idempotent: repeated calls return the
    already-open sentinel; if the sentinel is bound to a stale DB_PATH it
    is closed first and reopened against the current path.
    """
    global _sentinel, _sentinel_path
    with _SENTINEL_LOCK:
        current = Path(DB_PATH)
        if _sentinel is not None and _sentinel_path == current:
            return _sentinel
        if _sentinel is not None:
            try:
                _sentinel.close()
            except sqlite3.Error:
                pass
            _sentinel = None
            _sentinel_path = None
        conn = get_connection()
        try:
            conn.execute("SELECT 1").fetchone()
        except BaseException:
            try:
                conn.close()
            except sqlite3.Error:
                pass
            _sentinel = None
            _sentinel_path = None
            raise
        _sentinel = conn
        _sentinel_path = current
        return conn


def close_sentinel() -> None:
    """Close the sentinel connection if open. Idempotent, never raises."""
    global _sentinel, _sentinel_path
    with _SENTINEL_LOCK:
        conn = _sentinel
        _sentinel = None
        _sentinel_path = None
    if conn is None:
        return
    try:
        conn.close()
    except sqlite3.Error:
        pass


def init_db():
    """Create tables if they don't exist."""
    conn = get_connection()
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS sessions (
            id TEXT PRIMARY KEY,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
            settings TEXT DEFAULT '{}',
            sections TEXT DEFAULT '[]',
            process_status TEXT DEFAULT 'idle',
            current_section INTEGER DEFAULT 0,
            total_sections INTEGER DEFAULT 0,
            completed_sections INTEGER DEFAULT 0,
            process_run_id TEXT
        );

        CREATE TABLE IF NOT EXISTS meshes (
            id TEXT PRIMARY KEY,
            session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
            type TEXT CHECK(type IN ('design', 'topo')),
            filename TEXT,
            data BLOB,
            n_vertices INTEGER,
            n_faces INTEGER,
            bounds TEXT,
            uploaded_at TEXT DEFAULT CURRENT_TIMESTAMP,
            import_options TEXT,
            import_report TEXT
        );

        CREATE TABLE IF NOT EXISTS mesh_arrays (
            mesh_id TEXT PRIMARY KEY REFERENCES meshes(id) ON DELETE CASCADE,
            format INTEGER NOT NULL,
            n_vertices INTEGER NOT NULL,
            n_faces INTEGER NOT NULL,
            vertices BLOB NOT NULL,
            faces BLOB NOT NULL,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS results (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
            section_name TEXT,
            data TEXT,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS extraction_cache (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
            section_name TEXT,
            type TEXT CHECK(type IN ('design', 'topo')),
            data TEXT,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(session_id, section_name, type)
        );

        CREATE TABLE IF NOT EXISTS blast_simulations (
            simulation_id TEXT PRIMARY KEY,
            session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
            configuration_json TEXT DEFAULT '{}',
            summary_json TEXT DEFAULT '{}',
            npz_path TEXT,
            npz_sha256 TEXT,
            engine_version TEXT,
            energy_mode TEXT,
            temporal_status TEXT,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );

        CREATE INDEX IF NOT EXISTS idx_blast_simulations_session
            ON blast_simulations(session_id);

        CREATE TABLE IF NOT EXISTS ai_conversations (
            conversation_id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            messages TEXT NOT NULL DEFAULT '[]',
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        );

        CREATE INDEX IF NOT EXISTS idx_ai_conversations_session
            ON ai_conversations(session_id);
    """)
    mesh_columns = {row["name"] for row in conn.execute("PRAGMA table_info(meshes)")}
    if "import_options" not in mesh_columns:
        conn.execute("ALTER TABLE meshes ADD COLUMN import_options TEXT")
    if "import_report" not in mesh_columns:
        conn.execute("ALTER TABLE meshes ADD COLUMN import_report TEXT")
    _ensure_settings_version_column(conn)
    _ensure_process_run_column(conn)
    _ensure_horizontal_deviation_results_table(conn)
    _ensure_topo_local_tables(conn)
    from api.instability_db import ensure_instability_schema

    ensure_instability_schema(conn)
    conn.commit()
    conn.close()


def _ensure_horizontal_deviation_results_table(conn: sqlite3.Connection) -> None:
    """Create the persisted 3D heatmap table on new and pre-existing databases."""
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS horizontal_deviation_results (
            id INTEGER PRIMARY KEY,
            session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
            sector TEXT NOT NULL,
            cache_key TEXT NOT NULL,
            params TEXT NOT NULL,
            payload BLOB NOT NULL,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(session_id, sector, cache_key)
        )
        """
    )


def _ensure_topo_local_tables(conn: sqlite3.Connection) -> None:
    """Create the local-topography tables (contract C5) on new and old databases.

    No mesh blob is stored: the topography file never leaves the browser.
    """
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS topo_local (
            session_id    TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
            sha256        TEXT NOT NULL,
            filename      TEXT NOT NULL,
            size_bytes    INTEGER NOT NULL,
            n_vertices    INTEGER NOT NULL,
            n_faces       INTEGER NOT NULL,
            bounds        TEXT NOT NULL,
            engine        TEXT NOT NULL,
            registered_at TEXT DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS topo_profiles (
            id             INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id     TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            topo_sha256    TEXT NOT NULL,
            section_key    TEXT NOT NULL,
            kind           TEXT NOT NULL CHECK(kind IN ('section','station')),
            section_name   TEXT,
            status         TEXT NOT NULL CHECK(status IN ('ok','failed')),
            warnings       TEXT NOT NULL DEFAULT '[]',
            n_nodes        INTEGER NOT NULL,
            nodes          BLOB,
            cutter_version TEXT NOT NULL,
            created_at     TEXT DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(session_id, topo_sha256, section_key)
        );

        CREATE TABLE IF NOT EXISTS topo_plan_grid (
            session_id  TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
            topo_sha256 TEXT NOT NULL,
            grid_key    TEXT NOT NULL,
            x0 REAL NOT NULL, y0 REAL NOT NULL, cell_m REAL NOT NULL,
            nx INTEGER NOT NULL, ny INTEGER NOT NULL,
            z BLOB NOT NULL,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
    """)


def _ensure_settings_version_column(conn: sqlite3.Connection) -> None:
    """Add ``sessions.settings_version`` to pre-existing databases.

    Idempotent and safe to call from both ``init_db`` and the read/write
    paths that may run against a database created before this column
    existed.
    """
    session_columns = {row["name"] for row in conn.execute("PRAGMA table_info(sessions)")}
    if "settings_version" not in session_columns:
        conn.execute(
            "ALTER TABLE sessions ADD COLUMN settings_version INTEGER NOT NULL DEFAULT 0"
        )


def _ensure_process_run_column(conn: sqlite3.Connection) -> None:
    """Add ``sessions.process_run_id`` (token of the run that owns the lock) to old databases."""
    session_columns = {row["name"] for row in conn.execute("PRAGMA table_info(sessions)")}
    if "process_run_id" not in session_columns:
        try:
            conn.execute("ALTER TABLE sessions ADD COLUMN process_run_id TEXT")
        except sqlite3.OperationalError as exc:
            # Another process (a second worker starting at the same time) added it first (R29 F68D-04).
            if "duplicate column name" not in str(exc).lower():
                raise


def create_session() -> str:
    """Create a new session and return its ID."""
    session_id = str(uuid.uuid4())
    conn = get_connection()
    conn.execute(
        "INSERT INTO sessions (id, settings, sections) VALUES (?, '{}', '[]')",
        (session_id,),
    )
    conn.commit()
    conn.close()
    return session_id


def get_or_create_session(session_id: Optional[str] = None) -> str:
    """Get existing session or create new one.

    If session_id is provided and exists, returns it.
    If session_id is provided but doesn't exist, creates a session with that exact ID.
    If no session_id is provided, creates a new session.
    """
    if session_id:
        conn = get_connection()
        try:
            row = conn.execute(
                "SELECT id FROM sessions WHERE id = ?", (session_id,)
            ).fetchone()
            if row:
                return session_id
            # session_id not found — create it explicitly
            conn.execute(
                "INSERT INTO sessions (id, settings, sections) VALUES (?, '{}', '[]') "
                "ON CONFLICT(id) DO NOTHING",
                (session_id,),
            )
            conn.commit()
            return session_id
        finally:
            conn.close()
    return create_session()


def session_exists(session_id: str) -> bool:
    conn = get_connection()
    try:
        row = conn.execute(
            "SELECT 1 FROM sessions WHERE id = ?", (session_id,)
        ).fetchone()
        return row is not None
    finally:
        conn.close()


def touch_session(session_id: str) -> None:
    conn = get_connection()
    try:
        conn.execute("UPDATE sessions SET updated_at = CURRENT_TIMESTAMP WHERE id = ?", (session_id,))
        conn.commit()
    finally:
        conn.close()


def cleanup_old_sessions(max_age_days: int | None = None) -> int:
    from core import config

    days = config.DEPLOY.session_ttl_days if max_age_days is None else max_age_days
    now = datetime.now(timezone.utc)
    cutoff = (now - timedelta(days=days)).strftime("%Y-%m-%d %H:%M:%S")
    empty_cutoff = (now - timedelta(hours=24)).strftime("%Y-%m-%d %H:%M:%S")
    conn = get_connection()
    try:
        conn.execute("BEGIN IMMEDIATE")
        predicate = """
            COALESCE(updated_at, created_at) < ?
               OR (COALESCE(updated_at, created_at) < ?
                   AND (sections IS NULL OR sections IN ('', '[]'))
                   AND (settings IS NULL OR settings IN ('', '{}'))
                   AND NOT EXISTS (SELECT 1 FROM meshes WHERE session_id = sessions.id)
                   AND NOT EXISTS (SELECT 1 FROM results WHERE session_id = sessions.id)
                   AND NOT EXISTS (SELECT 1 FROM topo_local WHERE session_id = sessions.id))
        """
        conn.execute(
            f"DELETE FROM ai_conversations WHERE session_id IN (SELECT id FROM sessions WHERE {predicate})",
            (cutoff, empty_cutoff),
        )
        cursor = conn.execute(f"DELETE FROM sessions WHERE {predicate}", (cutoff, empty_cutoff))
        conn.commit()
        return cursor.rowcount
    finally:
        conn.close()


def list_recent_sessions(limit: int) -> list[dict[str, Any]]:
    conn = get_connection()
    try:
        rows = conn.execute("""
            SELECT s.id AS session_id, s.created_at,
                   COALESCE(s.updated_at, s.created_at) AS last_used_at,
                   (SELECT filename FROM meshes m WHERE m.session_id = s.id AND m.type = 'design'
                    ORDER BY m.uploaded_at DESC, m.rowid DESC LIMIT 1) AS design_filename,
                   COALESCE(
                       (SELECT filename FROM meshes m WHERE m.session_id = s.id AND m.type = 'topo'
                        ORDER BY m.uploaded_at DESC, m.rowid DESC LIMIT 1),
                       (SELECT tl.filename FROM topo_local tl WHERE tl.session_id = s.id)
                   ) AS topo_filename,
                   CASE WHEN EXISTS (SELECT 1 FROM meshes m WHERE m.session_id = s.id AND m.type = 'topo')
                        THEN NULL
                        ELSE (SELECT tl.sha256 FROM topo_local tl WHERE tl.session_id = s.id)
                   END AS topo_sha256,
                   CASE WHEN json_valid(s.sections) THEN
                       CASE WHEN json_type(s.sections) = 'array' THEN json_array_length(s.sections) ELSE 0 END
                   ELSE 0 END AS n_sections,
                   (SELECT count(*) FROM results r WHERE r.session_id = s.id) AS n_results,
                   s.process_status
            FROM sessions s
            WHERE EXISTS (SELECT 1 FROM meshes m WHERE m.session_id = s.id)
               OR EXISTS (SELECT 1 FROM topo_local tl WHERE tl.session_id = s.id)
            ORDER BY COALESCE(s.updated_at, s.created_at) DESC, s.id
            LIMIT ?
        """, (limit,)).fetchall()
        return [dict(row) for row in rows]
    finally:
        conn.close()


# --- Horizontal deviation (3D heatmap) results ---

HORIZONTAL_DEVIATION_RESULTS_PER_SECTOR = 4


def save_horizontal_deviation(
    session_id: str,
    sector: str,
    cache_key: str,
    params: Dict[str, Any],
    payload: Dict[str, Any],
) -> None:
    """Upsert a computed 3D heatmap and keep the newest results per session and sector."""
    params_json = json.dumps(params, sort_keys=True, separators=(",", ":"))
    payload_blob = zlib.compress(
        json.dumps(payload, separators=(",", ":"), allow_nan=False).encode("utf-8")
    )
    conn = get_connection()
    try:
        conn.execute(
            "DELETE FROM horizontal_deviation_results "
            "WHERE session_id = ? AND sector = ? AND cache_key = ?",
            (session_id, sector, cache_key),
        )
        conn.execute(
            "INSERT INTO horizontal_deviation_results "
            "(session_id, sector, cache_key, params, payload) VALUES (?, ?, ?, ?, ?)",
            (session_id, sector, cache_key, params_json, payload_blob),
        )
        conn.execute(
            "DELETE FROM horizontal_deviation_results "
            "WHERE session_id = ? AND sector = ? AND id NOT IN ("
            "SELECT id FROM horizontal_deviation_results "
            "WHERE session_id = ? AND sector = ? ORDER BY id DESC LIMIT ?)",
            (
                session_id,
                sector,
                session_id,
                sector,
                HORIZONTAL_DEVIATION_RESULTS_PER_SECTOR,
            ),
        )
        conn.commit()
    finally:
        conn.close()


def get_latest_horizontal_deviation(session_id: str, sector: str) -> Optional[Dict[str, Any]]:
    """Return the newest persisted 3D heatmap of a session sector, or ``None``."""
    conn = get_connection()
    try:
        row = conn.execute(
            "SELECT cache_key, params, payload, created_at "
            "FROM horizontal_deviation_results "
            "WHERE session_id = ? AND sector = ? ORDER BY id DESC LIMIT 1",
            (session_id, sector),
        ).fetchone()
    finally:
        conn.close()
    if row is None:
        return None
    return _horizontal_deviation_from_row(row)


def list_horizontal_deviations(session_id: str, sector: str) -> List[Dict[str, Any]]:
    """Return every persisted 3D heatmap of a session sector, newest first."""
    conn = get_connection()
    try:
        rows = conn.execute(
            "SELECT cache_key, params, payload, created_at "
            "FROM horizontal_deviation_results "
            "WHERE session_id = ? AND sector = ? ORDER BY id DESC",
            (session_id, sector),
        ).fetchall()
    finally:
        conn.close()
    return [_horizontal_deviation_from_row(row) for row in rows]


def list_horizontal_deviation_metadata(session_id: str, sector: str) -> List[Dict[str, Any]]:
    conn = get_connection()
    try:
        rows = conn.execute(
            "SELECT cache_key, params, created_at FROM horizontal_deviation_results "
            "WHERE session_id = ? AND sector = ? ORDER BY id DESC", (session_id, sector)
        ).fetchall()
        return [{"cache_key": row["cache_key"], "params": json.loads(row["params"]),
                 "created_at": row["created_at"]} for row in rows]
    finally:
        conn.close()


def get_horizontal_deviation_by_key(session_id: str, sector: str, cache_key: str) -> Optional[Dict[str, Any]]:
    conn = get_connection()
    try:
        row = conn.execute(
            "SELECT cache_key, params, payload, created_at FROM horizontal_deviation_results "
            "WHERE session_id = ? AND sector = ? AND cache_key = ? ORDER BY id DESC LIMIT 1",
            (session_id, sector, cache_key),
        ).fetchone()
        return _horizontal_deviation_from_row(row) if row else None
    finally:
        conn.close()


def _horizontal_deviation_from_row(row: sqlite3.Row) -> Dict[str, Any]:
    return {
        "cache_key": row["cache_key"],
        "params": json.loads(row["params"]),
        "payload": json.loads(zlib.decompress(row["payload"]).decode("utf-8")),
        "created_at": row["created_at"],
    }


# --- Mesh operations ---


_MESH_BLOB_CHUNK_BYTES = 1024 * 1024
MESH_ARRAYS_FORMAT = 1


def save_mesh_arrays(mesh_id: str, mesh: trimesh.Trimesh) -> None:
    vertices = np.ascontiguousarray(mesh.vertices, dtype='<f8')
    faces = np.ascontiguousarray(mesh.faces, dtype='<i8')
    conn = get_connection()
    try:
        cur = conn.execute(
            "INSERT OR REPLACE INTO mesh_arrays (mesh_id, format, n_vertices, n_faces, vertices, faces) VALUES (?, ?, ?, ?, zeroblob(?), zeroblob(?))",
            (mesh_id, MESH_ARRAYS_FORMAT, len(vertices), len(faces), vertices.nbytes, faces.nbytes),
        )
        for column, array in (("vertices", vertices), ("faces", faces)):
            data = memoryview(array).cast('B')
            with conn.blobopen('mesh_arrays', column, cur.lastrowid) as blob:
                for start in range(0, len(data), _MESH_BLOB_CHUNK_BYTES):
                    blob.write(data[start:start + _MESH_BLOB_CHUNK_BYTES])
        conn.commit()
    finally:
        conn.close()


def load_mesh_arrays(mesh_id: str) -> Optional[trimesh.Trimesh]:
    conn = get_connection()
    try:
        row = conn.execute(
            "SELECT rowid, format, n_vertices, n_faces, length(vertices) AS vl, length(faces) AS fl FROM mesh_arrays WHERE mesh_id = ?", (mesh_id,)
        ).fetchone()
        if (row is None or row['format'] != MESH_ARRAYS_FORMAT
                or row['n_vertices'] < 0 or row['n_faces'] < 0
                or row['vl'] != row['n_vertices'] * 24 or row['fl'] != row['n_faces'] * 24):
            return None
        vertices = np.empty((row['n_vertices'], 3), dtype='<f8')
        faces = np.empty((row['n_faces'], 3), dtype='<i8')
        for column, array in (("vertices", vertices), ("faces", faces)):
            data = memoryview(array).cast('B')
            with conn.blobopen('mesh_arrays', column, row['rowid'], readonly=True) as blob:
                for start in range(0, len(data), _MESH_BLOB_CHUNK_BYTES):
                    data[start:start + _MESH_BLOB_CHUNK_BYTES] = blob.read(min(_MESH_BLOB_CHUNK_BYTES, len(data) - start))
        return trimesh.Trimesh(vertices=vertices, faces=faces, process=False)
    finally:
        conn.close()


def save_mesh(
    session_id: str,
    mesh_type: str,
    filename: str,
    data: Optional[bytes] = None,
    n_vertices: int = 0,
    n_faces: int = 0,
    bounds: Optional[Dict[str, float]] = None,
    import_options: Optional[Dict[str, Any]] = None,
    import_report: Optional[Dict[str, Any]] = None,
    data_path: Optional[str] = None,
    replace_local_topo: bool = False,
    invalidate_on_replace: bool = True,
) -> str:
    """Save a mesh file to the database. Returns mesh ID.

    Exactly one of ``data`` (bytes) or ``data_path`` (file streamed
    into SQLite via blobopen) must be provided.

    With ``replace_local_topo`` and ``mesh_type == "topo"`` the session's local
    topography record is deleted in the same transaction, together with
    everything derived from it (profiles, plan grid, heatmaps, results and
    extraction cache; C5 row "manual upload"): a session holds the server
    topography mesh OR the local record, never both. If the insert fails nothing
    is deleted. Without a record the session's analysis is left untouched.

    Replacing an existing mesh of the same type (``invalidate_on_replace``) also
    clears ``results``, ``extraction_cache`` and the persisted heatmaps in that
    transaction (bug B3): they derive from the surface that was just replaced.
    The FIRST mesh of a type leaves the analysis untouched.
    """
    if (data is None) == (data_path is None):
        raise ValueError("save_mesh requires exactly one of data or data_path")
    mesh_id = str(uuid.uuid4())
    conn = get_connection()
    try:
        conn.execute("BEGIN IMMEDIATE")
        # R27 F68A-01 / R28 F68AC-03: the running pipeline reads both surfaces (design and topography).
        _ensure_not_busy_in(conn, session_id)
        # Remove any existing mesh of same type for this session
        replaced = conn.execute(
            "DELETE FROM meshes WHERE session_id = ? AND type = ?", (session_id, mesh_type)
        )
        if replaced.rowcount > 0 and invalidate_on_replace:
            _invalidate_mesh_derived_in(conn, session_id)
        if replace_local_topo and mesh_type == "topo":
            cursor = conn.execute("DELETE FROM topo_local WHERE session_id = ?", (session_id,))
            if cursor.rowcount > 0:
                _clear_topo_derived_in(conn, session_id)
        if data_path is not None:
            blob_size = os.path.getsize(data_path)
            cur = conn.execute(
                "INSERT INTO meshes (id, session_id, type, filename, data, n_vertices, n_faces, bounds, import_options, import_report) VALUES (?, ?, ?, ?, zeroblob(?), ?, ?, ?, ?, ?)",
                (
                    mesh_id,
                    session_id,
                    mesh_type,
                    filename,
                    blob_size,
                    n_vertices,
                    n_faces,
                    json.dumps(bounds),
                    json.dumps(import_options) if import_options is not None else None,
                    json.dumps(import_report) if import_report is not None else None,
                ),
            )
            rowid = cur.lastrowid
            if rowid is None:
                raise ValueError("INSERT into meshes returned no rowid")
            with open(data_path, "rb") as src, conn.blobopen("meshes", "data", rowid) as blob:
                while chunk := src.read(_MESH_BLOB_CHUNK_BYTES):
                    blob.write(chunk)
        else:
            conn.execute(
                "INSERT INTO meshes (id, session_id, type, filename, data, n_vertices, n_faces, bounds, import_options, import_report) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    mesh_id,
                    session_id,
                    mesh_type,
                    filename,
                    data,
                    n_vertices,
                    n_faces,
                    json.dumps(bounds),
                    json.dumps(import_options) if import_options is not None else None,
                    json.dumps(import_report) if import_report is not None else None,
                ),
            )
        conn.execute(
            "UPDATE sessions SET updated_at = CURRENT_TIMESTAMP WHERE id = ?", (session_id,)
        )
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
    finally:
        conn.close()
    return mesh_id


def get_mesh(session_id: str, mesh_type: str) -> Optional[Dict[str, Any]]:
    """Get mesh info and data by session and type."""
    conn = get_connection()
    row = conn.execute(
        "SELECT id, type, filename, data, n_vertices, n_faces, bounds, uploaded_at, import_options, import_report FROM meshes WHERE session_id = ? AND type = ?",
        (session_id, mesh_type),
    ).fetchone()
    conn.close()
    if not row:
        return None
    return {
        "id": row["id"],
        "type": row["type"],
        "filename": row["filename"],
        "data": row["data"],
        "n_vertices": row["n_vertices"],
        "n_faces": row["n_faces"],
        "bounds": json.loads(row["bounds"]),
        "uploaded_at": row["uploaded_at"],
        "import_options": json.loads(row["import_options"]) if row["import_options"] else None,
        "import_report": json.loads(row["import_report"]) if row["import_report"] else None,
    }


def get_mesh_by_id(mesh_id: str) -> Optional[Dict[str, Any]]:
    """Get mesh by its ID."""
    conn = get_connection()
    row = conn.execute(
        "SELECT id, session_id, type, filename, data, n_vertices, n_faces, bounds, uploaded_at, import_options, import_report FROM meshes WHERE id = ?",
        (mesh_id,),
    ).fetchone()
    conn.close()
    if not row:
        return None
    return {
        "id": row["id"],
        "session_id": row["session_id"],
        "type": row["type"],
        "filename": row["filename"],
        "data": row["data"],
        "n_vertices": row["n_vertices"],
        "n_faces": row["n_faces"],
        "bounds": json.loads(row["bounds"]),
        "uploaded_at": row["uploaded_at"],
        "import_options": json.loads(row["import_options"]) if row["import_options"] else None,
        "import_report": json.loads(row["import_report"]) if row["import_report"] else None,
    }


@ByteLruCache(ByteBudget(DEPLOY.trimesh_cache_mb * _MIB), name="trimesh", sizer=trimesh_nbytes)
def get_trimesh_by_id(mesh_id: str) -> trimesh.Trimesh:
    """Get a mesh by ID, cached under a dedicated byte budget."""
    mesh = load_mesh_arrays(mesh_id)
    if mesh is not None:
        from core import config
        from core.section_index import get_face_grid_index
        if len(mesh.faces) >= config.SECTION_INDEX.min_faces:
            get_face_grid_index(mesh)
        return mesh
    conn = get_connection()
    row = conn.execute(
        "SELECT filename, data, import_options FROM meshes WHERE id = ?", (mesh_id,)
    ).fetchone()
    conn.close()
    if not row:
        raise ValueError(f"Mesh with ID {mesh_id} not found in database")
    
    filename = row["filename"]
    data = row["data"]
    
    suffix = Path(filename).suffix or ".stl"
    fd, tmp = tempfile.mkstemp(suffix=suffix)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        options = json.loads(row["import_options"]) if row["import_options"] else None
        if options and Path(filename).suffix.lower() == ".dxf":
            from core import import_dxf_surface
            mesh, _ = import_dxf_surface(tmp, layers=options.get("layers"), units=options.get("units"))
        else:
            mesh = load_mesh(tmp)
        from core import config
        from core.section_index import get_face_grid_index
        if len(mesh.faces) >= config.SECTION_INDEX.min_faces:
            get_face_grid_index(mesh)
        # Force evaluation to cache in-memory
        _ = mesh.vertices
        _ = mesh.faces
        return mesh
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def _invalidate_mesh_derived_in(conn: sqlite3.Connection, session_id: str) -> None:
    """Drop results, extraction cache and heatmaps of a session (caller's transaction).

    Local topography profiles and plan grid are kept: they derive from the local
    surface and the sections, not from the server meshes.
    """
    conn.execute("DELETE FROM horizontal_deviation_results WHERE session_id = ?", (session_id,))
    _invalidate_analysis_in(conn, session_id)


def delete_mesh(mesh_id: str) -> bool:
    """Delete a mesh by ID. Returns True if deleted.

    The analysis derived from the session's surfaces (results, extraction cache,
    heatmaps) is invalidated in the same transaction (bug B3).
    """
    conn = get_connection()
    try:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT session_id, type FROM meshes WHERE id = ?", (mesh_id,)).fetchone()
        if row is not None and row["session_id"] is not None:
            _ensure_not_busy_in(conn, row["session_id"])  # R27 F68A-01 / R28 F68AC-03: design and topo
        cursor = conn.execute("DELETE FROM meshes WHERE id = ?", (mesh_id,))
        deleted = cursor.rowcount > 0
        if deleted and row is not None and row["session_id"] is not None:
            _invalidate_mesh_derived_in(conn, row["session_id"])
        conn.commit()
        return deleted
    except BaseException:
        conn.rollback()
        raise
    finally:
        conn.close()


def get_all_meshes(session_id: str) -> List[Dict[str, Any]]:
    """Get all meshes for a session (without BLOB data)."""
    conn = get_connection()
    rows = conn.execute(
        "SELECT id, type, filename, n_vertices, n_faces, bounds, uploaded_at, import_report FROM meshes WHERE session_id = ?",
        (session_id,),
    ).fetchall()
    conn.close()
    return [
        {
            "id": r["id"],
            "type": r["type"],
            "filename": r["filename"],
            "n_vertices": r["n_vertices"],
            "n_faces": r["n_faces"],
            "bounds": json.loads(r["bounds"]),
            "uploaded_at": r["uploaded_at"],
            "import_report": json.loads(r["import_report"]) if r["import_report"] else None,
        }
        for r in rows
    ]


def get_all_meshes_with_local(session_id: str) -> List[Dict[str, Any]]:
    """``get_all_meshes`` plus a synthetic topo row for a local registration.

    The row (``id = 'local:<sha256>'``, ``source = 'local'``) is added only when
    the session has no server-side topography; it never carries a blob.
    """
    meshes = get_all_meshes(session_id)
    if any(m["type"] == "topo" for m in meshes):
        return meshes
    local = get_topo_local(session_id)
    if local is None:
        return meshes
    meshes.append(
        {
            "id": f"local:{local['sha256']}",
            "type": "topo",
            "filename": local["filename"],
            "n_vertices": local["n_vertices"],
            "n_faces": local["n_faces"],
            "bounds": local["bounds"],
            "uploaded_at": local["registered_at"],
            "import_report": None,
            "source": "local",
        }
    )
    return meshes


# --- Section operations ---


def save_sections(session_id: str, sections: List[Dict]):
    """Replace all sections for a session."""
    conn = get_connection()
    conn.execute(
        "UPDATE sessions SET sections = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        (json.dumps(sections), session_id),
    )
    conn.commit()
    conn.close()


def get_sections(session_id: str) -> List[Dict]:
    """Get all sections for a session."""
    conn = get_connection()
    row = conn.execute(
        "SELECT sections FROM sessions WHERE id = ?", (session_id,)
    ).fetchone()
    conn.close()
    if not row or not row["sections"]:
        return []
    return json.loads(row["sections"])


# --- Settings operations ---

_SETTINGS_CACHE_MAX = 3
_SETTINGS_CACHE: "OrderedDict[Tuple[str, str], Tuple[Optional[int], Dict[str, Any]]]" = (
    OrderedDict()
)
_SETTINGS_CACHE_LOCK = threading.RLock()


def clear_settings_cache() -> None:
    """Drop every cached parsed settings blob (process-wide)."""
    with _SETTINGS_CACHE_LOCK:
        _SETTINGS_CACHE.clear()


def _settings_cache_key(session_id: str) -> Tuple[str, str]:
    return (str(DB_PATH), session_id)


def _drop_settings_cache_entry(session_id: str) -> None:
    with _SETTINGS_CACHE_LOCK:
        _SETTINGS_CACHE.pop(_settings_cache_key(session_id), None)


def _read_settings_version(conn: sqlite3.Connection, session_id: str) -> Optional[int]:
    query = "SELECT settings_version FROM sessions WHERE id = ?"
    try:
        row = conn.execute(query, (session_id,)).fetchone()
    except sqlite3.OperationalError:
        _ensure_settings_version_column(conn)
        conn.commit()
        row = conn.execute(query, (session_id,)).fetchone()
    if row is None:
        return None
    return row["settings_version"]


def read_settings_version(session_id: str) -> Optional[int]:
    """Read only ``sessions.settings_version``, never the settings blob."""
    conn = get_connection()
    try:
        return _read_settings_version(conn, session_id)
    finally:
        conn.close()


def _copy_settings(settings: Dict[str, Any]) -> Dict[str, Any]:
    """Hand out a caller-owned top-level dict with fresh small branches.

    The audit of every ``get_settings`` caller found in-place merges of the
    ``process`` / ``tolerances`` / ``blast`` branches (and their one-level
    child dicts), so those are copied. The multi-megabyte blast-row lists are
    shared read-only: no audited caller mutates a hole record in place.
    """
    if not isinstance(settings, dict):  # a corrupt root (null, text, number, list) is "no settings"
        return {}
    copied = dict(settings)
    for name in ("tolerances", "blast"):
        # A null / non-mapping branch is corrupt (O12D-03): nobody reads it, the defaults stand.
        # (``process`` stays as stored: the detection options answer it with a 422.)
        if name in copied and not isinstance(copied[name], dict):
            del copied[name]
    for name in ("process", "tolerances", "blast"):
        branch = copied.get(name)
        if isinstance(branch, dict):
            copied[name] = {
                key: dict(value) if isinstance(value, dict) else value
                for key, value in branch.items()
            }
    return copied


def _parse_settings_blob(raw: Any) -> Dict[str, Any]:
    """``sessions.settings`` as a dict; a root that is not a JSON object, or text that is not JSON, is ``{}``.

    O12C-03 (non-object root) and O12D-03 (malformed text): every reader gets ``{}``, none a 500.
    """
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):  # JSONDecodeError and bad bytes (UnicodeDecodeError) are ValueErrors
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _stable_json_value(value: Any) -> Any:
    """``value`` with every number as a float: ``1`` / ``1.0`` / ``0.10`` / ``0.1`` are one value."""
    if isinstance(value, bool) or value is None or isinstance(value, str):
        return value
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, dict):
        return {str(k): _stable_json_value(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_stable_json_value(v) for v in value]
    return repr(value)


def process_block_snapshot(block: Any) -> str:
    """Stable text of a raw ``process`` block, to detect ANY change of it (O12D-02).

    Key order and number spelling do not matter; a missing block and ``null`` are the same
    (both mean "defaults"); a corrupt block (text, number, list) keeps its value, so it differs
    from ``{}``.
    """
    return json.dumps(
        _stable_json_value({} if block is None else block), sort_keys=True, separators=(",", ":"), allow_nan=True
    )


def save_settings(session_id: str, settings: Dict):
    """Save process settings + tolerances for a session."""
    conn = get_connection()
    try:
        try:
            conn.execute(
                "UPDATE sessions SET settings = ?, "
                "settings_version = COALESCE(settings_version, 0) + 1, "
                "updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                (json.dumps(settings), session_id),
            )
        except sqlite3.OperationalError:
            _ensure_settings_version_column(conn)
            conn.execute(
                "UPDATE sessions SET settings = ?, "
                "settings_version = COALESCE(settings_version, 0) + 1, "
                "updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                (json.dumps(settings), session_id),
            )
        conn.commit()
    finally:
        conn.close()
    _drop_settings_cache_entry(session_id)


def get_settings(session_id: str) -> Dict:
    """Get settings for a session, parsed at most once per stored version.

    The cached object must never be handed out directly: callers mutate the
    result (``PUT /settings``, ``POST /process``) without persisting it, and
    that would leak between concurrent requests.
    """
    key = _settings_cache_key(session_id)
    with _SETTINGS_CACHE_LOCK:
        conn = get_connection()
        try:
            version = _read_settings_version(conn, session_id)
            cached = _SETTINGS_CACHE.get(key)
            if cached is not None and cached[0] == version:
                _SETTINGS_CACHE.move_to_end(key)
                return _copy_settings(cached[1])
            if version is None:
                _SETTINGS_CACHE.pop(key, None)
                return {}
            row = conn.execute(
                "SELECT settings FROM sessions WHERE id = ?", (session_id,)
            ).fetchone()
        finally:
            conn.close()
        if not row or not row["settings"]:
            parsed: Dict[str, Any] = {}
        else:
            parsed = _parse_settings_blob(row["settings"])
        _SETTINGS_CACHE[key] = (version, parsed)
        _SETTINGS_CACHE.move_to_end(key)
        while len(_SETTINGS_CACHE) > _SETTINGS_CACHE_MAX:
            _SETTINGS_CACHE.popitem(last=False)
        return _copy_settings(parsed)


# --- Process status operations ---

BUSY_STATUSES = ("running", "processing")


#: ``detail`` of the 409 the routers answer on :class:`ProcessRunningError` (the web translates the code).
PROCESS_RUNNING_DETAIL: Dict[str, str] = {
    "code": "process_running",
    "message": "Analysis is running; wait for it to finish before changing the topography or the design mesh",
}


class ProcessRunningError(Exception):
    """A topography / design-mesh change was refused because the pipeline owns the session (R27 F68A-01, R28 F68AC-03)."""


class TopoChangedDuringProcessError(Exception):
    """The topography a pipeline started with is no longer the session's current one."""


class StaleProcessRunError(Exception):
    """A newer run owns the session: the finished run must not save over it (R28 F68AC-03)."""


def _ensure_not_busy_in(conn: sqlite3.Connection, session_id: str) -> None:
    """Raise :class:`ProcessRunningError` while the session is running/processing.

    Always called inside the ``BEGIN IMMEDIATE`` transaction that performs the change,
    so a pipeline claimed (``try_begin_process``) before the lock is seen here and one
    claimed after waits for the lock.
    """
    row = conn.execute("SELECT process_status FROM sessions WHERE id = ?", (session_id,)).fetchone()
    if row is not None and row["process_status"] in BUSY_STATUSES:
        raise ProcessRunningError(session_id)


def _topo_identity_in(conn: sqlite3.Connection, session_id: str) -> Dict[str, Optional[str]]:
    local = conn.execute("SELECT sha256 FROM topo_local WHERE session_id = ?", (session_id,)).fetchone()
    mesh = conn.execute(
        "SELECT id FROM meshes WHERE session_id = ? AND type = 'topo' ORDER BY rowid LIMIT 1", (session_id,)
    ).fetchone()
    return {"local_sha256": None if local is None else local["sha256"], "mesh_id": None if mesh is None else mesh["id"]}


def get_topo_identity(session_id: str) -> Dict[str, Optional[str]]:
    """Identity of the session's topography: fingerprint of the local record and id of the server mesh."""
    conn = get_connection()
    try:
        return _topo_identity_in(conn, session_id)
    finally:
        conn.close()


def commit_pipeline_results(
    session_id: str,
    expected_topo: Dict[str, Optional[str]],
    extractions: List[Tuple[str, str, Dict]],
    results: List[Dict],
    total_sections: int,
    run_id: Optional[str] = None,
    process_overrides: Optional[Dict[str, Any]] = None,
    expected_detection: Optional[Dict[str, Any]] = None,
    expected_process: Optional[str] = None,
) -> Dict[str, Any]:
    """Save a finished pipeline run if its topography is still the current one (R27 F68A-01).

    One ``BEGIN IMMEDIATE`` transaction: the identity taken when the run started
    (``get_topo_identity``) is compared with the current one; on a mismatch nothing is
    written and :class:`TopoChangedDuringProcessError` is raised (the caller resets the
    status). Otherwise extraction cache, results and the ``complete`` status land together.

    With ``run_id`` the run must also still be the session's current one (token of
    :func:`begin_process_run`) AND the session must still be busy: a run superseded by a
    newer one, or whose lock was released (sections changed, restart) with nobody taking
    over, raises :class:`StaleProcessRunError` and writes nothing (R28 F68AC-03, R29 F68D-02).
    ``complete`` clears the token, so the same run cannot commit twice.

    ``expected_detection`` (the normalised detection options of the SAVED ``process`` block the
    run started from) is compared, inside the transaction, with the options the stored block
    gives now: if someone changed the process
    settings while the run was working the results no longer match them, so the run raises
    :class:`StaleProcessRunError` and writes nothing. Tolerance / blast edits do not count.
    ``expected_process`` (:func:`process_block_snapshot` of the RAW stored ``process`` block when the
    run started) is stricter and does not need the block to be valid: any change of the stored block
    since then, whatever the keys, raises :class:`StaleProcessRunError` (O12D-02). It also covers a run
    that started over an invalid block that the agent's overrides made valid.
    ``process_overrides`` (the AI agent's) are merged into ``settings.process`` in the SAME
    transaction as the results, with one ``settings_version`` bump (the one of ``PUT /settings``);
    a run that fails or is discarded leaves the settings untouched. Returns the overrides saved
    (``{}`` when there were none).
    """
    from fastapi import HTTPException

    from api.detection_options import detection_options_from_settings, saved_process_settings

    overrides = dict(process_overrides or {})
    conn = get_connection()
    try:
        if overrides:
            # Old databases: add the version column BEFORE the write transaction (DDL commits).
            _read_settings_version(conn, session_id)
        conn.execute("BEGIN IMMEDIATE")
        if run_id is not None:
            current = conn.execute(
                "SELECT process_run_id, process_status FROM sessions WHERE id = ?", (session_id,)
            ).fetchone()
            if (
                current is None
                or current["process_run_id"] != run_id
                or current["process_status"] not in BUSY_STATUSES
            ):
                raise StaleProcessRunError(session_id)
        if _topo_identity_in(conn, session_id) != expected_topo:
            raise TopoChangedDuringProcessError(session_id)
        new_settings: Optional[Dict[str, Any]] = None
        if overrides or expected_detection is not None or expected_process is not None:
            row = conn.execute("SELECT settings FROM sessions WHERE id = ?", (session_id,)).fetchone()
            stored = _parse_settings_blob(row["settings"] if row else None)
            if expected_process is not None and process_block_snapshot(stored.get("process")) != expected_process:
                raise StaleProcessRunError(session_id)
            new_settings = dict(stored)
            try:
                block = saved_process_settings(stored)
            except HTTPException:  # a corrupt block: nothing of the run's options can be compared with it
                block = {}
                if expected_detection is not None:
                    raise StaleProcessRunError(session_id) from None
            merged_block = {**block, **overrides}
            if expected_detection is not None:
                # The stored block as it is NOW (not with the overrides on top: they would hide a
                # concurrent edit of the very keys they replace) against what the run started from.
                try:
                    now_detection = detection_options_from_settings(block)
                except HTTPException:
                    raise StaleProcessRunError(session_id) from None
                if now_detection != expected_detection:
                    raise StaleProcessRunError(session_id)
            new_settings["process"] = merged_block
        for section_name, ext_type, data in extractions:
            conn.execute(
                "INSERT OR REPLACE INTO extraction_cache (session_id, section_name, type, data) VALUES (?, ?, ?, ?)",
                (session_id, section_name, ext_type, json.dumps(data)),
            )
        conn.execute("DELETE FROM results WHERE session_id = ?", (session_id,))
        for row in results:
            conn.execute(
                "INSERT INTO results (session_id, section_name, data) VALUES (?, ?, ?)",
                (session_id, row.get("section", ""), json.dumps(row)),
            )
        if overrides and new_settings is not None:
            conn.execute(
                "UPDATE sessions SET settings = ?, settings_version = COALESCE(settings_version, 0) + 1 "
                "WHERE id = ?",
                (json.dumps(new_settings), session_id),
            )
        conn.execute(
            "UPDATE sessions SET process_status = 'complete', current_section = ?, total_sections = ?, "
            "completed_sections = ?, process_run_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            (total_sections, total_sections, total_sections, session_id),
        )
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
    finally:
        conn.close()
    if overrides:
        _drop_settings_cache_entry(session_id)
    return overrides



def update_process_status(
    session_id: str,
    status: str,
    current: int = 0,
    total: int = 0,
    completed: int = 0,
    run_id: Optional[str] = None,
):
    """Update processing status.

    With ``run_id`` (token returned by :func:`begin_process_run`) the write only lands while
    that run is still the session's current one (R28 F68AC-03): a stale run can neither
    report progress over a newer run nor send the session back to ``idle`` under it.
    Progress (a busy ``status``) additionally needs the session to still be busy, so a
    run whose lock was released elsewhere (e.g. the sections changed) does not re-open it.
    ``run_id=None`` is the unconditional write.
    """
    sql = (
        "UPDATE sessions SET process_status = ?, current_section = ?, total_sections = ?, "
        "completed_sections = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
    )
    params: List[Any] = [status, current, total, completed, session_id]
    if run_id is not None:
        sql += " AND process_run_id = ?"
        params.append(run_id)
        if status in BUSY_STATUSES:
            sql += " AND process_status IN ('running', 'processing')"
    conn = get_connection()
    try:
        conn.execute(sql, params)
        conn.commit()
    finally:
        conn.close()


def get_process_status(session_id: str) -> Dict:
    """Get current processing status."""
    conn = get_connection()
    row = conn.execute(
        "SELECT process_status, current_section, total_sections, completed_sections FROM sessions WHERE id = ?",
        (session_id,),
    ).fetchone()
    conn.close()
    if not row:
        return {
            "status": "idle",
            "current_section": 0,
            "total_sections": 0,
            "completed_sections": 0,
        }
    return {
        "status": row["process_status"],
        "current_section": row["current_section"],
        "total_sections": row["total_sections"],
        "completed_sections": row["completed_sections"],
    }


def begin_process_run(session_id: str) -> Optional[str]:
    """Atomically claim the session for a new pipeline run and return its token.

    Performs the conditional transition to ``'running'`` in a single
    UPDATE: the row only matches when the session is not currently busy
    (``process_status`` NULL on legacy rows, or any non-busy value), so
    exactly one of two concurrent callers wins and a check-then-run race
    cannot launch the pipeline twice. The winner gets a fresh run id, stored on the
    session: pass it to :func:`update_process_status` so only the current run writes
    progress or returns the session to ``idle`` (R28 F68AC-03). ``None``: already busy.
    """
    run_id = uuid.uuid4().hex
    conn = get_connection()
    try:
        cursor = conn.execute(
            "UPDATE sessions SET process_status = 'running', process_run_id = ?, updated_at = CURRENT_TIMESTAMP "
            "WHERE id = ? AND (process_status IS NULL OR process_status NOT IN ('running', 'processing'))",
            (run_id, session_id),
        )
        claimed = cursor.rowcount > 0
        conn.commit()
    finally:
        conn.close()
    return run_id if claimed else None


def try_begin_process(session_id: str) -> bool:
    """:func:`begin_process_run` for callers that do not need the run token."""
    return begin_process_run(session_id) is not None


def reset_stale_process_runs() -> int:
    """Return every ``running``/``processing`` session to ``idle``; how many were reset.

    Called once at startup (R28 F68AC-02): a pipeline lives in a thread of this process, so
    when the server starts none can be alive and any busy status is an orphan of a previous
    process (crash, kill, restart) that would otherwise answer 409 ``process_running`` for
    ever. Results, caches and the registration are untouched; only the lock is released.
    """
    conn = get_connection()
    try:
        cursor = conn.execute(
            "UPDATE sessions SET process_status = 'idle', current_section = 0, total_sections = 0, "
            "completed_sections = 0, process_run_id = NULL, updated_at = CURRENT_TIMESTAMP "
            "WHERE process_status IN ('running', 'processing')"
        )
        conn.commit()
        return cursor.rowcount
    finally:
        conn.close()


# --- Results operations ---


def save_results(session_id: str, results: List[Dict]):
    """Replace all results for a session."""
    conn = get_connection()
    conn.execute("DELETE FROM results WHERE session_id = ?", (session_id,))
    for r in results:
        section_name = r.get("section", "")
        conn.execute(
            "INSERT INTO results (session_id, section_name, data) VALUES (?, ?, ?)",
            (session_id, section_name, json.dumps(r)),
        )
    conn.commit()
    conn.close()


def get_results(session_id: str, section: Optional[str] = None) -> List[Dict]:
    """Get results, optionally filtered by section."""
    conn = get_connection()
    if section:
        rows = conn.execute(
            "SELECT data FROM results WHERE session_id = ? AND section_name = ? ORDER BY id",
            (session_id, section),
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT data FROM results WHERE session_id = ? ORDER BY id", (session_id,)
        ).fetchall()
    conn.close()
    return [json.loads(r["data"]) for r in rows]


def get_results_count(session_id: str) -> int:
    """Count results for a session."""
    conn = get_connection()
    row = conn.execute(
        "SELECT COUNT(*) as cnt FROM results WHERE session_id = ?", (session_id,)
    ).fetchone()
    conn.close()
    return row["cnt"] if row else 0


# --- Extraction cache ---


def save_extraction(session_id: str, section_name: str, ext_type: str, data: Dict):
    """Save extraction result to cache."""
    conn = get_connection()
    conn.execute(
        "INSERT OR REPLACE INTO extraction_cache (session_id, section_name, type, data) VALUES (?, ?, ?, ?)",
        (session_id, section_name, ext_type, json.dumps(data)),
    )
    conn.commit()
    conn.close()


def get_extraction(session_id: str, section_name: str, ext_type: str) -> Optional[Dict]:
    """Get cached extraction result."""
    conn = get_connection()
    row = conn.execute(
        "SELECT data FROM extraction_cache WHERE session_id = ? AND section_name = ? AND type = ?",
        (session_id, section_name, ext_type),
    ).fetchone()
    conn.close()
    if not row:
        return None
    return json.loads(row["data"])


def invalidate_analysis(session_id: str) -> None:
    """Drop every artifact derived from the previous section set.

    ``results`` and ``extraction_cache`` are keyed by section name with no
    source fingerprint, so they become meaningless as soon as the section
    list changes. Both tables are cleared and the pipeline status returns to
    ``idle`` in a single transaction. Tables guarded by a source/version
    fingerprint (blast uploads, simulations, settings) are left untouched.

    For a session with local topography (``topo_local``) the same transaction
    also prunes ``topo_profiles`` to the keys of the current sections
    (promoting them to ``section``) and drops ``topo_plan_grid`` unless its
    ``grid_key`` is still the expected one (C5 invalidation matrix, row
    "sections change"). Heatmaps and the registration are kept.
    """
    conn = get_connection()
    try:
        _invalidate_analysis_in(conn, session_id)
        _prune_topo_in(conn, session_id)
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
    finally:
        conn.close()


def _invalidate_analysis_in(conn: sqlite3.Connection, session_id: str) -> None:
    """Body of :func:`invalidate_analysis` on a caller-owned transaction."""
    conn.execute("DELETE FROM results WHERE session_id = ?", (session_id,))
    conn.execute("DELETE FROM extraction_cache WHERE session_id = ?", (session_id,))
    conn.execute(
        "UPDATE sessions SET process_status = 'idle', current_section = 0, "
        "total_sections = 0, completed_sections = 0, process_run_id = NULL, "
        "updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        (session_id,),
    )


# --- Local topography (contract C5) ---

_TOPO_KINDS = ("section", "station")
_SQL_KEY_CHUNK = 500  # stay far below SQLITE_MAX_VARIABLE_NUMBER

_PROFILE_UPSERT = """
    INSERT INTO topo_profiles
        (session_id, topo_sha256, section_key, kind, section_name, status,
         warnings, n_nodes, nodes, cutter_version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id, topo_sha256, section_key) DO UPDATE SET
        kind = CASE WHEN topo_profiles.kind = 'section' OR excluded.kind = 'section'
                    THEN 'section' ELSE 'station' END,
        section_name = CASE WHEN excluded.kind = 'section'
                            THEN COALESCE(excluded.section_name, topo_profiles.section_name)
                            ELSE COALESCE(topo_profiles.section_name, excluded.section_name) END,
        status = excluded.status,
        warnings = excluded.warnings,
        n_nodes = excluded.n_nodes,
        nodes = excluded.nodes,
        cutter_version = excluded.cutter_version
"""


def _clear_topo_derived_in(conn: sqlite3.Connection, session_id: str) -> None:
    """Drop profiles, plan grid, heatmaps and analysis of a session (caller's transaction)."""
    conn.execute("DELETE FROM topo_profiles WHERE session_id = ?", (session_id,))
    conn.execute("DELETE FROM topo_plan_grid WHERE session_id = ?", (session_id,))
    conn.execute("DELETE FROM horizontal_deviation_results WHERE session_id = ?", (session_id,))
    _invalidate_analysis_in(conn, session_id)


def register_topo_local(
    session_id: str,
    record: TopoLocalRegister | Dict[str, Any],
    replace_server_mesh: bool = False,
) -> Dict[str, bool]:
    """Register (or replace) the local topography fingerprint of a session.

    Same ``sha256`` as the stored one: nothing changes (``changed=False``).
    Otherwise, in one transaction, profiles, plan grid, heatmaps, results and
    extraction cache of the session are dropped and the record is replaced.

    A session has the server topography mesh OR the local record, never both
    (C5). The check runs inside the same ``BEGIN IMMEDIATE`` transaction as the
    write: with a server mesh and ``replace_server_mesh=False`` it raises
    ``TopoLocalError("topo_server_mesh_exists")`` and nothing changes; with
    ``replace_server_mesh=True`` the ``meshes(type='topo')`` rows are deleted,
    every derived artifact is cleared and the record is inserted atomically
    (``changed`` and ``invalidated`` are then always ``True``).

    The session must exist (use :func:`get_or_create_session` first);
    ``ValueError`` is raised for an invalid record.
    """
    reg = record if isinstance(record, TopoLocalRegister) else TopoLocalRegister.model_validate(record)
    conn = get_connection()
    try:
        conn.execute("BEGIN IMMEDIATE")
        server_mesh = conn.execute(
            "SELECT id FROM meshes WHERE session_id = ? AND type = 'topo' ORDER BY rowid LIMIT 1", (session_id,)
        ).fetchone()
        if server_mesh is not None and not replace_server_mesh:
            raise TopoLocalError("topo_server_mesh_exists", mesh_id=server_mesh["id"])
        row = conn.execute("SELECT sha256 FROM topo_local WHERE session_id = ?", (session_id,)).fetchone()
        if server_mesh is None and row is not None and row["sha256"] == reg.sha256:
            conn.commit()
            return {"registered": True, "changed": False, "invalidated": False}
        _ensure_not_busy_in(conn, session_id)  # R27 F68A-01: a real change under a running pipeline
        if server_mesh is not None:
            conn.execute("DELETE FROM meshes WHERE session_id = ? AND type = 'topo'", (session_id,))
        _clear_topo_derived_in(conn, session_id)
        conn.execute(
            "INSERT INTO topo_local (session_id, sha256, filename, size_bytes, n_vertices, n_faces, bounds, engine) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?) "
            "ON CONFLICT(session_id) DO UPDATE SET sha256 = excluded.sha256, filename = excluded.filename, "
            "size_bytes = excluded.size_bytes, n_vertices = excluded.n_vertices, n_faces = excluded.n_faces, "
            "bounds = excluded.bounds, engine = excluded.engine, registered_at = CURRENT_TIMESTAMP",
            (
                session_id,
                reg.sha256,
                reg.filename,
                reg.size_bytes,
                reg.n_vertices,
                reg.n_faces,
                json.dumps(reg.bounds.model_dump()),
                json.dumps(reg.engine.model_dump()),
            ),
        )
        conn.commit()
        return {"registered": True, "changed": True, "invalidated": True}
    except BaseException:
        conn.rollback()
        raise
    finally:
        conn.close()


def get_topo_local(session_id: str) -> Optional[Dict[str, Any]]:
    """Return the local topography record of a session, or ``None``."""
    conn = get_connection()
    try:
        row = conn.execute(
            "SELECT sha256, filename, size_bytes, n_vertices, n_faces, bounds, engine, registered_at "
            "FROM topo_local WHERE session_id = ?",
            (session_id,),
        ).fetchone()
    finally:
        conn.close()
    if row is None:
        return None
    return {
        "sha256": row["sha256"],
        "filename": row["filename"],
        "size_bytes": row["size_bytes"],
        "n_vertices": row["n_vertices"],
        "n_faces": row["n_faces"],
        "bounds": json.loads(row["bounds"]),
        "engine": json.loads(row["engine"]),
        "registered_at": row["registered_at"],
    }


def delete_topo_local(session_id: str) -> bool:
    """Delete the registration and everything derived from it.

    The registration is deleted first; profiles, plan grid, heatmaps, results
    and extraction cache are cleared (same transaction) only if it existed, so
    a legacy session with server-side topography keeps its results
    (``DELETE /topo/local`` row of the C5 invalidation matrix).
    Returns whether a registration existed; the session itself is kept.
    """
    conn = get_connection()
    try:
        conn.execute("BEGIN IMMEDIATE")
        if conn.execute("SELECT 1 FROM topo_local WHERE session_id = ?", (session_id,)).fetchone() is not None:
            _ensure_not_busy_in(conn, session_id)  # R27 F68A-01
        cursor = conn.execute("DELETE FROM topo_local WHERE session_id = ?", (session_id,))
        existed = cursor.rowcount > 0
        if existed:
            _clear_topo_derived_in(conn, session_id)
        conn.commit()
        return existed
    except BaseException:
        conn.rollback()
        raise
    finally:
        conn.close()


def _profile_rows_change_existing(conn: sqlite3.Connection, rows: List[tuple]) -> bool:
    """Whether an upsert batch alters the stored nodes/state of any row that already exists.

    Compares what reaches a heatmap (``status``, ``warnings``, ``n_nodes``, ``nodes``,
    ``cutter_version``); ``kind`` and ``section_name`` do not count, and neither do new keys.
    ``rows`` are the parameter tuples of ``_PROFILE_UPSERT``.
    """
    by_key = {row[2]: row for row in rows}
    if not by_key:
        return False
    session_id, topo_sha256 = rows[0][0], rows[0][1]
    keys = list(by_key)
    for start in range(0, len(keys), _SQL_KEY_CHUNK):
        chunk = keys[start:start + _SQL_KEY_CHUNK]
        stored = conn.execute(
            "SELECT section_key, status, warnings, n_nodes, nodes, cutter_version FROM topo_profiles "
            "WHERE session_id = ? AND topo_sha256 = ? AND section_key IN (%s)" % ",".join("?" * len(chunk)),
            [session_id, topo_sha256, *chunk],
        ).fetchall()
        for old in stored:
            new = by_key[old["section_key"]]
            # new: (..., status, warnings, n_nodes, nodes, cutter_version) at indexes 5..9
            incoming = (new[5], new[6], new[7], new[8], new[9])
            current = (
                old["status"],
                old["warnings"],
                old["n_nodes"],
                None if old["nodes"] is None else bytes(old["nodes"]),
                old["cutter_version"],
            )
            if incoming != current:
                return True
    return False


def _prepare_profile_payload(item: TpfItem) -> Tuple[str, str, int, Optional[bytes]]:
    """``(status, warnings_json, n_nodes, nodes_blob)`` of one item; ``ValueError`` if malformed.

    Pure CPU work that does not depend on the database (validation, ``tobytes``,
    ``json.dumps``): ``save_topo_profiles`` runs it BEFORE ``BEGIN IMMEDIATE``.
    """
    if item.status == "failed":
        n, blob = 0, None
    elif item.status == "ok":
        d = np.ascontiguousarray(item.distances, dtype="<f8")
        z = np.ascontiguousarray(item.elevations, dtype="<f8")
        if d.ndim != 1 or d.shape != z.shape or d.size < 2:
            raise ValueError(f"profile {item.section_key}: distances/elevations must be 1-D, equal length, n >= 2")
        if not (np.isfinite(d).all() and np.isfinite(z).all()):
            raise ValueError(f"profile {item.section_key}: non-finite values")
        n, blob = int(d.size), d.tobytes() + z.tobytes()
    else:
        raise ValueError(f"profile {item.section_key}: invalid status {item.status!r}")
    return item.status, json.dumps(list(item.warnings)), n, blob


def _profile_rows(
    session_id: str,
    topo_sha256: str,
    kind: str,
    items: List[TpfItem],
    cutter_version: str,
    names: Dict[str, str],
    prepared: Optional[Dict[int, Tuple[str, str, int, Optional[bytes]]]] = None,
) -> List[tuple]:
    """Parameter tuples of ``_PROFILE_UPSERT``; ``ValueError`` on a malformed item.

    ``prepared`` maps ``id(item)`` to an already computed :func:`_prepare_profile_payload`.
    """
    rows = []
    for item in items:
        payload = prepared.get(id(item)) if prepared is not None else None
        status, warnings_json, n, blob = payload if payload is not None else _prepare_profile_payload(item)
        rows.append(
            (
                session_id,
                topo_sha256,
                item.section_key,
                kind,
                names.get(item.section_key),
                status,
                warnings_json,
                n,
                blob,
                cutter_version,
            )
        )
    return rows


def _require_registered_in(conn: sqlite3.Connection, session_id: str, expected_sha256: str) -> None:
    """Raise 404/409 unless ``expected_sha256`` is the fingerprint registered right now (caller's transaction)."""
    row = conn.execute("SELECT sha256 FROM topo_local WHERE session_id = ?", (session_id,)).fetchone()
    if row is None:
        raise TopoLocalError("topo_local_not_registered")
    if row["sha256"] != expected_sha256:
        raise TopoLocalError("topo_fingerprint_mismatch")


def _sections_in(conn: sqlite3.Connection, session_id: str) -> List[Dict[str, Any]]:
    """Configured sections as ``get_sections`` returns them, read on the caller's transaction."""
    row = conn.execute("SELECT sections FROM sessions WHERE id = ?", (session_id,)).fetchone()
    if not row or not row["sections"]:
        return []
    return json.loads(row["sections"])


def save_topo_profiles(
    session_id: str,
    topo_sha256: str,
    kind: str,
    items: List[TpfItem],
    cutter_version: str,
    section_names: Optional[Dict[str, str]] = None,
    *,
    expected_sha256: Optional[str] = None,
    authorize: Optional[Callable[[List[Dict[str, Any]]], Tuple[List[TpfItem], Dict[str, str]]]] = None,
) -> int:
    """Upsert raw stage-A profiles (all-or-nothing) and return how many were stored.

    The unique key ignores ``kind``: a ``section`` is never downgraded to
    ``station`` and a ``station`` is promoted when its ``section`` arrives
    (C5, rule of ``kind``). ``section_names`` maps ``section_key`` to a display
    name. ``nodes`` is ``distances ‖ elevations`` as float64 little-endian;
    ``failed`` items store ``n_nodes = 0`` and no blob. Raises ``ValueError``
    on a bad ``kind`` or malformed item before touching the database.

    ``expected_sha256`` (R27 F68A-02) makes the write conditional, in the same
    ``BEGIN IMMEDIATE`` transaction, on that being the registered fingerprint:
    ``TopoLocalError`` ``topo_local_not_registered`` (404) when the record is gone,
    ``topo_fingerprint_mismatch`` (409) when it changed; nothing is written then, so a
    stale upload neither overwrites the new fingerprint's rows nor resurrects deleted ones.
    ``authorize(sections)`` runs in that transaction with the sections read there and
    returns ``(items, section_names)`` to store (it may raise ``TopoLocalError``): the
    key authorisation and the write see the same sections.

    If the upsert really changes the nodes or state of an existing row, the
    session's persisted heatmaps (``horizontal_deviation_results``) are deleted
    in the same transaction (W5-C1): their key carries no profile signature, so
    a stale payload would otherwise be served to an export. Re-saving identical
    profiles, or adding new keys, keeps them.

    Lock time (R28 F68AC-05): with ``authorize`` every item of ``items`` is validated and
    serialised (``tobytes``, ``json.dumps``) BEFORE ``BEGIN IMMEDIATE`` (a malformed item
    that ``authorize`` does not accept is never an error, as before); inside the
    transaction only the registration check, ``authorize`` (it may reuse a computation made
    on a snapshot of the sections, see ``topo_local_upload``), the comparison with the stored
    rows and the SQL run. ``authorize`` must return items of ``items`` (the objects given).
    """
    if kind not in _TOPO_KINDS:
        raise ValueError(f"kind must be one of {_TOPO_KINDS}, got {kind!r}")
    rows: List[tuple] = []
    prepared: Dict[int, Tuple[str, str, int, Optional[bytes]]] = {}
    if authorize is None:
        rows = _profile_rows(session_id, topo_sha256, kind, items, cutter_version, section_names or {})
        if not rows and expected_sha256 is None:
            return 0
    else:
        for item in items:
            try:
                prepared[id(item)] = _prepare_profile_payload(item)
            except ValueError:
                pass  # only an error if ``authorize`` accepts the item (raised again below)
    conn = get_connection()
    try:
        conn.execute("BEGIN IMMEDIATE")
        if expected_sha256 is not None:
            _require_registered_in(conn, session_id, expected_sha256)
        if authorize is not None:
            accepted, names = authorize(_sections_in(conn, session_id))
            rows = _profile_rows(session_id, topo_sha256, kind, accepted, cutter_version, names, prepared)
        if not rows:
            conn.commit()
            return 0
        if _profile_rows_change_existing(conn, rows):
            # W5-C1: persisted heatmaps carry no profile signature; stale ones must not be exported.
            conn.execute("DELETE FROM horizontal_deviation_results WHERE session_id = ?", (session_id,))
        conn.executemany(_PROFILE_UPSERT, rows)
        conn.commit()
        return len(rows)
    except BaseException:
        conn.rollback()
        raise
    finally:
        conn.close()


def _key_chunks(keys: Optional[List[str]]) -> List[Optional[List[str]]]:
    if keys is None:
        return [None]
    unique = list(dict.fromkeys(keys))
    return [unique[i:i + _SQL_KEY_CHUNK] for i in range(0, len(unique), _SQL_KEY_CHUNK)]


def _profile_filter(
    session_id: str, topo_sha256: str, cutter_version: Optional[str], chunk: Optional[List[str]]
) -> Tuple[str, List[Any]]:
    clause = "WHERE session_id = ? AND topo_sha256 = ?"
    params: List[Any] = [session_id, topo_sha256]
    if cutter_version is not None:
        clause += " AND cutter_version = ?"
        params.append(cutter_version)
    if chunk is not None:
        clause += " AND section_key IN (%s)" % ",".join("?" * len(chunk))
        params.extend(chunk)
    return clause, params


def _prune_profiles_in(
    conn: sqlite3.Connection, session_id: str, keep: Dict[str, Optional[str]]
) -> None:
    """Keep and promote to ``section`` the profiles whose key is in ``keep``; delete the rest."""
    rows = conn.execute(
        "SELECT id, section_key, kind, section_name FROM topo_profiles WHERE session_id = ?",
        (session_id,),
    ).fetchall()
    drop: List[int] = []
    promote: List[int] = []
    rename: List[Tuple[Optional[str], int]] = []
    for row in rows:
        key = row["section_key"]
        if key not in keep:
            drop.append(row["id"])
            continue
        if row["kind"] != "section":
            promote.append(row["id"])
        name = keep[key]
        if name is not None and row["section_name"] != name:
            rename.append((name, row["id"]))
    for i in range(0, len(drop), _SQL_KEY_CHUNK):
        chunk = drop[i:i + _SQL_KEY_CHUNK]
        conn.execute(f"DELETE FROM topo_profiles WHERE id IN ({','.join('?' * len(chunk))})", chunk)
    for i in range(0, len(promote), _SQL_KEY_CHUNK):
        chunk = promote[i:i + _SQL_KEY_CHUNK]
        conn.execute(
            f"UPDATE topo_profiles SET kind = 'section' WHERE id IN ({','.join('?' * len(chunk))})", chunk
        )
    conn.executemany("UPDATE topo_profiles SET section_name = ? WHERE id = ?", rename)


def prune_topo_profiles(session_id: str, keep_keys: Any) -> None:
    """Prune the session's profiles to ``keep_keys`` (C5, "sections change" row).

    Rows whose ``section_key`` is kept are promoted to ``kind = 'section'``
    (a station colliding with a configured section becomes that section);
    every other row, section or station, is deleted. ``keep_keys`` is an
    iterable of keys or a mapping ``key -> display name`` (the name then
    refreshes ``section_name``). Pruning is by key, never by ``kind``.
    """
    keep = dict(keep_keys) if isinstance(keep_keys, dict) else {k: None for k in keep_keys}
    conn = get_connection()
    try:
        conn.execute("BEGIN IMMEDIATE")
        _prune_profiles_in(conn, session_id, keep)
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
    finally:
        conn.close()


def _prune_topo_in(conn: sqlite3.Connection, session_id: str) -> None:
    """Sections changed: prune profiles and plan grid of a local-topography session.

    No-op without a ``topo_local`` record (legacy server-mesh sessions).
    Runs on the caller's transaction.
    """
    local = conn.execute("SELECT sha256 FROM topo_local WHERE session_id = ?", (session_id,)).fetchone()
    if local is None:
        return

    row = conn.execute("SELECT sections FROM sessions WHERE id = ?", (session_id,)).fetchone()
    try:
        sections = json.loads(row["sections"]) if row and row["sections"] else []
    except ValueError:
        sections = []
    if not isinstance(sections, list):
        sections = []

    # Keys and grid come from the pure helpers of ``topo_local_keys`` (no service import).
    keys: Dict[str, Optional[str]] = {}
    for wire in configured_section_wires(sections):
        keys.setdefault(wire["section_key"], wire["name"])
    _prune_profiles_in(conn, session_id, keys)

    expected = expected_plan_grid(local["sha256"], sections)
    if expected is None:
        conn.execute("DELETE FROM topo_plan_grid WHERE session_id = ?", (session_id,))
        return
    conn.execute(
        "DELETE FROM topo_plan_grid WHERE session_id = ? AND grid_key <> ?",
        (session_id, expected["grid_key"]),
    )


def get_topo_profiles(
    session_id: str,
    topo_sha256: str,
    keys: Optional[List[str]] = None,
    *,
    cutter_version: Optional[str] = None,
) -> Dict[str, Dict[str, Any]]:
    """Return stored profiles by ``section_key`` (any ``kind``, never filtered).

    ``keys=None`` returns every profile of the fingerprint. ``cutter_version``
    restricts to rows computed with that version (others count as absent).
    ``distances``/``elevations`` are read-only float64 views over the stored
    blob; copy before mutating (``finish_profile_from_nodes`` already does).
    """
    out: Dict[str, Dict[str, Any]] = {}
    conn = get_connection()
    try:
        for chunk in _key_chunks(keys):
            clause, params = _profile_filter(session_id, topo_sha256, cutter_version, chunk)
            for row in conn.execute(
                "SELECT section_key, kind, section_name, status, warnings, n_nodes, nodes, cutter_version "
                f"FROM topo_profiles {clause}",
                params,
            ):
                out[row["section_key"]] = _topo_profile_from_row(row)
    finally:
        conn.close()
    return out


def _topo_profile_from_row(row: sqlite3.Row) -> Dict[str, Any]:
    n = int(row["n_nodes"])
    blob = row["nodes"]
    if n and (blob is None or len(blob) != 16 * n):
        raise ValueError(f"corrupt topo profile {row['section_key']}: blob size does not match n_nodes={n}")
    if n:
        flat = np.frombuffer(blob, dtype="<f8")
        distances, elevations = flat[:n], flat[n:]
    else:
        distances = elevations = np.empty(0, dtype=np.float64)
    return {
        "section_key": row["section_key"],
        "kind": row["kind"],
        "section_name": row["section_name"],
        "status": row["status"],
        "warnings": json.loads(row["warnings"]),
        "n_nodes": n,
        "distances": distances,
        "elevations": elevations,
        "cutter_version": row["cutter_version"],
    }


def count_topo_profiles(
    session_id: str,
    topo_sha256: str,
    *,
    keys: Optional[List[str]] = None,
    cutter_version: Optional[str] = None,
) -> int:
    """Count stored profiles of a fingerprint (any ``kind``), optionally by keys/version."""
    total = 0
    conn = get_connection()
    try:
        for chunk in _key_chunks(keys):
            clause, params = _profile_filter(session_id, topo_sha256, cutter_version, chunk)
            total += conn.execute(f"SELECT count(*) FROM topo_profiles {clause}", params).fetchone()[0]
    finally:
        conn.close()
    return total


def save_plan_grid(
    session_id: str,
    grid: PlanGrid,
    *,
    expected_sha256: Optional[str] = None,
    authorize: Optional[Callable[[List[Dict[str, Any]]], None]] = None,
) -> None:
    """Replace the session's plan grid (one per session; ``z`` stored as float32 LE).

    ``expected_sha256`` (R27 F68A-02) verifies in the writing ``BEGIN IMMEDIATE`` transaction
    that it is the registered fingerprint (``topo_local_not_registered`` 404 /
    ``topo_fingerprint_mismatch`` 409). ``authorize(sections)`` then runs in that same
    transaction with the sections read there: it checks the grid against the spec the
    server expects for them (``plan_grid_spec_mismatch`` 409) and may normalise ``grid``.
    """
    z = np.ascontiguousarray(grid.z, dtype="<f4")
    if z.shape != (grid.ny, grid.nx):
        raise ValueError(f"plan grid z has shape {z.shape}, expected {(grid.ny, grid.nx)}")
    conn = get_connection()
    try:
        conn.execute("BEGIN IMMEDIATE")
        if expected_sha256 is not None:
            _require_registered_in(conn, session_id, expected_sha256)
        if authorize is not None:
            authorize(_sections_in(conn, session_id))
        conn.execute(
            "INSERT INTO topo_plan_grid (session_id, topo_sha256, grid_key, x0, y0, cell_m, nx, ny, z) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) "
            "ON CONFLICT(session_id) DO UPDATE SET topo_sha256 = excluded.topo_sha256, "
            "grid_key = excluded.grid_key, x0 = excluded.x0, y0 = excluded.y0, cell_m = excluded.cell_m, "
            "nx = excluded.nx, ny = excluded.ny, z = excluded.z, created_at = CURRENT_TIMESTAMP",
            (session_id, grid.topo_sha256, grid.grid_key, grid.x0, grid.y0, grid.cell_m, grid.nx, grid.ny, z.tobytes()),
        )
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
    finally:
        conn.close()


def get_plan_grid(session_id: str, topo_sha256: Optional[str] = None) -> Optional[PlanGrid]:
    """Return the session's plan grid (optionally only if it matches ``topo_sha256``)."""
    conn = get_connection()
    try:
        row = conn.execute(
            "SELECT topo_sha256, grid_key, x0, y0, cell_m, nx, ny, z FROM topo_plan_grid WHERE session_id = ?",
            (session_id,),
        ).fetchone()
    finally:
        conn.close()
    if row is None or (topo_sha256 is not None and row["topo_sha256"] != topo_sha256):
        return None
    nx, ny = int(row["nx"]), int(row["ny"])
    if len(row["z"]) != 4 * nx * ny:
        raise ValueError("corrupt topo plan grid: blob size does not match nx*ny")
    z = np.frombuffer(row["z"], dtype="<f4").reshape(ny, nx)
    return PlanGrid(row["topo_sha256"], row["grid_key"], row["x0"], row["y0"], row["cell_m"], nx, ny, z)


def get_all_extractions(session_id: str, ext_type: str) -> List[Tuple[str, Dict]]:
    """Get all cached extractions of a type for a session."""
    conn = get_connection()
    rows = conn.execute(
        "SELECT section_name, data FROM extraction_cache WHERE session_id = ? AND type = ?",
        (session_id, ext_type),
    ).fetchall()
    conn.close()
    return [(r["section_name"], json.loads(r["data"])) for r in rows]


# --- Blast upload operations ---


def save_blast_upload(session_id: str, payload: Dict[str, object]) -> None:
    """Persist a blast upload result into the session settings.

    Stores the per-hole records under ``blast_holes`` (the key read by the
    blast-correlation and profile endpoints) and a small upload summary under
    ``blast_upload_meta``. Both writes are merged into the existing settings
    dict so other settings blocks are preserved.

    Remediación 3.2/4.2 + integración 3.6: also persists ``accepted_rows``,
    ``rejected_rows``, ``processing_summary``, ``event_warnings``,
    ``blocking_errors``, ``spatial_diagnostics`` and the versioned
    ``geometry_configuration`` so the structured diagnosis survives reads
    after the upload response is gone.
    """
    settings = get_settings(session_id)
    # ``accepted_rows`` is the canonical v2 name; ``holes`` is the legacy
    # key read by GET /blast/{id}/holes. Both point at the SAME list.
    accepted = payload.get("accepted_rows") or payload.get("holes", [])
    settings["blast_holes"] = accepted
    settings["blast_algorithm_version"] = payload.get("blast_algorithm_version")
    settings["accepted_rows"] = accepted
    settings["rejected_rows"] = payload.get("rejected_rows", [])
    settings["processing_summary"] = payload.get("processing_summary", {})
    settings["event_warnings"] = payload.get("event_warnings", [])
    settings["blocking_errors"] = payload.get("blocking_errors", [])
    settings["spatial_diagnostics"] = payload.get("spatial_diagnostics", {})
    settings["data_warnings"] = payload.get("data_warnings", "")
    settings["geometry_configuration"] = payload.get("geometry_configuration", {})
    settings["design_surface"] = payload.get("design_surface")
    settings["blast_upload_meta"] = {
        "n_holes": payload.get("n_holes", 0),
        "n_rows_loaded": payload.get("n_rows_loaded", 0),
        "n_rows_skipped": payload.get("n_rows_skipped", 0),
        "uploaded_at": datetime.now(timezone.utc).isoformat(),
        "design_surface": payload.get("design_surface"),
        "consolidation_report": payload.get("consolidation_report", {}),
        "footprint_report": payload.get("footprint_report", {}),
    }
    save_settings(session_id, settings)


# ---------------------------------------------------------------------------
# Phase 2 — blast energy simulations
# ---------------------------------------------------------------------------


def save_blast_simulation(
    session_id: str,
    simulation_id: str,
    *,
    configuration: Dict[str, Any],
    summary: Dict[str, Any],
    npz_path: str,
    npz_sha256: str,
    engine_version: str,
    energy_mode: str,
    temporal_status: str,
) -> None:
    """Persist a simulation metadata row.

    Only metadata + summary live in SQLite — the raw 3D volumetric
    field is in the NPZ artifact referenced by ``npz_path`` and verified
    by ``npz_sha256`` (spec §8).
    """
    conn = get_connection()
    conn.execute(
        """
        INSERT OR REPLACE INTO blast_simulations
            (simulation_id, session_id, configuration_json, summary_json,
             npz_path, npz_sha256, engine_version, energy_mode, temporal_status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            simulation_id, session_id,
            json.dumps(configuration, default=str, sort_keys=True),
            json.dumps(summary, default=str, sort_keys=True),
            npz_path, npz_sha256, engine_version, energy_mode, temporal_status,
        ),
    )
    conn.commit()
    conn.close()


def get_blast_simulation(
    simulation_id: str,
    *,
    session_id: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    """Return the metadata row for a simulation, or None.

    When ``session_id`` is supplied the lookup is scoped to that session so
    a reader cannot access a simulation owned by another session (V6 P1).
    Not-found and not-owned are indistinguishable: both return ``None`` so
    the router emits the same 404 ``SIMULATION_NOT_FOUND`` for either case.
    Omitting ``session_id`` preserves the legacy unscoped behaviour used by
    internal/admin callers.
    """
    conn = get_connection()
    if session_id is None:
        row = conn.execute(
            "SELECT * FROM blast_simulations WHERE simulation_id = ?",
            (simulation_id,),
        ).fetchone()
    else:
        row = conn.execute(
            "SELECT * FROM blast_simulations "
            "WHERE simulation_id = ? AND session_id = ?",
            (simulation_id, session_id),
        ).fetchone()
    conn.close()
    if row is None:
        return None
    out = dict(row)
    out["configuration"] = json.loads(out.pop("configuration_json") or "{}")
    out["summary"] = json.loads(out.pop("summary_json") or "{}")
    return out


def list_blast_simulations(session_id: str) -> List[Dict[str, Any]]:
    """List simulations for a session (newest first)."""
    conn = get_connection()
    rows = conn.execute(
        "SELECT simulation_id, engine_version, energy_mode, temporal_status, "
        "npz_sha256, created_at FROM blast_simulations "
        "WHERE session_id = ? ORDER BY created_at DESC",
        (session_id,),
    ).fetchall()
    conn.close()
    return [dict(r) for r in rows]


# --- AI agent conversations (T4) ---


def save_ai_conversation(
    conversation_id: str, session_id: str, messages: List[Dict[str, Any]]
) -> None:
    """Insert or replace the JSON message list of one conversation.

    The upsert only ever mutates a row already bound to ``session_id``:
    the conflict branch matches on the stored session so a caller can
    never move a conversation across sessions.
    """
    conn = get_connection()
    try:
        conn.execute(
            """
            INSERT INTO ai_conversations
                (conversation_id, session_id, messages, updated_at)
            VALUES (?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(conversation_id) DO UPDATE SET
                messages = excluded.messages,
                updated_at = CURRENT_TIMESTAMP
            WHERE ai_conversations.session_id = excluded.session_id
            """,
            (conversation_id, session_id, json.dumps(messages, ensure_ascii=False)),
        )
        conn.commit()
    finally:
        conn.close()


def get_ai_conversation(
    conversation_id: str, session_id: str
) -> Optional[List[Dict[str, Any]]]:
    """Return the message list of a conversation owned by this session.

    Unknown ids, foreign sessions and corrupt payloads are
    indistinguishable: all return ``None`` so callers treat them as
    NOT FOUND without revealing whether the conversation exists.
    """
    conn = get_connection()
    try:
        row = conn.execute(
            "SELECT messages FROM ai_conversations "
            "WHERE conversation_id = ? AND session_id = ?",
            (conversation_id, session_id),
        ).fetchone()
    finally:
        conn.close()
    if row is None:
        return None
    try:
        parsed = json.loads(row["messages"])
    except ValueError:
        return None
    if not isinstance(parsed, list):
        return None
    return [m for m in parsed if isinstance(m, dict)]


def delete_ai_conversation(conversation_id: str, session_id: str) -> bool:
    """Delete one conversation owned by ``session_id``; True iff removed.

    Unknown ids and foreign sessions are indistinguishable: both delete
    nothing and return ``False``, so callers can answer ``{"deleted":
    false}`` without revealing whether the conversation exists.
    """
    conn = get_connection()
    try:
        cursor = conn.execute(
            "DELETE FROM ai_conversations "
            "WHERE conversation_id = ? AND session_id = ?",
            (conversation_id, session_id),
        )
        conn.commit()
        return cursor.rowcount > 0
    finally:
        conn.close()


def delete_old_ai_conversations(max_age_hours: int = 24) -> int:
    """Delete conversations whose ``updated_at`` is older than the TTL."""
    cutoff = datetime.now(timezone.utc) - timedelta(hours=max_age_hours)
    cutoff_str = cutoff.strftime("%Y-%m-%d %H:%M:%S")
    conn = get_connection()
    try:
        cursor = conn.execute(
            "DELETE FROM ai_conversations WHERE updated_at < ?", (cutoff_str,)
        )
        conn.commit()
        return cursor.rowcount
    finally:
        conn.close()
