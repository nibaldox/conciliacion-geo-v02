from __future__ import annotations

from core.instability_import import IMPORTER_VERSION, parse_instability_filename


def test_real_name_with_two_patterns():
    result = parse_instability_filename("INES_F12_B3095_M18_M19.dxf")
    assert result["phase"] == "F12"
    assert result["bench_level"] == 3095.0
    assert result["pattern_ids"] == ("M18", "M19")


def test_second_real_name_with_one_pattern():
    result = parse_instability_filename("INES_F9_B2930_M33.dxf")
    assert result["phase"] == "F9"
    assert result["bench_level"] == 2930.0
    assert result["pattern_ids"] == ("M33",)


def test_lowercase_name_matches_case_insensitively():
    result = parse_instability_filename("ines_f12_b3095_m18_m19.dxf")
    assert result["phase"] == "F12"
    assert result["bench_level"] == 3095.0
    assert result["pattern_ids"] == ("M18", "M19")


def test_uppercase_extension_is_stripped():
    result = parse_instability_filename("INES_F12_B3095_M18_M19.DXF")
    assert result["phase"] == "F12"
    assert result["bench_level"] == 3095.0
    assert result["pattern_ids"] == ("M18", "M19")


def test_name_without_bench():
    result = parse_instability_filename("INES_F12_M18.dxf")
    assert result["phase"] == "F12"
    assert result["bench_level"] is None
    assert result["pattern_ids"] == ("M18",)


def test_posix_full_path():
    result = parse_instability_filename("/home/user/uploads/INES_F12_B3095_M18_M19.dxf")
    assert result["phase"] == "F12"
    assert result["bench_level"] == 3095.0
    assert result["pattern_ids"] == ("M18", "M19")


def test_windows_style_path():
    result = parse_instability_filename("C:\\Proyectos\\mina\\INES_F9_B2930_M33.dxf")
    assert result["phase"] == "F9"
    assert result["bench_level"] == 2930.0
    assert result["pattern_ids"] == ("M33",)


def test_decimal_bench_is_not_guessed():
    result = parse_instability_filename("INES_F12_B3095.5_M18.dxf")
    assert result["phase"] == "F12"
    assert result["bench_level"] is None
    assert result["pattern_ids"] == ("M18",)


def test_web_prefixed_name_parses_and_hex_token_ignored():
    result = parse_instability_filename("web-025ec704a56c596f-INES_F12_B3095_M18_M19.dxf")
    assert result["phase"] == "F12"
    assert result["bench_level"] == 3095.0
    assert result["pattern_ids"] == ("M18", "M19")


def test_name_without_recognizable_tokens():
    result = parse_instability_filename("levantamiento.dxf")
    assert result == {"phase": None, "bench_level": None, "pattern_ids": ()}


def test_empty_string_returns_empty_result():
    assert parse_instability_filename("") == {
        "phase": None,
        "bench_level": None,
        "pattern_ids": (),
    }


def test_none_returns_empty_result_without_raising():
    assert parse_instability_filename(None) == {
        "phase": None,
        "bench_level": None,
        "pattern_ids": (),
    }


def test_importer_version_value():
    assert IMPORTER_VERSION == "instability-dxf.v2"


def test_returned_dict_has_exactly_three_keys():
    result = parse_instability_filename("INES_F12_B3095_M18_M19.dxf")
    assert set(result.keys()) == {"phase", "bench_level", "pattern_ids"}


def test_bench_level_is_float_instance():
    result = parse_instability_filename("INES_F12_B3095_M18_M19.dxf")
    assert isinstance(result["bench_level"], float)


def test_pattern_ids_is_tuple_instance():
    result = parse_instability_filename("INES_F12_B3095_M18_M19.dxf")
    assert isinstance(result["pattern_ids"], tuple)
