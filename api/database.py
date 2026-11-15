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
from typing import Optional, List, Dict, Any, Tuple

import numpy as np
import trimesh
from core import load_mesh
from core.config import DEPLOY
from api.byte_cache import ByteBudget, ByteLruCache, trimesh_nbytes

_DATA_DIR = Path(
    os.environ.get(
        "CONCILIACION_DATA_DIR",
        Path(__file__).parent.parent / "data",
    )
)
DB_PATH = _DATA_DIR / "conciliacion.db"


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
            completed_sections INTEGER DEFAULT 0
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
    _ensure_horizontal_deviation_results_table(conn)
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
                   AND NOT EXISTS (SELECT 1 FROM results WHERE session_id = sessions.id))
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
                   (SELECT filename FROM meshes m WHERE m.session_id = s.id AND m.type = 'topo'
                    ORDER BY m.uploaded_at DESC, m.rowid DESC LIMIT 1) AS topo_filename,
                   CASE WHEN json_valid(s.sections) THEN
                       CASE WHEN json_type(s.sections) = 'array' THEN json_array_length(s.sections) ELSE 0 END
                   ELSE 0 END AS n_sections,
                   (SELECT count(*) FROM results r WHERE r.session_id = s.id) AS n_results,
                   s.process_status
            FROM sessions s
            WHERE EXISTS (SELECT 1 FROM meshes m WHERE m.session_id = s.id)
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
) -> str:
    """Save a mesh file to the database. Returns mesh ID.

    Exactly one of ``data`` (bytes) or ``data_path`` (file streamed
    into SQLite via blobopen) must be provided.
    """
    if (data is None) == (data_path is None):
        raise ValueError("save_mesh requires exactly one of data or data_path")
    mesh_id = str(uuid.uuid4())
    conn = get_connection()
    try:
        # Remove any existing mesh of same type for this session
        conn.execute(
            "DELETE FROM meshes WHERE session_id = ? AND type = ?", (session_id, mesh_type)
        )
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


def delete_mesh(mesh_id: str) -> bool:
    """Delete a mesh by ID. Returns True if deleted."""
    conn = get_connection()
    cursor = conn.execute("DELETE FROM meshes WHERE id = ?", (mesh_id,))
    conn.commit()
    deleted = cursor.rowcount > 0
    conn.close()
    return deleted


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
    copied = dict(settings)
    for name in ("process", "tolerances", "blast"):
        branch = copied.get(name)
        if isinstance(branch, dict):
            copied[name] = {
                key: dict(value) if isinstance(value, dict) else value
                for key, value in branch.items()
            }
    return copied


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
            parsed = json.loads(row["settings"])
        _SETTINGS_CACHE[key] = (version, parsed)
        _SETTINGS_CACHE.move_to_end(key)
        while len(_SETTINGS_CACHE) > _SETTINGS_CACHE_MAX:
            _SETTINGS_CACHE.popitem(last=False)
        return _copy_settings(parsed)


# --- Process status operations ---


def update_process_status(
    session_id: str, status: str, current: int = 0, total: int = 0, completed: int = 0
):
    """Update processing status."""
    conn = get_connection()
    conn.execute(
        "UPDATE sessions SET process_status = ?, current_section = ?, total_sections = ?, completed_sections = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        (status, current, total, completed, session_id),
    )
    conn.commit()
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


def try_begin_process(session_id: str) -> bool:
    """Atomically claim the session for a new pipeline run.

    Performs the conditional transition to ``'running'`` in a single
    UPDATE: the row only matches when the session is not currently busy
    (``process_status`` NULL on legacy rows, or any non-busy value), so
    exactly one of two concurrent callers wins and a check-then-run race
    cannot launch the pipeline twice.
    """
    conn = get_connection()
    cursor = conn.execute(
        "UPDATE sessions SET process_status = 'running', updated_at = CURRENT_TIMESTAMP "
        "WHERE id = ? AND (process_status IS NULL OR process_status NOT IN ('running', 'processing'))",
        (session_id,),
    )
    claimed = cursor.rowcount > 0
    conn.commit()
    conn.close()
    return claimed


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
    """
    conn = get_connection()
    try:
        conn.execute("DELETE FROM results WHERE session_id = ?", (session_id,))
        conn.execute("DELETE FROM extraction_cache WHERE session_id = ?", (session_id,))
        conn.execute(
            "UPDATE sessions SET process_status = 'idle', current_section = 0, "
            "total_sections = 0, completed_sections = 0, "
            "updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            (session_id,),
        )
        conn.commit()
    finally:
        conn.close()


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
