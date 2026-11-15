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
from core import instability_crossing, instability_import


class InstabilityRevisionConflict(ValueError):
    """The files revision changed since the caller read it."""


class InstabilityDuplicateFile(ValueError):
    """Two files of one batch share a stem_key or a sha256."""


class InstabilityInputInvalid(ValueError):
    """Stored analysis inputs cannot be read as strict finite JSON."""


INSTABILITY_INPUT_INVALID = "INSTABILITY_INPUT_INVALID"
STORAGE_VERSION = "instability-storage.v1"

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
_HEX64 = re.compile(r"[0-9a-f]{64}")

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
_UPSERT_SNAPSHOT_SQL = (
    "INSERT INTO instability_snapshots "
    "(session_id, guard_fingerprint, crossing_fingerprint, payload_json, created_at) "
    "VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP) "
    "ON CONFLICT(session_id) DO UPDATE SET "
    "guard_fingerprint = excluded.guard_fingerprint, "
    "crossing_fingerprint = excluded.crossing_fingerprint, "
    "payload_json = excluded.payload_json, "
    "created_at = CURRENT_TIMESTAMP"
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


# Overlay JSON is opt-in: without it the overlay column is neither selected nor parsed.
# The revision digest still reads its text (see ``_REVISION_SQL``), so overlay changes stay covered.
_BANK_COLUMNS = (
    "id, source_file, stem_key, sha256, size_bytes, importer_version, "
    "import_options, result_json, uploaded_at"
)
_BANK_COLUMNS_WITH_OVERLAY = (
    "id, source_file, stem_key, sha256, size_bytes, importer_version, "
    "import_options, result_json, overlay_json, uploaded_at"
)


def read_file_bank(session_id: str, *, include_overlay: bool = True) -> Dict[str, Any]:
    """Read the whole bank in one read transaction: revision and every file without raw_data.

    Files are ordered by stem_key then id. With ``include_overlay=False`` the overlay is neither
    selected nor parsed and entries carry no ``overlay`` key. A missing session reads as an
    empty bank; this never creates the session or the schema.
    """
    _check_session_id(session_id)
    with _connect() as conn:
        with _read_transaction(conn):
            return _bank_in(conn, session_id, include_overlay=include_overlay)


def _bank_in(conn: sqlite3.Connection, session_id: str, *, include_overlay: bool) -> Dict[str, Any]:
    rows = _file_rows(conn, session_id, include_overlay=include_overlay)
    revision = _revision_in(conn, session_id)
    return {"revision": revision, "files": _file_entries(rows, include_overlay=include_overlay)}


def _file_rows(conn: sqlite3.Connection, session_id: str, *, include_overlay: bool) -> List[sqlite3.Row]:
    columns = _BANK_COLUMNS_WITH_OVERLAY if include_overlay else _BANK_COLUMNS
    return conn.execute(
        f"SELECT {columns} FROM instability_files WHERE session_id = ? ORDER BY stem_key, id",
        (session_id,),
    ).fetchall()


def _file_entries(rows: List[sqlite3.Row], *, include_overlay: bool) -> List[Dict[str, Any]]:
    files: List[Dict[str, Any]] = []
    for row in rows:
        where = f"instability file {row['id']}"
        import_options = _strict_json(row["import_options"], where)
        result = _strict_json(row["result_json"], where)
        _expect_type(import_options, dict, where)
        _expect_type(result, dict, where)
        entry: Dict[str, Any] = {
            "id": row["id"],
            "source_file": row["source_file"],
            "stem_key": row["stem_key"],
            "sha256": row["sha256"],
            "size_bytes": row["size_bytes"],
            "importer_version": row["importer_version"],
            "import_options": import_options,
            "result": result,
        }
        if include_overlay:
            overlay = _strict_json(row["overlay_json"], where)
            _expect_type(overlay, dict, where)
            entry["overlay"] = overlay
        entry["uploaded_at"] = row["uploaded_at"]
        files.append(entry)
    return files


def read_analysis_inputs(session_id: str, *, include_overlay: bool = False) -> Optional[Dict[str, Any]]:
    _check_session_id(session_id)
    with _connect() as conn:
        with _read_transaction(conn):
            return _read_analysis_inputs_in(conn, session_id, include_overlay=include_overlay)


def save_snapshot(
    session_id: str,
    *,
    expected_guard: str,
    crossing_fingerprint: str,
    payload: Dict[str, Any],
) -> Dict[str, Any]:
    _check_session_id(session_id)
    _check_digest(expected_guard, "expected_guard")
    _check_digest(crossing_fingerprint, "crossing_fingerprint")
    payload_json = _dump(_json_map(payload, "payload"))
    with _connect() as conn:
        with _immediate(conn):
            _require_session(conn, session_id)
            current = _read_analysis_inputs_in(conn, session_id)
            if current is None or current["guard_fingerprint"] != expected_guard:
                raise InstabilityRevisionConflict("analysis inputs changed")
            conn.execute(
                _UPSERT_SNAPSHOT_SQL,
                (session_id, expected_guard, crossing_fingerprint, payload_json),
            )
            saved = _snapshot_in(conn, session_id)
            if saved is None:
                raise sqlite3.IntegrityError("instability snapshot was not stored")
            return saved


def load_snapshot(session_id: str) -> Optional[Dict[str, Any]]:
    _check_session_id(session_id)
    with _connect() as conn:
        return _snapshot_in(conn, session_id)


def _snapshot_in(conn: sqlite3.Connection, session_id: str) -> Optional[Dict[str, Any]]:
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


def _read_analysis_inputs_in(
    conn: sqlite3.Connection, session_id: str, *, include_overlay: bool = False
) -> Optional[Dict[str, Any]]:
    session = conn.execute(
        "SELECT settings_version, sections, process_status, current_section, "
        "total_sections, completed_sections FROM sessions WHERE id = ?",
        (session_id,),
    ).fetchone()
    if session is None:
        return None
    result_rows = conn.execute(
        "SELECT id, data FROM results WHERE session_id = ? ORDER BY id", (session_id,)
    ).fetchall()
    extraction_rows = conn.execute(
        "SELECT section_name, type, id, data FROM extraction_cache "
        "WHERE session_id = ? ORDER BY type, section_name, id",
        (session_id,),
    ).fetchall()
    mesh_rows = conn.execute(
        "SELECT id, type, filename, length(data) AS data_length, import_options, "
        "import_report, uploaded_at FROM meshes WHERE session_id = ? ORDER BY type, id",
        (session_id,),
    ).fetchall()
    file_rows = _file_rows(conn, session_id, include_overlay=include_overlay)
    files_revision = _revision_in(conn, session_id)

    sections_text = session["sections"]
    sections = _strict_json(sections_text, "sections") if sections_text else []
    _expect_type(sections, list, "sections")
    results = []
    for row in result_rows:
        where = f"results id {row['id']}"
        entry = _strict_json(row["data"], where)
        _expect_type(entry, dict, where)
        results.append(entry)
    design: Dict[str, Any] = {}
    topo: Dict[str, Any] = {}
    for row in extraction_rows:
        where = f"extraction {row['type']} {row['section_name']}"
        payload = _strict_json(row["data"], where)
        _expect_type(payload, dict, where)
        bucket = design if row["type"] == "design" else topo
        bucket[row["section_name"]] = payload
    files = _file_entries(file_rows, include_overlay=include_overlay)

    guard = {
        "session_id": session_id,
        "versions": _versions(),
        "files_revision": files_revision,
        "sections": sections_text,
        "settings_version": session["settings_version"],
        "process": {
            "status": session["process_status"],
            "current": session["current_section"],
            "total": session["total_sections"],
            "completed": session["completed_sections"],
        },
        "results": [{"id": row["id"], "data": row["data"]} for row in result_rows],
        "extractions": [
            {"name": row["section_name"], "type": row["type"], "id": row["id"], "data": row["data"]}
            for row in extraction_rows
        ],
        "meshes": [
            {
                "id": row["id"],
                "type": row["type"],
                "filename": row["filename"],
                "length": row["data_length"],
                "import_options": row["import_options"],
                "import_report": row["import_report"],
                "uploaded_at": row["uploaded_at"],
            }
            for row in mesh_rows
        ],
    }
    return {
        "session_id": session_id,
        "process_status": session["process_status"],
        "settings_version": session["settings_version"],
        "sections": sections,
        "results": results,
        "design_extractions": design,
        "topo_extractions": topo,
        "files": files,
        "files_revision": files_revision,
        "guard_fingerprint": _guard_fingerprint(guard),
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


@contextmanager
def _read_transaction(conn: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
    conn.execute("BEGIN")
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


# Digest input: overlay_json is hashed as stored text and never parsed.
_REVISION_SQL = (
    "SELECT id, source_file, sha256, importer_version, import_options, "
    "result_json, overlay_json FROM instability_files "
    "WHERE session_id = ? ORDER BY id"
)


def _revision_in(conn: sqlite3.Connection, session_id: str) -> str:
    rows = conn.execute(_REVISION_SQL, (session_id,)).fetchall()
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


def _check_digest(value: Any, field: str) -> None:
    if not isinstance(value, str) or _HEX64.fullmatch(value) is None:
        raise ValueError(f"{field} must be a 64-character lowercase hex digest")


def _input_invalid(detail: str) -> InstabilityInputInvalid:
    return InstabilityInputInvalid(f"{INSTABILITY_INPUT_INVALID}: {detail}")


def _reject_constant(name: str) -> None:
    raise ValueError(f"non-finite JSON constant {name}")


def _finite_float(text: str) -> float:
    number = float(text)
    if not math.isfinite(number):
        raise ValueError(f"non-finite JSON number {text}")
    return number


def _strict_json(text: Any, where: str) -> Any:
    if not isinstance(text, str):
        raise _input_invalid(f"{where} is not stored as JSON text")
    try:
        return json.loads(text, parse_constant=_reject_constant, parse_float=_finite_float)
    except ValueError as exc:
        raise _input_invalid(f"{where} is not strict finite JSON: {exc}") from None


def _expect_type(value: Any, kind: type, where: str) -> None:
    if not isinstance(value, kind):
        raise _input_invalid(f"{where} must be a JSON {kind.__name__}")


def _versions() -> Dict[str, str]:
    return {
        "importer": instability_import.IMPORTER_VERSION,
        "crossing": instability_crossing.CROSSING_VERSION,
        "storage": STORAGE_VERSION,
    }


def _guard_fingerprint(guard: Dict[str, Any]) -> str:
    return hashlib.sha256(_dump(guard).encode("utf-8")).hexdigest()
