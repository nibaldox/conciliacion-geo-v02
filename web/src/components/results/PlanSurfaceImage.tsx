import type { PlanImagePlacement } from './planGeometry';

/**
 * Imagen de la superficie en la planta. La imagen cubre los límites de la malla
 * (no el encuadre), así que puede sobresalir de la vista: el `<svg>` anidado la
 * recorta al rectángulo `width × height` del plano, igual que el lienzo de
 * antes. Sin `placement` queda transparente (el fundido de 150 ms se conserva).
 */
export function PlanSurfaceImage({ placement, width, height }: { placement: PlanImagePlacement | null; width: number; height: number }) {
  return (
    <svg x={0} y={0} width={width} height={height} viewBox={`0 0 ${width} ${height}`} overflow="hidden" data-slot="plan-surface">
      <image
        href={placement?.href} x={placement?.x ?? 0} y={placement?.y ?? 0} width={placement?.width ?? width} height={placement?.height ?? height}
        preserveAspectRatio="none" opacity={placement ? 1 : 0} className="transition-opacity duration-150 motion-reduce:transition-none"
      />
    </svg>
  );
}
