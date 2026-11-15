/**
 * Locale structure test — guarantees the two locale files stay
 * in sync. If anyone adds a new key to one file but forgets the
 * other, this test fails with a clear list of missing keys.
 *
 * Also asserts that a small set of "mission-critical" keys (the
 * ones we just added for the Phase 4/5 redesign) are present
 * in both locales. Catches typos and missing keys early.
 */

import { describe, it, expect } from 'vitest';
import es from '../../locales/es.json';
import en from '../../locales/en.json';

function flattenKeys(obj: Record<string, unknown>, prefix = ''): Set<string> {
  const out = new Set<string>();
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const sub of flattenKeys(v as Record<string, unknown>, full)) {
        out.add(sub);
      }
    } else {
      out.add(full);
    }
  }
  return out;
}

const esKeys = flattenKeys(es);
const enKeys = flattenKeys(en);

describe('Locale structure parity (es.json vs en.json)', () => {
  it('has the same number of keys', () => {
    expect(esKeys.size).toBe(enKeys.size);
  });

  it('has no keys missing in es.json', () => {
    const missing = [...enKeys].filter((k) => !esKeys.has(k));
    expect(missing, `Keys in en.json but missing in es.json: ${missing.join(', ')}`).toEqual([]);
  });

  it('has no keys missing in en.json', () => {
    const missing = [...esKeys].filter((k) => !enKeys.has(k));
    expect(missing, `Keys in es.json but missing in en.json: ${missing.join(', ')}`).toEqual([]);
  });

  it('parses as valid JSON objects (no broken structure)', () => {
    expect(typeof es).toBe('object');
    expect(typeof en).toBe('object');
  });
});

describe('Mission Control redesign i18n keys', () => {
  // Keys that the Phase 4/5 redesign relies on. If any of these
  // are missing, the UI shows the defaultValue string instead of
  // a proper translation — this test catches that early.
  const REQUIRED = [
    'app.mission',
    'app.mission_step',
    'wizard.step.step1',
    'wizard.step.step2',
    'wizard.step.step3',
    'wizard.step.step4',
    'step1.design_subtitle',
    'step1.topo_subtitle',
    'step1.terminal.ingest',
    'step1.terminal.both_loaded',
    'step1.terminal.waiting',
    'step1.terminal.coord',
    'step1.launch',
    'step1.launch_waiting',
    'step4.footer_status',
    'profileView.header.eyebrow',
    'profileView.header.last_run_short',
    'profileView.summary.title',
    'profileView.summary.aria',
    'profileView.summary.headline',
    'profileView.summary.no_benches',
    'profileView.summary.bar_aria',
    'blast.layer',
    'blast.loading',
    'blast.error',
    'blast.rejected',
    'blast.sectionSelect',
    'blast.sectionNone',
    'blast.selection',
    'blast.collar',
    'blast.toe',
    'blast.relation',
    'blast.distance',
    'blast.noData',
    'blast.estimated',
    'blast.legend',
    'blast.holeFilters.chooseSection',
    'blast.holeFilters.clear',
    'blast.holeFilters.withData',
    'blast.holeFilters.corridorHelp',
    'blast.holeFilters.estimateHelp',
    'blast.holeFilters.provenance.design_surface_estimate',
    'blast.holeFilters.provenance.bench_elevation',
    'blast.holeFilters.provenance.collar_elevation',
    'blast.holeFilters.provenance.sampled',
    'blast.holeFilters.provenance.outside',
    'blast.holeFilters.provenance.ambiguous',
    'blast.holeFilters.provenance.invalid',
    'blast.holeFilters.unavailableFiltersCleared',
  ];

  for (const key of REQUIRED) {
    it(`es.json has "${key}"`, () => {
      expect(esKeys.has(key), `Missing in es.json: ${key}`).toBe(true);
    });
    it(`en.json has "${key}"`, () => {
      expect(enKeys.has(key), `Missing in en.json: ${key}`).toBe(true);
    });
  }
});

describe('Blast workspace i18n keys (T08)', () => {
  const REQUIRED = [
    'blast.colors.legendAbove',
    'blast.colors.legendBelow',
    'blast.colors.legendMissingCount',
    'blast.colors.legendNoNumeric',
    'blast.colors.legendObserved',
    'blast.colors.legendRepeat',
    'blast.colors.legendSaturated',
    'blast.colors.legendSingle',
    'blast.colors.legendSource',
    'blast.colors.legendUnit',
    'blast.colors.manualApply',
    'blast.colors.manualInvalid',
    'blast.colors.manualMax',
    'blast.colors.manualMin',
    'blast.colors.manualNeedsValues',
    'blast.colors.manualRange',
    'blast.colors.noCategories',
    'blast.colors.rangeData',
    'blast.colors.rangeLegacy',
    'blast.colors.rangeManual',
    'blast.colors.rangeMode',
    'blast.colors.variable.powderFactorGeometry',
    'blast.colors.target',
    'blast.spatialRevisionMissing',
    'blast.colors.targetBoth',
    'blast.colors.targetCollars',
    'blast.colors.targetTrajectories',
    'blast.holeFilters.advanced',
    'blast.viewPanel.title',
    'blast.viewPanel.show',
    'blast.viewPanel.hide',
    'blast.viewPanel.layers',
    'blast.viewPanel.fitView',
    'blast.viewPanel.visibleCount',
    'blast.viewPanel.legendHelp',
    'blast.workspace.tabsLabel',
    'blast.workspace.explore',
    'blast.workspace.analysis',
    'blast.workspace.simulation',
    'blast.workspace.data',
    'blast.workspace.noHoles',
    'viewer.advanced_controls',
  ];

  function valueAt(obj: unknown, path: string): unknown {
    return path.split('.').reduce<unknown>(
      (acc, part) =>
        acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[part] : undefined,
      obj,
    );
  }

  for (const key of REQUIRED) {
    it(`es.json has non-empty "${key}"`, () => {
      const v = valueAt(es, key);
      expect(typeof v === 'string' && v.trim().length > 0, `Missing or empty in es.json: ${key}`).toBe(true);
    });
    it(`en.json has non-empty "${key}"`, () => {
      const v = valueAt(en, key);
      expect(typeof v === 'string' && v.trim().length > 0, `Missing or empty in en.json: ${key}`).toBe(true);
    });
  }
});

describe('Instability i18n keys (B8)', () => {
  // Frozen literal keys under the top-level `instability` namespace.
  // UI writers consume these exact paths: do not rename or drop them.
  const INSTABILITY_KEYS = [
    'title', 'description', 'informationalNotice', 'selectFiles', 'preview', 'apply',
    'remove', 'removeAll', 'recompute', 'units', 'benchLevel', 'unknownUnits',
    'confirmUnits', 'noBenchLevel', 'detectedBank', 'files', 'polygons', 'area',
    'sourceFile', 'warnings', 'skipped', 'show3d', 'showPlan', 'showProfiles',
    'statusCurrent', 'statusStale', 'statusUnavailable', 'refreshRequired', 'noFiles',
    'noResults', 'notEvaluable', 'affected', 'notAffected', 'onlyAffected', 'allRows',
    'overlap', 'declaredLevelMatch', 'unsampled', 'globalZNotice', 'clippedNotice',
    'summaryTitle', 'summaryGlobalScope', 'totalPolygons', 'affectedRows', 'evaluableRows', 'unevaluableRows',
    'meanScoreAffected', 'meanScoreUnaffected', 'affectedLength', 'loading', 'working',
    'demoUnavailable', 'previewRejected', 'applyFailed', 'revisionConflict', 'busy',
    'timeout', 'tooLarge', 'unitsRequired', 'invalidFile', 'requestFailed', 'previewFirst',
    'cancel', 'confirmRemoveAll', 'summaryNotice',
  ];

  const esInstability = (es as Record<string, unknown>).instability as Record<string, unknown>;
  const enInstability = (en as Record<string, unknown>).instability as Record<string, unknown>;

  it('freezes the exact instability key set in es.json and en.json', () => {
    expect(Object.keys(esInstability).sort()).toEqual([...INSTABILITY_KEYS].sort());
    expect(Object.keys(enInstability).sort()).toEqual([...INSTABILITY_KEYS].sort());
  });

  it('labels the overlap as distance along the profile, not a vertical measurement', () => {
    // core/instability_crossing.py measures the union of d_start..d_end along
    // the section line; the label must not imply a vertical overlap.
    expect(esInstability.overlap).toMatch(/perfil/i);
    expect(enInstability.overlap).toMatch(/profile/i);
    expect(esInstability.overlap).not.toMatch(/vertical/i);
    expect(enInstability.overlap).not.toMatch(/vertical/i);
    expect(esInstability.summaryGlobalScope).toBe('Resumen global de la sesión');
    expect(enInstability.summaryGlobalScope).toBe('Session-wide summary');
  });

  for (const key of INSTABILITY_KEYS) {
    it(`es.json has non-empty "instability.${key}"`, () => {
      const v = esInstability[key];
      expect(typeof v === 'string' && v.trim().length > 0, `Missing or empty in es.json: instability.${key}`).toBe(true);
    });
    it(`en.json has non-empty "instability.${key}"`, () => {
      const v = enInstability[key];
      expect(typeof v === 'string' && v.trim().length > 0, `Missing or empty in en.json: instability.${key}`).toBe(true);
    });
  }

  it('keeps interpolation placeholders identical in es and en', () => {
    const placeholders = (s: string) =>
      [...s.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]).sort();
    for (const key of INSTABILITY_KEYS) {
      expect(placeholders(String(enInstability[key])), `placeholders for instability.${key}`).toEqual(
        placeholders(String(esInstability[key])),
      );
    }
  });
});
