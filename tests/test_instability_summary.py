"""Dashboard summary contracts for mapped instabilities."""
from __future__ import annotations

from core import instability_crossing as mod
from core.instability_import import InstabilityPolygon
from tests.test_instability_crossing_benches import bench, rows, polygon, file, section, flat_polygon

KEYS = {'status', 'n_files', 'n_instabilities', 'plan_area_m2_total', 'n_sections_crossed', 'n_benches_affected', 'n_benches_evaluated', 'n_unsampled', 'mean_bench_score_affected', 'mean_bench_score_unaffected'}


def test_summary_missing():
    for result in (None, mod.build_instability_crossing(None, None, None)):
        s = mod.summarize_instability_crossing(result, None, None)
        assert set(s) == KEYS and s['status'] == 'NOT_AVAILABLE'
        assert all(v is None for k, v in s.items() if k != 'status')


def test_counts_and_means_exclude_invalid():
    r = rows([bench(), bench(3110,3125,number=2)], [bench(), bench(3110,3125,number=2)])
    fs = [file([polygon(), polygon('Q', x=100)])]
    result = mod.build_instability_crossing([section()], r, fs)
    for row in r:
        row['bench_score'] = 40 if row['level'] == '3095' else 80
    s = mod.summarize_instability_crossing(result, r, fs)
    assert set(s) == KEYS
    assert (s['n_files'], s['n_instabilities'], s['plan_area_m2_total'], s['n_sections_crossed'], s['n_benches_evaluated'], s['n_benches_affected'], s['n_unsampled']) == (1, 2, 200, 1, 2, 1, 1)
    assert s['mean_bench_score_affected'] == 40 and s['mean_bench_score_unaffected'] == 80
    for value in (None, float('nan'), True):
        for row in r:
            row['bench_score'] = value
        s = mod.summarize_instability_crossing(result, r, fs)
        assert s['mean_bench_score_affected'] is None and s['mean_bench_score_unaffected'] is None
    result = mod.build_instability_crossing(None, r, fs)
    assert mod.summarize_instability_crossing(result, r, fs)['mean_bench_score_affected'] is None


def test_flat_footprint_rows_are_not_counted_as_evaluated():
    r = rows([bench(toe=3095, crest=3105), bench(toe=3110, crest=3125, number=2)],
             [bench(toe=3095, crest=3105), bench(toe=3110, crest=3125, number=2)])
    fs = [file([flat_polygon()])]
    result = mod.build_instability_crossing([section()], r, fs)
    s = mod.summarize_instability_crossing(result, r, fs)
    assert (s['n_benches_evaluated'], s['n_benches_affected'], s['n_instabilities']) == (1, 0, 1)


def tall_polygon():
    return InstabilityPolygon('T', 'f', 'L', 1, ((0, 0, 3090), (10, 0, 3420), (10, 10, 3420), (0, 10, 3090)), 3090, 3420, 100, 3095)


def test_mean_scores_use_only_measured_match_rows():
    r = rows([bench(3095, 3110, number=1), bench(3110, 3125, number=2), bench(3300, 3315, number=3)],
             [bench(3095, 3110, number=1), bench(3110, 3125, number=2), bench(3400, 3415, number=4)])
    assert sorted(row['type'] for row in r) == ['EXTRA', 'MATCH', 'MATCH', 'MISSING']
    for row in r:
        if row['type'] == 'MATCH':
            row['bench_score'] = 90 if row['level'] == '3095' else 80
    assert [row['bench_score'] for row in r if row['type'] != 'MATCH'] == [0, 0]
    fs = [file([tall_polygon()])]
    s = mod.summarize_instability_crossing(mod.build_instability_crossing([section()], r, fs), r, fs)
    assert (s['n_benches_evaluated'], s['n_benches_affected']) == (4, 4)
    assert s['mean_bench_score_affected'] == 85
    assert s['mean_bench_score_unaffected'] is None


def test_measured_zero_is_a_mean_and_missing_only_has_none_mean():
    r = rows([bench(3095, 3110)], [bench(3095, 3110)])
    r[0]['bench_score'] = 0
    fs = [file([tall_polygon()])]
    s = mod.summarize_instability_crossing(mod.build_instability_crossing([section()], r, fs), r, fs)
    assert s['mean_bench_score_affected'] == 0
    r = rows([bench(3095, 3110)], [])
    assert [row['type'] for row in r] == ['MISSING']
    s = mod.summarize_instability_crossing(mod.build_instability_crossing([section()], r, fs), r, fs)
    assert s['n_benches_evaluated'] == 1
    assert s['mean_bench_score_affected'] is None and s['mean_bench_score_unaffected'] is None
