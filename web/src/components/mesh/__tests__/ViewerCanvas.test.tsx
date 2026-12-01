// @vitest-environment jsdom
import { StrictMode, forwardRef, type ReactNode } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const r3f = vi.hoisted(() => ({ unmount: vi.fn() }));

vi.mock('@react-three/fiber', () => ({
  // Imita `Canvas` de R3F: reenvía la ref al <canvas> real.
  Canvas: forwardRef<HTMLCanvasElement, { children?: ReactNode }>(function FakeCanvas(_props, ref) {
    return <canvas ref={ref} data-testid="r3f-canvas" />;
  }),
  unmountComponentAtNode: r3f.unmount,
}));

import { ViewerCanvas, VIEWER_CANVAS_REUNMOUNT_MS } from '../ViewerCanvas';

describe('ViewerCanvas — desmontaje definitivo de la raíz de R3F', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    r3f.unmount.mockReset();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('al desmontar el visor repite el desmontaje de la raíz del <canvas> ya desconectado', () => {
    const view = render(<ViewerCanvas />);
    const canvas = view.getByTestId('r3f-canvas') as HTMLCanvasElement;
    view.unmount();
    expect(canvas.isConnected).toBe(false);
    expect(r3f.unmount).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(VIEWER_CANVAS_REUNMOUNT_MS); });
    expect(r3f.unmount).toHaveBeenCalledTimes(1);
    expect(r3f.unmount).toHaveBeenCalledWith(canvas);
  });

  it('antes de que R3F olvide la raíz (500 ms) ya se ha repetido el desmontaje', () => {
    expect(VIEWER_CANVAS_REUNMOUNT_MS).toBeLessThan(500);
  });

  it('no toca un <canvas> que sigue conectado (simulación de StrictMode)', () => {
    const view = render(<StrictMode><ViewerCanvas /></StrictMode>);
    act(() => { vi.advanceTimersByTime(VIEWER_CANVAS_REUNMOUNT_MS * 4); });
    expect(r3f.unmount).not.toHaveBeenCalled();
    view.unmount();
  });
});
