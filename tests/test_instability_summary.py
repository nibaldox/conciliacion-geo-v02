"""Dashboard summary contracts for mapped instabilities."""
from __future__ import annotations

from core import instability_crossing as mod
from tests.test_instability_crossing_benches import bench, rows, polygon, file, section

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
