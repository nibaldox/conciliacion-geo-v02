import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { SceneAxes } from '../SceneAxes';
import { buildAxesTicks, type AxesBox } from '../sceneAxes';

const frames: Array<(state: unknown) => void> = [];
const host = document.createElement('div');
const canvas = document.createElement('canvas');
host.appendChild(canvas);
document.body.appendChild(host);
const camera = new THREE.PerspectiveCamera(50, 800 / 600, 1, 50000);
camera.position.set(900, 700, 900);
camera.lookAt(0, 0, 0);

vi.mock('@react-three/fiber', () => ({
  useFrame: (callback: (state: unknown) => void) => { frames.push(callback); },
  useThree: () => ({ gl: { domElement: canvas }, camera, size: { width: 800, height: 600 } }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'es' } }),
}));

const box: AxesBox = { min: [91900, 20400, 2790], max: [93100, 21600, 3160] };
const center = [92500, 21000, 2975] as const;

afterEach(() => {
  cleanup();
  frames.length = 0;
});

describe('SceneAxes', () => {
  it('renders one DOM label per tick plus three titles, none of them interactive', () => {
    render(<SceneAxes box={box} center={center} lineColor="#888888" />);
    const ticks = buildAxesTicks(box);
    const container = host.querySelector('[data-testid="scene-axes-labels"]') as HTMLElement;
    expect(container).not.toBeNull();
    expect(container.style.pointerEvents).toBe('none');
    const spans = Array.from(container.querySelectorAll('span'));
    expect(spans).toHaveLength(ticks.east.length + ticks.north.length + ticks.elevation.length + 3);
    expect(spans.every((span) => span.style.pointerEvents === 'none')).toBe(true);
    const texts = spans.map((span) => span.textContent);
    expect(texts).toContain('92k');
    expect(texts).toContain('92.4k');
    expect(texts).toContain('viewer.axes.east');
    expect(texts).toContain('viewer.axes.north');
    expect(texts).toContain('viewer.axes.elevation');
  });

  it('projects labels once on the first frame and not again while the camera is still', () => {
    render(<SceneAxes box={box} center={center} lineColor="#888888" />);
    const container = host.querySelector('[data-testid="scene-axes-labels"]') as HTMLElement;
    expect(frames.length).toBeGreaterThan(0);
    frames.forEach((callback) => callback(undefined));
    const first = Array.from(container.querySelectorAll('span')).map((span) => span.style.transform);
    expect(first.some((value) => value.startsWith('translate3d('))).toBe(true);
    const spy = vi.spyOn(THREE.Vector3.prototype, 'project');
    frames.forEach((callback) => callback(undefined));
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('removes its labels on unmount', () => {
    const view = render(<SceneAxes box={box} center={center} lineColor="#888888" />);
    view.unmount();
    expect(host.querySelector('[data-testid="scene-axes-labels"]')).toBeNull();
  });
});
