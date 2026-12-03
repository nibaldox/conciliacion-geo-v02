// @vitest-environment jsdom
/** La planta «hero» pide la imagen de detalle solo con zoom > PLAN_DETAIL_MIN_ZOOM; la variante de panel nunca. */
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComparisonResult } from '../../../api/types';
import { CompliancePlanView } from '../CompliancePlanView';
import { PLAN_DETAIL_DEBOUNCE_MS } from '../planGeometry';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../../api/instabilities', () => ({
  useInstabilityFiles: () => ({ data: null, isFetching: false, isError: false }),
  useInstabilityOverlay: () => ({ data: null, isFetching: false, isError: false }),
}));
vi.mock('../../../stores/session', () => ({ useSession: (selector: (state: { topoMeshId: string; guideCurve: null }) => unknown) => selector({ topoMeshId: 'mesh', guideCurve: null }) }));
// Una malla nueva por prueba: la imagen general se comparte por objeto `vertices`.
const mesh = vi.hoisted(() => ({ current: null as unknown }));
beforeEach(() => { mesh.current = { x: Float64Array.from([0, 4000, 0, 4000]), y: Float64Array.from([0, 0, 4000, 4000]), z: Float64Array.from([0, 1, 2, 3]), flatFaces: new Uint32Array([0, 1, 2, 1, 3, 2]) }; });
vi.mock('../../../api/hooks', () => {
  return {
    useMeshVertices: () => ({ data: mesh.current }),
    useSections: () => ({ data: [{ id: '1', name: 'A', origin: [1000, 1000], azimuth: 0 }, { id: '2', name: 'B', origin: [3000, 3000], azimuth: 0 }] }),
    useSectionProfiles: (ids: string[]) => ids.map(() => ({ data: { topo: { distances: [0, 500], elevations: [1, 2] } } })),
  };
});

const rows = ['A', 'B'].map((section) => ({ section }) as ComparisonResult);
const statuses = new Map([['A', 'CUMPLE' as const], ['B', 'CUMPLE' as const]]);

function fakeCanvas() {
  const canvases: { width: number; height: number }[] = [];
  const context = { save() {}, restore() {}, beginPath() {}, rect() {}, clip() {}, moveTo() {}, lineTo() {}, closePath() {}, fill() {}, stroke() {}, fillRect() {}, fillStyle: '' };
  const element = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((name: string) => {
    if (name !== 'canvas') return element(name);
    const canvas = { width: 0, height: 0, getContext: () => context, toBlob: (callback: BlobCallback) => callback(new Blob(['png'])) };
    canvases.push(canvas);
    return canvas;
  }) as typeof document.createElement);
  let urls = 0;
  Object.defineProperty(URL, 'createObjectURL', { value: vi.fn(() => `blob:${++urls}`), configurable: true });
  Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true });
  // Pantalla de 1600 × 960 px: 1,6 px por unidad del viewBox.
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ x: 0, y: 0, left: 0, top: 0, right: 1600, bottom: 960, width: 1600, height: 960, toJSON: () => ({}) });
  return canvases;
}

afterEach(() => { vi.restoreAllMocks(); });

describe('CompliancePlanView: imagen de detalle con zoom', () => {
  it('hero: sin zoom (y con 1,5×) solo la imagen general; con zoom mayor, tras el debounce, añade el detalle recortado', async () => {
    const canvases = fakeCanvas();
    const { container } = render(<CompliancePlanView variant="hero" results={rows} statuses={statuses} />);
    await vi.waitFor(() => expect(container.querySelector('[data-slot="plan-surface-clip"] image[href]')).not.toBeNull());
    expect(canvases).toHaveLength(1);
    const zoomIn = screen.getByRole('button', { name: 'plan_view.zoom_in' });
    fireEvent.click(zoomIn); // 1,5×: no supera el umbral
    await new Promise((resolve) => setTimeout(resolve, PLAN_DETAIL_DEBOUNCE_MS + 80));
    expect(canvases).toHaveLength(1);
    fireEvent.click(zoomIn); fireEvent.click(zoomIn); // 3,375×
    expect(container.querySelector('[data-slot="plan-surface-detail"]')).toBeNull();
    await vi.waitFor(() => expect(container.querySelector('[data-slot="plan-surface-detail"]')).not.toBeNull());
    expect(canvases).toHaveLength(2);
    const clip = container.querySelector('[data-slot="plan-surface-clip"]')!;
    expect(clip.contains(container.querySelector('[data-slot="plan-surface-detail"]'))).toBe(true);
  });

  it('panel: nunca pide detalle', async () => {
    const canvases = fakeCanvas();
    const { container } = render(<CompliancePlanView results={rows} statuses={statuses} />);
    await vi.waitFor(() => expect(container.querySelector('[data-slot="plan-surface-clip"] image[href]')).not.toBeNull());
    await new Promise((resolve) => setTimeout(resolve, PLAN_DETAIL_DEBOUNCE_MS + 80));
    expect(canvases).toHaveLength(1);
    expect(container.querySelector('[data-slot="plan-surface-detail"]')).toBeNull();
  });
});
