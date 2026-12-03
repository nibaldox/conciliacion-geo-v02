/**
 * `FakeEngine`: implementación en memoria de `TopoEngine` con malla y cortes
 * de juguete. Sirve para probar consumidores (store, sincronización, visor)
 * sin cargar wasm. No replica la geometría real: la malla es una rampa fija y
 * cada corte devuelve 21 nodos entre `lower` y `upper`.
 */

import {
  CUT_SUBBATCH_SIZE,
  ENGINE_INFO,
  EngineError,
  type ContourSet,
  type CutItem,
  type DecimatedMesh,
  type EngineCallOptions,
  type EngineInfo,
  type LoadedTopo,
  type PlanGridSpec,
  type Progress,
  type SectionWire,
  type TopoEngine,
} from './contract';

const STL_HEADER_BYTES = 84;
const STL_FACE_BYTES = 50;
const TOY_BOUNDS = { xmin: 0, xmax: 100, ymin: 0, ymax: 100, zmin: 90, zmax: 110 };
const TOY_NODES_PER_CUT = 21;

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new EngineError('aborted', 'aborted');
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Lee los bytes del archivo. `File.arrayBuffer` no existe en todos los
 * entornos de prueba (jsdom antiguo), de ahí el respaldo con `FileReader`.
 */
function readBytes(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === 'function') {
    return file.arrayBuffer().then((b) => new Uint8Array(b));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(file);
  });
}

/**
 * Huella de juguete (64 hex): FNV-1a de 8 rondas sobre los BYTES del
 * contenido (y su largo), igual que la real, que no depende del nombre. Dos
 * archivos con el mismo contenido dan la misma huella aunque se llamen
 * distinto; uno distinto de un solo byte, otra. No es criptográfica.
 */
function toyFingerprint(bytes: Uint8Array): string {
  let out = '';
  for (let round = 0; round < 8; round++) {
    let h = (0x811c9dc5 ^ Math.imul(round + 1, 0x9e3779b1)) >>> 0;
    for (let i = 0; i < bytes.length; i++) {
      h ^= bytes[i];
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    h ^= bytes.length >>> 0;
    h = Math.imul(h, 0x01000193) >>> 0;
    out += h.toString(16).padStart(8, '0');
  }
  return out;
}

export class FakeEngine implements TopoEngine {
  private nextHandle = 1;
  private readonly topos = new Map<number, LoadedTopo>();

  async info(): Promise<EngineInfo> {
    return { ...ENGINE_INFO };
  }

  async loadStl(file: File, o: EngineCallOptions = {}): Promise<LoadedTopo> {
    const report = (phase: Progress['phase'], done: number) =>
      o.onProgress?.({ phase, done, total: file.size });
    throwIfAborted(o.signal);
    if (!file.name.toLowerCase().endsWith('.stl')) {
      throw new EngineError('unsupported_format', 'unsupported_format');
    }
    if (file.size < STL_HEADER_BYTES + STL_FACE_BYTES) {
      throw new EngineError('invalid_stl', 'invalid_stl');
    }
    report('read', file.size);
    await tick();
    throwIfAborted(o.signal);
    const nFaces = Math.floor((file.size - STL_HEADER_BYTES) / STL_FACE_BYTES);
    report('parse', file.size);
    await tick();
    throwIfAborted(o.signal);
    report('hash', file.size);
    const bytes = await readBytes(file);
    throwIfAborted(o.signal);
    const topo: LoadedTopo = {
      handle: this.nextHandle++,
      sha256: toyFingerprint(bytes),
      hashBackend: 'subtle',
      sizeBytes: file.size,
      nVertices: nFaces + 2,
      nFaces,
      bounds: { ...TOY_BOUNDS },
    };
    this.topos.set(topo.handle, topo);
    return topo;
  }

  async cutSections(
    handle: number,
    sections: SectionWire[],
    o: EngineCallOptions = {},
  ): Promise<CutItem[]> {
    this.require(handle);
    const out: CutItem[] = [];
    for (let start = 0; start < sections.length; start += CUT_SUBBATCH_SIZE) {
      // La cancelación se atiende entre sub-lotes (como en el Worker real).
      throwIfAborted(o.signal);
      const batch = sections.slice(start, start + CUT_SUBBATCH_SIZE);
      for (const s of batch) out.push(this.cutOne(s));
      o.onProgress?.({ phase: 'cut', done: out.length, total: sections.length });
      await tick();
    }
    throwIfAborted(o.signal);
    return out;
  }

  async decimate(
    handle: number,
    o: { maxFaces: number; roi?: [number, number, number, number] },
  ): Promise<DecimatedMesh> {
    const topo = this.require(handle);
    void o;
    const { xmin, xmax, ymin, ymax } = topo.bounds;
    return {
      x: Float64Array.from([xmin, xmax, xmax, xmin]),
      y: Float64Array.from([ymin, ymin, ymax, ymax]),
      z: Float64Array.from([100, 100, 100, 100]),
      faces: Uint32Array.from([0, 1, 2, 0, 2, 3]),
    };
  }

  async contours(handle: number, o: { interval: number }): Promise<ContourSet> {
    const topo = this.require(handle);
    if (!(o.interval > 0)) throw new EngineError('internal', 'interval must be > 0');
    const { zmin, zmax } = topo.bounds;
    const lines: ContourSet['lines'] = [];
    const first = Math.ceil(zmin / o.interval) * o.interval;
    for (let z = first; z <= zmax && lines.length < 1000; z += o.interval) {
      lines.push({
        elevation: z,
        segments: [
          [
            [topo.bounds.xmin, topo.bounds.ymin],
            [topo.bounds.xmax, topo.bounds.ymax],
          ],
        ],
      });
    }
    return {
      bounds: { ...topo.bounds },
      elevation_min: zmin,
      elevation_max: zmax,
      interval: o.interval,
      lines,
    };
  }

  async planGrid(handle: number, spec: PlanGridSpec): Promise<Float32Array> {
    this.require(handle);
    return new Float32Array(spec.nx * spec.ny).fill(100);
  }

  async dispose(handle: number): Promise<void> {
    this.topos.delete(handle);
  }

  private require(handle: number): LoadedTopo {
    const topo = this.topos.get(handle);
    if (!topo) throw new EngineError('engine_unavailable', `unknown handle ${handle}`);
    return topo;
  }

  private cutOne(s: SectionWire): CutItem {
    const n = TOY_NODES_PER_CUT;
    const span = s.upper - s.lower;
    const distances = new Float64Array(n);
    const elevations = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      distances[i] = Math.round((s.lower + (span * i) / (n - 1)) * 1000) / 1000;
      elevations[i] = 100 + 0.05 * distances[i];
    }
    return { sectionKey: s.section_key, status: 'ok', warnings: [], distances, elevations };
  }
}
