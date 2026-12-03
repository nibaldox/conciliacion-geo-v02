from __future__ import annotations

import dataclasses
import hashlib
import io
import os
import sys
import tempfile
from contextlib import nullcontext
from pathlib import Path

import ezdxf
import pytest

import core.instability_import as importer
import ui.instability_upload as upload_mod
import ui.step1_upload as step1
from tests.support import instability_dxf as synthetic

DXF_F12 = synthetic.synthetic_f12_path()
DXF_F9 = synthetic.synthetic_f9_path()
RECT = [(0, 0, 1), (4, 0, 2), (4, 3, 3), (0, 3, 4)]


def dxf_bytes(build, units=6):
    doc = ezdxf.new("R2010")
    doc.header["$INSUNITS"] = units
    build(doc.modelspace())
    buffer = io.StringIO()
    doc.write(buffer)
    return buffer.getvalue().encode("utf-8")


def rect_dxf(points=None, units=6):
    pts = RECT if points is None else points
    return dxf_bytes(lambda m: m.add_polyline3d(pts, close=True), units=units)


def file_bytes(path):
    return path.read_bytes()


class Upload(io.BytesIO):
    def __init__(self, name, data):
        super().__init__(data)
        self.name = name
        self.size = len(data)


class Session(dict):
    def __getattr__(self, name):
        try:
            return self[name]
        except KeyError:
            raise AttributeError(name) from None

    def __setattr__(self, name, value):
        self[name] = value


class Rerun(Exception):
    pass


class FakeStreamlit:
    def __init__(self, session, *, uploads=(), clicks=(), bench=None, units=None, live_key=None):
        self.session_state = session
        self.uploads = list(uploads)
        self.clicks = set(clicks)
        self.bench = dict(bench or {})
        self.units = dict(units or {})
        self.live_key = live_key
        self.log = []
        self.keys = []
        self.rerun_called = False

    def file_uploader(self, label, *, key=None, **kwargs):
        self.keys.append(("uploader", key))
        self.log.append(("uploader", label))
        if self.live_key is not None and key != self.live_key:
            return []
        return list(self.uploads)

    def button(self, label, *, key=None, **kwargs):
        self.log.append(("button", key))
        return key in self.clicks

    def number_input(self, label, *, value=None, key=None, **kwargs):
        self.keys.append(("number", key))
        return self.bench.get(key, value)

    def selectbox(self, label, options, *, index=None, key=None, **kwargs):
        self.keys.append(("select", key))
        return self.units.get(key)

    def rerun(self):
        self.rerun_called = True
        raise Rerun()

    def container(self, **kwargs):
        return nullcontext()

    def columns(self, spec, **kwargs):
        count = spec if isinstance(spec, int) else len(spec)
        return [nullcontext() for _ in range(count)]

    _RECORDED = ("success", "warning", "error", "info", "caption", "markdown")

    def __getattr__(self, name):
        if name in FakeStreamlit._RECORDED:
            return lambda text, *args, **kwargs: self.log.append((name, text))
        return lambda *args, **kwargs: None

    def texts(self, kind):
        return [text for k, text in self.log if k == kind]


@pytest.fixture
def state(monkeypatch):
    calls = {"set": [], "files": []}
    module = type(sys)("ui.instability_state")
    module.get_instability_files = lambda: list(calls["files"])

    def set_files(files):
        calls["set"].append(list(files))
        calls["files"] = list(files)

    module.set_instability_files = set_files
    module.instability_token = lambda: str(len(calls["files"]))
    monkeypatch.setitem(sys.modules, "ui.instability_state", module)
    return calls


@pytest.fixture
def run_ui(monkeypatch, state):
    def run(fake):
        monkeypatch.setitem(sys.modules, "streamlit", fake)
        try:
            upload_mod.render_instability_upload()
        except Rerun:
            pass
        return fake
    return run


def _ss():
    return Session()


def _apply_key():
    return upload_mod._APPLY_KEY


def _remove_key():
    return upload_mod._REMOVE_KEY



def test_synthetic_files_parse_with_declared_units_and_name_bench():
    f12 = upload_mod.parse_instability_bytes(file_bytes(DXF_F12), DXF_F12.name)
    f9 = upload_mod.parse_instability_bytes(file_bytes(DXF_F9), DXF_F9.name)
    assert (f12.source_file, f12.phase, f12.pattern_ids) == (DXF_F12.name, "F12", ("M18", "M19"))
    assert (f12.declared_bench_level, f12.bench_level_source, f12.declared_units) == (3095.0, "filename", 6)
    assert len(f12.polygons) == 4
    assert (f9.phase, f9.pattern_ids, f9.declared_bench_level) == ("F9", ("M33",), 2930.0)
    assert len(f9.polygons) == 5
    assert "PLAN_POLYGON_REPAIRED" in f9.warnings


def test_importer_gets_upload_name_and_temp_is_removed(monkeypatch):
    seen = {}
    real_import = importer.import_instability_dxf

    def spy(path, *, source_name=None, bench_level=None, units=None):
        seen.update(path=path, source_name=source_name, existed=os.path.exists(path))
        return real_import(path, source_name=source_name, bench_level=bench_level, units=units)

    monkeypatch.setattr(importer, "import_instability_dxf", spy)
    file = upload_mod.parse_instability_bytes(rect_dxf(), "INES_F9_B2930_M33.dxf")

    assert seen["source_name"] == "INES_F9_B2930_M33.dxf"
    assert os.path.basename(seen["path"]) != "INES_F9_B2930_M33.dxf"
    assert seen["existed"] is True
    assert not os.path.exists(seen["path"])
    assert (file.source_file, file.phase, file.declared_bench_level) == ("INES_F9_B2930_M33.dxf", "F9", 2930.0)


def test_temp_removed_when_importer_raises(monkeypatch):
    created = {}
    real_mkstemp = tempfile.mkstemp

    def tracking_mkstemp(*args, **kwargs):
        fd, path = real_mkstemp(*args, **kwargs)
        created["path"] = path
        return fd, path

    def boom(path, **kwargs):
        raise RuntimeError("boom")

    monkeypatch.setattr(tempfile, "mkstemp", tracking_mkstemp)
    monkeypatch.setattr(importer, "import_instability_dxf", boom)
    with pytest.raises(RuntimeError):
        upload_mod.parse_instability_bytes(b"x", "a.dxf")
    assert not os.path.exists(created["path"])


def test_garbage_bytes_raise_value_error_with_spanish_text():
    with pytest.raises(ValueError) as caught:
        upload_mod.parse_instability_bytes(b"not a dxf", "bad.dxf")
    assert upload_mod._error_text(caught.value) == "No es un DXF válido o está dañado."


def test_parse_is_cached_by_content_across_calls(monkeypatch):
    calls = []
    real_parse = upload_mod.parse_instability_bytes

    def counting(data, name, units=None):
        calls.append(name)
        return real_parse(data, name, units)

    monkeypatch.setattr(upload_mod, "parse_instability_bytes", counting)
    cache = {}
    staged = upload_mod.stage_upload(Upload("INES_F9_B2930_M33.dxf", rect_dxf()))
    upload_mod.parse_cached(cache, staged, None)
    upload_mod.parse_cached(cache, staged, None)
    assert calls == ["INES_F9_B2930_M33.dxf"]


def test_importer_version_change_forces_reparse_of_same_bytes(monkeypatch):
    calls = []
    real_parse = upload_mod.parse_instability_bytes

    def counting(data, name, units=None):
        calls.append(name)
        return real_parse(data, name, units)

    monkeypatch.setattr(upload_mod, "parse_instability_bytes", counting)
    cache = {}
    staged = upload_mod.stage_upload(Upload("INES_F9_B2930_M33.dxf", rect_dxf()))
    upload_mod.parse_cached(cache, staged, None)
    monkeypatch.setattr(importer, "IMPORTER_VERSION", "instability-dxf.v-next")
    upload_mod.parse_cached(cache, staged, None)
    assert calls == ["INES_F9_B2930_M33.dxf"] * 2
    assert len(cache) == 2
    assert {key[0] for key in cache} == {staged.sha256}



def test_stage_reads_getvalue_without_consuming_stream():
    data = rect_dxf()
    upload = Upload("INES_F12_B3095_M18.dxf", data)
    staged = upload_mod.stage_upload(upload)
    assert upload.tell() == 0
    assert staged.sha256 == hashlib.sha256(data).hexdigest()
    assert staged.name == "INES_F12_B3095_M18.dxf"


def test_same_name_and_size_different_content_changes_keys():
    a = b"A" * 64
    b = b"B" * 64
    staged_a = upload_mod.stage_upload(Upload("INES_F12_B3095_M18.dxf", a))
    staged_b = upload_mod.stage_upload(Upload("INES_F12_B3095_M18.dxf", b))
    same = upload_mod.stage_upload(Upload("INES_F12_B3095_M18.dxf", a))
    assert staged_a.sha256 != staged_b.sha256
    assert upload_mod.bench_widget_key(staged_a) != upload_mod.bench_widget_key(staged_b)
    assert upload_mod.units_widget_key(staged_a) != upload_mod.units_widget_key(staged_b)
    assert upload_mod.bench_widget_key(staged_a) == upload_mod.bench_widget_key(same)


@pytest.mark.parametrize("label, bench, phase, patterns, polygons", [
    ("F12", 3095.0, "F12", ("M18", "M19"), 4), ("F9", 2930.0, "F9", ("M33",), 5),
])
def test_real_files_parse_with_declared_units_and_name_bench(label, bench, phase, patterns, polygons):
    path = synthetic.require_real_dxf(synthetic.REAL_DATA_INPUT / (synthetic.F12_NAME if label == "F12" else synthetic.F9_NAME))
    parsed = upload_mod.parse_instability_bytes(path.read_bytes(), path.name)
    assert (parsed.source_file, parsed.phase, parsed.pattern_ids) == (path.name, phase, patterns)
    assert (parsed.declared_bench_level, parsed.bench_level_source, parsed.declared_units) == (bench, "filename", 6)
    assert len(parsed.polygons) == polygons


def test_stem_matching_is_case_insensitive_and_strips_folders():
    assert upload_mod.stem_of("dir\\INES_F12_B3095_M18.dxf") == "INES_F12_B3095_M18"
    assert upload_mod.stem_of("INES_F12_B3095_M18.dxf") == "INES_F12_B3095_M18"



def test_bench_override_propagates_to_every_polygon_without_mutation():
    original = importer.import_instability_dxf(str(DXF_F12), source_name=DXF_F12.name)
    changed = upload_mod.with_bench_level(original, 3100.0)
    assert changed.declared_bench_level == 3100.0
    assert changed.bench_level_source == "user"
    assert [p.declared_bench_level for p in changed.polygons] == [3100.0] * 4
    assert original.declared_bench_level == 3095.0
    assert original.bench_level_source == "filename"
    assert all(p.declared_bench_level == 3095.0 for p in original.polygons)


def test_bench_none_is_unknown_with_warning_never_zero():
    original = importer.import_instability_dxf(str(DXF_F12), source_name=DXF_F12.name)
    cleared = upload_mod.with_bench_level(original, None)
    assert cleared.declared_bench_level is None
    assert cleared.bench_level_source is None
    assert all(p.declared_bench_level is None for p in cleared.polygons)
    assert "BENCH_LEVEL_UNKNOWN" in cleared.warnings


def test_bench_unchanged_returns_same_object():
    original = importer.import_instability_dxf(str(DXF_F12), source_name=DXF_F12.name)
    assert upload_mod.with_bench_level(original, 3095.0) is original


def test_setting_bench_on_unnamed_file_clears_unknown_warning():
    unnamed = importer.import_instability_dxf(str(_tmp_dxf(rect_dxf(), "random.dxf")), source_name="random.dxf")
    assert "BENCH_LEVEL_UNKNOWN" in unnamed.warnings
    set_level = upload_mod.with_bench_level(unnamed, 2800)
    assert "BENCH_LEVEL_UNKNOWN" not in set_level.warnings
    assert (set_level.declared_bench_level, set_level.bench_level_source) == (2800.0, "user")


def _tmp_dxf(data, name):
    path = Path(tempfile.mkdtemp()) / name
    path.write_bytes(data)
    return path



def test_unknown_units_need_explicit_selection_and_scale_when_chosen():
    mm_points = [(x * 1000, y * 1000, z * 1000) for x, y, z in RECT]
    data = rect_dxf(points=mm_points, units=0)
    base = upload_mod.parse_instability_bytes(data, "INES_F12_B3095_M18.dxf")
    assert "UNITS_UNKNOWN" in base.warnings
    scaled = upload_mod.parse_instability_bytes(data, "INES_F12_B3095_M18.dxf", 4)
    assert "UNITS_UNKNOWN" not in scaled.warnings
    assert scaled.polygons[0].plan_area_m2 == pytest.approx(12.0)
    assert scaled.polygons[0].vertices == tuple(RECT)



def _resolved(name, data, units=None):
    staged = upload_mod.stage_upload(Upload(name, data))
    file = upload_mod.parse_instability_bytes(data, name, units)
    return upload_mod.ResolvedUpload(staged.name, staged.sha256, file, None, False)


def test_duplicate_base_names_are_rejected():
    data_a = file_bytes(DXF_F12)
    problems = upload_mod.selection_problems([
        _resolved("INES_F12_B3095_M18.dxf", data_a),
        _resolved("ines_f12_b3095_m18.DXF", rect_dxf()),
    ])
    assert any("Nombres base repetidos" in p for p in problems)


def test_identical_content_is_rejected():
    data = rect_dxf()
    problems = upload_mod.selection_problems([
        _resolved("INES_F9_B2930_M33.dxf", data),
        _resolved("INES_F12_B3095_M18.dxf", data),
    ])
    assert any("Contenido idéntico" in p for p in problems)


def test_zero_polygons_and_empty_selection_are_rejected():
    line_only = dxf_bytes(lambda m: m.add_line((0, 0), (1, 1)))
    problems = upload_mod.selection_problems([_resolved("INES_F9_B2930_M33.dxf", line_only)])
    assert any("no contiene polígonos" in p for p in problems)
    assert upload_mod.selection_problems([]) == ["No hay archivos DXF cargados."]


def test_valid_selection_has_no_problems():
    problems = upload_mod.selection_problems([
        _resolved(DXF_F12.name, file_bytes(DXF_F12)) if DXF_F12.exists() else _resolved("INES_F12_B3095_M18.dxf", rect_dxf()),
        _resolved("INES_F9_B2930_M33.dxf", rect_dxf(points=[(0, 0, 1), (5, 0, 1), (5, 5, 1), (0, 5, 1)])),
    ])
    assert problems == []


def test_warning_texts_are_spanish_without_raw_codes():
    texts = upload_mod.warning_texts(["PLAN_POLYGON_REPAIRED", "BENCH_LEVEL_UNKNOWN", "UNITS_UNKNOWN", "NO_POLYGONS", "UNKNOWN_CODE_X"])
    assert len(texts) == 5
    assert any("reparada" in t for t in texts)
    assert all("_" not in t for t in texts)



def test_apply_two_real_files_without_loading_meshes(monkeypatch, state, run_ui):
    def forbidden(*args, **kwargs):
        raise AssertionError("mesh loading must not run for instability files")

    monkeypatch.setattr(step1, "_load_meshes", forbidden)
    monkeypatch.setattr(step1, "load_mesh", forbidden)
    session = _ss()
    session.step = 1
    fake = run_ui(FakeStreamlit(session, uploads=[
        Upload(DXF_F12.name, file_bytes(DXF_F12)),
        Upload(DXF_F9.name, file_bytes(DXF_F9)),
    ], clicks={_apply_key()}))

    assert session.step == 1
    assert len(state["set"]) == 1
    f12, f9 = state["set"][0]
    assert [len(f.polygons) for f in (f12, f9)] == [4, 5]
    assert (f12.phase, f12.pattern_ids, f12.declared_bench_level) == ("F12", ("M18", "M19"), 3095.0)
    assert (f9.phase, f9.pattern_ids, f9.declared_bench_level) == ("F9", ("M33",), 2930.0)
    assert all(p.declared_bench_level == 2930.0 for p in f9.polygons)
    assert all(f.declared_units == 6 for f in (f12, f9))
    assert any("reparada" in text for text in fake.texts("warning"))
    assert fake.texts("success")


def test_bench_override_applies_to_all_polygons_in_render(state, run_ui):
    session = _ss()
    data = file_bytes(DXF_F12)
    staged = upload_mod.stage_upload(Upload(DXF_F12.name, data))
    run_ui(FakeStreamlit(session, uploads=[Upload(DXF_F12.name, data)],
                         bench={upload_mod.bench_widget_key(staged): 3100.0}, clicks={_apply_key()}))
    f12 = state["set"][0][0]
    assert f12.bench_level_source == "user"
    assert {p.declared_bench_level for p in f12.polygons} == {3100.0}


def test_cleared_bench_is_allowed_with_warning_and_no_zero(state, run_ui):
    session = _ss()
    data = file_bytes(DXF_F12)
    staged = upload_mod.stage_upload(Upload(DXF_F12.name, data))
    run_ui(FakeStreamlit(session, uploads=[Upload(DXF_F12.name, data)],
                         bench={upload_mod.bench_widget_key(staged): None}, clicks={_apply_key()}))
    f12 = state["set"][0][0]
    assert f12.declared_bench_level is None
    assert all(p.declared_bench_level is None for p in f12.polygons)
    assert "BENCH_LEVEL_UNKNOWN" in f12.warnings


def test_garbage_keeps_previous_applied_files(state, run_ui):
    previous = importer.import_instability_dxf(str(DXF_F12), source_name=DXF_F12.name)
    state["files"] = [previous]
    session = _ss()
    fake = run_ui(FakeStreamlit(session, uploads=[Upload("INES_F9_B2930_M33.dxf", b"garbage")],
                                clicks={_apply_key()}))
    assert state["set"] == []
    assert state["files"] == [previous]
    assert any("No es un DXF válido" in text for text in fake.texts("markdown") + fake.texts("error"))


def test_remove_clears_and_residual_uploader_is_not_reapplied(state, run_ui):
    previous = importer.import_instability_dxf(str(DXF_F12), source_name=DXF_F12.name)
    state["files"] = [previous]
    session = _ss()
    first = run_ui(FakeStreamlit(session, uploads=[Upload(DXF_F12.name, file_bytes(DXF_F12))],
                                 clicks={_remove_key()}))
    original_key = first.keys[0][1]
    assert first.rerun_called
    assert state["set"] == [[]]
    assert state["files"] == []
    assert session["instability_uploader_generation"] == 1

    second = run_ui(FakeStreamlit(session, uploads=[Upload(DXF_F12.name, file_bytes(DXF_F12))],
                                  clicks={_apply_key()}, live_key=original_key))
    assert second.keys[0][1] != original_key
    assert state["set"] == [[]]


def test_duplicate_base_names_rejected_on_render(state, run_ui):
    data = file_bytes(DXF_F12)
    session = _ss()
    fake = run_ui(FakeStreamlit(session, uploads=[
        Upload("INES_F12_B3095_M18.dxf", data),
        Upload("ines_f12_b3095_m18.DXF", rect_dxf()),
    ], clicks={_apply_key()}))
    assert state["set"] == []
    assert any("Nombres base repetidos" in text for text in fake.texts("error"))


def test_duplicate_widget_is_not_rendered_twice(state, run_ui):
    data = file_bytes(DXF_F12)
    session = _ss()
    fake = run_ui(FakeStreamlit(session, uploads=[
        Upload(DXF_F12.name, data),
        Upload(DXF_F12.name, data),
    ], clicks={_apply_key()}))
    assert state["set"] == []
    bench_keys = [key for kind, key in fake.keys if kind == "number"]
    assert len(bench_keys) == len(set(bench_keys)) == 1


def test_unknown_units_block_until_selected_then_scale(state, run_ui):
    mm_points = [(x * 1000, y * 1000, z * 1000) for x, y, z in RECT]
    data = rect_dxf(points=mm_points, units=0)
    name = "INES_F12_B3095_M18.dxf"
    staged = upload_mod.stage_upload(Upload(name, data))

    session = _ss()
    blocked = run_ui(FakeStreamlit(session, uploads=[Upload(name, data)], clicks={_apply_key()}))
    assert state["set"] == []
    assert any("selecciona las unidades" in text for text in blocked.texts("error"))

    run_ui(FakeStreamlit(session, uploads=[Upload(name, data)],
                         units={upload_mod.units_widget_key(staged): "mm"}, clicks={_apply_key()}))
    applied = state["set"][0][0]
    assert applied.polygons[0].plan_area_m2 == pytest.approx(12.0)
    assert "UNITS_UNKNOWN" not in applied.warnings


def test_zero_polygon_selection_is_rejected(state, run_ui):
    line_only = dxf_bytes(lambda m: m.add_line((0, 0), (1, 1)))
    session = _ss()
    fake = run_ui(FakeStreamlit(session, uploads=[Upload("INES_F9_B2930_M33.dxf", line_only)],
                                clicks={_apply_key()}))
    assert state["set"] == []
    assert any("no contiene polígonos" in text for text in fake.texts("error"))


def test_no_files_is_rejected_without_applying(state, run_ui):
    session = _ss()
    fake = run_ui(FakeStreamlit(session, uploads=[], clicks={_apply_key()}))
    assert state["set"] == []
    assert any("No hay archivos DXF" in text for text in fake.texts("error"))


def test_parse_is_not_repeated_on_rerun(monkeypatch, state, run_ui):
    calls = []
    real_parse = upload_mod.parse_instability_bytes

    def counting(data, name, units=None):
        calls.append(name)
        return real_parse(data, name, units)

    monkeypatch.setattr(upload_mod, "parse_instability_bytes", counting)
    session = _ss()
    data = file_bytes(DXF_F12)
    run_ui(FakeStreamlit(session, uploads=[Upload(DXF_F12.name, data)]))
    run_ui(FakeStreamlit(session, uploads=[Upload(DXF_F12.name, data)]))
    assert calls == [DXF_F12.name]


def test_changed_content_with_same_name_reparses_and_rekeys(monkeypatch, state, run_ui):
    calls = []
    real_parse = upload_mod.parse_instability_bytes

    def counting(data, name, units=None):
        calls.append(name)
        return real_parse(data, name, units)

    monkeypatch.setattr(upload_mod, "parse_instability_bytes", counting)
    name = "INES_F9_B2930_M33.dxf"
    first = rect_dxf(points=[(0, 0, 1), (4, 0, 1), (4, 3, 1), (0, 3, 1)])
    second = rect_dxf(points=[(0, 0, 2), (4, 0, 2), (4, 3, 2), (0, 3, 2)])
    session = _ss()
    a = run_ui(FakeStreamlit(session, uploads=[Upload(name, first)]))
    b = run_ui(FakeStreamlit(session, uploads=[Upload(name, second)]))
    assert calls == [name, name]
    assert a.keys != b.keys


def test_apply_success_has_no_mesh_or_step_side_effects(monkeypatch, state, run_ui):
    session = _ss()
    session.step = 2
    run_ui(FakeStreamlit(session, uploads=[Upload(DXF_F12.name, file_bytes(DXF_F12))], clicks={_apply_key()}))
    assert session.step == 2
    assert len(state["set"]) == 1


def test_step1_renders_instability_after_mesh_uploaders(monkeypatch):
    order = []
    session = _ss()
    session.mesh_design = None
    session.mesh_topo = None
    session.step = 1

    class StepFake(FakeStreamlit):
        def file_uploader(self, label, **kwargs):
            order.append(("uploader", label))
            return []

    fake = StepFake(session)
    monkeypatch.setattr(step1, "st", fake)
    monkeypatch.setattr(upload_mod, "render_instability_upload",
                        lambda: order.append(("instability", None)))
    step1.render_step1({})

    assert [kind for kind, _ in order] == ["uploader", "uploader", "instability"]
    assert order[2] == ("instability", None)


def _applied_caption(files):
    polygons = sum(len(file.polygons) for file in files)
    names = ", ".join(file.source_file for file in files)
    return f"Aplicadas: {len(files)} archivo(s), {polygons} polígono(s) ({names})."


def test_applied_caption_reflects_apply_in_the_same_run(state, run_ui):
    session = _ss()
    fake = run_ui(FakeStreamlit(session, uploads=[Upload("INES_F12_B3095_M18.dxf", rect_dxf())],
                                clicks={_apply_key()}))

    assert len(state["set"]) == 1
    assert fake.texts("caption") == [_applied_caption(state["set"][0])]
    assert "Sin inestabilidades aplicadas (opcional)." not in fake.texts("caption")


def test_plain_rerun_shows_applied_files(state, run_ui):
    previous = upload_mod.parse_instability_bytes(rect_dxf(), "INES_F9_B2930_M33.dxf")
    state["files"] = [previous]

    fake = run_ui(FakeStreamlit(_ss()))

    assert fake.texts("caption") == [_applied_caption([previous])]


def test_failed_apply_keeps_previous_applied_caption(state, run_ui):
    previous = upload_mod.parse_instability_bytes(rect_dxf(), "INES_F9_B2930_M33.dxf")
    state["files"] = [previous]
    fake = run_ui(FakeStreamlit(_ss(), uploads=[Upload("INES_F12_B3095_M18.dxf", b"garbage")],
                                clicks={_apply_key()}))

    assert state["set"] == []
    assert fake.texts("caption") == [_applied_caption([previous])]


def test_removed_files_are_reported_as_not_applied_on_next_run(state, run_ui):
    previous = upload_mod.parse_instability_bytes(rect_dxf(), "INES_F9_B2930_M33.dxf")
    state["files"] = [previous]
    session = _ss()
    run_ui(FakeStreamlit(session, clicks={_remove_key()}))

    fake = run_ui(FakeStreamlit(session))

    assert state["files"] == []
    assert fake.texts("caption") == ["Sin inestabilidades aplicadas (opcional)."]
