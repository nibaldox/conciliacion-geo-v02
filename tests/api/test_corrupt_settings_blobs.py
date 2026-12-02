"""O12C-02 / O12C-03: corrupt stored settings never turn ``GET``/``PUT /settings`` or ``db.get_settings`` into a 500."""

from __future__ import annotations

import json

import pytest

import api.database as db
from api.routers.settings import _get_default_settings

from .test_process_detection_params import API, client  # noqa: F401  (fixture)
from .test_process_local_topo import _h

BAD_BLOCKS = [None, "abc", 5, [1, 2]]
BAD_ROOTS = ["null", '"abc"', "123", "[1,2]"]


def _put_raw(sid: str, raw: str) -> None:
    """Write ``raw`` into ``sessions.settings`` as it would be if something else wrote it."""
    conn = db.get_connection()
    try:
        conn.execute(
            "UPDATE sessions SET settings = ?, settings_version = COALESCE(settings_version, 0) + 1 WHERE id = ?",
            (raw, sid),
        )
        conn.commit()
    finally:
        conn.close()
    db._drop_settings_cache_entry(sid)


# ----------------------------------------------------------------------------- O12C-02


@pytest.mark.parametrize("block", ["process", "tolerances", "blast"])
@pytest.mark.parametrize("bad", BAD_BLOCKS)
def test_put_settings_replaces_a_corrupt_block(client, block, bad) -> None:
    sid = db.create_session()
    db.save_settings(sid, {block: bad})
    body = {
        "process": {"resolution": 0.2},
        "tolerances": {"bench_height": {"neg": 1.0, "pos": 1.0}},
        "blast": {"rock_density_tm3": 2.9},
    }
    resp = client.put(f"{API}/settings", json={block: body[block]}, headers=_h(sid))
    assert resp.status_code == 200, resp.text
    stored = db.get_settings(sid)
    assert isinstance(stored[block], dict)
    for key, value in body[block].items():
        assert stored[block][key] == value


@pytest.mark.parametrize("block", ["process", "tolerances", "blast"])
@pytest.mark.parametrize("bad", BAD_BLOCKS)
def test_get_settings_returns_the_default_block_for_a_corrupt_one(client, block, bad) -> None:
    sid = db.create_session()
    db.save_settings(sid, {block: bad})
    resp = client.get(f"{API}/settings", headers=_h(sid))
    assert resp.status_code == 200, resp.text
    assert resp.json()[block] == _get_default_settings()[block]


def test_get_settings_still_merges_a_valid_block(client) -> None:
    sid = db.create_session()
    db.save_settings(sid, {"process": {"resolution": 0.2}})
    process = client.get(f"{API}/settings", headers=_h(sid)).json()["process"]
    assert process["resolution"] == 0.2 and process["face_threshold"] == _get_default_settings()["process"]["face_threshold"]


# ----------------------------------------------------------------------------- O12C-03


@pytest.mark.parametrize("raw", BAD_ROOTS)
def test_db_get_settings_with_a_non_object_root_is_empty(client, raw) -> None:
    sid = db.create_session()
    _put_raw(sid, raw)
    assert db.get_settings(sid) == {}
    assert db.get_settings(sid) == {}  # second read: from the cache


@pytest.mark.parametrize("raw", BAD_ROOTS)
def test_settings_routes_survive_a_non_object_root(client, raw) -> None:
    sid = db.create_session()
    _put_raw(sid, raw)
    got = client.get(f"{API}/settings", headers=_h(sid))
    assert got.status_code == 200, got.text
    assert got.json() == _get_default_settings()
    put = client.put(f"{API}/settings", json={"process": {"resolution": 0.2}}, headers=_h(sid))
    assert put.status_code == 200, put.text
    assert db.get_settings(sid)["process"]["resolution"] == 0.2


def test_copy_settings_tolerates_a_non_dict() -> None:
    for value in (None, "abc", 123, [1, 2]):
        assert db._copy_settings(value) == {}
    assert json.loads(json.dumps(db._copy_settings({"process": {"a": {"b": 1}}}))) == {"process": {"a": {"b": 1}}}
