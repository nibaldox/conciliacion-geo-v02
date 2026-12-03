import { useEffect, useMemo } from 'react';
import * as THREE from 'three';
import type { InstabilityFace, InstabilityMesh, InstabilityVertex } from '../../api/types';

/**
 * B10: informational 3D layer for DXF instabilities.
 *
 * The geometry is a pure, viewer-space translation of the server overlay:
 * - the fill mesh is exactly `polygon.mesh` (same vertices, same triangle
 *   indices, same winding); nothing is retriangulated or extruded here;
 * - the outline is the original contour from `polygon.vertices`, so it stays
 *   available even when the server could not build a mesh.
 *
 * Server coordinates are geographic (often ~7e6 m from the CRS origin). The
 * viewer centers every cloud with `(x - centerX, z - centerZ, -(y - centerY))`.
 * That subtraction MUST happen in JS doubles before writing Float32 values:
 * converting the absolute coordinate to Float32 first destroys centimetre
 * precision at those magnitudes.
 */

/** Same magenta used by the 2D instability traces (and therefore their legend). */
export const INSTABILITY_3D_COLOR = '#D81B60';
export const INSTABILITY_3D_OPACITY = 0.35;
/**
 * The 3D layer owns no legend copy. Callers/legends must map this existing
 * locale key through `t()` (locales already contain it in ES and EN).
 */
export const INSTABILITY_3D_LEGEND_TITLE_KEY = 'instability.title';

export type InstabilityCenter = readonly [number, number, number];

/**
 * Structural subset of `InstabilityPolygonOverlay` needed to build the layer.
 * Using a narrow shape keeps the builder pure and reusable in tests.
 */
export interface InstabilityGeometryPolygon {
  file_id?: string;
  instability_id: string;
  index: number;
  vertices: readonly InstabilityVertex[];
  mesh: InstabilityMesh | null;
}

export interface InstabilityLayerGeometry {
  key: string;
  instabilityId: string;
  outline: THREE.BufferGeometry;
  fill: THREE.BufferGeometry | null;
}

function isFiniteVertex(vertex: readonly number[]): boolean {
  return vertex.length === 3 && Number.isFinite(vertex[0]) && Number.isFinite(vertex[1]) && Number.isFinite(vertex[2]);
}

/**
 * Geographic [x, y, z] (z = elevation) to viewer-local [x, z, -y].
 * Returns null for non-finite input instead of poisoning the whole buffer.
 */
export function toInstabilityLocalPosition(
  vertex: readonly [number, number, number],
  center: InstabilityCenter,
): [number, number, number] | null {
  if (!isFiniteVertex(vertex) || !center.every(Number.isFinite)) return null;
  return [
    vertex[0] - center[0],
    vertex[2] - center[2],
    -(vertex[1] - center[1]),
  ];
}

/**
 * Builds the Float32Array for a vertex list. The subtraction is done per
 * coordinate in double precision (`Number`) and only the small local result is
 * narrowed to Float32.
 */
export function buildInstabilityPositions(
  vertices: readonly InstabilityVertex[],
  center: InstabilityCenter,
): Float32Array | null {
  if (vertices.length < 3) return null;
  const positions = new Float32Array(vertices.length * 3);
  for (let i = 0; i < vertices.length; i += 1) {
    const local = toInstabilityLocalPosition(vertices[i]!, center);
    if (local === null) return null;
    positions[i * 3] = local[0];
    positions[i * 3 + 1] = local[1];
    positions[i * 3 + 2] = local[2];
  }
  return positions;
}

function buildOutlinePositions(
  vertices: readonly InstabilityVertex[],
  center: InstabilityCenter,
): Float32Array | null {
  const positions = buildInstabilityPositions(vertices, center);
  if (positions === null) return null;
  const first = vertices[0]!;
  const last = vertices[vertices.length - 1]!;
  if (first[0] === last[0] && first[1] === last[1] && first[2] === last[2]) {
    return positions;
  }
  const closed = new Float32Array(positions.length + 3);
  closed.set(positions);
  closed.set(positions.subarray(0, 3), positions.length);
  return closed;
}

/** Original contour as a closed THREE.Line geometry (no generated extrusion). */
export function buildInstabilityOutlineGeometry(
  vertices: readonly InstabilityVertex[],
  center: InstabilityCenter,
): THREE.BufferGeometry | null {
  const positions = buildOutlinePositions(vertices, center);
  if (positions === null) return null;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * Server mesh as-is: same vertex order and exactly the same triangles
 * (`faces`) in the same winding. The mapping to viewer space is a rotation
 * (determinant +1), so front faces remain front faces.
 */
export function buildInstabilityFillGeometry(
  mesh: InstabilityMesh | null,
  center: InstabilityCenter,
): THREE.BufferGeometry | null {
  if (mesh === null || mesh.faces.length === 0) return null;
  const positions = buildInstabilityPositions(mesh.vertices, center);
  if (positions === null) return null;

  const vertexCount = mesh.vertices.length;
  const indices = new Uint32Array(mesh.faces.length * 3);
  for (let i = 0; i < mesh.faces.length; i += 1) {
    const face: InstabilityFace = mesh.faces[i]!;
    if (face.length !== 3 || face[0] === face[1] || face[1] === face[2] || face[0] === face[2]) {
      return null;
    }
    for (let corner = 0; corner < 3; corner += 1) {
      const index = face[corner]!;
      if (!Number.isInteger(index) || index < 0 || index >= vertexCount) return null;
      indices[i * 3 + corner] = index;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * Pure builder used by the component and by unit tests. It intentionally has
 * no module-level cache: React's `useMemo` scopes the lifetime to the mounted
 * viewer, so a session/revision change can never reuse another bank's mesh.
 */
export function buildInstabilityLayerGeometries(
  polygons: readonly InstabilityGeometryPolygon[] | null | undefined,
  center: InstabilityCenter,
): InstabilityLayerGeometry[] {
  if (polygons === null || polygons === undefined || polygons.length === 0) return [];
  const geometries: InstabilityLayerGeometry[] = [];
  for (let position = 0; position < polygons.length; position += 1) {
    const polygon = polygons[position]!;
    const outline = buildInstabilityOutlineGeometry(polygon.vertices, center);
    if (outline === null) continue;
    geometries.push({
      key: `${polygon.file_id ?? 'file'}:${polygon.index}:${polygon.instability_id}:${position}`,
      instabilityId: polygon.instability_id,
      outline,
      fill: buildInstabilityFillGeometry(polygon.mesh, center),
    });
  }
  return geometries;
}

const disposedGeometries = new WeakSet<THREE.BufferGeometry>();

function disposeGeometry(geometry: THREE.BufferGeometry | null): void {
  if (geometry === null || disposedGeometries.has(geometry)) return;
  disposedGeometries.add(geometry);
  geometry.dispose();
}

/** Idempotent cleanup; safe to call from effect cleanup and direct tests. */
export function disposeInstabilityLayerGeometries(
  geometries: readonly InstabilityLayerGeometry[],
): void {
  for (const entry of geometries) {
    disposeGeometry(entry.outline);
    disposeGeometry(entry.fill);
  }
}

export interface InstabilityLayerProps {
  polygons: readonly InstabilityGeometryPolygon[] | null | undefined;
  center: InstabilityCenter;
  visible?: boolean;
}

export function InstabilityLayer({ polygons, center, visible = true }: InstabilityLayerProps) {
  const [centerX, centerY, centerZ] = center;
  const geometries = useMemo(
    () => (visible ? buildInstabilityLayerGeometries(polygons, [centerX, centerY, centerZ]) : []),
    [visible, polygons, centerX, centerY, centerZ],
  );

  useEffect(() => () => disposeInstabilityLayerGeometries(geometries), [geometries]);

  if (!visible || geometries.length === 0) return null;

  return (
    <group name="instability-layer">
      {geometries.map((entry) => (
        <group key={entry.key} name={`instability-polygon-${entry.key}`}>
          <line
            {...{ geometry: entry.outline } as any}
            name={`instability-outline-${entry.key}`}
          >
            <lineBasicMaterial
              color={INSTABILITY_3D_COLOR}
              transparent
              opacity={0.9}
              depthWrite={false}
              polygonOffset
              polygonOffsetFactor={-2}
              polygonOffsetUnits={-2}
            />
          </line>
          {entry.fill && (
            <mesh geometry={entry.fill} name={`instability-fill-${entry.key}`}>
              <meshStandardMaterial
                color={INSTABILITY_3D_COLOR}
                transparent
                opacity={INSTABILITY_3D_OPACITY}
                side={THREE.DoubleSide}
                depthWrite={false}
                polygonOffset
                polygonOffsetFactor={-2}
                polygonOffsetUnits={-2}
                roughness={0.9}
                metalness={0}
                flatShading
              />
            </mesh>
          )}
        </group>
      ))}
    </group>
  );
}
