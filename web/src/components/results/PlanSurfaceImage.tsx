import type { PlanImagePlacement } from './planGeometry';

const FADE = 'transition-opacity duration-150 motion-reduce:transition-none';

/**
 * Imagen de la superficie en la planta. La imagen cubre los límites de la malla
 * (no el encuadre), así que puede sobresalir de la vista: se recorta al
 * rectángulo de la proyección (`placement.clip`), exactamente como el lienzo de
 * antes, y además el `<svg>` exterior la recorta al plano `width × height`. Con
 * zoom, la imagen de detalle (solo el área visible) va encima de la general.
 * Sin `placement` queda transparente (el fundido de 150 ms se conserva).
 */
export function PlanSurfaceImage({ placement, width, height }: { placement: PlanImagePlacement | null; width: number; height: number }) {
  const clip = placement?.clip ?? { x: 0, y: 0, width, height };
  return (
    <svg x={0} y={0} width={width} height={height} viewBox={`0 0 ${width} ${height}`} overflow="hidden" data-slot="plan-surface">
      <svg x={clip.x} y={clip.y} width={clip.width} height={clip.height} overflow="hidden" data-slot="plan-surface-clip">
        <image
          href={placement?.href} x={(placement?.x ?? 0) - clip.x} y={(placement?.y ?? 0) - clip.y} width={placement?.width ?? width} height={placement?.height ?? height}
          preserveAspectRatio="none" opacity={placement ? 1 : 0} className={FADE}
        />
        {placement?.detail && (
          <image
            href={placement.detail.href} x={placement.detail.x - clip.x} y={placement.detail.y - clip.y} width={placement.detail.width} height={placement.detail.height}
            preserveAspectRatio="none" data-slot="plan-surface-detail" className={FADE}
          />
        )}
      </svg>
    </svg>
  );
}
