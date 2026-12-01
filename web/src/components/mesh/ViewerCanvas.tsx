import { useEffect, useRef, type ComponentProps } from 'react';
import { Canvas, unmountComponentAtNode } from '@react-three/fiber';

/**
 * Espera antes de repetir el desmontaje de la raíz de R3F. Debe ser menor que
 * los 500 ms tras los que R3F olvida la raíz (`_roots.delete`): después ya no
 * se puede desmontar por el canvas.
 */
export const VIEWER_CANVAS_REUNMOUNT_MS = 120;

/**
 * `Canvas` de R3F con desmontaje garantizado.
 *
 * R3F 9 renderiza sus hijos de forma asíncrona (`configure().then(render)`) tras
 * cada render del `Canvas`. Si el visor se desmonta justo después (aquí: el
 * spinner de carga reemplaza al visor al recargar la topografía), esa
 * actualización queda en la misma tanda que el `updateContainer(null)` del
 * desmontaje y gana: la raíz queda viva sobre un `<canvas>` ya fuera del DOM,
 * con la escena, la geometría de 600 000 caras, los listeners de los stores y
 * los efectos de cada `Scene` (≈ 30 MiB de heap por recarga). Un segundo
 * `unmountComponentAtNode` con la tanda ya confirmada la destruye de verdad.
 *
 * Solo actúa si el `<canvas>` ya no está en el DOM (StrictMode simula un
 * desmontaje con el canvas todavía conectado y ahí no debe tocarse).
 */
export function ViewerCanvas(props: ComponentProps<typeof Canvas>) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    // La ref ya es nula cuando corre la limpieza: se captura el elemento al montar.
    const canvas = canvasRef.current;
    return () => {
      if (!canvas) return;
      setTimeout(() => {
        if (!canvas.isConnected) unmountComponentAtNode(canvas);
      }, VIEWER_CANVAS_REUNMOUNT_MS);
    };
  }, []);
  return <Canvas {...props} ref={canvasRef} />;
}
