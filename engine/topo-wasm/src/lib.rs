//! Bindings `wasm-bindgen` de `topo-core` (F1.7, C1/C4/C7).
//!
//! API (sin `set_mode`: el modo de coma flotante es `FpMode::DEFAULT` = 26, congelado por C1):
//!
//! * [`StlSession`]: `new(total_size)`, `push(&[u8])`, `finish() -> handle` (STL binario en streaming).
//! * [`Sha256Stream`]: `new`, `update(&[u8])`, `finalize_hex()` (camino sin `crypto.subtle`).
//! * [`cut_sections`]`(handle, json) -> CutBatch { meta, data }` (corte de la etapa A).
//! * [`contours`]`(handle, interval) -> ContourBatch { meta, data }` (curvas de nivel, F4.2).
//! * [`plan_grid`]`(handle, x0, y0, cell_m, nx, ny) -> Float32Array` (grilla de planta, F4.3).
//! * [`mesh_positions`] y [`mesh_indices`]: buffers de la malla completa (para el decimado en TS).
//! * [`mesh_stats`], [`dispose`], [`info`].
//! * [`take_alloc_failure`]: `true` si el asignador global devolvió nulo desde la última lectura.
//!   Un fallo de asignación sin manejar (`handle_alloc_error`) aborta el módulo con `unreachable`,
//!   igual que un `panic`; el Worker consulta esta bandera tras un `WebAssembly.RuntimeError` para
//!   distinguir «sin memoria» (`out_of_memory`) de un defecto del motor (`internal`).
//!
//! Errores: toda excepción es un `Error` de JS cuyo mensaje empieza por el código de
//! `EngineErrorCode` (C7) seguido de `": "` y el detalle, p. ej. `invalid_stl: …`.
//! El detalle está en español; el código no se traduce.
//!
//! Las funciones de la capa `wasm_bindgen` son delgadas; la lógica vive en funciones puras
//! (`EngineError`, `parse_sections`, `cut_batch`) que se prueban en el host.

mod mini_json;

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;

use mini_json::Value;
use topo_core::contours::{contours as core_contours, ContourError, ContourSet};
use topo_core::grid::{plan_grid as core_plan_grid, GridError, GridSpec, MAX_GRID_NODES};
use topo_core::hash::Sha256Stream as CoreSha256;
use topo_core::plane::FpMode;
use topo_core::section::{cut_nodes, CutStatus, SectionError};
use topo_core::stl::{Mesh, StlBuilder, StlError};
use wasm_bindgen::prelude::*;

/// `CUTTER_VERSION` de C1 (espejo de `web/src/engine/contract.ts`, que lo compara en su prueba).
const CUTTER_VERSION: &str = "section-nodes.v1/mesh_plane-trimesh4.12.2/weld1e-3/round3";
/// `MAX_PROFILE_ITEMS` de C1 (`api/topo_local_contract.py`, `contract.ts`): ítems por lote.
const MAX_PROFILE_ITEMS: usize = 2000;
/// Tope del texto JSON del lote. Una sección ocupa ≈ 250 B (clave de 32 hex, nombre, origen,
/// `dx`, `dy`, ventana); 2 KiB por ítem deja holgura para nombres largos y, con
/// `MAX_PROFILE_ITEMS` ítems, da 4 MiB. El flujo previsto (C7) corta en sub-lotes de 8 secciones
/// (≈ 2 KB), así que el tope solo frena entradas hostiles antes de parsearlas.
const MAX_SECTIONS_JSON_BYTES: usize = 4 << 20;
/// Mayor entero exacto en `f64`; `total_size` llega como `number`.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

// ---------------------------------------------------------------------------
// Asignador global con registro de fallos
// ---------------------------------------------------------------------------

thread_local! {
    /// `Cell<bool>` con valor constante: sin inicialización perezosa ni destructor, así que es
    /// seguro tocarlo desde dentro del asignador (no reserva memoria). En wasm es un estático.
    static ALLOC_FAILED: Cell<bool> = const { Cell::new(false) };
}

/// Envoltorio de `System` (dlmalloc en wasm32) que anota cada reserva que devuelve nulo. No cambia
/// el comportamiento: solo deja constancia antes de que `handle_alloc_error` aborte el módulo.
struct TrackingAlloc;

#[inline]
fn note_failure<T>(ptr: *mut T) -> *mut T {
    if ptr.is_null() {
        // `try_with` no entra en pánico si el almacenamiento ya no existe (fin del hilo en host).
        let _ = ALLOC_FAILED.try_with(|flag| flag.set(true));
    }
    ptr
}

// SAFETY: delega en `System` sin alterar sus contratos; solo escribe un `Cell<bool>` sin reservar.
unsafe impl GlobalAlloc for TrackingAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        note_failure(System.alloc(layout))
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        System.dealloc(ptr, layout)
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        note_failure(System.alloc_zeroed(layout))
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        note_failure(System.realloc(ptr, layout, new_size))
    }
}

#[global_allocator]
static GLOBAL: TrackingAlloc = TrackingAlloc;

/// Lee y borra la bandera de fallo de asignación (la reserva que devolvió nulo). Seguro de llamar
/// tras un `unreachable`: no reserva memoria. Un fallo que el motor maneja (`try_reserve`) también
/// la levanta; por eso el Worker la consume tras cada error y solo la usa si el error fue un abort.
#[wasm_bindgen]
pub fn take_alloc_failure() -> bool {
    ALLOC_FAILED.try_with(|flag| flag.replace(false)).unwrap_or(false)
}

// ---------------------------------------------------------------------------
// Errores
// ---------------------------------------------------------------------------

/// Error con código de `EngineErrorCode` (C7).
#[derive(Debug, Clone, PartialEq, Eq)]
struct EngineError {
    code: &'static str,
    message: String,
}

impl EngineError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }

    fn internal(message: impl Into<String>) -> Self {
        Self::new("internal", message)
    }

    fn text(&self) -> String {
        format!("{}: {}", self.code, self.message)
    }

    fn into_js(self) -> JsError {
        JsError::new(&self.text())
    }
}

/// Copia falible de `src`: con `panic = "abort"` un `clone()` que no puede reservar mata el módulo
/// (`unreachable`); aquí el fallo de reserva es `out_of_memory` (C7).
fn try_copy<T: Copy>(src: &[T]) -> Result<Vec<T>, EngineError> {
    let mut out = try_with_capacity::<T>(src.len())?;
    out.extend_from_slice(src);
    Ok(out)
}

/// `Vec` vacío con capacidad exacta `len`, o `out_of_memory` si no se puede reservar.
fn try_with_capacity<T>(len: usize) -> Result<Vec<T>, EngineError> {
    let mut out: Vec<T> = Vec::new();
    out.try_reserve_exact(len).map_err(|_| {
        EngineError::new("out_of_memory", format!("no hay memoria para reservar {len} elementos"))
    })?;
    Ok(out)
}

impl From<StlError> for EngineError {
    fn from(e: StlError) -> Self {
        let code = match e {
            StlError::NotBinary => "unsupported_format",
            StlError::Empty | StlError::TooMuchData { .. } | StlError::Truncated { .. } => "invalid_stl",
            StlError::NonFinite { .. } | StlError::OutOfRange { .. } => "non_finite_coordinates",
            StlError::TooManyVertices => "too_large",
            StlError::OutOfMemory => "out_of_memory",
        };
        Self::new(code, e.to_string())
    }
}

impl From<ContourError> for EngineError {
    fn from(e: ContourError) -> Self {
        let code = match e {
            ContourError::TooManyLevels { .. } => "too_large",
            _ => "internal",
        };
        Self::new(code, e.to_string())
    }
}

impl From<GridError> for EngineError {
    fn from(e: GridError) -> Self {
        let code = match e {
            GridError::OutOfMemory => "out_of_memory",
            GridError::InvalidSpec | GridError::InvalidMesh => "internal",
        };
        Self::new(code, e.to_string())
    }
}

// ---------------------------------------------------------------------------
// Registro de mallas (un handle por malla cargada)
// ---------------------------------------------------------------------------

struct Loaded {
    mesh: Mesh,
    /// `[n_vertices, n_faces, size_bytes, xmin, xmax, ymin, ymax, zmin, zmax]`.
    stats: [f64; 9],
}

#[derive(Default)]
struct Registry {
    next: u32,
    meshes: HashMap<u32, Loaded>,
}

thread_local! {
    static REGISTRY: RefCell<Registry> = RefCell::new(Registry::default());
}

fn stats_of(mesh: &Mesh) -> [f64; 9] {
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    for v in mesh.vertices.chunks_exact(3) {
        for k in 0..3 {
            min[k] = min[k].min(v[k]);
            max[k] = max[k].max(v[k]);
        }
    }
    [
        mesh.n_vertices() as f64,
        mesh.n_faces() as f64,
        mesh.size_bytes as f64,
        min[0],
        max[0],
        min[1],
        max[1],
        min[2],
        max[2],
    ]
}

fn register(mesh: Mesh) -> u32 {
    let stats = stats_of(&mesh);
    REGISTRY.with(|r| {
        let mut r = r.borrow_mut();
        r.next += 1;
        let handle = r.next;
        r.meshes.insert(handle, Loaded { mesh, stats });
        handle
    })
}

fn with_mesh<T>(handle: u32, f: impl FnOnce(&Loaded) -> Result<T, EngineError>) -> Result<T, EngineError> {
    REGISTRY.with(|r| match r.borrow().meshes.get(&handle) {
        Some(loaded) => f(loaded),
        None => Err(EngineError::internal(format!("handle {handle} desconocido o ya liberado"))),
    })
}

// ---------------------------------------------------------------------------
// Corte de secciones (lógica pura)
// ---------------------------------------------------------------------------

/// Resultado de un lote: ítems con la forma de los de la cabecera TPF1 y los nodos aplanados.
struct Batch {
    meta: String,
    data: Vec<f64>,
}

fn number(v: &Value, field: &str, key: &str) -> Result<f64, EngineError> {
    match v {
        Value::Number(n) if n.is_finite() => Ok(*n),
        // `JSON.stringify(NaN | ±Infinity)` es `null`; `1e999` se analiza como infinito.
        Value::Null | Value::Number(_) => Err(EngineError::new(
            "non_finite_coordinates",
            format!("sección {key}: «{field}» no es un número finito"),
        )),
        _ => Err(EngineError::internal(format!("sección {key}: «{field}» no es un número"))),
    }
}

struct SectionIn {
    key: String,
    origin: [f64; 2],
    dx: f64,
    dy: f64,
    lower: f64,
    upper: f64,
}

fn parse_sections(json_sections: &str) -> Result<Vec<SectionIn>, EngineError> {
    if json_sections.len() > MAX_SECTIONS_JSON_BYTES {
        return Err(EngineError::new(
            "too_large",
            format!("el lote de secciones pesa {} B (máximo {MAX_SECTIONS_JSON_BYTES} B)", json_sections.len()),
        ));
    }
    let doc = mini_json::parse(json_sections)
        .map_err(|e| EngineError::internal(format!("lote de secciones inválido: {e}")))?;
    let items = doc
        .as_array()
        .ok_or_else(|| EngineError::internal("el lote de secciones debe ser una lista JSON"))?;
    if items.len() > MAX_PROFILE_ITEMS {
        return Err(EngineError::new(
            "too_large",
            format!("el lote trae {} secciones (máximo {MAX_PROFILE_ITEMS})", items.len()),
        ));
    }
    items
        .iter()
        .enumerate()
        .map(|(i, item)| {
            let key = item
                .get("section_key")
                .and_then(Value::as_str)
                .ok_or_else(|| EngineError::internal(format!("sección #{i}: falta «section_key»")))?
                .to_string();
            let field = |name: &str| -> Result<f64, EngineError> {
                let v = item
                    .get(name)
                    .ok_or_else(|| EngineError::internal(format!("sección {key}: falta «{name}»")))?;
                number(v, name, &key)
            };
            let origin = item
                .get("origin")
                .and_then(Value::as_array)
                .filter(|o| o.len() == 2)
                .ok_or_else(|| EngineError::internal(format!("sección {key}: «origin» debe ser [x, y]")))?;
            Ok(SectionIn {
                origin: [number(&origin[0], "origin.x", &key)?, number(&origin[1], "origin.y", &key)?],
                dx: field("dx")?,
                dy: field("dy")?,
                lower: field("lower")?,
                upper: field("upper")?,
                key,
            })
        })
        .collect()
}

/// Corta cada sección con el modo de coma flotante fijo (26). `data` guarda, por ítem `ok`,
/// `n` distancias seguidas de `n` cotas; `offset` cuenta elementos `f64` desde el inicio
/// (los ítems `failed` llevan `n = 0` y `offset = 0`, como TPF1).
fn cut_batch(mesh: &Mesh, json_sections: &str) -> Result<Batch, EngineError> {
    let sections = parse_sections(json_sections)?;
    let mut data: Vec<f64> = Vec::new();
    let mut meta = String::from("[");
    for s in &sections {
        let out = cut_nodes(mesh, s.origin, s.dx, s.dy, s.lower, s.upper, FpMode::DEFAULT).map_err(|e| match e {
            SectionError::NonFinite(_) => {
                EngineError::new("non_finite_coordinates", format!("sección {}: {e}", s.key))
            }
            SectionError::InvalidMesh => EngineError::internal(format!("sección {}: {e}", s.key)),
        })?;
        let ok = out.status == CutStatus::Ok;
        let (n, offset) = if ok {
            let offset = data.len();
            data.extend_from_slice(&out.distances);
            data.extend_from_slice(&out.elevations);
            (out.distances.len(), offset)
        } else {
            (0, 0)
        };
        if !meta.ends_with('[') {
            meta.push(',');
        }
        meta.push_str("{\"section_key\":");
        mini_json::push_string(&mut meta, &s.key);
        meta.push_str(if ok { ",\"status\":\"ok\"" } else { ",\"status\":\"failed\"" });
        meta.push_str(",\"warnings\":[");
        for (i, w) in out.warnings.iter().enumerate() {
            if i > 0 {
                meta.push(',');
            }
            mini_json::push_string(&mut meta, w);
        }
        meta.push_str(&format!("],\"n\":{n},\"offset\":{offset}}}"));
    }
    meta.push(']');
    Ok(Batch { meta, data })
}

// ---------------------------------------------------------------------------
// Curvas de nivel y grilla de planta (lógica pura)
// ---------------------------------------------------------------------------

/// Curvas aplanadas: `meta` (JSON) describe cada nivel y `data` lleva los puntos `x, y` de todas
/// las polilíneas, en orden, sin separadores.
struct ContourData {
    meta: String,
    data: Vec<f64>,
}

fn push_number(out: &mut String, v: f64) {
    // Los valores salen de la malla validada (finitos); `{}` da la forma más corta que reconstruye el `f64`.
    out.push_str(&format!("{v}"));
}

fn flatten_contours(set: &ContourSet) -> ContourData {
    let n_points: usize = set.lines.iter().flat_map(|l| &l.segments).map(Vec::len).sum();
    let mut data: Vec<f64> = Vec::with_capacity(n_points * 2);
    let b = &set.bounds;
    let mut meta = String::from("{\"bounds\":{");
    for (i, (name, v)) in
        [("xmin", b.xmin), ("xmax", b.xmax), ("ymin", b.ymin), ("ymax", b.ymax), ("zmin", b.zmin), ("zmax", b.zmax)]
            .into_iter()
            .enumerate()
    {
        if i > 0 {
            meta.push(',');
        }
        meta.push_str(&format!("\"{name}\":"));
        push_number(&mut meta, v);
    }
    meta.push_str("},\"elevation_min\":");
    push_number(&mut meta, set.elevation_min);
    meta.push_str(",\"elevation_max\":");
    push_number(&mut meta, set.elevation_max);
    meta.push_str(",\"interval\":");
    push_number(&mut meta, set.interval);
    meta.push_str(",\"levels\":[");
    for (i, level) in set.lines.iter().enumerate() {
        if i > 0 {
            meta.push(',');
        }
        meta.push_str("{\"elevation\":");
        push_number(&mut meta, level.elevation);
        meta.push_str(",\"lengths\":[");
        for (j, line) in level.segments.iter().enumerate() {
            if j > 0 {
                meta.push(',');
            }
            meta.push_str(&line.len().to_string());
            for p in line {
                data.push(p[0]);
                data.push(p[1]);
            }
        }
        meta.push_str("]}");
    }
    meta.push_str("]}");
    ContourData { meta, data }
}

/// Curvas de nivel con las opciones por defecto (núcleo 2, sin curvas abiertas) y modo 26.
fn contour_batch(mesh: &Mesh, interval: f64) -> Result<ContourData, EngineError> {
    let set = core_contours(mesh, interval, FpMode::DEFAULT)?;
    Ok(flatten_contours(&set))
}

fn grid_integer(v: f64, name: &str) -> Result<usize, EngineError> {
    if !(v.is_finite() && v >= 1.0 && v.fract() == 0.0) {
        return Err(EngineError::internal(format!("«{name}» debe ser un entero ≥ 1")));
    }
    if v > MAX_GRID_NODES as f64 {
        return Err(EngineError::new("too_large", format!("«{name}» = {v} excede el máximo de {MAX_GRID_NODES} nodos")));
    }
    Ok(v as usize)
}

/// Rejilla de `plan_grid`. `PlanGridSpec` (C7) no lleva `bounds`: se derivan con un margen de una
/// celda, de modo que ningún triángulo que cubra un nodo borde se recorta por la caja.
fn grid_spec(x0: f64, y0: f64, cell_m: f64, nx: f64, ny: f64) -> Result<GridSpec, EngineError> {
    if !(x0.is_finite() && y0.is_finite() && cell_m.is_finite() && cell_m > 0.0) {
        return Err(EngineError::internal("origen y celda de la grilla deben ser números finitos (celda > 0)"));
    }
    let (nx, ny) = (grid_integer(nx, "nx")?, grid_integer(ny, "ny")?);
    let nodes = nx
        .checked_mul(ny)
        .filter(|n| *n <= MAX_GRID_NODES)
        .ok_or_else(|| EngineError::new("too_large", format!("la grilla de {nx}×{ny} nodos excede el máximo de {MAX_GRID_NODES}")))?;
    let bounds = [x0 - cell_m, y0 - cell_m, x0 + nx as f64 * cell_m, y0 + ny as f64 * cell_m];
    if !bounds.iter().all(|v| v.is_finite()) {
        return Err(EngineError::internal("la extensión de la grilla no es finita"));
    }
    Ok(GridSpec { x0, y0, cell_m, nx, ny, bounds, max_nodes: nodes })
}

fn grid_batch(mesh: &Mesh, x0: f64, y0: f64, cell_m: f64, nx: f64, ny: f64) -> Result<Vec<f32>, EngineError> {
    let spec = grid_spec(x0, y0, cell_m, nx, ny)?;
    Ok(core_plan_grid(mesh, &spec)?)
}

// ---------------------------------------------------------------------------
// Capa wasm-bindgen
// ---------------------------------------------------------------------------

/// Parseo de un STL binario por trozos. `finish()` registra la malla y devuelve su handle.
#[wasm_bindgen]
pub struct StlSession {
    builder: Option<StlBuilder>,
}

#[wasm_bindgen]
impl StlSession {
    /// `total_size`: tamaño en bytes del archivo completo (`File.size`).
    #[wasm_bindgen(constructor)]
    pub fn new(total_size: f64) -> Result<StlSession, JsError> {
        if !total_size.is_finite() || total_size < 0.0 || total_size.fract() != 0.0 {
            return Err(EngineError::new("invalid_stl", "el tamaño del archivo no es un entero válido").into_js());
        }
        if total_size > MAX_SAFE_INTEGER {
            return Err(EngineError::new("too_large", "el archivo es demasiado grande").into_js());
        }
        Ok(StlSession { builder: Some(StlBuilder::new(total_size as u64)) })
    }

    /// Incorpora el siguiente trozo (cualquier tamaño). Tras un error, la sesión queda inservible.
    pub fn push(&mut self, data: &[u8]) -> Result<(), JsError> {
        let builder = self
            .builder
            .as_mut()
            .ok_or_else(|| EngineError::internal("la sesión ya terminó").into_js())?;
        builder.push(data).map_err(|e| EngineError::from(e).into_js())
    }

    /// Cierra el parseo y devuelve el handle de la malla (consulte [`mesh_stats`]).
    pub fn finish(&mut self) -> Result<u32, JsError> {
        let builder = self
            .builder
            .take()
            .ok_or_else(|| EngineError::internal("la sesión ya terminó").into_js())?;
        let mesh = builder.finish().map_err(|e| EngineError::from(e).into_js())?;
        Ok(register(mesh))
    }
}

/// SHA-256 incremental (crate `sha2`); la huella es la de `sha256sum`.
#[wasm_bindgen]
pub struct Sha256Stream {
    inner: CoreSha256,
}

#[wasm_bindgen]
impl Sha256Stream {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Sha256Stream {
        Sha256Stream { inner: CoreSha256::new() }
    }

    pub fn update(&mut self, data: &[u8]) {
        self.inner.update(data);
    }

    /// 64 caracteres hexadecimales en minúscula. Consume el objeto.
    pub fn finalize_hex(self) -> String {
        self.inner.finalize_hex()
    }
}

impl Default for Sha256Stream {
    fn default() -> Self {
        Self::new()
    }
}

/// Resultado de [`cut_sections`]: `meta` (JSON, lista de ítems `{section_key, status, warnings,
/// n, offset}`) y `data` (`Float64Array` plano: por ítem `ok`, `n` distancias y luego `n` cotas).
#[wasm_bindgen]
pub struct CutBatch {
    meta: String,
    data: Vec<f64>,
}

#[wasm_bindgen]
impl CutBatch {
    #[wasm_bindgen(getter)]
    pub fn meta(&self) -> String {
        self.meta.clone()
    }

    /// Copia de `data` (el lote conserva la suya). Preferir [`take_data`](Self::take_data).
    #[wasm_bindgen(getter)]
    pub fn data(&self) -> Result<Vec<f64>, JsError> {
        try_copy(&self.data).map_err(EngineError::into_js)
    }

    /// Entrega `data` sin duplicarla en memoria lineal (`std::mem::take`): el lote queda con
    /// `data` vacío, de modo que una segunda llamada devuelve `Float64Array(0)`.
    pub fn take_data(&mut self) -> Vec<f64> {
        std::mem::take(&mut self.data)
    }
}

/// Corta `json_sections` (lista JSON de `SectionWire`) con la malla `handle` (etapa A, modo 26).
#[wasm_bindgen]
pub fn cut_sections(handle: u32, json_sections: &str) -> Result<CutBatch, JsError> {
    with_mesh(handle, |l| cut_batch(&l.mesh, json_sections))
        .map(|b| CutBatch { meta: b.meta, data: b.data })
        .map_err(EngineError::into_js)
}

/// Resultado de [`contours`]: `meta` (JSON `{bounds, elevation_min, elevation_max, interval,
/// levels: [{elevation, lengths: [n_puntos por polilínea]}]}`) y `data` (`Float64Array` con los
/// puntos `x, y` de todas las polilíneas, en el orden de `levels`/`lengths`).
#[wasm_bindgen]
pub struct ContourBatch {
    meta: String,
    data: Vec<f64>,
}

#[wasm_bindgen]
impl ContourBatch {
    #[wasm_bindgen(getter)]
    pub fn meta(&self) -> String {
        self.meta.clone()
    }

    /// Copia de `data` (el lote conserva la suya). Preferir [`take_data`](Self::take_data).
    #[wasm_bindgen(getter)]
    pub fn data(&self) -> Result<Vec<f64>, JsError> {
        try_copy(&self.data).map_err(EngineError::into_js)
    }

    /// Entrega `data` sin duplicarla en memoria lineal (`std::mem::take`): el lote queda con
    /// `data` vacío, de modo que una segunda llamada devuelve `Float64Array(0)`.
    pub fn take_data(&mut self) -> Vec<f64> {
        std::mem::take(&mut self.data)
    }
}

/// Curvas de nivel cada `interval` m de la malla `handle` (modo 26; núcleo 2, sin curvas abiertas).
#[wasm_bindgen]
pub fn contours(handle: u32, interval: f64) -> Result<ContourBatch, JsError> {
    with_mesh(handle, |l| contour_batch(&l.mesh, interval))
        .map(|c| ContourBatch { meta: c.meta, data: c.data })
        .map_err(EngineError::into_js)
}

/// Grilla de planta `ny × nx` (fila = `y` creciente, `NaN` sin cobertura; toda `NaN` se devuelve
/// tal cual). `bounds` se deriva de la rejilla con margen de una celda.
#[wasm_bindgen]
pub fn plan_grid(handle: u32, x0: f64, y0: f64, cell_m: f64, nx: f64, ny: f64) -> Result<Vec<f32>, JsError> {
    with_mesh(handle, |l| grid_batch(&l.mesh, x0, y0, cell_m, nx, ny)).map_err(EngineError::into_js)
}

/// Vértices de la malla completa: `x, y, z` intercalados (copia fuera de la memoria wasm).
#[wasm_bindgen]
pub fn mesh_positions(handle: u32) -> Result<Vec<f64>, JsError> {
    with_mesh(handle, |l| try_copy(&l.mesh.vertices)).map_err(EngineError::into_js)
}

/// Índices de las caras de la malla completa: 3 por cara (copia fuera de la memoria wasm).
#[wasm_bindgen]
pub fn mesh_indices(handle: u32) -> Result<Vec<u32>, JsError> {
    with_mesh(handle, |l| try_copy(&l.mesh.faces)).map_err(EngineError::into_js)
}

/// `[n_vertices, n_faces, size_bytes, xmin, xmax, ymin, ymax, zmin, zmax]` de la malla.
#[wasm_bindgen]
pub fn mesh_stats(handle: u32) -> Result<Vec<f64>, JsError> {
    with_mesh(handle, |l| Ok(l.stats.to_vec())).map_err(EngineError::into_js)
}

/// Libera la malla. Idempotente. (La memoria lineal de wasm no se devuelve: C7 termina el Worker.)
#[wasm_bindgen]
pub fn dispose(handle: u32) {
    REGISTRY.with(|r| {
        r.borrow_mut().meshes.remove(&handle);
    });
}

/// JSON `{kind, version, cutterVersion, fpMode}`: la misma forma que `ENGINE_INFO` (C7).
#[wasm_bindgen]
pub fn info() -> String {
    info_json()
}

fn info_json() -> String {
    format!(
        "{{\"kind\":\"wasm\",\"version\":\"{}\",\"cutterVersion\":\"{}\",\"fpMode\":{}}}",
        env!("CARGO_PKG_VERSION"),
        CUTTER_VERSION,
        FpMode::DEFAULT.0
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Una cuña: dos triángulos que forman un plano inclinado de x = 0..10, y = 0..10.
    fn slope() -> Mesh {
        Mesh {
            vertices: vec![0.0, 0.0, 0.0, 10.0, 0.0, 10.0, 10.0, 10.0, 10.0, 0.0, 10.0, 0.0],
            faces: vec![0, 1, 2, 0, 2, 3],
            size_bytes: 0,
        }
    }

    fn wire(key: &str, dx: &str) -> String {
        format!(
            r#"{{"section_key":"{key}","name":"S","origin":[5.0,5.0],"dx":{dx},"dy":1.0,"lower":-4.0,"upper":4.0}}"#
        )
    }

    #[test]
    fn failed_allocation_sets_the_flag_once() {
        let _ = take_alloc_failure(); // la bandera es por hilo; parte de cero
        assert!(!take_alloc_failure());
        // 2^62 B (4 EiB) no existen en ningún host: el asignador devuelve nulo.
        let huge = Layout::from_size_align(1usize << 62, 1).unwrap();
        let ptr = unsafe { std::alloc::alloc(std::hint::black_box(huge)) };
        // `black_box` impide que LLVM elimine el par reserva/comprobación (asume que no es nulo).
        assert!(std::hint::black_box(ptr).is_null());
        assert!(take_alloc_failure(), "el asignador debía anotar la reserva fallida");
        assert!(!take_alloc_failure(), "la lectura borra la bandera");
        let mut w: Vec<u8> = Vec::new();
        w.try_reserve_exact(1024).unwrap();
        assert!(!take_alloc_failure(), "una reserva correcta no la levanta");
    }

    #[test]
    fn error_codes_follow_c7() {
        assert_eq!(EngineError::from(StlError::NotBinary).code, "unsupported_format");
        assert_eq!(EngineError::from(StlError::Empty).code, "invalid_stl");
        assert_eq!(EngineError::from(StlError::Truncated { expected: 2, received: 1 }).code, "invalid_stl");
        assert_eq!(EngineError::from(StlError::NonFinite { face: 0 }).code, "non_finite_coordinates");
        assert_eq!(EngineError::from(StlError::OutOfRange { face: 0 }).code, "non_finite_coordinates");
        assert_eq!(EngineError::from(StlError::TooManyVertices).code, "too_large");
        assert_eq!(EngineError::from(StlError::OutOfMemory).code, "out_of_memory");
        assert!(EngineError::from(StlError::Empty).text().starts_with("invalid_stl: "));
    }

    #[test]
    fn info_is_the_engine_constant() {
        let v = mini_json::parse(&info_json()).unwrap();
        assert_eq!(v.get("kind").and_then(Value::as_str), Some("wasm"));
        assert_eq!(v.get("fpMode"), Some(&Value::Number(26.0)));
        assert_eq!(v.get("cutterVersion").and_then(Value::as_str), Some(CUTTER_VERSION));
        assert_eq!(v.get("version").and_then(Value::as_str), Some(env!("CARGO_PKG_VERSION")));
    }

    #[test]
    fn batch_layout_has_ok_and_failed_items() {
        let mesh = slope();
        // Dirección (0, 1) cruza la cuña; la ventana ±4 queda dentro. La segunda queda fuera.
        let far = r#"{"section_key":"b","name":"S","origin":[500.0,500.0],"dx":0.0,"dy":1.0,"lower":-4.0,"upper":4.0}"#;
        let json = format!("[{},{far}]", wire("a", "0.0"));
        let b = cut_batch(&mesh, &json).unwrap();
        let meta = mini_json::parse(&b.meta).unwrap();
        let meta = meta.as_array().unwrap();
        assert_eq!(meta.len(), 2);
        assert_eq!(meta[0].get("status").and_then(Value::as_str), Some("ok"));
        let Some(Value::Number(n)) = meta[0].get("n") else { panic!("falta n") };
        let n = *n as usize;
        assert!(n >= 2);
        assert_eq!(meta[0].get("offset"), Some(&Value::Number(0.0)));
        assert_eq!(b.data.len(), 2 * n);
        assert_eq!(meta[1].get("status").and_then(Value::as_str), Some("failed"));
        assert_eq!(meta[1].get("n"), Some(&Value::Number(0.0)));
        assert_eq!(meta[1].get("offset"), Some(&Value::Number(0.0)));
        assert_eq!(meta[1].get("warnings").and_then(Value::as_array).map(Vec::len), Some(1));
    }

    #[test]
    fn bad_input_has_typed_errors() {
        let mesh = slope();
        assert_eq!(cut_batch(&mesh, "[]").unwrap().data.len(), 0);
        assert_eq!(cut_batch(&mesh, "{").err().unwrap().code, "internal");
        assert_eq!(cut_batch(&mesh, "{}").err().unwrap().code, "internal");
        assert_eq!(cut_batch(&mesh, &format!("[{}]", wire("a", "null"))).err().unwrap().code, "non_finite_coordinates");
        assert_eq!(cut_batch(&mesh, &format!("[{}]", wire("a", "\"x\""))).err().unwrap().code, "internal");
    }

    #[test]
    fn oversized_batches_are_too_large() {
        // Más de MAX_PROFILE_ITEMS ítems (el texto es pequeño: falla por conteo).
        let item = wire("a", "0.0");
        let at_limit = format!("[{}]", vec![item.as_str(); MAX_PROFILE_ITEMS].join(","));
        assert_eq!(parse_sections(&at_limit).unwrap().len(), MAX_PROFILE_ITEMS);
        assert!(at_limit.len() < MAX_SECTIONS_JSON_BYTES);
        let over = format!("[{}]", vec![item.as_str(); MAX_PROFILE_ITEMS + 1].join(","));
        assert_eq!(parse_sections(&over).err().unwrap().code, "too_large");
        // Texto mayor que el tope: se rechaza sin parsear (ni siquiera es JSON válido).
        let huge = " ".repeat(MAX_SECTIONS_JSON_BYTES + 1);
        assert_eq!(parse_sections(&huge).err().unwrap().code, "too_large");
        assert_eq!(cut_batch(&slope(), &huge).err().unwrap().code, "too_large");
        // Justo en el tope pasa a parsearse.
        let exact = format!("[{}]", " ".repeat(MAX_SECTIONS_JSON_BYTES - 2));
        assert_eq!(parse_sections(&exact).unwrap().len(), 0);
    }

    #[test]
    fn registry_hands_out_and_releases_handles() {
        let h = register(slope());
        let stats = with_mesh(h, |l| Ok(l.stats)).unwrap();
        assert_eq!(&stats[..2], &[4.0, 2.0]);
        assert_eq!(&stats[3..], &[0.0, 10.0, 0.0, 10.0, 0.0, 10.0]);
        dispose(h);
        assert_eq!(with_mesh(h, |_| Ok(())).err().unwrap().code, "internal");
        dispose(h); // idempotente
    }

    #[test]
    fn contour_errors_follow_c7() {
        assert_eq!(contour_batch(&slope(), 0.0).err().unwrap().code, "internal");
        assert_eq!(contour_batch(&slope(), f64::NAN).err().unwrap().code, "internal");
        assert_eq!(contour_batch(&slope(), 1e-9).err().unwrap().code, "too_large");
    }

    #[test]
    fn contours_layout_matches_core() {
        // Una cuña abierta no tiene curvas cerradas: meta válido y sin puntos.
        let c = contour_batch(&slope(), 2.0).unwrap();
        let meta = mini_json::parse(&c.meta).unwrap();
        assert_eq!(meta.get("interval"), Some(&Value::Number(2.0)));
        assert_eq!(meta.get("elevation_max"), Some(&Value::Number(10.0)));
        let levels = meta.get("levels").and_then(Value::as_array).unwrap();
        let total: usize = levels
            .iter()
            .map(|l| {
                l.get("lengths")
                    .and_then(Value::as_array)
                    .unwrap()
                    .iter()
                    .map(|n| match n {
                        Value::Number(n) => *n as usize,
                        _ => panic!("longitud no numérica"),
                    })
                    .sum::<usize>()
            })
            .sum();
        assert_eq!(c.data.len(), 2 * total);

        // Un cono cerrado (pirámide) sí produce anillos.
        let pyramid = Mesh {
            vertices: vec![0.0, 0.0, 0.0, 10.0, 0.0, 0.0, 10.0, 10.0, 0.0, 0.0, 10.0, 0.0, 5.0, 5.0, 10.0],
            faces: vec![0, 1, 4, 1, 2, 4, 2, 3, 4, 3, 0, 4],
            size_bytes: 0,
        };
        let c = contour_batch(&pyramid, 5.0).unwrap();
        let meta = mini_json::parse(&c.meta).unwrap();
        let levels = meta.get("levels").and_then(Value::as_array).unwrap();
        let level = levels
            .iter()
            .find(|l| l.get("elevation") == Some(&Value::Number(5.0)))
            .expect("falta el nivel 5");
        let lengths = level.get("lengths").and_then(Value::as_array).unwrap();
        assert_eq!(lengths, &[Value::Number(5.0)]);
        let total: usize = levels
            .iter()
            .map(|l| l.get("lengths").and_then(Value::as_array).unwrap().len())
            .sum();
        assert!(total >= 1);
        // El nivel 5 va después de los niveles anteriores: se localiza su tramo en `data`.
        let before: usize = levels
            .iter()
            .take_while(|l| l.get("elevation") != Some(&Value::Number(5.0)))
            .map(|l| {
                l.get("lengths")
                    .and_then(Value::as_array)
                    .unwrap()
                    .iter()
                    .map(|n| if let Value::Number(n) = n { *n as usize } else { 0 })
                    .sum::<usize>()
            })
            .sum();
        let ring = &c.data[2 * before..2 * (before + 5)];
        assert_eq!(&ring[..2], &ring[8..]); // anillo cerrado: repite el primer punto
        assert!(c.data.iter().all(|v| v.is_finite()));
    }

    #[test]
    fn grid_spec_derives_bounds_with_one_cell_margin() {
        let s = grid_spec(10.0, 20.0, 2.0, 4.0, 3.0).unwrap();
        assert_eq!((s.nx, s.ny, s.max_nodes), (4, 3, 12));
        assert_eq!(s.bounds, [8.0, 18.0, 18.0, 26.0]);
    }

    #[test]
    fn grid_rejects_invalid_specs_with_typed_errors() {
        let code = |r: Result<GridSpec, EngineError>| r.err().unwrap().code;
        assert_eq!(code(grid_spec(f64::NAN, 0.0, 1.0, 2.0, 2.0)), "internal");
        assert_eq!(code(grid_spec(0.0, 0.0, 0.0, 2.0, 2.0)), "internal");
        assert_eq!(code(grid_spec(0.0, 0.0, -1.0, 2.0, 2.0)), "internal");
        assert_eq!(code(grid_spec(0.0, 0.0, 1.0, 0.0, 2.0)), "internal");
        assert_eq!(code(grid_spec(0.0, 0.0, 1.0, 1.5, 2.0)), "internal");
        assert_eq!(code(grid_spec(0.0, 0.0, 1.0, f64::INFINITY, 2.0)), "internal");
        assert_eq!(code(grid_spec(0.0, 0.0, 1.0, 3000.0, 3000.0)), "too_large");
        assert_eq!(code(grid_spec(0.0, 0.0, 1.0, 1e12, 1.0)), "too_large");
        assert_eq!(code(grid_spec(f64::MAX, 0.0, f64::MAX, 2.0, 2.0)), "internal");
    }

    #[test]
    fn grid_covers_the_slope_and_returns_all_nan_when_off_mesh() {
        // Plano z = y sobre x, y ∈ [0, 10]; nodos en x = 0, 5, 10 e y = 0, 5, 10.
        let mesh = Mesh {
            vertices: vec![0.0, 0.0, 0.0, 10.0, 0.0, 0.0, 10.0, 10.0, 10.0, 0.0, 10.0, 10.0],
            faces: vec![0, 1, 2, 0, 2, 3],
            size_bytes: 0,
        };
        let g = grid_batch(&mesh, 0.0, 0.0, 5.0, 3.0, 3.0).unwrap();
        assert_eq!(g, vec![0.0, 0.0, 0.0, 5.0, 5.0, 5.0, 10.0, 10.0, 10.0]);
        // Nodos en el borde de la malla (margen de una celda): se cubren igual.
        let off = grid_batch(&mesh, 100.0, 100.0, 5.0, 2.0, 2.0).unwrap();
        assert_eq!(off.len(), 4);
        assert!(off.iter().all(|v| v.is_nan()));
    }

    #[test]
    fn mesh_buffers_are_the_full_mesh() {
        let h = register(slope());
        let (pos, idx) = with_mesh(h, |l| Ok((l.mesh.vertices.clone(), l.mesh.faces.clone()))).unwrap();
        assert_eq!(pos, slope().vertices);
        assert_eq!(idx, slope().faces);
        let (pos2, idx2) =
            with_mesh(h, |l| Ok((try_copy(&l.mesh.vertices)?, try_copy(&l.mesh.faces)?))).unwrap();
        assert_eq!(pos2, pos);
        assert_eq!(idx2, idx);
        dispose(h);
    }

    #[test]
    fn try_copy_copies_and_reports_out_of_memory() {
        assert_eq!(try_copy(&[1.0_f64, 2.0, 3.0]).unwrap(), vec![1.0, 2.0, 3.0]);
        assert!(try_copy::<u32>(&[]).unwrap().is_empty());
        // Una reserva imposible no aborta: se traduce a `out_of_memory`.
        let err = try_with_capacity::<f64>(usize::MAX / 4).unwrap_err();
        assert_eq!(err.code, "out_of_memory");
        assert!(err.text().starts_with("out_of_memory: "));
        assert_eq!(try_with_capacity::<u32>(8).unwrap().capacity(), 8);
    }

    #[test]
    fn batches_hand_over_the_same_data_without_copying() {
        let sections = r#"[{"section_key":"k","name":"S","origin":[0,5],"dx":1,"dy":0,"lower":-1,"upper":1}]"#;
        let cut = cut_batch(&slope(), sections).unwrap();
        let mut b = CutBatch { meta: cut.meta.clone(), data: cut.data.clone() };
        assert_eq!(b.data().unwrap(), cut.data);
        let ptr = b.data.as_ptr();
        let taken = b.take_data();
        assert_eq!(taken, cut.data);
        assert_eq!(taken.as_ptr(), ptr); // se movió el mismo búfer
        assert!(b.take_data().is_empty());
        assert!(b.data().unwrap().is_empty());

        let c = contour_batch(&slope(), 2.0).unwrap();
        let mut cb = ContourBatch { meta: c.meta.clone(), data: c.data.clone() };
        assert_eq!(cb.data().unwrap(), c.data);
        assert_eq!(cb.take_data(), c.data);
        assert!(cb.take_data().is_empty());
    }
}
