//! Bindings `wasm-bindgen` de `topo-core` (F1.7, C1/C4/C7).
//!
//! API (sin `set_mode`: el modo de coma flotante es `FpMode::DEFAULT` = 26, congelado por C1):
//!
//! * [`StlSession`]: `new(total_size)`, `push(&[u8])`, `finish() -> handle` (STL binario en streaming).
//! * [`Sha256Stream`]: `new`, `update(&[u8])`, `finalize_hex()` (camino sin `crypto.subtle`).
//! * [`cut_sections`]`(handle, json) -> CutBatch { meta, data }` (corte de la etapa A).
//! * [`mesh_stats`], [`dispose`], [`info`].
//!
//! Errores: toda excepción es un `Error` de JS cuyo mensaje empieza por el código de
//! `EngineErrorCode` (C7) seguido de `": "` y el detalle, p. ej. `invalid_stl: …`.
//! El detalle está en español; el código no se traduce.
//!
//! Las funciones de la capa `wasm_bindgen` son delgadas; la lógica vive en funciones puras
//! (`EngineError`, `parse_sections`, `cut_batch`) que se prueban en el host.

mod mini_json;

use std::cell::RefCell;
use std::collections::HashMap;

use mini_json::Value;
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

    #[wasm_bindgen(getter)]
    pub fn data(&self) -> Vec<f64> {
        self.data.clone()
    }
}

/// Corta `json_sections` (lista JSON de `SectionWire`) con la malla `handle` (etapa A, modo 26).
#[wasm_bindgen]
pub fn cut_sections(handle: u32, json_sections: &str) -> Result<CutBatch, JsError> {
    with_mesh(handle, |l| cut_batch(&l.mesh, json_sections))
        .map(|b| CutBatch { meta: b.meta, data: b.data })
        .map_err(EngineError::into_js)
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
}
