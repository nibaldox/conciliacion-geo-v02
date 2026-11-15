"""SQLite store for per-session instability DXF sources.

Writes replace the whole bank of a session in one ``BEGIN IMMEDIATE``
transaction. Reads never create sessions or schema.
"""

import hashlib
import json
import math
import os
import re
import sqlite3
import uuid
from collections.abc import Mapping
from contextlib import contextmanager
from typing import Any, Dict, Iterator, List, Optional

from api import database as db


class InstabilityRevisionConflict(ValueError):
    """The files revision changed since the caller read it."""


class InstabilityDuplicateFile(ValueError):
    """Two files of one batch share a stem_key or a sha256."""


_SCHEMA_STATEMENTS = (
    """
    CREATE TABLE IF NOT EXISTS instability_files (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        source_file TEXT NOT NULL,
        stem_key TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        raw_data BLOB NOT NULL,
        importer_version TEXT NOT NULL,
        import_options TEXT NOT NULL,
        result_json TEXT NOT NULL,
        overlay_json TEXT NOT NULL,
        uploaded_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(session_id, stem_key),
        UNIQUE(session_id, sha256)
    )
    """,
    """
    CREATE INDEX IF NOT EXISTS idx_instability_files_session
        ON instability_files(session_id)
    """,
    """
    CREATE TABLE IF NOT EXISTS instability_snapshots (
        session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        guard_fingerprint TEXT NOT NULL,
        crossing_fingerprint TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
    """,
)

_REQUIRED_FIELDS = frozenset(
    {"id", "source_file", "raw_data", "importer_version", "import_options", "result", "overlay"}
)
_OPTIONAL_FIELDS = frozenset({"sha256", "size_bytes", "stem_key"})
_SEPARATORS = re.compile(r"[\\/]")

_INSERT_SQL = (
    "INSERT INTO instability_files (id, session_id, source_file, stem_key, sha256, "
    "size_bytes, raw_data, importer_version, import_options, result_json, overlay_json) "
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
)
_SUMMARY_COLUMNS = (
    "id, source_file, stem_key, sha256, size_bytes, importer_version, "
    "import_options, uploaded_at"
)
_FULL_COLUMNS = (
    "id, source_file, stem_key, sha256, size_bytes, raw_data, importer_version, "
    "import_options, result_json, overlay_json, uploaded_at"
)


def ensure_instability_schema(conn: sqlite3.Connection) -> None:
    for statement in _SCHEMA_STATEMENTS:
        conn.execute(statement)


def replace_files(
    session_id: str,
    items: List[Dict[str, Any]],
    *,
    expected_revision: Optional[str] = None,
) -> Dict[str, Any]:
    _check_session_id(session_id)
    _check_expected(expected_revision)
    rows = _normalize_batch(items)
    with _connect() as conn:
        with _immediate(conn):
            _require_session(conn, session_id)
            _check_current(conn, session_id, expected_revision)
            conn.execute("DELETE FROM instability_files WHERE session_id = ?", (session_id,))
            conn.executemany(
                _INSERT_SQL,
                [
                    (
                        row["id"],
                        session_id,
                        row["source_file"],
                        row["stem_key"],
                        row["sha256"],
                        row["size_bytes"],
                        row["raw_data"],
                        row["importer_version"],
                        row["import_options_json"],
                        row["result_json"],
                        row["overlay_json"],
                    )
                    for row in rows
                ],
            )
            revision = _revision_in(conn, session_id)
            files = _list_in(conn, session_id)
    return {"revision": revision, "files": files}


def list_files(session_id: str) -> List[Dict[str, Any]]:
    _check_session_id(session_id)
    with _connect() as conn:
        return _list_in(conn, session_id)


def get_file(session_id: str, file_id: str) -> Optional[Dict[str, Any]]:
    _check_session_id(session_id)
    with _connect() as conn:
        row = conn.execute(
            f"SELECT {_FULL_COLUMNS} FROM instability_files WHERE session_id = ? AND id = ?",
            (session_id, file_id),
        ).fetchone()
    if row is None:
        return None
    return {
        "id": row["id"],
        "source_file": row["source_file"],
        "stem_key": row["stem_key"],
        "sha256": row["sha256"],
        "size_bytes": row["size_bytes"],
        "raw_data": bytes(row["raw_data"]),
        "importer_version": row["importer_version"],
        "import_options": json.loads(row["import_options"]),
        "result": json.loads(row["result_json"]),
        "overlay": json.loads(row["overlay_json"]),
        "uploaded_at": row["uploaded_at"],
    }


def delete_file(
    session_id: str,
    file_id: str,
    *,
    expected_revision: Optional[str] = None,
) -> bool:
    _check_session_id(session_id)
    _check_expected(expected_revision)
    with _connect() as conn:
        with _immediate(conn):
            _check_current(conn, session_id, expected_revision)
            cursor = conn.execute(
                "DELETE FROM instability_files WHERE session_id = ? AND id = ?",
                (session_id, file_id),
            )
            return cursor.rowcount > 0


def clear_files(session_id: str, *, expected_revision: Optional[str] = None) -> int:
    _check_session_id(session_id)
    _check_expected(expected_revision)
    with _connect() as conn:
        with _immediate(conn):
            _check_current(conn, session_id, expected_revision)
            cursor = conn.execute(
                "DELETE FROM instability_files WHERE session_id = ?", (session_id,)
            )
            return cursor.rowcount


def files_revision(session_id: str) -> str:
    _check_session_id(session_id)
    with _connect() as conn:
        return _revision_in(conn, session_id)


def load_snapshot(session_id: str) -> Optional[Dict[str, Any]]:
    _check_session_id(session_id)
    with _connect() as conn:
        row = conn.execute(
            "SELECT session_id, guard_fingerprint, crossing_fingerprint, payload_json, "
            "created_at FROM instability_snapshots WHERE session_id = ?",
            (session_id,),
        ).fetchone()
    if row is None:
        return None
    return {
        "session_id": row["session_id"],
        "guard_fingerprint": row["guard_fingerprint"],
        "crossing_fingerprint": row["crossing_fingerprint"],
        "payload": json.loads(row["payload_json"]),
        "created_at": row["created_at"],
    }


@contextmanager
def _connect() -> Iterator[sqlite3.Connection]:
    conn = db.get_connection()
    try:
        conn.isolation_level = None
        yield conn
    finally:
        conn.close()


@contextmanager
def _immediate(conn: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield conn
        conn.execute("COMMIT")
    except BaseException:
        conn.rollback()
        raise


def _check_session_id(session_id: Any) -> None:
    if not isinstance(session_id, str) or not session_id:
        raise ValueError("session_id must be a non-empty string")


def _check_expected(expected_revision: Any) -> None:
    if expected_revision is not None and not isinstance(expected_revision, str):
        raise ValueError("expected_revision must be a string or None")


def _require_session(conn: sqlite3.Connection, session_id: str) -> None:
    row = conn.execute("SELECT 1 FROM sessions WHERE id = ?", (session_id,)).fetchone()
    if row is None:
        raise sqlite3.IntegrityError("instability files require an existing session")


def _check_current(
    conn: sqlite3.Connection, session_id: str, expected_revision: Optional[str]
) -> None:
    if expected_revision is None:
        return
    if _revision_in(conn, session_id) != expected_revision:
        raise InstabilityRevisionConflict("instability files revision changed")


def _revision_in(conn: sqlite3.Connection, session_id: str) -> str:
    rows = conn.execute(
        "SELECT id, source_file, sha256, importer_version, import_options, "
        "result_json, overlay_json FROM instability_files "
        "WHERE session_id = ? ORDER BY id",
        (session_id,),
    ).fetchall()
    return _revision_of(
        {
            "id": row["id"],
            "source_file": row["source_file"],
            "sha256": row["sha256"],
            "importer_version": row["importer_version"],
            "import_options": row["import_options"],
            "result": row["result_json"],
            "overlay": row["overlay_json"],
        }
        for row in rows
    )


def _revision_of(entries: Any) -> str:
    ordered = sorted(entries, key=lambda entry: entry["id"])
    text = _dump(ordered)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _list_in(conn: sqlite3.Connection, session_id: str) -> List[Dict[str, Any]]:
    rows = conn.execute(
        f"SELECT {_SUMMARY_COLUMNS} FROM instability_files "
        "WHERE session_id = ? ORDER BY stem_key, id",
        (session_id,),
    ).fetchall()
    return [
        {
            "id": row["id"],
            "source_file": row["source_file"],
            "stem_key": row["stem_key"],
            "sha256": row["sha256"],
            "size_bytes": row["size_bytes"],
            "importer_version": row["importer_version"],
            "import_options": json.loads(row["import_options"]),
            "uploaded_at": row["uploaded_at"],
        }
        for row in rows
    ]


def _normalize_batch(items: Any) -> List[Dict[str, Any]]:
    if not isinstance(items, (list, tuple)):
        raise ValueError("items must be a list of instability file mappings")
    rows: List[Dict[str, Any]] = []
    ids: set = set()
    stems: set = set()
    digests: set = set()
    for item in items:
        row = _normalize_item(item)
        if row["id"] in ids:
            raise ValueError("duplicate instability file id in batch")
        if row["stem_key"] in stems:
            raise InstabilityDuplicateFile("duplicate stem_key in batch")
        if row["sha256"] in digests:
            raise InstabilityDuplicateFile("duplicate sha256 in batch")
        ids.add(row["id"])
        stems.add(row["stem_key"])
        digests.add(row["sha256"])
        rows.append(row)
    return rows


def _normalize_item(item: Any) -> Dict[str, Any]:
    if not isinstance(item, Mapping):
        raise ValueError("instability file item must be a mapping")
    keys = set(item)
    unknown = keys - _REQUIRED_FIELDS - _OPTIONAL_FIELDS
    if unknown:
        raise ValueError(f"unknown instability file fields: {sorted(map(str, unknown))}")
    missing = _REQUIRED_FIELDS - keys
    if missing:
        raise ValueError(f"missing instability file fields: {sorted(missing)}")

    _check_uuid(item["id"])
    raw = item["raw_data"]
    if not isinstance(raw, bytes):
        raise ValueError("raw_data must be bytes")
    source = _basename(item["source_file"])
    stem_key = os.path.splitext(source)[0].casefold()
    sha256 = hashlib.sha256(raw).hexdigest()
    size_bytes = len(raw)
    _check_optional(item, "sha256", sha256)
    _check_optional(item, "size_bytes", size_bytes)
    _check_optional(item, "stem_key", stem_key)

    version = item["importer_version"]
    if not isinstance(version, str) or not version:
        raise ValueError("importer_version must be a non-empty string")

    import_options = _json_map(item["import_options"], "import_options")
    result = _json_map(item["result"], "result")
    overlay = _json_map(item["overlay"], "overlay")
    return {
        "id": item["id"],
        "source_file": source,
        "stem_key": stem_key,
        "sha256": sha256,
        "size_bytes": size_bytes,
        "raw_data": raw,
        "importer_version": version,
        "import_options_json": _dump(import_options),
        "result_json": _dump(result),
        "overlay_json": _dump(overlay),
    }


def _check_uuid(value: Any) -> None:
    if not isinstance(value, str):
        raise ValueError("id must be a canonical UUID string")
    try:
        parsed = uuid.UUID(value)
    except ValueError:
        raise ValueError("id must be a canonical UUID string") from None
    if str(parsed) != value:
        raise ValueError("id must be a canonical UUID string")


def _basename(source: Any) -> str:
    if not isinstance(source, str):
        raise ValueError("source_file must be a string")
    name = _SEPARATORS.split(source)[-1]
    if not name:
        raise ValueError("source_file must name a file")
    return name


def _check_optional(item: Mapping, key: str, computed: Any) -> None:
    if key not in item:
        return
    value = item[key]
    if type(value) is not type(computed) or value != computed:
        raise ValueError(f"{key} does not match raw_data")


def _json_map(value: Any, field: str) -> Dict[str, Any]:
    if not isinstance(value, dict):
        raise ValueError(f"{field} must be a dict")
    _check_json(value, field)
    return value


def _check_json(value: Any, path: str) -> None:
    if value is None or isinstance(value, (bool, int, str)):
        return
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError(f"{path} contains a non-finite number")
        return
    if isinstance(value, (list, tuple)):
        for entry in value:
            _check_json(entry, path)
        return
    if isinstance(value, dict):
        for key, entry in value.items():
            if not isinstance(key, str):
                raise ValueError(f"{path} contains a non-string key")
            _check_json(entry, path)
        return
    raise ValueError(f"{path} contains a non-JSON value of type {type(value).__name__}")


def _dump(value: Any) -> str:
    return json.dumps(
        value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False
    )
