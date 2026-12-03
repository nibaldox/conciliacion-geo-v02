import io

import api.database as db
from api.blast_identity import blast_data_status
from core.blast_hole_consolidation import BLAST_ALGORITHM_VERSION

_UPLOAD_FORM = {
    'geometry_user_confirmed': 'true',
    'incl_convention': 'from_vertical',
    'incl_sign_convention': 'ABSOLUTE_VALUE',
    'az_convention': 'CLOCKWISE_FROM_NORTH',
    'angle_unit': 'degrees',
    'bench_height_m': '15.0',
    'incl_source_column': 'Inclinacion_real',
    'az_source_column': 'Azimuth_real',
}


def test_upload_with_zero_accepted_holes_reports_no_data(client):
    sid = db.create_session()
    csv = 'foo,bar,baz\n1,2,3\n4,5,6\n'
    form = {**_UPLOAD_FORM, 'session_id': sid}
    response = client.post('/api/v1/blast/upload', files={'file': ('pozos.csv', io.BytesIO(csv.encode()), 'text/csv')}, data=form, headers={'X-Session-ID': sid})
    assert response.status_code == 422, response.text
    assert response.json()['n_holes'] == 0
    assert response.json()['data_status'] == 'no_data'
    holes = client.get(f'/api/v1/blast/{sid}/holes', headers={'X-Session-ID': sid})
    assert holes.json()['data_status'] == 'no_data'


def test_session_without_holes_reports_no_data_on_holes_endpoint(client):
    sid = db.create_session()
    response = client.get(f'/api/v1/blast/{sid}/holes', headers={'X-Session-ID': sid})
    assert response.status_code == 200, response.text
    assert response.json()['data_status'] == 'no_data'
    assert response.json()['algorithm_version'] is None


def test_session_without_holes_reports_no_data_on_projected_profile(client):
    sid = db.create_session()
    response = client.get('/api/v1/process/profiles/0/blast-holes', headers={'X-Session-ID': sid})
    assert response.status_code == 200, response.text
    assert response.json()['data_status'] == 'no_data'
    assert response.json()['algorithm_version'] is None


def test_session_with_holes_but_no_version_reports_legacy(client):
    sid = db.create_session()
    db.save_settings(sid, {'blast_holes': [{'X': 1}]})
    response = client.get(f'/api/v1/blast/{sid}/holes', headers={'X-Session-ID': sid})
    assert response.status_code == 200, response.text
    assert response.json()['data_status'] == 'legacy_reimport_required'
    assert response.json()['algorithm_version'] is None


def test_blast_data_status_without_holes_is_no_data():
    assert blast_data_status({})['data_status'] == 'no_data'
    assert blast_data_status({'blast_holes': []})['data_status'] == 'no_data'


def test_blast_data_status_no_data_takes_priority_over_legacy_version():
    result = blast_data_status({'blast_algorithm_version': 'blast-auditable.v0'})
    assert result['data_status'] == 'no_data'
    assert result['algorithm_version'] == 'blast-auditable.v0'


def test_blast_data_status_with_holes_and_current_version_is_current():
    assert blast_data_status({'blast_algorithm_version': BLAST_ALGORITHM_VERSION}, has_holes=True)['data_status'] == 'current'
    assert blast_data_status({'blast_holes': [{'X': 1}], 'blast_algorithm_version': BLAST_ALGORITHM_VERSION})['data_status'] == 'current'


def test_blast_data_status_explicit_has_holes_false_is_no_data():
    settings = {'blast_holes': [{'X': 1}], 'blast_algorithm_version': BLAST_ALGORITHM_VERSION}
    assert blast_data_status(settings, has_holes=False)['data_status'] == 'no_data'
