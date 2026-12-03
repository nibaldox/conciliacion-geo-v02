"""W0.3: contrato Python de perfiles locales (C1, C2, C3, C6, C8, C13)."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import struct
from pathlib import Path

import numpy as np
import pytest

from api import topo_local_contract as c

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "tests" / "fixtures" / "topo_local"
SHA = "ab" * 32
KEY_A = "0123456789abcdef0123456789abcdef"
KEY_B = "fedcba9876543210fedcba9876543210"
KEY_C = "00112233445566778899aabbccddeeff"


# ---------------------------------------------------------------- helpers


def _load_generator():
    spec = importlib.util.spec_from_file_location(
        "gen_tpf1_golden", ROOT / "scripts" / "gen_tpf1_golden.py"
    )
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _ok_item(key=KEY_A, n=3, offset_values=None):
    d = np.arange(n, dtype=np.float64) * 1.5
    z = 3100.0 + np.arange(n, dtype=np.float64) * 0.25
    return c.TpfItem(key, "ok", [], d, z)


def _batch(items=None, **kw):
    base = dict(
        kind="section",
        topo_sha256=SHA,
        cutter_version=c.CUTTER_VERSION,
        engine=c.EngineInfo(kind="wasm", version="0.1.0", fp_mode=26),
        items=items if items is not None else [_ok_item()],
    )
    base.update(kw)
    return c.TpfBatch(**base)


def _raw(header: dict, block: bytes = b"", *, pad=True, magic=b"TPF1") -> bytes:
    """Arma un cuerpo TPF1 a mano (para casos inválidos)."""
    h = json.dumps(header, separators=(",", ":")).encode()
    if pad:
        h += b" " * ((-(8 + len(h))) % 8)
    return magic + struct.pack("<I", len(h)) + h + block


def _hdr(items, **kw):
    h = {
        "contract": "section-nodes.v1",
        "kind": "section",
        "topo_sha256": SHA,
        "cutter_version": c.CUTTER_VERSION,
        "engine": {"kind": "wasm", "version": "0.1.0", "fp_mode": 26},
        "items": items,
    }
    h.update(kw)
    return h


def _it(key=KEY_A, status="ok", n=2, offset=0, warnings=()):
    return {"section_key": key, "status": status, "warnings": list(warnings), "n": n, "offset": offset}


def _f64(*vals) -> bytes:
    return np.asarray(vals, dtype="<f8").tobytes()


def _invalid(body, **kw):
    with pytest.raises(c.TopoLocalError) as ei:
        c.parse_tpf1(body, **kw)
    assert ei.value.code == "profile_batch_invalid"
    assert ei.value.status_code == 422
    return ei.value


# ---------------------------------------------------------------- C1


def test_constants_match_contract():
    assert c.CUTTER_VERSION == "section-nodes.v1/mesh_plane-trimesh4.12.2/weld1e-3/round3"
    assert c.TPF1_MAGIC == b"TPF1" and c.TPG1_MAGIC == b"TPG1"
    assert c.ENDPOINT_TOLERANCE_M == 1.0e-3
    assert c.NODE_DISTANCE_DECIMALS == 3
    assert c.MERGE_SCALE == 1.0e8
    assert c.PROFILE_RESOLUTION_M == 0.1
    assert c.PLAN_GRID_MAX_NODES == 250_000
    assert c.MAX_PROFILE_ITEMS == 2000
    assert c.MAX_NODES_PER_ITEM == 200_000
    assert c.MAX_PROFILE_BODY_MB == 32
    assert c.ENGINE_FP_MODE == 26
    assert c.CONTRACT_NAME == "section-nodes.v1"
    assert c.PLAN_GRID_CONTRACT_NAME == "plan-grid.v1"


def test_profile_resolution_matches_detection_default():
    from core.config import DETECTION

    assert c.PROFILE_RESOLUTION_M == DETECTION.profile_resolution


# ---------------------------------------------------------------- C2


def test_section_key_is_stable_32_hex():
    k = c.section_key((100.0, 200.0), 0.5, 0.25, -50.0, 50.0)
    assert k == c.section_key((100.0, 200.0), 0.5, 0.25, -50.0, 50.0)
    assert len(k) == 32 and int(k, 16) >= 0 and k == k.lower()
    raw = json.dumps([1, 100.0, 200.0, 0.5, 0.25, -50.0, 50.0], separators=(",", ":"))
    assert k == hashlib.sha256(raw.encode()).hexdigest()[:32]


def test_section_key_changes_with_geometry_not_name():
    az = np.deg2rad(30.0)
    base = c.section_key((10.0, 20.0), float(np.sin(az)), float(np.cos(az)), -100.0, 100.0)
    az2 = np.deg2rad(31.0)
    turned = c.section_key((10.0, 20.0), float(np.sin(az2)), float(np.cos(az2)), -100.0, 100.0)
    moved = c.section_key((10.5, 20.0), float(np.sin(az)), float(np.cos(az)), -100.0, 100.0)
    longer = c.section_key((10.0, 20.0), float(np.sin(az)), float(np.cos(az)), -100.0, 120.0)
    assert len({base, turned, moved, longer}) == 4


def test_section_key_has_no_name_parameter():
    import inspect

    assert list(inspect.signature(c.section_key).parameters) == [
        "origin_xy", "dx", "dy", "lower", "upper"
    ]


@pytest.mark.parametrize("slot", range(6))
def test_section_key_negative_zero_equals_zero(slot):
    pos = [1.5, 2.5, 0.0, 0.0, 0.0, 0.0]
    pos[slot] = 0.0
    neg = list(pos)
    neg[slot] = -0.0

    def key(v):
        return c.section_key((v[0], v[1]), v[2], v[3], v[4], v[5])

    assert key(pos) == key(neg)


def test_section_key_accepts_numpy_scalars():
    a = c.section_key(np.array([1.0, 2.0]), np.float64(0.5), np.float64(0.25), np.float64(-1.0), np.float64(1.0))
    b = c.section_key((1.0, 2.0), 0.5, 0.25, -1.0, 1.0)
    assert a == b


def test_section_key_rejects_non_finite():
    with pytest.raises(ValueError):
        c.section_key((float("nan"), 0.0), 0.0, 1.0, -1.0, 1.0)
    with pytest.raises(ValueError):
        c.section_key((0.0, 0.0), 0.0, 1.0, float("-inf"), 1.0)


# ---------------------------------------------------------------- C6


def test_register_model_validates():
    ok = dict(
        sha256=SHA,
        filename="topo.stl",
        size_bytes=10,
        n_vertices=3,
        n_faces=1,
        bounds=dict(xmin=0, xmax=1, ymin=0, ymax=1, zmin=0, zmax=1),
        engine=dict(kind="wasm", version="0.1.0"),
    )
    m = c.TopoLocalRegister(**ok)
    assert m.engine.fp_mode == 26
    assert m.bounds.zmax == 1.0
    for patch in (
        {"sha256": "AB" * 32},
        {"sha256": "ab" * 31},
        {"filename": ""},
        {"filename": "x" * 256},
        {"size_bytes": 0},
        {"n_vertices": 0},
        {"n_faces": 0},
        {"engine": dict(kind="native", version="1")},
        {"bounds": dict(xmin=0)},
    ):
        with pytest.raises(Exception):
            c.TopoLocalRegister(**{**ok, **patch})


_REG_OK = dict(
    sha256=SHA,
    filename="topo.stl",
    size_bytes=10,
    n_vertices=3,
    n_faces=1,
    bounds=dict(xmin=0, xmax=1, ymin=0, ymax=1, zmin=0, zmax=1),
    engine=dict(kind="wasm", version="0.1.0"),
)


@pytest.mark.parametrize("bad", ["a\x00b.stl", "evil\x07.stl", "a\nb.stl", "a\rb.stl", "a\tb.stl", "x\x7f.stl", "\x1f"])
def test_register_filename_rejects_control_chars(bad):
    with pytest.raises(Exception):
        c.TopoLocalRegister(**{**_REG_OK, "filename": bad})


def test_register_filename_keeps_normal_unicode_names():
    for name in ("topo final (v2).stl", "Topografía Ñandú 2026.stl", "=HYPERLINK.stl", "a b.STL"):
        assert c.TopoLocalRegister(**{**_REG_OK, "filename": name}).filename == name


@pytest.mark.parametrize("field", ["size_bytes", "n_vertices", "n_faces"])
def test_register_numeric_upper_bounds(field):
    top = 2**53 - 1
    assert getattr(c.TopoLocalRegister(**{**_REG_OK, field: top}), field) == top
    for bad in (2**53, 2**63, 2**64):
        with pytest.raises(Exception):
            c.TopoLocalRegister(**{**_REG_OK, field: bad})


def test_register_engine_version_is_bounded():
    c.TopoLocalRegister(**{**_REG_OK, "engine": dict(kind="wasm", version="v" * 64)})
    with pytest.raises(Exception):
        c.TopoLocalRegister(**{**_REG_OK, "engine": dict(kind="wasm", version="v" * 65)})
    with pytest.raises(Exception):
        c.EngineInfo(kind="wasm", version="v" * 10_000_000)


def test_register_bounds_must_be_ordered():
    c.TopoLocalRegister(**{**_REG_OK, "bounds": dict(xmin=1, xmax=1, ymin=0, ymax=1, zmin=0, zmax=0)})
    for axis in "xyz":
        bad = dict(xmin=0, xmax=1, ymin=0, ymax=1, zmin=0, zmax=1)
        bad[axis + "min"], bad[axis + "max"] = 2.0, 1.0
        with pytest.raises(Exception):
            c.TopoLocalRegister(**{**_REG_OK, "bounds": bad})


# ---------------------------------------------------------------- C13


def test_error_codes_and_detail_shape():
    assert set(c.ERROR_CODES) == {
        "topo_profiles_missing",
        "topo_fingerprint_mismatch",
        "cutter_version_mismatch",
        "topo_server_mesh_exists",
        "topo_local_not_registered",
        "profile_batch_invalid",
        "profile_body_too_large",
        "plan_grid_spec_mismatch",
    }
    assert c.ERROR_STATUS["profile_batch_invalid"] == 422
    assert c.ERROR_STATUS["profile_body_too_large"] == 413
    assert c.ERROR_STATUS["topo_local_not_registered"] == 404
    assert c.TopoLocalError("topo_local_not_registered").status_code == 404
    for code in (
        "topo_profiles_missing",
        "topo_fingerprint_mismatch",
        "cutter_version_mismatch",
        "topo_server_mesh_exists",
        "plan_grid_spec_mismatch",
    ):
        assert c.ERROR_STATUS[code] == 409
    e = c.TopoLocalError("topo_profiles_missing", missing=["S-01"])
    assert e.status_code == 409
    assert e.detail == {"code": "topo_profiles_missing", "missing": ["S-01"]}
    with pytest.raises(ValueError):
        c.TopoLocalError("not_a_code")


# ---------------------------------------------------------------- C3 golden


def test_golden_files_exist_and_match_generator():
    gen = _load_generator()
    out = gen.build_all()
    for name in ("tpf1_golden.bin", "tpf1_golden.json", "tpf1_station_golden.bin"):
        assert (FIXTURES / name).read_bytes() == out[name], name


def test_golden_section_parses_to_three_items_one_failed():
    body = (FIXTURES / "tpf1_golden.bin").read_bytes()
    b = c.parse_tpf1(body)
    assert b.kind == "section" and b.sector is None and b.longitudinal_step is None
    assert len(b.items) == 3
    assert [i.status for i in b.items] == ["ok", "ok", "failed"]
    failed = b.items[2]
    assert failed.warnings == ["no_section_intersection"] and failed.n == 0
    assert b.cutter_version == c.CUTTER_VERSION
    assert b.engine.fp_mode == 26
    meta = json.loads((FIXTURES / "tpf1_golden.json").read_text(encoding="utf-8"))
    sec = meta["section"]
    assert sec["topo_sha256"] == b.topo_sha256
    for item, expected in zip(b.items, sec["items"]):
        assert item.section_key == expected["section_key"]
        assert item.distances.tolist() == expected["distances"]
        assert item.elevations.tolist() == expected["elevations"]


def test_golden_header_is_padded_and_aligned():
    body = (FIXTURES / "tpf1_golden.bin").read_bytes()
    (h,) = struct.unpack_from("<I", body, 4)
    assert (8 + h) % 8 == 0
    json.loads(body[8 : 8 + h])
    assert (len(body) - 8 - h) % 8 == 0


def test_golden_station_has_sector_and_step():
    b = c.parse_tpf1((FIXTURES / "tpf1_station_golden.bin").read_bytes())
    assert b.kind == "station"
    assert b.sector == "Sector Ñ-1"
    assert b.longitudinal_step == 2.0
    assert len(b.items) >= 1 and all(i.status == "ok" for i in b.items)
    meta = json.loads((FIXTURES / "tpf1_golden.json").read_text(encoding="utf-8"))
    assert meta["station"]["sector"] == "Sector Ñ-1"
    assert meta["station"]["longitudinal_step"] == 2.0


@pytest.mark.parametrize("name", ["tpf1_golden.bin", "tpf1_station_golden.bin"])
def test_encode_parse_roundtrip_is_byte_identical(name):
    body = (FIXTURES / name).read_bytes()
    assert c.encode_tpf1(c.parse_tpf1(body)) == body


def test_encode_roundtrip_and_parse_returns_independent_arrays():
    b = _batch([_ok_item(KEY_A, 4), _ok_item(KEY_B, 2)])
    body = c.encode_tpf1(b)
    assert body[:4] == b"TPF1"
    back = c.parse_tpf1(body)
    assert back.items[1].offset == 8
    np.testing.assert_array_equal(back.items[0].distances, b.items[0].distances)
    np.testing.assert_array_equal(back.items[1].elevations, b.items[1].elevations)
    assert back.items[0].distances.dtype == np.float64
    assert back.items[0].distances.flags.writeable


def test_encode_integral_float_header_matches_js_json_stringify():
    body = c.encode_tpf1(_batch(kind="station", sector="S", longitudinal_step=2.0))
    (h,) = struct.unpack_from("<I", body, 4)
    assert b'"longitudinal_step":2,' in body[8 : 8 + h]
    assert c.parse_tpf1(body).longitudinal_step == 2.0


def test_encode_rejects_invalid_batch():
    with pytest.raises(c.TopoLocalError):
        c.encode_tpf1(_batch(kind="station"))  # sin sector ni paso


# ---------------------------------------------------------------- C3 rechazos


def test_station_without_sector_or_step_is_rejected():
    items = [_it()]
    blk = _f64(0.0, 1.0, 5.0, 6.0)
    ok = _hdr(items, kind="station", sector="S", longitudinal_step=2.0)
    assert c.parse_tpf1(_raw(ok, blk)).kind == "station"
    no_sector = {k: v for k, v in ok.items() if k != "sector"}
    no_step = {k: v for k, v in ok.items() if k != "longitudinal_step"}
    _invalid(_raw(no_sector, blk))
    _invalid(_raw(no_step, blk))
    _invalid(_raw({**ok, "sector": None}, blk))
    _invalid(_raw({**ok, "sector": 3}, blk))
    for bad in ("2", None, True, float("nan"), 0, -1.0):
        _invalid(_raw({**ok, "longitudinal_step": bad}, blk))


def test_station_sector_may_be_empty_text():
    """``sector=""`` (sección sin sector, sesión real) es texto válido en un lote station."""
    blk = _f64(0.0, 1.0, 5.0, 6.0)
    b = c.parse_tpf1(_raw(_hdr([_it()], kind="station", sector="", longitudinal_step=2.0), blk))
    assert (b.kind, b.sector, b.longitudinal_step) == ("station", "", 2.0)
    body = c.encode_tpf1(_batch(kind="station", sector="", longitudinal_step=2.0))
    assert c.parse_tpf1(body).sector == ""
    (h,) = struct.unpack_from("<I", body, 4)
    assert b'"sector":""' in body[8 : 8 + h]


def test_section_batch_rejects_sector_fields():
    blk = _f64(0.0, 1.0, 5.0, 6.0)
    _invalid(_raw(_hdr([_it()], sector="S"), blk))
    _invalid(_raw(_hdr([_it()], sector=""), blk))
    _invalid(_raw(_hdr([_it()], longitudinal_step=2.0), blk))


def test_bad_magic():
    body = _raw(_hdr([_it()]), _f64(0, 1, 5, 6), magic=b"TPG1")
    _invalid(body)
    _invalid(b"")
    _invalid(b"TPF")
    _invalid(b"XXXX" + body[4:])


def test_header_without_8_byte_padding():
    h = json.dumps(_hdr([_it()]), separators=(",", ":")).encode()
    h += b" " * 3  # fuerza (8+H) % 8 != 0
    if (8 + len(h)) % 8 == 0:
        h += b" "
    body = b"TPF1" + struct.pack("<I", len(h)) + h + _f64(0, 1, 5, 6)
    assert (8 + len(h)) % 8 != 0
    _invalid(body)


def test_header_length_beyond_body_or_not_json():
    _invalid(b"TPF1" + struct.pack("<I", 4096) + b" " * 8)
    junk = b"not json!" + b" " * 7
    _invalid(b"TPF1" + struct.pack("<I", len(junk)) + junk)
    arr = b"[1,2,3]" + b" " * 1
    _invalid(b"TPF1" + struct.pack("<I", len(arr)) + arr)
    _invalid(b"TPF1" + struct.pack("<I", 0))  # H = 0: sin cabecera


def test_block_not_multiple_of_8():
    _invalid(_raw(_hdr([_it()]), _f64(0, 1, 5, 6) + b"\x00\x00"))


@pytest.mark.parametrize("offset", [1, 100, -1])
def test_offset_out_of_range(offset):
    _invalid(_raw(_hdr([_it(n=2, offset=offset)]), _f64(0, 1, 5, 6)))


def test_n_exceeds_block():
    _invalid(_raw(_hdr([_it(n=3, offset=0)]), _f64(0, 1, 5, 6)))


@pytest.mark.parametrize("bad", [float("nan"), float("inf"), float("-inf")])
@pytest.mark.parametrize("pos", [0, 3])
def test_non_finite_nodes(bad, pos):
    vals = [0.0, 1.0, 5.0, 6.0]
    vals[pos] = bad
    _invalid(_raw(_hdr([_it()]), _f64(*vals)))


def test_ok_item_with_n_below_2():
    _invalid(_raw(_hdr([_it(n=1)]), _f64(0.0, 5.0)))
    _invalid(_raw(_hdr([_it(n=0)]), b""))


def test_failed_item_rules():
    failed = lambda **kw: _it(status="failed", n=0, offset=0, warnings=("no_section_intersection",))  # noqa: E731
    ok = c.parse_tpf1(_raw(_hdr([failed()])))
    assert ok.items[0].status == "failed" and ok.items[0].n == 0
    for w in c.STAGE_A_FAILURE_WARNINGS:
        c.parse_tpf1(_raw(_hdr([_it(status="failed", n=0, warnings=(w,))])))
    _invalid(_raw(_hdr([_it(status="failed", n=0, warnings=("minor_profile_reversal_normalized",))])))
    _invalid(_raw(_hdr([_it(status="failed", n=2, offset=0, warnings=("section_cut_error",))]), _f64(0, 1, 5, 6)))
    _invalid(_raw(_hdr([_it(status="failed", n=0, offset=4, warnings=("section_cut_error",))]), _f64(0, 1, 5, 6)))


def test_bad_status_and_keys_and_duplicates():
    _invalid(_raw(_hdr([_it(status="maybe")]), _f64(0, 1, 5, 6)))
    _invalid(_raw(_hdr([_it(key="XYZ")]), _f64(0, 1, 5, 6)))
    _invalid(_raw(_hdr([_it(key=KEY_A.upper())]), _f64(0, 1, 5, 6)))
    _invalid(_raw(_hdr([_it(KEY_A, offset=0), _it(KEY_A, offset=4)]), _f64(0, 1, 5, 6, 0, 1, 5, 6)))


def test_overlapping_offsets_are_rejected_without_copying():
    # ataque F68B-01: muchos ítems apuntando al mismo rango del bloque
    blk = _f64(0, 1, 5, 6)
    _invalid(_raw(_hdr([_it(KEY_A, offset=0), _it(KEY_B, offset=0)]), blk))
    _invalid(_raw(_hdr([_it(KEY_A, n=2, offset=0), _it(KEY_B, n=1, offset=2)]), blk + _f64(9, 9)))  # solapa [0,4) y [2,4)


def test_out_of_order_offsets_are_rejected():
    blk = _f64(0, 1, 5, 6, 0, 2, 5, 7)
    _invalid(_raw(_hdr([_it(KEY_A, offset=4), _it(KEY_B, offset=0)]), blk))


def test_contiguous_and_gapped_increasing_offsets_are_accepted():
    blk = _f64(0, 1, 5, 6, 0, 2, 5, 7)
    b = c.parse_tpf1(_raw(_hdr([_it(KEY_A, offset=0), _it(KEY_B, offset=4)]), blk))
    assert [it.offset for it in b.items] == [0, 4]
    gap = _f64(0, 1, 5, 6, 99, 99, 0, 2, 5, 7)
    b = c.parse_tpf1(_raw(_hdr([_it(KEY_A, offset=0), _it(KEY_B, offset=6)]), gap))
    assert [it.offset for it in b.items] == [0, 6]


def test_failed_items_do_not_take_part_in_offset_ordering():
    blk = _f64(0, 1, 5, 6)
    fail = lambda k: _it(k, status="failed", n=0, offset=0, warnings=("section_cut_error",))  # noqa: E731
    b = c.parse_tpf1(_raw(_hdr([fail(KEY_C), _it(KEY_A, offset=0), fail(KEY_B)]), blk))
    assert [it.status for it in b.items] == ["failed", "ok", "failed"]


def test_review_attack_2000_items_same_offset_fails_fast():
    # 2000 ítems con n=200_000, offset=0 sobre un bloque de 3,2 MB (~6,4 GB si se copiara)
    block = np.zeros(400_000, dtype="<f8").tobytes()
    items = [_it(f"{i:032x}", n=200_000, offset=0) for i in range(2000)]
    body = _raw(_hdr(items), block)
    import tracemalloc

    tracemalloc.start()
    try:
        _invalid(body)
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert peak < 20 * 1024 * 1024


def test_sum_of_node_bytes_cannot_exceed_block():
    # intervalos disjuntos pero que no caben: ya lo rechaza offset + 2n > block
    blk = _f64(0, 1, 5, 6)
    _invalid(_raw(_hdr([_it(KEY_A, offset=0), _it(KEY_B, offset=4)]), blk))


def test_ok_item_warnings_must_be_empty():
    blk = _f64(0, 1, 5, 6)
    _invalid(_raw(_hdr([_it(warnings=("x",))]), blk))
    _invalid(_raw(_hdr([_it(warnings=tuple("w" for _ in range(5000)))]), blk))
    _invalid(_raw(_hdr([_it(warnings=("w" * 100_000,))]), blk))
    assert c.parse_tpf1(_raw(_hdr([_it()]), blk)).items[0].warnings == []


def test_failed_item_warnings_are_bounded():
    blk = b""
    many = ("section_cut_error",) * 50
    _invalid(_raw(_hdr([_it(status="failed", n=0, warnings=many)]), blk))
    c.parse_tpf1(_raw(_hdr([_it(status="failed", n=0, warnings=("section_cut_error",) * 5)]), blk))


def test_non_int_n_and_offset():
    blk = _f64(0, 1, 5, 6)
    _invalid(_raw(_hdr([{**_it(), "n": 2.0}]), blk))
    _invalid(_raw(_hdr([{**_it(), "n": True}]), blk))
    _invalid(_raw(_hdr([{**_it(), "offset": "0"}]), blk))


def test_header_field_validation():
    blk = _f64(0, 1, 5, 6)
    _invalid(_raw(_hdr([_it()], contract="section-nodes.v2"), blk))
    _invalid(_raw(_hdr([_it()], kind="other"), blk))
    _invalid(_raw(_hdr([_it()], topo_sha256="zz"), blk))
    _invalid(_raw(_hdr([_it()], topo_sha256=SHA.upper()), blk))
    _invalid(_raw(_hdr([_it()], cutter_version=3), blk))
    _invalid(_raw(_hdr([_it()], engine={"kind": "native", "version": "1", "fp_mode": 26}), blk))
    _invalid(_raw(_hdr([_it()], engine={"kind": "wasm", "fp_mode": 26}), blk))
    h = _hdr([_it()])
    h["items"] = "no"
    _invalid(_raw(h, blk))
    h = _hdr([_it()])
    del h["items"]
    _invalid(_raw(h, blk))


def test_limits(monkeypatch):
    # tamaño del cuerpo -> 413 profile_body_too_large (límite por petición)
    body = c.encode_tpf1(_batch())
    with pytest.raises(c.TopoLocalError) as ei:
        c.parse_tpf1(body, max_body_bytes=len(body) - 1)
    assert ei.value.code == "profile_body_too_large" and ei.value.status_code == 413
    assert c.parse_tpf1(body, max_body_bytes=len(body)).items
    # items y nodos por item -> 422
    two = c.encode_tpf1(_batch([_ok_item(KEY_A), _ok_item(KEY_B)]))
    three_nodes = c.encode_tpf1(_batch([_ok_item(KEY_A, 3)]))
    monkeypatch.setattr(c, "MAX_PROFILE_ITEMS", 1)
    _invalid(two)
    monkeypatch.setattr(c, "MAX_PROFILE_ITEMS", 2000)
    monkeypatch.setattr(c, "MAX_NODES_PER_ITEM", 2)
    _invalid(three_nodes)
    monkeypatch.setattr(c, "MAX_NODES_PER_ITEM", 200_000)
    assert c.DEFAULT_MAX_PROFILE_BODY_BYTES == 32 * 1024 * 1024


def test_batch_identity_checks():
    b = _batch()
    c.check_batch_identity(b, topo_sha256=SHA)
    with pytest.raises(c.TopoLocalError) as ei:
        c.check_batch_identity(b, topo_sha256="cd" * 32)
    assert ei.value.code == "topo_fingerprint_mismatch" and ei.value.status_code == 409
    other = _batch(cutter_version="section-nodes.v0/x")
    with pytest.raises(c.TopoLocalError) as ei:
        c.check_batch_identity(other, topo_sha256=SHA)
    assert ei.value.code == "cutter_version_mismatch"


def test_parse_accepts_memoryview_and_bytearray():
    body = c.encode_tpf1(_batch())
    assert c.parse_tpf1(bytearray(body)).items[0].n == 3
    assert c.parse_tpf1(memoryview(body)).items[0].n == 3


# ---------------------------------------------------------------- C8 TPG1


def _tpg(z: np.ndarray, **kw) -> bytes:
    ny, nx = z.shape
    header = dict(
        contract="plan-grid.v1", topo_sha256=SHA, grid_key="gk-1", x0=1000.0, y0=2000.0, cell_m=5.0, nx=nx, ny=ny
    )
    header.update(kw)
    h = json.dumps(header, separators=(",", ":")).encode()
    h += b" " * ((-(8 + len(h))) % 8)
    return b"TPG1" + struct.pack("<I", len(h)) + h + z.astype("<f4").tobytes()


def test_tpg1_accepts_nan_and_returns_grid():
    z = np.array([[1.0, np.nan, 3.0], [4.0, 5.0, np.nan]], dtype=np.float32)
    g = c.parse_tpg1(_tpg(z))
    assert (g.nx, g.ny) == (3, 2)
    assert g.x0 == 1000.0 and g.y0 == 2000.0 and g.cell_m == 5.0
    assert g.topo_sha256 == SHA and g.grid_key == "gk-1"
    assert g.z.shape == (2, 3) and g.z.dtype == np.float32
    np.testing.assert_array_equal(np.isnan(g.z), np.isnan(z))
    np.testing.assert_array_equal(g.z[~np.isnan(g.z)], z[~np.isnan(z)])


def test_tpg1_all_nan_is_parsed():
    g = c.parse_tpg1(_tpg(np.full((2, 2), np.nan, dtype=np.float32)))
    assert np.isnan(g.z).all()


@pytest.mark.parametrize("bad", [np.inf, -np.inf])
def test_tpg1_rejects_infinity(bad):
    z = np.array([[1.0, bad], [2.0, 3.0]], dtype=np.float32)
    with pytest.raises(c.TopoLocalError) as ei:
        c.parse_tpg1(_tpg(z))
    assert ei.value.code == "profile_batch_invalid"


def test_tpg1_structure_errors():
    z = np.zeros((2, 3), dtype=np.float32)
    good = _tpg(z)
    cases = [
        b"",
        b"XXXX" + good[4:],
        b"TPF1" + good[4:],
        good[:-4],  # carga corta
        good + b"\x00\x00\x00\x00",  # carga larga
        _tpg(z, contract="plan-grid.v2"),
        _tpg(z, nx=4),
        _tpg(z, ny=0),
        _tpg(z, cell_m=0.0),
        _tpg(z, cell_m=float("nan")),
        _tpg(z, x0="1"),
        _tpg(z, grid_key=""),
        _tpg(z, topo_sha256="zz"),
    ]
    for body in cases:
        with pytest.raises(c.TopoLocalError) as ei:
            c.parse_tpg1(body)
        assert ei.value.code == "profile_batch_invalid", body[:40]
    # relleno
    h = json.dumps(
        dict(contract="plan-grid.v1", topo_sha256=SHA, grid_key="k", x0=0, y0=0, cell_m=1, nx=3, ny=2),
        separators=(",", ":"),
    ).encode()
    h += b" "
    if (8 + len(h)) % 8 == 0:
        h += b" "
    with pytest.raises(c.TopoLocalError):
        c.parse_tpg1(b"TPG1" + struct.pack("<I", len(h)) + h + z.tobytes())


def test_tpg1_limits():
    big = c.PLAN_GRID_MAX_NODES + 1
    header = dict(
        contract="plan-grid.v1", topo_sha256=SHA, grid_key="k", x0=0.0, y0=0.0, cell_m=1.0, nx=big, ny=1
    )
    h = json.dumps(header, separators=(",", ":")).encode()
    h += b" " * ((-(8 + len(h))) % 8)
    body = b"TPG1" + struct.pack("<I", len(h)) + h + np.zeros(big, dtype="<f4").tobytes()
    with pytest.raises(c.TopoLocalError) as ei:
        c.parse_tpg1(body)
    assert ei.value.code == "profile_batch_invalid"
    with pytest.raises(c.TopoLocalError) as ei:
        c.parse_tpg1(_tpg(np.zeros((2, 2), dtype=np.float32)), max_body_bytes=10)
    assert ei.value.code == "profile_body_too_large"


# ---------------------------------------------------------------- W0.3c (R4)

HEADER_KEY_ORDER_SECTION = ["contract", "kind", "topo_sha256", "cutter_version", "engine", "items"]
HEADER_KEY_ORDER_STATION = [
    "contract", "kind", "sector", "longitudinal_step", "topo_sha256", "cutter_version", "engine", "items",
]


def _header_keys(body: bytes) -> list[str]:
    (h,) = struct.unpack_from("<I", body, 4)
    return list(json.loads(body[8 : 8 + h]).keys())


def test_plan_grid_key_matches_c5_formula():
    k = c.plan_grid_key(SHA, 1000.0, 2000.5, 5.0, 399, 612)
    raw = f"{SHA}|1000.000000|2000.500000|5.000000|399|612"
    assert k == hashlib.sha256(raw.encode()).hexdigest()[:32]
    assert len(k) == 32 and k == k.lower()
    int(k, 16)


def test_plan_grid_key_varies_with_every_input():
    base = (SHA, 1000.0, 2000.0, 5.0, 10, 20)
    keys = {c.plan_grid_key(*base)}
    for i, v in enumerate(("cd" * 32, 1000.5, 2000.5, 5.5, 11, 21), start=0):
        args = list(base)
        args[i] = v
        keys.add(c.plan_grid_key(*args))
    assert len(keys) == 7


def test_plan_grid_key_negative_zero_equals_zero():
    assert c.plan_grid_key(SHA, -0.0, 0.0, 5.0, 3, 3) == c.plan_grid_key(SHA, 0.0, 0.0, 5.0, 3, 3)
    assert c.plan_grid_key(SHA, 0.0, -0.0, 5.0, 3, 3) == c.plan_grid_key(SHA, 0.0, 0.0, 5.0, 3, 3)
    assert c.plan_grid_key(SHA, np.float64(-0.0), 0.0, 5.0, np.int64(3), 3) == c.plan_grid_key(
        SHA, 0.0, 0.0, 5.0, 3, 3
    )


@pytest.mark.parametrize("bad", [float("nan"), float("inf"), -float("inf")])
@pytest.mark.parametrize("slot", [1, 2, 3])
def test_plan_grid_key_rejects_non_finite(slot, bad):
    args = [SHA, 1.0, 2.0, 5.0, 3, 3]
    args[slot] = bad
    with pytest.raises(ValueError):
        c.plan_grid_key(*args)


@pytest.mark.parametrize("slot", [4, 5])
@pytest.mark.parametrize(
    "bad",
    [True, False, float("inf"), -float("inf"), float("nan"), 3.0, 3.5, "3", None, np.bool_(True)],
)
def test_plan_grid_key_requires_real_integer_nx_ny(slot, bad):
    """W0C-02: ``bool``, ``float`` e ``inf`` en nx/ny dan ValueError (nunca OverflowError)."""
    args = [SHA, 1.0, 2.0, 5.0, 3, 3]
    args[slot] = bad
    with pytest.raises(ValueError):
        c.plan_grid_key(*args)


def test_plan_grid_key_still_accepts_numpy_integers():
    assert c.plan_grid_key(SHA, 0.0, 0.0, 5.0, np.int32(3), np.int64(4)) == c.plan_grid_key(SHA, 0.0, 0.0, 5.0, 3, 4)


def test_plan_grid_key_rejects_bad_inputs():
    for args in (
        (SHA.upper(), 0.0, 0.0, 5.0, 3, 3),
        (SHA + "\n", 0.0, 0.0, 5.0, 3, 3),
        (SHA, 0.0, 0.0, 0.0, 3, 3),
        (SHA, 0.0, 0.0, 5.0, 0, 3),
        (SHA, 0.0, 0.0, 5.0, 3, 0),
    ):
        with pytest.raises(ValueError):
            c.plan_grid_key(*args)


@pytest.mark.parametrize("name", ["tpf1_golden.bin", "tpf1_station_golden.bin"])
def test_golden_header_key_order_is_canonical(name):
    expected = HEADER_KEY_ORDER_STATION if "station" in name else HEADER_KEY_ORDER_SECTION
    assert _header_keys((FIXTURES / name).read_bytes()) == expected


def test_encoder_header_key_order_is_canonical():
    assert _header_keys(c.encode_tpf1(_batch())) == HEADER_KEY_ORDER_SECTION
    body = c.encode_tpf1(_batch(kind="station", sector="S", longitudinal_step=2.0))
    assert _header_keys(body) == HEADER_KEY_ORDER_STATION


def test_golden_json_key_order_matches_header_order():
    meta = json.loads((FIXTURES / "tpf1_golden.json").read_text(encoding="utf-8"))
    assert list(meta["section"].keys()) == ["kind", "topo_sha256", "cutter_version", "engine", "items", "bin_sha256"]
    assert list(meta["station"].keys()) == [
        "kind", "sector", "longitudinal_step", "topo_sha256", "cutter_version", "engine", "items", "bin_sha256",
    ]
    assert list(meta["section"]["engine"].keys()) == ["kind", "version", "fp_mode"]
    for sec in (meta["section"], meta["station"]):
        for it in sec["items"]:
            assert list(it.keys()) == [
                "section_key", "status", "warnings", "n", "offset", "distances", "elevations",
            ]


def test_golden_failed_item_has_offset_zero():
    meta = json.loads((FIXTURES / "tpf1_golden.json").read_text(encoding="utf-8"))
    failed = [i for i in meta["section"]["items"] if i["status"] == "failed"]
    assert len(failed) == 1 and failed[0]["offset"] == 0 and failed[0]["n"] == 0
    assert c.parse_tpf1((FIXTURES / "tpf1_golden.bin").read_bytes()).items[2].offset == 0


def test_encode_failed_item_always_writes_offset_zero():
    items = [_ok_item(KEY_A, 3), c.TpfItem(KEY_B, "failed", ["section_cut_error"], offset=99), _ok_item(KEY_C, 2)]
    back = c.parse_tpf1(c.encode_tpf1(_batch(items)))
    assert [i.offset for i in back.items] == [0, 0, 6]


def test_failed_item_nonzero_offset_is_rejected():
    _invalid(_raw(_hdr([_it(status="failed", n=0, offset=2, warnings=("section_cut_error",))]), _f64(0, 1, 5, 6)))


# --- fullmatch: no se acepta un "\n" final

def test_trailing_newline_rejected_in_fingerprint_and_section_key():
    blk = _f64(0, 1, 5, 6)
    _invalid(_raw(_hdr([_it()], topo_sha256=SHA + "\n"), blk))
    _invalid(_raw(_hdr([_it(key=KEY_A + "\n")]), blk))
    with pytest.raises(c.TopoLocalError):
        c.encode_tpf1(_batch(topo_sha256=SHA + "\n"))
    with pytest.raises(c.TopoLocalError):
        c.encode_tpf1(_batch([_ok_item(KEY_A + "\n")]))


def test_tpg1_trailing_newline_rejected():
    z = np.zeros((2, 2), dtype=np.float32)
    with pytest.raises(c.TopoLocalError) as ei:
        c.parse_tpg1(_tpg(z, topo_sha256=SHA + "\n"))
    assert ei.value.code == "profile_batch_invalid"


def test_register_sha256_trailing_newline_rejected():
    ok = dict(
        sha256=SHA, filename="t.stl", size_bytes=1, n_vertices=3, n_faces=1,
        bounds=dict(xmin=0, xmax=1, ymin=0, ymax=1, zmin=0, zmax=1), engine=dict(kind="wasm", version="0.1.0"),
    )
    c.TopoLocalRegister(**ok)
    with pytest.raises(Exception):
        c.TopoLocalRegister(**{**ok, "sha256": SHA + "\n"})


# --- campos desconocidos

def test_unknown_fields_are_rejected():
    blk = _f64(0, 1, 5, 6)
    _invalid(_raw(_hdr([_it()], extra=1), blk))
    _invalid(_raw(_hdr([{**_it(), "extra": 1}]), blk))
    _invalid(_raw(_hdr([_it()], engine={"kind": "wasm", "version": "0.1.0", "fp_mode": 26, "extra": 1}), blk))
    z = np.zeros((2, 2), dtype=np.float32)
    with pytest.raises(c.TopoLocalError):
        c.parse_tpg1(_tpg(z, extra=1))


@pytest.mark.parametrize("bad", ["26", True, False, 26.0, None])
def test_engine_info_fp_mode_is_strict_int(bad):
    """``fp_mode`` solo acepta enteros reales: ni texto ``"26"`` ni ``True``."""
    with pytest.raises(Exception):
        c.EngineInfo(kind="wasm", version="0.1.0", fp_mode=bad)
    with pytest.raises(Exception):
        c.EngineInfo.model_validate({"kind": "wasm", "version": "0.1.0", "fp_mode": bad})
    with pytest.raises(Exception):
        c.TopoLocalRegister.model_validate(
            dict(
                sha256=SHA, filename="t.stl", size_bytes=1, n_vertices=3, n_faces=1,
                bounds=dict(xmin=0, xmax=1, ymin=0, ymax=1, zmin=0, zmax=1),
                engine={"kind": "wasm", "version": "0.1.0", "fp_mode": bad},
            )
        )
    assert c.EngineInfo(kind="wasm", version="0.1.0", fp_mode=26).fp_mode == 26


def test_engine_info_rejects_unknown_fields_and_empty_version():
    with pytest.raises(Exception):
        c.EngineInfo(kind="wasm", version="0.1.0", fp_mode=26, extra=1)
    with pytest.raises(Exception):
        c.EngineInfo(kind="wasm", version="")
    assert c.EngineInfo(kind="wasm", version="0.1.0").fp_mode == 26
    _invalid(_raw(_hdr([_it()], engine={"kind": "wasm", "version": "", "fp_mode": 26}), _f64(0, 1, 5, 6)))
    with pytest.raises(Exception):
        c.TopoLocalRegister(
            sha256=SHA, filename="t.stl", size_bytes=1, n_vertices=3, n_faces=1,
            bounds=dict(xmin=0, xmax=1, ymin=0, ymax=1, zmin=0, zmax=1), engine=dict(kind="wasm", version=""),
        )


# --- TopoBounds no finitos

@pytest.mark.parametrize("bad", [float("nan"), float("inf"), -float("inf")])
@pytest.mark.parametrize("field", ["xmin", "xmax", "ymin", "ymax", "zmin", "zmax"])
def test_topo_bounds_rejects_non_finite(field, bad):
    vals = dict(xmin=0, xmax=1, ymin=0, ymax=1, zmin=0, zmax=1)
    c.TopoBounds(**vals)
    with pytest.raises(Exception):
        c.TopoBounds(**{**vals, field: bad})
    with pytest.raises(Exception):
        c.TopoLocalRegister(
            sha256=SHA, filename="t.stl", size_bytes=1, n_vertices=3, n_faces=1,
            bounds={**vals, field: bad}, engine=dict(kind="wasm", version="0.1.0"),
        )


# --- encode_tpg1

def test_encode_tpg1_roundtrip_with_nan():
    z = np.array([[1.0, np.nan, 3.5], [np.nan, 5.25, 6.0]], dtype=np.float32)
    key = c.plan_grid_key(SHA, 1000.0, 2000.0, 5.0, 3, 2)
    grid = c.PlanGrid(SHA, key, 1000.0, 2000.0, 5.0, 3, 2, z)
    body = c.encode_tpg1(grid)
    assert body[:4] == b"TPG1"
    (h,) = struct.unpack_from("<I", body, 4)
    assert h % 8 == 0 and (8 + h) % 8 == 0
    assert list(json.loads(body[8 : 8 + h]).keys()) == [
        "contract", "topo_sha256", "grid_key", "x0", "y0", "cell_m", "nx", "ny",
    ]
    assert len(body) == 8 + h + 4 * 6
    back = c.parse_tpg1(body)
    assert (back.topo_sha256, back.grid_key) == (SHA, key)
    assert (back.x0, back.y0, back.cell_m, back.nx, back.ny) == (1000.0, 2000.0, 5.0, 3, 2)
    assert back.z.shape == (2, 3) and back.z.dtype == np.float32
    np.testing.assert_array_equal(np.isnan(back.z), np.isnan(z))
    np.testing.assert_array_equal(back.z[~np.isnan(back.z)], z[~np.isnan(z)])
    assert c.encode_tpg1(back) == body


def test_encode_tpg1_all_nan_roundtrip():
    z = np.full((2, 2), np.nan, dtype=np.float32)
    back = c.parse_tpg1(c.encode_tpg1(c.PlanGrid(SHA, "k", 0.0, 0.0, 1.0, 2, 2, z)))
    assert np.isnan(back.z).all()
