# Topografía local: contrato C1–C13

Copia legible de la sección 4 del plan de implementación (`PLAN.md` v3.2.1, fuera del repositorio) con las versiones **finales** tras las olas 0–10 de la rama `feat/topo-local`. Donde el plan y el código difieren, este documento describe el **código** y anota la diferencia en la sección [Diferencias respecto del plan](#diferencias-respecto-del-plan).

Guía de uso, requisitos de navegador y límites: [TOPO_LOCAL.md](TOPO_LOCAL.md).

Estado: revisado contra el código en `6befbbd` (HEAD de `feat/topo-local`), más los textos de `topo_server_mesh_exists` pendientes de commit. Los contratos son congelados: cambiarlos exige actualizar este documento, el plan y las pruebas de paridad.

## Mapa de contratos

| Contrato | Qué fija | Implementación |
|---|---|---|
| C1 | Versiones, constantes y modo de coma flotante 26 | `api/topo_local_contract.py`, `web/src/engine/contract.ts`, `engine/topo-core/src/plane.rs` |
| C2 | Sección a cortar y `section_key` | `api/topo_local_contract.py` (`section_key`), `api/topo_local_keys.py`, `web/src/engine/contract.ts` (`SectionWire`) |
| C3 | Perfiles `TPF1` (nodos crudos de la etapa A) | `api/topo_local_contract.py` (`parse_tpf1`, `encode_tpf1`), `web/src/engine/tpf1.ts`, `api/routers/topo_local_upload.py` |
| C4 | Paridad navegador ↔ Python | `engine/topo-core/`, `web/src/engine/__tests__/parity*.test.ts`, `tests/test_topo_local_*.py` |
| C5 | Tablas, poda y retención | `api/database.py` (`_ensure_topo_local_tables`, `register_topo_local`, `prune_topo_profiles`, `cleanup_old_sessions`) |
| C6 | API REST | `api/routers/topo_local.py`, `api/routers/topo_local_upload.py`, `api/routers/session.py` |
| C7 | API del motor y mensajes del Worker | `web/src/engine/contract.ts`, `web/src/engine/worker.ts`, `web/src/engine/client.ts` |
| C8 | Grilla de planta `TPG1` | `api/topo_local_contract.py` (`parse_tpg1`), `web/src/localTopo/sync.ts` |
| C9 | Mapa de calor con estaciones | `api/routers/meshes.py`, `web/src/localTopo/heatmapStations.ts`, `web/src/localTopo/hooks.ts` |
| C10 | Almacenamiento local y huella | `web/src/localTopo/storage/{opfs,idb,catalog}.ts`, `web/src/engine/worker.ts` |
| C11 | Estado en la web | `web/src/localTopo/contract.ts`, `web/src/stores/localTopo.ts`, `web/src/localTopo/controller.ts` |
| C12 | Textos i18n | `web/src/locales/{es,en}.json` (grupo `localTopo`), `web/src/locales/__tests__/localTopoKeys.test.ts` |
| C13 | Códigos de error | `api/topo_local_contract.py` (`ERROR_STATUS`), `web/src/localTopo/contract.ts` (`TOPO_ERROR_CODES`) |

Módulos del servidor que el plan no nombraba: `api/topo_local_service.py` (funciones públicas que comparten routers, exportes y sesión) y `api/topo_local_keys.py` (derivaciones puras de claves y de la grilla, que importa `api/database.py`).

---

## C1. Versiones y constantes

```python
CUTTER_VERSION = "section-nodes.v1/mesh_plane-trimesh4.12.2/weld1e-3/round3"
TPF1_MAGIC = b"TPF1"; TPG1_MAGIC = b"TPG1"
ENDPOINT_TOLERANCE_M = 1.0e-3      # soldadura 3D
NODE_DISTANCE_DECIMALS = 3         # np.round(..., 3) en la etapa A
MERGE_SCALE = 1.0e8                # merge_vertices de trimesh
PROFILE_RESOLUTION_M = 0.1         # el servidor rechaza otra resolución
PLAN_GRID_MAX_NODES = 250_000
MAX_PROFILE_ITEMS = 2000
MAX_NODES_PER_ITEM = 200_000
MAX_PROFILE_BODY_MB = 32           # CONCILIACION_MAX_PROFILE_BODY_MB
ENGINE_FP_MODE = 26
```

La web usa las mismas constantes en `web/src/engine/contract.ts`. Otras constantes de cliente:

- `CUT_SUBBATCH_SIZE = 8`: secciones por sub-lote de corte dentro del Worker.
- `READ_CHUNK_BYTES = 8 MiB`: trozo de lectura del archivo.
- `PROFILE_BATCH_SIZE = 16` (`web/src/localTopo/sync.ts`): secciones por lote de corte y de `PUT`. Lo usa también `heatmapStations.ts`.
- `LOCAL_VIEWER_MAX_FACES = 600_000` (`web/src/localTopo/hooks.ts`): presupuesto de caras del visor local.
- `TOPO_STORE_MAX_ENTRIES = 3` (`web/src/localTopo/contract.ts`): topografías guardadas en el navegador.
- `heatmap_max_cuts = 1600` (`core/config.py`): cortes máximos del mapa de calor.

**Modo de coma flotante 26 (congelado).** Es la máscara de bits de la sonda de F0: `26 = 8 + 2 + 16`. Bit 8: `dot3` con FMA estilo `dgemv` de OpenBLAS. Bit 2: `dot2` con FMA. Bit 16: en `mesh_plane`, el signo de cada vértice se rehace con FMA solo cerca del umbral (`| |q| − 1e-8 | < 1e-6`). Bit 4 apagado: `sumsq = s0 + s1 + s2`.

- En producción no hay selector en tiempo de ejecución. `FpMode::DEFAULT = FpMode(26)` (`engine/topo-core/src/plane.rs`), y la API wasm no exporta `set_mode`.
- Los modos 10 (bit a bit, más lento) y 0 (no bit a bit) solo los construyen las pruebas de Rust.
- El valor viaja en la cabecera TPF1 como `engine.fp_mode`.

Cualquier cambio en la semántica del corte (etapa A) incrementa `CUTTER_VERSION`. Los perfiles guardados con otra versión cuentan como ausentes.

## C2. Sección a cortar y `section_key`

El servidor calcula `lower`, `upper` y `(dx, dy)` con el mismo código que el pipeline (`core/section_cutter.py`). El navegador no recalcula `sin/cos` ni la regla de longitudes.

```ts
export interface SectionWire {
  section_key: string;            // 32 hex
  name: string;                   // solo para mostrar
  origin: [number, number];       // x, y (float64)
  dx: number; dy: number;         // np.sin / np.cos del azimut en radianes
  lower: number; upper: number;   // -length_down..length_up, o ±length/2
}
```

```python
def section_key(origin_xy, dx, dy, lower, upper) -> str:
    vals = [float(origin_xy[0]), float(origin_xy[1]), float(dx), float(dy), float(lower), float(upper)]
    if not all(math.isfinite(v) for v in vals):
        raise ValueError("section_key requires finite components")
    vals = [v + 0.0 for v in vals]  # -0.0 + 0.0 == 0.0
    raw = json.dumps([1, *vals], separators=(",", ":"))
    return hashlib.sha256(raw.encode()).hexdigest()[:32]
```

- El nombre y el sector **no** entran en la clave: renombrar una sección no invalida su perfil. Mover, girar o cambiar el largo sí.
- `section_wire` no normaliza el acimut: refleja el `SectionLine` de cada camino, de modo que cada uno conserva su paridad con su cortador heredado.

## C3. Perfiles `TPF1`: nodos crudos de la etapa A

**Decisión.** El navegador ejecuta la etapa A (plano, recorte, soldadura, grafo, orden y `np.round(dist, 3)`) y envía `distances[n]` y `elevations[n]` en float64, más los `warnings` de esa etapa. El servidor ejecuta la etapa B (reparación de retrocesos y densificado a 0,1 m) con **una sola función Python**, `finish_profile_from_nodes`, que también usa el camino heredado. La etapa B copia sus entradas antes de tocarlas.

**Formato** (little-endian, bloque alineado a 8 bytes):

```
0    4 B   "TPF1"
4    4 B   u32 H: largo de la cabecera JSON, rellena con 0x20 hasta que H % 8 == 0
8    H B   cabecera UTF-8
8+H  ...   bloque f64: por cada item "ok", en su offset (en elementos f64): n distancias y luego n cotas
```

**Cabecera.** Orden canónico de claves (el parser no lo exige; los codificadores sí lo respetan):

```json
{"contract":"section-nodes.v1","kind":"section","topo_sha256":"<64 hex>","cutter_version":"<CUTTER_VERSION>",
 "engine":{"kind":"wasm","version":"0.1.0","fp_mode":26},
 "items":[{"section_key":"<32 hex>","status":"ok","warnings":[],"n":96,"offset":0}]}
```

En lotes `station`, `sector` (texto, puede ser `""`) y `longitudinal_step` (número finito y positivo) van justo después de `kind` y son obligatorios.

**Reglas del servidor** (`parse_tpf1` y `validate_batch`):

- Magia, `H` múltiplo de 8, cabecera JSON válida sin `NaN` ni `Infinity`, tamaño de cuerpo ≤ `max_profile_body_mb` (se lee en streaming y se corta antes de acumular más).
- `items` ≤ 2000; `n` ≤ 200 000 por ítem; `offset + 2n` dentro del bloque; valores finitos.
- `ok`: `n ≥ 2`. `failed`: `n = 0`, `offset = 0` y `warnings` ⊂ {`section_cut_error`, `no_section_intersection`, `insufficient_section_points`, `disconnected_profile_components`, `ambiguous_profile_geometry`}.
- Una `section_key` repetida dentro del mismo lote da `profile_batch_invalid`.
- Identidad: `topo_sha256` distinto de la huella registrada → 409 `topo_fingerprint_mismatch`; `cutter_version` distinto → 409 `cutter_version_mismatch`.
- Autorización de claves, que **no** se valida contra los pendientes (eso rompería los reintentos idempotentes):
  - `kind = section`: todas las claves de las secciones configuradas de la sesión.
  - `kind = station`: las claves que devuelve `heatmap_station_wires(sections, sector, longitudinal_step)`, la misma función de `GET /topo/local/stations`. Rango de `longitudinal_step`: 0,5–20.
  - Una clave fuera de ese conjunto se rechaza sola con `reason: "unknown_section_key"` y el resto del lote se guarda.

**Almacenamiento.** `nodes BLOB` = `distancias[n] ‖ cotas[n]` en float64 LE. `GET /process/profiles/{i}` y los exportes ven la misma forma de siempre (`ProfileResult` + `warnings`).

**Tamaños medidos** (sesión real de 92 secciones, cifras del plan): 4 441 nodos ≈ 0,07 MB, frente a 28 948 puntos densos ≈ 0,46 MB. Para el mapa de calor, 459 estaciones que faltan ≈ 0,35 MB (techo con 1 600 cortes ≈ 1,2 MB).

## C4. Paridad navegador ↔ Python

**Contrato.** Para cada sección de un corpus sintético y del real (si existe `TOPO_REAL_DIR`):

- Mismo `status` y mismos avisos de la etapa A, y mismo `n`.
- `max|Δdistancia| ≤ 1e-9 m` y `max|Δcota| ≤ 1e-9 m` frente a `cut_section_nodes` (Python).
- Tras `finish_profile_from_nodes`, el perfil denso coincide con `cut_mesh_with_section_diagnostics` heredado, con los mismos avisos finales.
- Un cambio de ±1 mm por redondeo de distancia **falla** la puerta: se investiga, no se relaja la tolerancia.

**Piso medido por F0** (OpenBLAS SkylakeX, 184/184 cortes): con modo 26, `|Δ| = 0` (bit a bit) en distancias, cotas y segmentos, en Chrome 158, Chromium 147, Firefox 148 y 160. Con modo 0, `|Δcota| ≤ 4,5e-13 m`. La puerta de aceptación es ≤ 1e-9 m, porque otra CPU usa otro kernel de OpenBLAS. La igualdad bit a bit se **informa**; en el equipo de desarrollo, un resultado distinto de 184/184 se investiga aunque pase 1e-9.

Esperado en la topografía real: etapa A con 92 `ok` y 4 441 nodos; tras la etapa B, 89 válidas, 3 `ambiguous_profile_geometry` (S-19, S-53, S-80) y 9 `minor_profile_reversal_normalized`.

## C5. Persistencia del servidor

DDL (`api/database.py`, `_ensure_topo_local_tables`):

```sql
CREATE TABLE IF NOT EXISTS topo_local (
    session_id    TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    sha256        TEXT NOT NULL,          -- 64 hex del archivo local
    filename      TEXT NOT NULL,
    size_bytes    INTEGER NOT NULL,
    n_vertices    INTEGER NOT NULL,
    n_faces       INTEGER NOT NULL,
    bounds        TEXT NOT NULL,          -- JSON {xmin,xmax,ymin,ymax,zmin,zmax}
    engine        TEXT NOT NULL,          -- JSON {kind, version, fp_mode}
    registered_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS topo_profiles (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id     TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    topo_sha256    TEXT NOT NULL,
    section_key    TEXT NOT NULL,
    kind           TEXT NOT NULL CHECK(kind IN ('section','station')),
    section_name   TEXT,
    status         TEXT NOT NULL CHECK(status IN ('ok','failed')),
    warnings       TEXT NOT NULL DEFAULT '[]',
    n_nodes        INTEGER NOT NULL,
    nodes          BLOB,                   -- f64 LE: n distancias ‖ n cotas
    cutter_version TEXT NOT NULL,
    created_at     TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(session_id, topo_sha256, section_key)
);
CREATE TABLE IF NOT EXISTS topo_plan_grid (
    session_id  TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    topo_sha256 TEXT NOT NULL, grid_key TEXT NOT NULL,
    x0 REAL NOT NULL, y0 REAL NOT NULL, cell_m REAL NOT NULL,
    nx INTEGER NOT NULL, ny INTEGER NOT NULL,
    z BLOB NOT NULL,                       -- f32 LE, ny*nx, fila = y, NaN sin cobertura
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
```

No se guarda ningún blob de malla. `grid_key = sha256(f"{topo_sha256}|{x0:.6f}|{y0:.6f}|{cell_m:.6f}|{nx}|{ny}")[:32]`; la calcula solo el servidor (`api/topo_local_contract.py`, `plan_grid_key`).

**Kind y reutilización.** Una estación con fracción 0 o 1 de un par de secciones tiene la misma `section_key` que la sección configurada. En la sesión real, las 92 secciones colisionan con estaciones:

1. El `UNIQUE` no incluye `kind`. El upsert fija `kind = 'section'` si cualquiera de los dos lo es; una `station` se promueve al llegar la `section`, y una `section` nunca se degrada.
2. `GET /topo/local/stations` y `/pending` consideran presente una clave de cualquier `kind`.
3. Las lecturas del mapa de calor y del pipeline no filtran por `kind`.
4. La poda es por clave, nunca por `kind`.

**Matriz de invalidación:**

| Evento | `results` + `extraction_cache` + estado | `topo_profiles` | `topo_plan_grid` | `horizontal_deviation_results` | `topo_local` |
|---|---|---|---|---|---|
| Cambian las secciones (`invalidate_analysis`, en una transacción) | se limpian | se promueven a `section` las filas con clave vigente y se borra el resto | se borra si cambia la `grid_key` o no quedan secciones | se conservan (la clave de caché cubre las secciones) | igual |
| Se registra otra huella | se limpian | se borran | se borra | se borran | se reemplaza |
| `DELETE /topo/local` (solo si existía el registro) | se limpian | se borran | se borra | se borran | se borra |
| Subida manual de la topografía al servidor (`replace_local_topo`) | se limpian | se borran | se borra | se borran | se borra (la sesión pasa al camino heredado) |
| Otra `cutter_version` en el servidor | se conservan | cuentan como ausentes (no se borran) | ídem | ídem | — |
| TTL de sesión (`cleanup_old_sessions`) | cascada | cascada | cascada | cascada | cascada |

**Retención.** Una sesión con `topo_local` cuenta como sesión con contenido. La regla de 24 h para sesiones vacías no la borra (`NOT EXISTS (SELECT 1 FROM topo_local …)`), y `list_recent_sessions` la incluye con el nombre del registro y `topo_sha256`. Solo el TTL general de sesiones la elimina.

**Invariante.** Una sesión tiene malla topo en el servidor **o** registro local, nunca ambos. `PUT /topo/local` con malla en el servidor responde 409 `topo_server_mesh_exists`; con `?replace=true` borra la malla del servidor en la misma transacción que el registro. `PUT /topo/local` crea la sesión si no existe (`PRAGMA foreign_keys=ON`).

## C6. API REST

Prefijo `/api/v1`, cabecera `X-Session-ID` como hoy.

| Método y ruta | Cuerpo | Respuesta | Errores | Implementación |
|---|---|---|---|---|
| `PUT /topo/local[?replace=true]` | JSON `TopoLocalRegister` (abajo) | `{registered, changed, invalidated}` | 409 `topo_server_mesh_exists` (sin `replace`); 409 `process_running` (hay un análisis en curso y el registro cambiaría algo; si la huella ya estaba registrada no cambia nada y no hay 409); 413 `register_body_too_large` (cuerpo > 16 KiB); 422 de validación | `topo_local.py` |
| `GET /topo/local` | — | registro: `sha256, filename, size_bytes, n_vertices, n_faces, bounds, engine, registered_at` | 404 `topo_local_not_registered` | `topo_local.py` |
| `DELETE /topo/local` | — | `{deleted}` | 409 `process_running` (hay un análisis en curso y había registro) | `topo_local.py` |
| `GET /topo/local/status` | — | `{sha256, filename, sections_total, sections_ready, missing: [nombres], cutter_version, plan_grid: {ready, spec}}` | 404 | `topo_local.py` |
| `GET /topo/local/pending?kind=section` | — | `{topo_sha256, cutter_version, sections: [SectionWire]}`, sin duplicados por clave | 404 | `topo_local.py` |
| `GET /topo/local/stations?sector&longitudinal_step` | — | `{topo_sha256, cutter_version, kind: "station", sector, longitudinal_step, sections: [SectionWire]}` | 404; 422 y 413 con texto (ver C13) | `topo_local.py` |
| `PUT /topo/local/profiles` | `application/vnd.conciliacion.tpf1` | `{stored, rejected: [{section_key, reason}]}` | 404; 409 `topo_fingerprint_mismatch`, `cutter_version_mismatch`; 413 `profile_body_too_large`; 422 `profile_batch_invalid` | `topo_local_upload.py` |
| `PUT /topo/local/plan-grid` | `application/vnd.conciliacion.tpg1` | `{stored: true}` | 404; 409 `topo_fingerprint_mismatch`, `plan_grid_spec_mismatch`; 413; 422 | `topo_local_upload.py` |
| `GET /session/recovery` | — | además de lo actual: `topo_mesh_id = "local:<sha256>"` si no hay malla en el servidor, y `topo_local: {sha256, filename, n_vertices, n_faces, size_bytes, bounds, sections_ready, sections_total} \| null` | — | `session.py` |
| `POST /process`, `GET /process/profiles/{i}`, `PUT /process/results/{i}/reconciled`, `/export/*` | sin cambios de forma | sin cambios | 409 `{code: "topo_profiles_missing", missing: [nombres]}`; en `POST /process`, 409 `{code: "process_running", message}` (ya hay un análisis en curso en la sesión), `process_superseded` y `topo_changed_during_process` (ver C13) | `process.py`, `export.py` |
| `GET /meshes/{local:sha}/horizontal-deviation` | igual que hoy | acepta el id local | 409 `topo_profiles_missing` con `kind: "station"` | `meshes.py` |
| `POST /meshes/upload`, `POST /meshes/dxf/confirm`, `DELETE /meshes/{id}` | sin cambios de forma | sin cambios | 409 `process_running` si hay un análisis en curso en la sesión | `meshes.py` |

Las demás rutas de malla del servidor (`/info`, `/vertices`, `/contours`, `DELETE`) siguen dando 404 para ids locales.

**Límite de cuerpo.** `api/main.py` exime `/api/v1/topo/local/` de `body_size_middleware`, así que las rutas que reciben cuerpo imponen su propio tope. Los lotes de perfiles leen `max_profile_body_mb` en cada petición (`core/config.py`, `CONCILIACION_MAX_PROFILE_BODY_MB`, 32 por defecto) y responden 413 `profile_body_too_large` en formato C13. `PUT /topo/local` tiene un tope fijo de 16 KiB (`MAX_REGISTER_BODY_BYTES` en `topo_local.py`), que se comprueba mientras se lee el cuerpo; sobre ese tamaño responde 413 `register_body_too_large` con `max_bytes`. Ese código es solo del registro: `profile_body_too_large` no se usa para él.

```python
class TopoBounds(BaseModel):   xmin: float; xmax: float; ymin: float; ymax: float; zmin: float; zmax: float
class EngineInfo(BaseModel):   kind: Literal["wasm"]; version: str; fp_mode: int = 26   # strict, extra="forbid"
class TopoLocalRegister(BaseModel):
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    filename: str = Field(min_length=1, max_length=255)
    size_bytes: int = Field(gt=0); n_vertices: int = Field(gt=0); n_faces: int = Field(gt=0)
    bounds: TopoBounds; engine: EngineInfo
```

## C7. API del motor y mensajes del Worker

Un Worker de módulo nuevo por archivo (`client.ts`: `new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })`). `dispose(handle)` y todo cambio o borrado de topografía lo terminan con `worker.terminate()`. El cliente mantiene a lo sumo un Worker de topografía vivo. Motivo medido en F0: la memoria wasm no se devuelve (95,2 MiB tras una carga; 168,75 MiB tras 6 cargas en la misma instancia).

```ts
export type EngineErrorCode = 'unsupported_format' | 'invalid_stl' | 'non_finite_coordinates'
  | 'too_large' | 'out_of_memory' | 'aborted' | 'engine_unavailable' | 'internal';

export interface LoadedTopo {
  handle: number; sha256: string; hashBackend: 'subtle' | 'wasm'; sizeBytes: number; nVertices: number; nFaces: number;
  bounds: { xmin: number; xmax: number; ymin: number; ymax: number; zmin: number; zmax: number };
}
export interface CutItem { sectionKey: string; status: 'ok' | 'failed'; warnings: string[];
                           distances: Float64Array; elevations: Float64Array }
export interface DecimatedMesh { x: Float64Array; y: Float64Array; z: Float64Array; faces: Uint32Array /* 3 por cara */ }
export interface PlanGridSpec { x0: number; y0: number; cell_m: number; nx: number; ny: number }

export interface TopoEngine {
  info(): Promise<EngineInfo>;   // constante ENGINE_INFO, sin crear Worker
  loadStl(file: File, o?: EngineCallOptions): Promise<LoadedTopo>;
  cutSections(handle: number, sections: SectionWire[], o?: EngineCallOptions): Promise<CutItem[]>;
  decimate(handle: number, o: { maxFaces: number; roi?: [number, number, number, number] }): Promise<DecimatedMesh>;
  contours(handle: number, o: { interval: number }): Promise<ContourSet>;
  planGrid(handle: number, spec: PlanGridSpec): Promise<Float32Array>;
  dispose(handle: number): Promise<void>;
}
// EngineCallOptions = { signal?: AbortSignal; onProgress?: (p: Progress) => void }
```

**Reglas:**

- `info()` devuelve `ENGINE_INFO = { kind: 'wasm', version: '0.1.0', cutterVersion: CUTTER_VERSION, fpMode: 26 }` sin crear Worker.
- El motor es solo wasm. No hay motor TypeScript de respaldo.
- Mensajes: no hay `init`; el Worker carga el wasm en la primera `load`. `load` lleva el `File` (clon barato en `postMessage`) y el Worker lo trocea con `file.slice()` en bloques de ≤ 8 MiB. `cut` corre en sub-lotes de 8 secciones y cede al bucle de eventos entre sub-lotes; `cancel` se atiende al terminar el sub-lote en curso, porque una llamada wasm síncrona no se interrumpe.
- `decimate`: se implementa en TypeScript con `meshoptimizer` (`web/src/engine/decimate.ts`) sobre los buffers de la malla completa que expone el wasm. Si la malla tiene ≤ `maxFaces` caras, devuelve la malla completa sin simplificar. El decimado solo sirve para dibujar y para el apoyo visual; los cálculos usan siempre la malla completa (D-H del plan).
- No hay RPC de muestreo de cotas: `cutSections`, `planGrid` y los perfiles de estaciones usan la malla completa dentro del wasm.
- Huella: `crypto.subtle.digest('SHA-256', …)` si `self.isSecureContext` y existe `crypto.subtle`; si no, `Sha256Stream` (crate `sha2`) dentro del wasm, alimentado con los mismos trozos. Ambos caminos dan la huella de `sha256sum`. `LoadedTopo.hashBackend` dice cuál se usó.
- El camino `subtle` materializa el archivo completo (`new Uint8Array(total)`) para digerirlo. No hay umbral todavía: el umbral para usar `sha2` también en contexto seguro depende de la medición de F6.6 (pendiente).
- Errores del motor: `EngineError(code)`. El wasm devuelve `Error("<código>: <detalle>")` y el Worker traduce el prefijo.

Códigos de error que la web usa sin pasar por el servidor (`web/src/localTopo/*.ts`): `storage_quota`, `storage_unavailable`, `sync_failed`, `plan_grid_invalid`, `profile_rejected`, `registration_failed`, y los `EngineErrorCode` anteriores.

## C8. Grilla de planta `TPG1`

El servidor define la rejilla, para que no haya dos fórmulas: `GET /topo/local/status` devuelve `plan_grid.spec = {x0, y0, cell_m, nx, ny, bounds: [xmin, ymin, xmax, ymax], max_nodes: 250000, grid_key}` (calculado con `sections_bounds` y `_grid_cell`). El navegador rasteriza con la misma regla que `_rasterise` (`core/report_surface.py`) del informe (z máximo de los triángulos que cubren el nodo, interpolación lineal, `NaN` sin cobertura, triángulos verticales omitidos) y envía:

```
"TPG1" | u32 H | cabecera JSON rellena a 8 B | f32 LE, ny*nx, fila = y creciente
cabecera = {"contract":"plan-grid.v1","topo_sha256":"…","grid_key":"…","x0":…,"y0":…,"cell_m":…,"nx":…,"ny":…}
```

- `parse_tpg1` acepta `NaN` (sin cobertura) y rechaza `±Inf`. Rechaza `nx·ny > 250 000`.
- El servidor recalcula `grid_key` desde la cabecera y debe coincidir con el de `/status`; si no, 409 `plan_grid_spec_mismatch`. Guarda sus propios `x0`, `y0` y `cell_m`, no los del cliente.
- `spec` es `null` si no hay secciones con límites. `plan_surface_from_grid` devuelve `None` si todo `z` es `NaN`, igual que `plan_surface_from_mesh`. El navegador no sube una grilla toda `NaN`.
- Tamaño: ≤ 250 000 × 4 B ≈ 1,0 MB (sesión real: 399 × 612 ≈ 0,98 MB). Precisión f32 ≈ 0,25 mm a 3 100 m.
- Se considera vigente solo si `grid_key` coincide con el de las secciones actuales. Si no, los informes salen sin relieve, como hoy cuando no hay malla.
- Paridad aceptada: misma máscara de `NaN` en ≥ 99,9 % de los nodos y `|Δz| ≤ 1e-3 m` en el resto.

## C9. Mapa de calor con estaciones

- `iter_heatmap_stations(sections, sector, longitudinal_step)` (`api/routers/meshes.py`) reparte las fracciones del mapa de calor. La usan el constructor del payload heredado, `GET /topo/local/stations` y la validación de los lotes `station`, a través de `heatmap_station_wires` (`api/topo_local_service.py`).
- Las estaciones reutilizan los perfiles de sección con la misma `section_key`. El navegador solo corta las que faltan. Las estaciones se guardan como `kind = 'station'` salvo que la clave ya exista como `section`.
- **Cómputo propio para topografía local.** `_build_horizontal_deviation_cached` no cambia (su firma de 8 argumentos está congelada por `tests/test_horizontal_deviation_persistence.py`). Para `local:<sha>` se usa `_build_horizontal_deviation_local`. La clave persistida es el SHA-256 del JSON canónico de los argumentos (`cutter_version` incluida), **sin `grid_key`**: con `drape_source = "client"` el servidor no usa la grilla de planta.
- El payload local lleva `drape_source: "client"`, `vertices.z = 0` (marcador), `drape_lift_m = 0.05` y `assumptions[0] = "cross_sections_cut_from_original_design_mesh_and_stored_topo_profiles"`. El payload heredado no lleva `drape_source`; en el tipo web, su ausencia equivale a `"mesh"`.
- El visor sustituye `z` por `triangleHeightAt(x, y) + drape_lift_m` sobre la malla del visor (completa si tiene ≤ 600 000 caras; si no, la simplificada). Es un apoyo solo visual: las celdas y los informes no dependen de él.
- Los informes usan solo `cells`.

## C10. Almacenamiento local y huella

- **Huella** = SHA-256 en hexadecimal (64 caracteres) de los bytes exactos del archivo. `short = sha.slice(0, 12)`. Es idéntica a `sha256sum`.
- **OPFS** (`web/src/localTopo/storage/opfs.ts`): directorio `conciliacion-topo/`, archivo `<sha256>.stl`. Exige contexto seguro. La escritura va a `<sha256>.tmp` y se renombra (`move()`, solo Chromium) o se copia y se borra el `.tmp`.
- **IndexedDB** (`conciliacion-local-topo`, versión 1; `web/src/localTopo/storage/idb.ts`): almacén `blobs` (bytes por huella) y almacén `topos` (metadatos, clave `sha256`: `{sha256, filename, size_bytes, n_vertices, n_faces, bounds, saved_at, last_used_at, backend}`). Funciona también fuera de contexto seguro.
- **Memoria**: si no hay IndexedDB no hay dónde guardar los metadatos, así que todo el catálogo pasa a memoria aunque OPFS exista. Se pierde al recargar y la interfaz lo avisa (`localTopo.storage.unavailable`).
- **Cuota**: antes de guardar, `navigator.storage.estimate()` debe dejar libre ≥ 1,2 × tamaño; si no, `storage_quota`, y la topografía sigue en memoria.
- **Persistencia**: se pide `navigator.storage.persist()` tras el primer guardado exitoso.
- **Expulsión**: máximo `TOPO_STORE_MAX_ENTRIES = 3` por último uso. Nunca se expulsa la huella fijada ni la recién guardada.
- **Restauración**: al recargar, el servidor devuelve `topo_local.sha256`. Si la huella está en el catálogo, se lee como `File` y se reprocesa en un Worker nuevo. Si no, el estado es `needs_reload`: se pide el archivo y se **compara la huella** antes de continuar. Si difiere, `mismatch`, con dos salidas: reintentar o usar ese archivo y descartar resultados (`PUT /topo/local?replace=true`).

## C11. Estado en la web

```ts
export const LOCAL_MESH_PREFIX = 'local:';
export const localMeshId = (sha: string) => `${LOCAL_MESH_PREFIX}${sha}`;
export const isLocalMeshId = (id: string | null | undefined): id is string => !!id && id.startsWith(LOCAL_MESH_PREFIX);
export type LocalTopoStatus = 'idle' | 'loading' | 'ready' | 'needs_reload' | 'mismatch' | 'unsupported' | 'error';
export type TopoMode = 'local' | 'server';
export type TopoBounds = { xmin: number; xmax: number; ymin: number; ymax: number; zmin: number; zmax: number };
export interface ExpectedTopo { sha256: string; filename: string; nVertices: number; nFaces: number; sizeBytes: number; bounds: TopoBounds }
export type LoadFileResult =
  | { status: 'ready'; info: LoadedTopo }
  | { status: 'error'; error: { code: string; message: string } }
  | { status: 'aborted' }
  | { status: 'superseded' };
export type HeatmapSyncState = 'idle' | 'preparing' | 'error';
export interface LocalTopoState {
  status: LocalTopoStatus; sha256: string | null; filename: string | null; handle: number | null;
  info: LoadedTopo | null;
  expected: ExpectedTopo | null;                                   // refleja topo_local de C6
  candidate?: { sha256: string; filename: string; file: File | null } | null;
  progress: Progress | null; error: { code: string; message: string } | null;
  sync: { state: 'idle' | 'cutting' | 'uploading' | 'done' | 'error'; done: number; total: number };
  heatmapSync: HeatmapSyncState;
  uploadToServer: boolean;   // localStorage 'conciliacion.uploadTopoToServer', por defecto false
}
```

- `useSession.topoMeshId` vale `local:<sha>` cuando la topografía es local. Los hooks de malla (`useMeshInfo`, `useMeshVertices`, `useMeshVerticesRoi`, `useMeshContours`) cortocircuitan los ids locales, igual que los de demostración.
- `topoMeshId` refleja el **registro** en el servidor, no el motor: con un registro vigente se conserva `local:<sha>` en `needs_reload`, `mismatch` y `error`. Solo `clear()` y la demostración lo sueltan.
- `loadFile` devuelve un `LoadFileResult` de esa corrida. Quien llama decide con él, no con el estado global, que puede pertenecer a otra topografía.

## C12. Claves i18n

Todas bajo `localTopo`, con el texto literal de `web/src/locales/{es,en}.json`. Tratamiento de usted, sin voseo ni tuteo (lo comprueba `localTopoKeys.test.ts`). Cada clave con `{{count}}` tiene variantes `_one` y `_other`. La tabla se generó desde los JSON para que no haya diferencias de texto.

| Clave | es | en |
|---|---|---|
| `localTopo.badge.local` | Topografía procesada en este equipo | Topography processed on this computer |
| `localTopo.badge.local_hint` | El archivo STL no se envió al servidor: solo viajaron perfiles por sección y una grilla de planta. | The STL file was not sent to the server: only section profiles and a plan grid were sent. |
| `localTopo.badge.server` | Topografía guardada en el servidor | Topography stored on the server |
| `localTopo.badge.needs_reload` | Topografía pendiente de cargar en este equipo | Topography not yet loaded on this computer |
| `localTopo.badge.fingerprint` | Huella {{short}} | Fingerprint {{short}} |
| `localTopo.drop.title` | Topografía (se procesa en este equipo) | Topography (processed on this computer) |
| `localTopo.drop.hint` | Arrastre un STL binario o haga clic. El archivo no sale de este equipo. | Drag a binary STL or click. The file never leaves this computer. |
| `localTopo.progress.reading` | Leyendo archivo… | Reading file… |
| `localTopo.progress.parsing` | Procesando la malla… | Processing the mesh… |
| `localTopo.progress.hashing` | Calculando la huella… | Computing the fingerprint… |
| `localTopo.progress.cutting` | Cortando secciones {{done}} de {{total}} | Cutting sections {{done}} of {{total}} |
| `localTopo.progress.uploading_profiles` | Enviando perfiles al servidor… | Sending profiles to the server… |
| `localTopo.progress.plan_grid` | Generando la grilla de planta… | Building the plan grid… |
| `localTopo.ready` | Topografía lista: {{faces}} caras | Topography ready: {{faces}} faces |
| `localTopo.reload.title` | Esta sesión usa una topografía que no está en este navegador | This session uses a topography that is not in this browser |
| `localTopo.reload.body` | Cargue de nuevo el archivo «{{name}}» (huella {{short}}). Se verificará que sea el mismo antes de continuar. | Load the file “{{name}}” again (fingerprint {{short}}). It will be verified to be the same before continuing. |
| `localTopo.reload.action` | Cargar archivo | Load file |
| `localTopo.reload.mismatch` | El archivo no coincide con la topografía de la sesión (huella {{got}} en lugar de {{expected}}). | The file does not match the session topography (fingerprint {{got}} instead of {{expected}}). |
| `localTopo.reload.replace` | Usar este archivo y descartar los resultados | Use this file and discard the results |
| `localTopo.error.unsupported_format` | Este formato no se procesa en el navegador. Use un STL binario o suba el archivo al servidor. | This format is not processed in the browser. Use a binary STL or upload the file to the server. |
| `localTopo.error.upload_action` | Subir al servidor | Upload to server |
| `localTopo.error.invalid_stl` | El archivo no es un STL binario válido. | The file is not a valid binary STL. |
| `localTopo.error.out_of_memory` | Memoria insuficiente en este equipo. Active la subida al servidor para procesar este archivo. | Not enough memory on this computer. Enable server upload to process this file. |
| `localTopo.error.engine_unavailable` | Este navegador no puede ejecutar el motor local. Active la subida al servidor. | This browser cannot run the local engine. Enable server upload. |
| `localTopo.error.generic` | No se pudo procesar la topografía en este equipo. | The topography could not be processed on this computer. |
| `localTopo.storage.unavailable` | Este navegador no permite guardar la topografía: deberá cargarla de nuevo al recargar la página. | This browser cannot store the topography: you will need to load it again after reloading the page. |
| `localTopo.storage.quota` | No hay espacio suficiente para guardar la topografía en este navegador. | There is not enough space to store the topography in this browser. |
| `localTopo.storage.clear` | Liberar espacio | Free up space |
| `localTopo.upload.title` | Subir la topografía al servidor (opcional) | Upload the topography to the server (optional) |
| `localTopo.upload.hint` | Úselo en equipos con poca memoria o para trabajar desde otro PC. Se enviará el archivo completo. | Use it on low-memory computers or to work from another PC. The whole file will be sent. |
| `localTopo.upload.confirm` | ¿Enviar la topografía completa al servidor? | Send the whole topography to the server? |
| `localTopo.upload.done` | Topografía subida al servidor | Topography uploaded to the server |
| `localTopo.sync.pending_one` | Falta el perfil de {{count}} sección. Se calculará en este equipo. | The profile for {{count}} section is missing. It will be computed on this computer. |
| `localTopo.sync.pending_other` | Faltan perfiles de {{count}} secciones. Se calcularán en este equipo. | Profiles for {{count}} sections are missing. They will be computed on this computer. |
| `localTopo.sync.failed_one` | No se pudo calcular {{count}} sección. | {{count}} section could not be computed. |
| `localTopo.sync.failed_other` | No se pudieron calcular {{count}} secciones. | {{count}} sections could not be computed. |
| `localTopo.sync.error.topo_fingerprint_mismatch` | La topografía de este equipo no coincide con la registrada en el servidor (la huella es distinta). | The topography on this computer does not match the one registered on the server (the fingerprint is different). |
| `localTopo.sync.error.cutter_version_mismatch` | El servidor y este navegador usan versiones distintas del cortador de perfiles. Recargue la aplicación. | The server and this browser use different versions of the profile cutter. Reload the application. |
| `localTopo.sync.error.topo_server_mesh_exists` | Ya hay una topografía guardada en el servidor para esta sesión. Reemplácela desde la zona de carga para usar la de este equipo. | There is already a topography stored on the server for this session. Replace it from the upload area to use the one on this computer. |
| `localTopo.sync.error.profile_body_too_large` | Un lote de perfiles supera el tamaño máximo que acepta el servidor. | A batch of profiles exceeds the maximum size the server accepts. |
| `localTopo.sync.error.profile_batch_invalid` | El servidor rechazó un lote de perfiles por no ser válido. | The server rejected a batch of profiles because it was not valid. |
| `localTopo.sync.error.topo_local_not_registered` | La sesión no tiene una topografía local registrada en el servidor. | The session has no local topography registered on the server. |
| `localTopo.sync.error.profile_rejected` | El servidor rechazó perfiles calculados en este equipo. | The server rejected profiles computed on this computer. |
| `localTopo.sync.error.plan_grid_spec_mismatch` | El servidor cambió la rejilla de la grilla de planta mientras se subía. Intente de nuevo. | The server changed the plan grid layout while it was being uploaded. Try again. |
| `localTopo.sync.error.plan_grid_invalid` | La rejilla de la grilla de planta que definió el servidor no es válida. | The plan grid layout defined by the server is not valid. |
| `localTopo.process.blocked` | Faltan perfiles de topografía. Cargue la topografía en este equipo para continuar. | Topography profiles are missing. Load the topography on this computer to continue. |
| `localTopo.heatmap.preparing` | Preparando las estaciones del mapa de calor… | Preparing the heat map stations… |
| `localTopo.heatmap.missing` | Faltan perfiles de topografía para el mapa de calor. Cargue la topografía en este equipo. | Topography profiles are missing for the heat map. Load the topography on this computer. |
| `localTopo.recent.available` | En este navegador | In this browser |
| `localTopo.recent.metadata_only` | Solo metadatos: cargue el archivo de nuevo | Metadata only: load the file again |
| `localTopo.viewer.simplified` | Vista simplificada de {{faces}} caras generada en este equipo | Simplified view of {{faces}} faces generated on this computer |

Total: 51 claves. Antes de este cambio la prueba de contrato (`localTopoKeys.test.ts`) tenía 50 y sus 8 `localTopo.sync.error.*`; la clave `localTopo.sync.error.topo_server_mesh_exists` se agregó después, para el texto del chat (ver [Diferencias](#diferencias-respecto-del-plan)).

## C13. Códigos de error

**Servidor.** Cuerpo 4xx: `{"detail": {"code": "...", ...}}`. Estado HTTP según `ERROR_STATUS` (`api/topo_local_contract.py`), salvo los cuatro últimos de la tabla (`process_running`, `process_superseded`, `topo_changed_during_process`, `register_body_too_large`): no están en `ERROR_STATUS`, los responden los routers con `HTTPException` y el mismo formato:

| Código | Estado | Origen | Traducción web |
|---|---|---|---|
| `topo_profiles_missing` | 409 | faltan perfiles (con `missing: [nombres]`; con `kind: "station"` en el mapa de calor) | `localTopo.process.blocked` (exportes, pipeline) y `localTopo.heatmap.missing` (mapa) |
| `topo_fingerprint_mismatch` | 409 | huella distinta de la registrada | `localTopo.sync.error.topo_fingerprint_mismatch` |
| `cutter_version_mismatch` | 409 | versión del cortador distinta | `localTopo.sync.error.cutter_version_mismatch` |
| `topo_server_mesh_exists` | 409 | ya hay malla topo en el servidor (sin `replace`) | `localTopo.sync.error.topo_server_mesh_exists` |
| `topo_local_not_registered` | 404 | la sesión no tiene registro local | `localTopo.sync.error.topo_local_not_registered` |
| `profile_batch_invalid` | 422 | lote TPF1 o TPG1 no válido | `localTopo.sync.error.profile_batch_invalid` |
| `profile_body_too_large` | 413 | cuerpo mayor que `max_profile_body_mb` | `localTopo.sync.error.profile_body_too_large` |
| `plan_grid_spec_mismatch` | 409 | la rejilla cambió mientras se subía | `localTopo.sync.error.plan_grid_spec_mismatch` |
| `process_running` | 409 | hay un análisis en curso en la sesión y se intenta cambiar o borrar la topografía (`PUT` con cambio real o `DELETE /topo/local`), subir o borrar una malla de diseño o topo (`/meshes`) o iniciar un análisis (`POST /process`, cuerpo `{code, message}`) | `wizard.hint_step4_running` («Análisis en curso…») |
| `process_superseded` | 409 | `POST /process` terminó después de que otra corrida tomó la sesión; sus resultados se descartan. Solo en `POST /process` | `wizard.hint_step4_running` (provisional, ver Diferencias) |
| `topo_changed_during_process` | 409 | la topografía cambió mientras corría el análisis; sus resultados se descartan. Solo en `POST /process` | `localTopo.error.topo_changed_during_process` |
| `register_body_too_large` | 413 | `PUT /topo/local` con un cuerpo mayor que 16 KiB (`max_bytes` en el detalle) | `localTopo.error.generic` (genérica a propósito; no es `profile_body_too_large`) |

En los lotes, `unknown_section_key` no es un error: es el `reason` de una entrada de `rejected` mientras el resto del lote se guarda.

El agente IA devuelve `{ok: false, error: "topo_profiles_missing", missing: [...]}` para ese código y conserva `pipeline_rejected` para cualquier otro rechazo.

**Errores de texto (sin `code`).** El mapa de calor responde con `detail` de texto, no con el formato C13. Son 422 `sector_required: …`, `insufficient_sections: …` y `no_compatible_section_pairs: …`, y 422 también si `longitudinal_step` está fuera de 0,5–20. El exceso de cortes es 413 (`heatmap_max_cuts`). La web no los traduce por código.

**Códigos solo de cliente** (`web/src/localTopo/*.ts`, `web/src/engine/contract.ts`): `unsupported_format`, `invalid_stl`, `non_finite_coordinates`, `too_large`, `out_of_memory`, `aborted`, `engine_unavailable`, `internal`, `storage_quota`, `storage_unavailable`, `sync_failed`, `plan_grid_invalid`, `profile_rejected`, `registration_failed`.

---

## Diferencias respecto del plan

| Tema | Plan (v3.2.1) | Código final | Nota |
|---|---|---|---|
| C13, `topo_local_not_registered` | no fija el estado HTTP | 404 | `ERROR_STATUS` |
| C8, `plan_grid.spec` | sin `grid_key` | incluye `grid_key` | el navegador lo reenvía tal cual en la cabecera TPG1 |
| C6, `PUT /topo/local/profiles` y `plan-grid` | solo 409/413/422 | también 404 `topo_local_not_registered` y 409 `topo_fingerprint_mismatch` (en `plan-grid`, si `topo_sha256` no es el registrado) | añadido por consistencia |
| C6, `/stations` y mapa de calor | errores con código C13 | errores de texto (ver C13) | `sector_required`, `insufficient_sections`, `no_compatible_section_pairs`, `heatmap_max_cuts` |
| C11, `expected` | `{sha256, filename, nVertices, nFaces, sizeBytes, bounds}` | igual | — |
| C11, `candidate` | no existe | `candidate?: {sha256, filename, file}` | archivo elegido que no coincide, para «usar este archivo» (R20/W8C-01) |
| C11, `LoadFileResult` | no existe | tipo de retorno de `loadFile` | decisión de R25 (W10C-01) |
| C13, `process_superseded` | no existe | 409 en `POST /process` | Sin clave propia: la web muestra `wizard.hint_step4_running` («Análisis en curso…»), que no dice «reemplazado». Un texto exacto exige una clave nueva en `es.json` y `en.json`. |
| C10, catálogo sin IndexedDB | «modo memoria» para la topografía | todo el catálogo en memoria, también con OPFS | los metadatos no tienen dónde ir |
| C12, claves | tabla de C12 sin `localTopo.sync.error.*` | 50 claves antes del cambio (8 `sync.error.*`); 51 después (9) | `topo_server_mesh_exists` se agregó al final, para el texto del chat |
| C7, decimado | `decimate` en el Worker sobre `topo-core` | TypeScript con `meshoptimizer` (`web/src/engine/decimate.ts`); `topo-core` no tiene `decimate` | decisión W4-04 y F4.S1 |
| C7, huella con `subtle` | «umbral a decidir en F6.6» | sin umbral: siempre `subtle` en contexto seguro | el umbral sigue pendiente de F6.6 |
| C7, mensajes de error | códigos con mensajes en la web | mensajes fijos en español en `controller.ts` y `sync.ts`, usados solo como respaldo; la interfaz muestra la clave `localTopo.*` según el código | R23, W9C-01 |
| Módulos del servidor | no nombrados | `api/topo_local_service.py` y `api/topo_local_keys.py` | W3-04 |
| Contrato de la grilla (C8) | `grid_key` en la sección de C8 | igual; se verifica además que la cabecera reproduzca la clave | — |
