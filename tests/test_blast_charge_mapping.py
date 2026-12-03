import io
import json

import pytest

import api.database as db
from api.blast_import import charge_total_warning, mapping_errors
from core.column_mapping import CANONICAL_FIELDS, REQUIRED_FIELDS, auto_map, validate_mapping
from core.column_utils import KILOS_CANDIDATES


@pytest.fixture(autouse=True)
def isolated_db(api_isolated_db):
    yield


@pytest.fixture()
def client(api_test_client):
    return api_test_client


GEOMETRY = {
    "geometry_user_confirmed": "true",
    "incl_convention": "from_vertical",
    "incl_sign_convention": "ABSOLUTE_VALUE",
    "az_convention": "CLOCKWISE_FROM_NORTH",
    "angle_unit": "degrees",
    "bench_height_m": "15.0",
    "incl_source_column": "Inclinacion_real",
    "az_source_column": "Azimuth_real",
}

POINTS = [(1000.0, 2000.0), (1010.0, 2000.0), (1000.0, 2010.0), (1012.0, 2022.0)]
KILOS = [120.0, 180.0, 240.0, 310.0]
COLUMN_KILOS = [90.0, 130.0, 170.0, 220.0]
BASE_HEADERS = ["Latitud_Geo", "Longitud_Geo", "Nombre_Banco", "Inclinacion_real", "Azimuth_real", "longitud_real", "Taco_m"]


def _csv(extra_columns):
    headers = BASE_HEADERS + list(extra_columns)
    lines = [",".join(headers)]
    for index, (x, y) in enumerate(POINTS):
        row = [x, y, 100, 15.0, 90.0, 12.0 + index, 1.5]
        row.extend(values[index] for values in extra_columns.values())
        lines.append(",".join(str(value) for value in row))
    return "\n".join(lines) + "\n"


def _base_map(**extra):
    mapping = {
        "X": "Latitud_Geo", "Y": "Longitud_Geo", "Z_collar": "Nombre_Banco",
        "Incl": "Inclinacion_real", "Az": "Azimuth_real", "Len": "longitud_real", "Taco_m": "Taco_m",
    }
    mapping.update(extra)
    return mapping


def _upload(client, session_id, csv_text, column_map=None):
    data = {"session_id": session_id, **GEOMETRY}
    if column_map is not None:
        data["column_map"] = json.dumps(column_map)
    return client.post(
        "/api/v1/blast/upload",
        files={"file": ("pozos.csv", io.BytesIO(csv_text.encode("utf-8")), "text/csv")},
        data=data,
        headers={"x-session-id": session_id},
    )


def _holes(session_id):
    return db.get_settings(session_id)["blast_holes"]


def _holes_3d(client, session_id):
    response = client.get("/api/v1/blast/holes/3d", headers={"x-session-id": session_id})
    assert response.status_code == 200, response.text
    return response.json()["holes"]


def _warning_codes(response):
    return [warning.get("warning_code") for warning in response.json()["event_warnings"]]


def test_explicit_total_target_exists_with_legacy_aliases():
    field = next(item for item in CANONICAL_FIELDS if item.name == "Kilos_Cargados_real")
    assert field.description == "Carga total (kg)"
    assert field.unit == "kg"
    assert field.required is False
    assert field.aliases == KILOS_CANDIDATES
    assert "Kilos_Cargados_real" not in REQUIRED_FIELDS


@pytest.mark.parametrize("header", list(KILOS_CANDIDATES))
def test_auto_map_suggests_total_charge_for_legacy_headers(header):
    result = auto_map(["Latitud_Geo", header])
    assert result.mapping["Kilos_Cargados_real"] == header
    assert result.confidence["Kilos_Cargados_real"] == ("exact", 1.0)


def test_auto_map_prefers_alias_priority_over_file_order():
    result = auto_map(["Carga_kg", "Explosivo_kg", "Kilos_Cargados_real"])
    assert result.mapping["Kilos_Cargados_real"] == "Kilos_Cargados_real"


def test_auto_map_does_not_hand_explosivo_kg_to_explosive_type():
    result = auto_map(["Explosivo_kg"])
    assert result.mapping["Kilos_Cargados_real"] == "Explosivo_kg"
    assert result.mapping["Tipo_Explosivo"] is None


def test_auto_map_does_not_suggest_total_for_column_or_bottom_headers():
    result = auto_map(["Carga_Columna_kg", "Carga_Fondo_kg"])
    assert result.mapping["Kilos_Cargados_real"] is None
    assert result.mapping["Carga_Columna_kg"] == "Carga_Columna_kg"
    assert result.mapping["Carga_Fondo_kg"] == "Carga_Fondo_kg"


def test_same_source_for_total_and_column_is_rejected_by_core_and_api_validation():
    mapping: dict[str, str | None] = {"Kilos_Cargados_real": "Kg", "Carga_Columna_kg": "Kg"}
    assert any("Kg" in error and "dos campos" in error for error in validate_mapping(mapping))
    errors = mapping_errors(_base_map(**mapping), BASE_HEADERS + ["Kg"])
    assert "Una columna fuente no puede asignarse a más de un campo." in errors


def test_same_source_for_total_and_column_is_rejected_by_upload_without_persisting(client):
    session_id = db.create_session()
    csv_text = _csv({"Kg": KILOS})
    response = _upload(client, session_id, csv_text, _base_map(Kilos_Cargados_real="Kg", Carga_Columna_kg="Kg"))
    assert response.status_code == 400, response.text
    assert response.json()["detail"]["error_code"] == "COLUMN_MAP_INVALID"
    assert not (db.get_settings(session_id) or {}).get("blast_holes")


def test_unknown_total_source_is_rejected(client):
    session_id = db.create_session()
    response = _upload(client, session_id, _csv({"Kg": KILOS}), _base_map(Kilos_Cargados_real="Missing"))
    assert response.status_code == 400, response.text
    assert response.json()["detail"]["error_code"] == "COLUMN_MAP_INVALID"


def test_explicit_total_mapping_with_arbitrary_header_persists_charge(client):
    session_id = db.create_session()
    response = _upload(client, session_id, _csv({"Kg_Total": KILOS}), _base_map(Kilos_Cargados_real="Kg_Total"))
    assert response.status_code == 200, response.text
    assert "CHARGE_TOTAL_UNMAPPED" not in _warning_codes(response)
    assert [hole["Kilos_Cargados_real"] for hole in _holes(session_id)] == KILOS
    attributes = [hole["attributes"] for hole in _holes_3d(client, session_id)]
    assert [item["Kilos_Cargados_real"] for item in attributes] == KILOS


def test_explicit_total_mapping_wins_over_unmapped_legacy_header(client):
    session_id = db.create_session()
    columns = {"Kg_Total": KILOS, "Kilos_Cargados_real": [1.0, 2.0, 3.0, 4.0]}
    response = _upload(client, session_id, _csv(columns), _base_map(Kilos_Cargados_real="Kg_Total"))
    assert response.status_code == 200, response.text
    assert [hole["Kilos_Cargados_real"] for hole in _holes(session_id)] == KILOS


def test_total_mapping_does_not_change_column_charge(client):
    session_id = db.create_session()
    columns = {"Kg_Total": KILOS, "Kg_Col": COLUMN_KILOS}
    response = _upload(
        client, session_id, _csv(columns), _base_map(Kilos_Cargados_real="Kg_Total", Carga_Columna_kg="Kg_Col"),
    )
    assert response.status_code == 200, response.text
    assert "CHARGE_TOTAL_UNMAPPED" not in _warning_codes(response)
    attributes = [hole["attributes"] for hole in _holes_3d(client, session_id)]
    assert [item["Kilos_Cargados_real"] for item in attributes] == KILOS
    assert [item["Carga_Columna_kg"] for item in attributes] == COLUMN_KILOS


@pytest.mark.parametrize("header", ["Kilos_Cargados_real", "Kilos_Cargados", "Carga_kg", "Explosivo_kg"])
def test_legacy_headers_import_identically_with_and_without_explicit_total(client, header):
    csv_text = _csv({header: KILOS})
    session_without = db.create_session()
    session_with = db.create_session()
    session_auto = db.create_session()
    without = _upload(client, session_without, csv_text, _base_map())
    explicit = _upload(client, session_with, csv_text, _base_map(Kilos_Cargados_real=header))
    auto = _upload(client, session_auto, csv_text)
    assert without.status_code == explicit.status_code == auto.status_code == 200
    holes_without, holes_with, holes_auto = _holes(session_without), _holes(session_with), _holes(session_auto)
    assert [hole["Kilos_Cargados_real"] for hole in holes_without] == KILOS
    assert [hole["Kilos_Cargados_real"] for hole in holes_auto] == KILOS

    def derived(hole):
        return {
            key: value for key, value in hole.items()
            if key != "Banco_Original" and (key != header or key == "Kilos_Cargados_real")
        }

    assert [derived(hole) for hole in holes_with] == [derived(hole) for hole in holes_without]
    assert [derived(hole) for hole in holes_auto] == [derived(hole) for hole in holes_without]
    assert _warning_codes(without) == _warning_codes(explicit) == _warning_codes(auto)
    assert "CHARGE_TOTAL_UNMAPPED" not in _warning_codes(without)


def test_column_only_mapping_keeps_charge_null_exposes_column_charge_and_warns(client):
    session_id = db.create_session()
    response = _upload(client, session_id, _csv({"Kg_Col": COLUMN_KILOS}), _base_map(Carga_Columna_kg="Kg_Col"))
    assert response.status_code == 200, response.text
    warnings = [w for w in response.json()["event_warnings"] if w.get("warning_code") == "CHARGE_TOTAL_UNMAPPED"]
    assert len(warnings) == 1
    assert "«Carga de columna»" in warnings[0]["message"]
    assert "«Carga total (kg)»" in warnings[0]["message"]
    assert warnings[0]["context"]["mapped_fields"] == ["Carga_Columna_kg"]
    assert warnings[0]["context"]["source_columns"] == ["Kg_Col"]

    holes = _holes(session_id)
    assert all(hole["Kilos_Cargados_real"] is None for hole in holes)
    assert [hole["Carga_Columna_kg"] for hole in holes] == COLUMN_KILOS

    attributes = [hole["attributes"] for hole in _holes_3d(client, session_id)]
    assert all(item.get("Kilos_Cargados_real") is None for item in attributes)
    assert [item["Carga_Columna_kg"] for item in attributes] == COLUMN_KILOS
    assert all(item.get("Carga_Fondo_kg") is None for item in attributes)


def test_bottom_only_mapping_warns_and_exposes_bottom_charge(client):
    session_id = db.create_session()
    response = _upload(client, session_id, _csv({"Kg_Fondo": COLUMN_KILOS}), _base_map(Carga_Fondo_kg="Kg_Fondo"))
    assert response.status_code == 200, response.text
    warnings = [w for w in response.json()["event_warnings"] if w.get("warning_code") == "CHARGE_TOTAL_UNMAPPED"]
    assert len(warnings) == 1
    assert "«Carga de fondo»" in warnings[0]["message"]
    attributes = [hole["attributes"] for hole in _holes_3d(client, session_id)]
    assert [item["Carga_Fondo_kg"] for item in attributes] == COLUMN_KILOS
    assert all(item.get("Kilos_Cargados_real") is None for item in attributes)


def test_column_mapping_next_to_unmapped_legacy_total_does_not_warn(client):
    session_id = db.create_session()
    columns = {"Kilos_Cargados_real": KILOS, "Kg_Col": COLUMN_KILOS}
    response = _upload(client, session_id, _csv(columns), _base_map(Carga_Columna_kg="Kg_Col"))
    assert response.status_code == 200, response.text
    assert "CHARGE_TOTAL_UNMAPPED" not in _warning_codes(response)
    assert [hole["Kilos_Cargados_real"] for hole in _holes(session_id)] == KILOS


def test_legacy_header_assigned_to_column_charge_warns(client):
    session_id = db.create_session()
    response = _upload(client, session_id, _csv({"Kilos_Cargados_real": KILOS}), _base_map(Carga_Columna_kg="Kilos_Cargados_real"))
    assert response.status_code == 200, response.text
    assert "CHARGE_TOTAL_UNMAPPED" in _warning_codes(response)
    assert all(hole["Kilos_Cargados_real"] is None for hole in _holes(session_id))


def test_upload_without_column_map_never_emits_charge_warning(client):
    session_id = db.create_session()
    response = _upload(client, session_id, _csv({"Kilos_Cargados_real": KILOS}))
    assert response.status_code == 200, response.text
    assert "CHARGE_TOTAL_UNMAPPED" not in _warning_codes(response)


@pytest.mark.parametrize(
    "column_map, columns, expected",
    [
        (None, ["Kg"], None),
        ({}, ["Kg"], None),
        ({"Carga_Columna_kg": "Kg"}, ["Kg"], ["Carga_Columna_kg"]),
        ({"Carga_Fondo_kg": "Kf"}, ["Kf"], ["Carga_Fondo_kg"]),
        ({"Carga_Fondo_kg": "Kf", "Carga_Columna_kg": "Kg"}, ["Kf", "Kg"], ["Carga_Fondo_kg", "Carga_Columna_kg"]),
        ({"Carga_Columna_kg": "Kg", "Kilos_Cargados_real": "Kt"}, ["Kg", "Kt"], None),
        ({"Carga_Columna_kg": "Kg", "Kilos_Cargados_real": None}, ["Kg"], ["Carga_Columna_kg"]),
        ({"Carga_Columna_kg": "Kg"}, ["Kg", "Carga_kg"], None),
        ({"Carga_Columna_kg": "Carga_kg"}, ["Carga_kg"], ["Carga_Columna_kg"]),
        ({"Burden": "B"}, ["B"], None),
    ],
)
def test_charge_total_warning_helper(column_map, columns, expected):
    warning = charge_total_warning(column_map, columns)
    if expected is None:
        assert warning is None
        return
    assert warning is not None
    assert warning["warning_code"] == "CHARGE_TOTAL_UNMAPPED"
    assert warning["context"]["mapped_fields"] == expected
    assert warning["context"]["missing_field"] == "Kilos_Cargados_real"
    assert warning["hole_id"] is None and warning["source_row_index"] is None
