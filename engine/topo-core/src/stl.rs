//! Parser de STL binario en streaming con fusión de vértices idéntica a `core.load_mesh`.
//!
//! Los vértices se fusionan por la clave `round_ties_even(v·1e8)` (sobre el `f32`
//! convertido a `f64`); el vértice conservado es el de la primera aparición y su
//! índice sigue el orden de primera aparición. El hash del archivo no vive aquí.
//!
//! Validaciones que replican `mesh_handler._validate_stl_*`: tamaño `84 + 50·n`,
//! `n > 0`, normales y vértices finitos, `|v·1e8| < 9e18`. ASCII u otra cosa que
//! no sea un STL binario completo → [`StlError::NotBinary`].

use std::collections::HashMap;
use std::fmt;
use std::hash::{BuildHasherDefault, Hasher};

const HEADER_LEN: usize = 84;
const RECORD_LEN: usize = 50;
/// Escala de la clave de fusión (`digits = 8` en `trimesh.merge_vertices`).
const SCALE: f64 = 1e8;
const LIMIT: f64 = 9.0e18;
/// Tope por reserva previa: el espacio de direcciones de wasm32 (4 GiB). Una cabecera que
/// pida más se rechaza con [`StlError::OutOfMemory`] en vez de abortar el proceso.
const MAX_RESERVE_BYTES: u64 = 1 << 32;

/// Malla fusionada: coordenadas `x,y,z` aplanadas y tripletes de índices.
#[derive(Debug, Clone, PartialEq)]
pub struct Mesh {
    pub vertices: Vec<f64>,
    pub faces: Vec<u32>,
    /// Tamaño total del archivo en bytes (el declarado en `StlBuilder::new`).
    pub size_bytes: u64,
}

impl Mesh {
    pub fn n_vertices(&self) -> usize {
        self.vertices.len() / 3
    }

    pub fn n_faces(&self) -> usize {
        self.faces.len() / 3
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StlError {
    /// ASCII, archivo demasiado corto o con un tamaño distinto de `84 + 50·n`.
    NotBinary,
    /// La cabecera declara 0 triángulos.
    Empty,
    /// Una normal o una coordenada no es finita (`face` = índice de triángulo).
    NonFinite { face: u64 },
    /// `|v·1e8| ≥ 9e18` en algún vértice.
    OutOfRange { face: u64 },
    /// Más de `u32::MAX` vértices únicos.
    TooManyVertices,
    /// Llegaron más bytes que `total_size`.
    TooMuchData { total: u64 },
    /// `finish` con menos bytes que `total_size`.
    Truncated { expected: u64, received: u64 },
    /// La cabecera declara más triángulos de los que caben en memoria.
    OutOfMemory,
}

impl fmt::Display for StlError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            StlError::NotBinary => write!(f, "el archivo no es un STL binario válido"),
            StlError::Empty => write!(f, "el STL no contiene triángulos"),
            StlError::NonFinite { face } => write!(f, "valor no finito en el triángulo {face}"),
            StlError::OutOfRange { face } => write!(f, "coordenada fuera de rango en el triángulo {face}"),
            StlError::TooManyVertices => write!(f, "demasiados vértices únicos"),
            StlError::TooMuchData { total } => write!(f, "más bytes que el tamaño declarado ({total})"),
            StlError::Truncated { expected, received } => {
                write!(f, "archivo truncado: {received} de {expected} bytes")
            }
            StlError::OutOfMemory => write!(f, "memoria insuficiente para el número de triángulos declarado"),
        }
    }
}

impl std::error::Error for StlError {}

/// Clave de fusión; `None` si el valor no es finito o se sale de rango.
fn key(vertex: [f32; 3]) -> Option<(i64, i64, i64)> {
    let mut out = [0i64; 3];
    for (slot, value) in out.iter_mut().zip(vertex) {
        let scaled = (f64::from(value) * SCALE).round_ties_even();
        if !scaled.is_finite() || scaled.abs() >= LIMIT {
            return None;
        }
        *slot = scaled as i64;
    }
    Some((out[0], out[1], out[2]))
}

/// Hasher rápido con mezcla final (las claves son múltiplos de potencias de 2,
/// así que los bits bajos de un hash multiplicativo simple colisionarían).
#[derive(Default)]
struct KeyHasher(u64);

impl Hasher for KeyHasher {
    fn write(&mut self, bytes: &[u8]) {
        for b in bytes {
            self.write_u64(u64::from(*b));
        }
    }

    fn write_i64(&mut self, v: i64) {
        self.write_u64(v as u64);
    }

    fn write_u64(&mut self, v: u64) {
        self.0 = (self.0.rotate_left(5) ^ v).wrapping_mul(0x517c_c1b7_2722_0a95);
    }

    fn finish(&self) -> u64 {
        let mut h = self.0;
        h ^= h >> 32;
        h = h.wrapping_mul(0x9e37_79b9_7f4a_7c15);
        h ^ (h >> 29)
    }
}

type KeyMap = HashMap<(i64, i64, i64), u32, BuildHasherDefault<KeyHasher>>;

/// Capacidades (en elementos) que se reservan para un STL de `count` triángulos.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Capacities {
    vertices: usize,
    faces: usize,
    indices: usize,
}

/// Tamaño total esperado de un STL binario de `count` triángulos; `None` si desborda `u64`.
fn expected_size(count: u64) -> Option<u64> {
    (RECORD_LEN as u64).checked_mul(count)?.checked_add(HEADER_LEN as u64)
}

/// `true` si `incoming` bytes más sobre `received` pasarían de `total` (sin sumar: no desborda).
/// Requiere `received <= total`, invariante del constructor.
fn exceeds_total(received: u64, incoming: u64, total: u64) -> bool {
    incoming > total.saturating_sub(received)
}

/// Capacidades para `count` triángulos con aritmética verificada. `usize_max` es el máximo
/// de `usize` de la plataforma (`u32::MAX` en wasm32): se recibe como parámetro para poder
/// probar el comportamiento de 32 bits desde un host de 64. Cada reserva debe caber en
/// `usize`, en `isize::MAX` bytes (límite de Rust para una asignación) y en
/// [`MAX_RESERVE_BYTES`]; si no, [`StlError::OutOfMemory`].
fn capacities(count: u64, usize_max: u64) -> Result<Capacities, StlError> {
    let max_bytes = (usize_max / 2).min(MAX_RESERVE_BYTES);
    let fit = |elems: u64, elem_size: usize| -> Result<usize, StlError> {
        let bytes = elems.checked_mul(elem_size as u64).ok_or(StlError::OutOfMemory)?;
        if elems > usize_max || bytes > max_bytes {
            return Err(StlError::OutOfMemory);
        }
        usize::try_from(elems).map_err(|_| StlError::OutOfMemory)
    };
    let tri3 = count.checked_mul(3).ok_or(StlError::OutOfMemory)?;
    Ok(Capacities {
        vertices: fit(tri3 / 2, std::mem::size_of::<f64>())?,
        faces: fit(tri3, std::mem::size_of::<u32>())?,
        indices: fit(count / 2, std::mem::size_of::<((i64, i64, i64), u32)>())?,
    })
}

/// Constructor incremental: `new(total_size)`, `push` por trozos, `finish`.
pub struct StlBuilder {
    total_size: u64,
    received: u64,
    header: [u8; HEADER_LEN],
    header_len: usize,
    /// Triángulos declarados (válido cuando `header_len == HEADER_LEN`).
    count: u64,
    /// Registro parcial entre trozos.
    record: [u8; RECORD_LEN],
    record_len: usize,
    done: u64,
    indices: KeyMap,
    vertices: Vec<f64>,
    faces: Vec<u32>,
    failed: Option<StlError>,
}

impl StlBuilder {
    /// `total_size` es el tamaño en bytes del archivo completo (p. ej. `File.size`).
    pub fn new(total_size: u64) -> Self {
        Self {
            total_size,
            received: 0,
            header: [0; HEADER_LEN],
            header_len: 0,
            count: 0,
            record: [0; RECORD_LEN],
            record_len: 0,
            done: 0,
            indices: KeyMap::default(),
            vertices: Vec::new(),
            faces: Vec::new(),
            failed: None,
        }
    }

    /// Incorpora el siguiente trozo (cualquier tamaño, incluido vacío). Tras un
    /// error, los `push` siguientes devuelven el mismo error.
    pub fn push(&mut self, mut data: &[u8]) -> Result<(), StlError> {
        if let Some(err) = &self.failed {
            return Err(err.clone());
        }
        let result = self.push_inner(&mut data);
        if let Err(err) = &result {
            self.failed = Some(err.clone());
        }
        result
    }

    fn push_inner(&mut self, data: &mut &[u8]) -> Result<(), StlError> {
        if exceeds_total(self.received, data.len() as u64, self.total_size) {
            return Err(StlError::TooMuchData { total: self.total_size });
        }
        if self.total_size < HEADER_LEN as u64 {
            return Err(StlError::NotBinary);
        }
        self.received += data.len() as u64;

        if self.header_len < HEADER_LEN {
            let take = (HEADER_LEN - self.header_len).min(data.len());
            self.header[self.header_len..self.header_len + take].copy_from_slice(&data[..take]);
            self.header_len += take;
            *data = &data[take..];
            if self.header_len < HEADER_LEN {
                return Ok(());
            }
            let count = u64::from(u32::from_le_bytes(self.header[80..84].try_into().unwrap()));
            if expected_size(count) != Some(self.total_size) {
                return Err(StlError::NotBinary);
            }
            if count == 0 {
                return Err(StlError::Empty);
            }
            self.count = count;
            // Reserva acotada por el tamaño del archivo (ya validado) y por la plataforma:
            // una cabecera sobredimensionada falla con `OutOfMemory`, nunca aborta.
            let caps = capacities(count, usize::MAX as u64)?;
            self.vertices.try_reserve(caps.vertices).map_err(|_| StlError::OutOfMemory)?;
            self.faces.try_reserve(caps.faces).map_err(|_| StlError::OutOfMemory)?;
            self.indices.try_reserve(caps.indices).map_err(|_| StlError::OutOfMemory)?;
        }

        // Completa un registro parcial.
        if self.record_len > 0 {
            let take = (RECORD_LEN - self.record_len).min(data.len());
            self.record[self.record_len..self.record_len + take].copy_from_slice(&data[..take]);
            self.record_len += take;
            *data = &data[take..];
            if self.record_len < RECORD_LEN {
                return Ok(());
            }
            let record = self.record;
            self.record_len = 0;
            self.process(&record)?;
        }

        // Registros completos directamente del trozo, sin copiar.
        let mut chunks = data.chunks_exact(RECORD_LEN);
        for record in &mut chunks {
            self.process(record.try_into().unwrap())?;
        }
        let rest = chunks.remainder();
        self.record[..rest.len()].copy_from_slice(rest);
        self.record_len = rest.len();
        Ok(())
    }

    fn process(&mut self, record: &[u8; RECORD_LEN]) -> Result<(), StlError> {
        let face = self.done;
        self.done += 1;
        for chunk in record[..12].chunks_exact(4) {
            if !f32::from_le_bytes(chunk.try_into().unwrap()).is_finite() {
                return Err(StlError::NonFinite { face });
            }
        }
        for corner in record[12..48].chunks_exact(12) {
            let mut vertex = [0f32; 3];
            for (slot, chunk) in vertex.iter_mut().zip(corner.chunks_exact(4)) {
                *slot = f32::from_le_bytes(chunk.try_into().unwrap());
            }
            if vertex.iter().any(|v| !v.is_finite()) {
                return Err(StlError::NonFinite { face });
            }
            let k = key(vertex).ok_or(StlError::OutOfRange { face })?;
            let next = u32::try_from(self.vertices.len() / 3).map_err(|_| StlError::TooManyVertices)?;
            let index = *self.indices.entry(k).or_insert(next);
            if index == next {
                self.vertices.extend(vertex.map(f64::from));
            }
            self.faces.push(index);
        }
        Ok(())
    }

    /// Cierra el parseo. Falla si faltan bytes o el archivo no era un STL binario.
    pub fn finish(self) -> Result<Mesh, StlError> {
        if let Some(err) = self.failed {
            return Err(err);
        }
        if self.total_size < HEADER_LEN as u64 {
            return Err(StlError::NotBinary);
        }
        if self.received != self.total_size || self.header_len < HEADER_LEN || self.done != self.count {
            return Err(StlError::Truncated { expected: self.total_size, received: self.received });
        }
        Ok(Mesh { vertices: self.vertices, faces: self.faces, size_bytes: self.total_size })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// STL binario sintético: cada triángulo es `[normal; v0; v1; v2]`.
    fn build(tris: &[[[f32; 3]; 4]]) -> Vec<u8> {
        let mut out = vec![0u8; 80];
        out.extend((tris.len() as u32).to_le_bytes());
        for t in tris {
            for p in t {
                for c in p {
                    out.extend(c.to_le_bytes());
                }
            }
            out.extend([0u8; 2]);
        }
        out
    }

    fn run(bytes: &[u8], chunk: usize) -> Result<Mesh, StlError> {
        let mut b = StlBuilder::new(bytes.len() as u64);
        for part in bytes.chunks(chunk) {
            b.push(part)?;
        }
        b.finish()
    }

    const N: [f32; 3] = [0.0, 0.0, 1.0];
    const TRI: [[f32; 3]; 4] = [N, [0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]];

    #[test]
    fn stl_key_half_even_and_negative_zero() {
        // 0.5e-8 y 1.5e-8 no son exactos en f32: se prueba la regla con valores exactos.
        assert_eq!(key([0.0, -0.0, 1.0]), Some((0, 0, 100_000_000)));
        assert_eq!((0.5f64).round_ties_even(), 0.0);
        assert_eq!((1.5f64).round_ties_even(), 2.0);
        assert_eq!((-2.5f64).round_ties_even(), -2.0);
        assert_eq!(key([-0.0, 0.0, 0.0]), Some((0, 0, 0)));
    }

    #[test]
    fn stl_key_bounds_and_non_finite() {
        assert_eq!(key([1e12, 0.0, 0.0]), None);
        assert_eq!(key([f32::NAN, 0.0, 0.0]), None);
        assert_eq!(key([0.0, f32::INFINITY, 0.0]), None);
        assert!(key([9.0e10, 0.0, 0.0]).is_some());
    }

    #[test]
    fn stl_first_occurrence_order_and_merge() {
        let a = [2.0, 0.0, 0.0];
        let b = [1.0, 0.0, 0.0];
        let c = [0.0, 3.0, 0.0];
        let bytes = build(&[[N, a, b, c], [N, b, a, [5.0, 5.0, 5.0]]]);
        let m = run(&bytes, bytes.len()).unwrap();
        assert_eq!(m.faces, [0, 1, 2, 1, 0, 3]);
        assert_eq!(m.n_vertices(), 4);
        assert_eq!(&m.vertices[..6], &[2.0, 0.0, 0.0, 1.0, 0.0, 0.0]);
        assert_eq!(m.size_bytes, bytes.len() as u64);
    }

    #[test]
    fn stl_merges_signed_zero_and_keeps_first_occurrence() {
        let bytes = build(&[[N, [0.0, 0.0, 0.0], [-0.0, 0.0, 0.0], [1.0, 1.0, 1.0]]]);
        let m = run(&bytes, 7).unwrap();
        assert_eq!(m.faces, [0, 0, 1]);
        assert_eq!(m.vertices[0].to_bits(), 0.0f64.to_bits());
    }

    #[test]
    fn stl_merges_f32_values_closer_than_key_resolution() {
        // 1.0 y su f32 siguiente (1 + 1.19e-7) difieren en 11.9 unidades de clave: no se fusionan;
        // 1e-9 y 2e-9 caen en la misma clave (0) y sí.
        let bytes = build(&[[N, [1.0, 0.0, 0.0], [f32::from_bits(1.0f32.to_bits() + 1), 0.0, 0.0], [1e-9, 2e-9, 0.0]]]);
        let m = run(&bytes, bytes.len()).unwrap();
        assert_eq!(m.faces, [0, 1, 2]);
        let bytes = build(&[[N, [1e-9, 0.0, 0.0], [2e-9, 0.0, 0.0], [0.0, 1.0, 0.0]]]);
        let m = run(&bytes, bytes.len()).unwrap();
        assert_eq!(m.faces, [0, 0, 1]);
        assert_eq!(m.vertices[0], f64::from(1e-9f32));
    }

    #[test]
    fn stl_chunking_equals_single_pass() {
        let tris: Vec<_> = (0..40)
            .map(|i| {
                let f = i as f32;
                [N, [f, 0.0, 0.0], [f + 1.0, 0.0, 0.0], [f, 1.0, 0.5]]
            })
            .collect();
        let bytes = build(&tris);
        let single = run(&bytes, bytes.len()).unwrap();
        for chunk in [1, 2, 49, 50, 51, 83, 84, 85, 133, 4096] {
            assert_eq!(run(&bytes, chunk).unwrap(), single, "chunk {chunk}");
        }
    }

    #[test]
    fn stl_ascii_and_short_files_are_not_binary() {
        let text = b"solid x\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid x\n";
        assert_eq!(run(text, 16).unwrap_err(), StlError::NotBinary);
        assert_eq!(run(text, text.len()).unwrap_err(), StlError::NotBinary);
        assert_eq!(run(b"solid", 5).unwrap_err(), StlError::NotBinary);
        assert_eq!(StlBuilder::new(0).finish().unwrap_err(), StlError::NotBinary);
    }

    #[test]
    fn stl_size_mismatch_is_not_binary() {
        let bytes = build(&[TRI]);
        assert_eq!(run(&bytes[..bytes.len() - 1], 10).unwrap_err(), StlError::NotBinary);
        let mut longer = bytes.clone();
        longer.push(0);
        assert_eq!(run(&longer, 10).unwrap_err(), StlError::NotBinary);
    }

    #[test]
    fn stl_zero_triangles_is_empty() {
        let bytes = build(&[]);
        assert_eq!(bytes.len(), 84);
        assert_eq!(run(&bytes, 84).unwrap_err(), StlError::Empty);
    }

    #[test]
    fn stl_non_finite_values_are_errors() {
        let tri = |n: [f32; 3], v: [f32; 3]| build(&[[n, [0.0; 3], [1.0, 0.0, 0.0], v]]);
        assert_eq!(run(&tri(N, [f32::NAN, 0.0, 0.0]), 9).unwrap_err(), StlError::NonFinite { face: 0 });
        assert_eq!(run(&tri([f32::NAN, 0.0, 0.0], [0.0; 3]), 9).unwrap_err(), StlError::NonFinite { face: 0 });
        assert_eq!(run(&tri(N, [0.0, f32::NEG_INFINITY, 0.0]), 9).unwrap_err(), StlError::NonFinite { face: 0 });
        assert_eq!(run(&tri(N, [1e12, 0.0, 0.0]), 9).unwrap_err(), StlError::OutOfRange { face: 0 });
    }

    #[test]
    fn stl_error_reports_face_index_and_is_sticky() {
        let bad = [N, [0.0; 3], [1.0, 0.0, 0.0], [f32::NAN, 0.0, 0.0]];
        let bytes = build(&[TRI, TRI, bad]);
        let mut b = StlBuilder::new(bytes.len() as u64);
        let err = b.push(&bytes).unwrap_err();
        assert_eq!(err, StlError::NonFinite { face: 2 });
        assert_eq!(b.push(&[]).unwrap_err(), err);
        assert_eq!(b.finish().unwrap_err(), err);
    }

    #[test]
    fn stl_truncated_stream_and_excess() {
        let bytes = build(&[TRI]);
        for cut in [0, 10, 84, 100, bytes.len() - 1] {
            let mut b = StlBuilder::new(bytes.len() as u64);
            b.push(&bytes[..cut]).unwrap();
            assert_eq!(
                b.finish().unwrap_err(),
                StlError::Truncated { expected: bytes.len() as u64, received: cut as u64 },
                "cut {cut}"
            );
        }
        let mut b = StlBuilder::new(bytes.len() as u64);
        b.push(&bytes).unwrap();
        assert_eq!(b.push(&[0]).unwrap_err(), StlError::TooMuchData { total: bytes.len() as u64 });
    }

    #[test]
    fn stl_capacities_normal_counts() {
        let c = capacities(1_000, u64::MAX).unwrap();
        assert_eq!(c, Capacities { vertices: 1_500, faces: 3_000, indices: 500 });
        // Los 829 677 triángulos del real caben holgados en wasm32.
        assert!(capacities(829_677, u64::from(u32::MAX)).is_ok());
    }

    #[test]
    fn stl_capacities_overflow_with_32_bit_usize() {
        let max32 = u64::from(u32::MAX);
        // count·3 ya no cabe en un usize de 32 bits (la fórmula previa desbordaba aquí).
        assert_eq!(capacities(max32, max32).unwrap_err(), StlError::OutOfMemory);
        assert_eq!(capacities(max32 / 3 + 1, max32).unwrap_err(), StlError::OutOfMemory);
        // Cabe en usize pero no en isize::MAX bytes (faces: 4·3·count > 2³¹).
        assert_eq!(capacities(max32 / 12, max32).unwrap_err(), StlError::OutOfMemory);
        // Aritmética de 32 bits explícita: la multiplicación que hacía el código antiguo envuelve.
        assert_eq!(u32::MAX.checked_mul(3), None);
        assert_eq!(u32::MAX.wrapping_mul(3), u32::MAX - 2);
        // Un tamaño moderado sigue siendo válido con 32 bits.
        assert!(capacities(1_000_000, max32).is_ok());
    }

    #[test]
    fn stl_capacities_does_not_overflow_u64() {
        assert_eq!(capacities(u64::MAX, u64::MAX).unwrap_err(), StlError::OutOfMemory);
        assert_eq!(capacities(u64::MAX / 3 + 1, u64::MAX).unwrap_err(), StlError::OutOfMemory);
    }

    #[test]
    fn stl_expected_size_is_checked() {
        assert_eq!(expected_size(0), Some(84));
        assert_eq!(expected_size(2), Some(184));
        assert_eq!(expected_size(u64::from(u32::MAX)), Some(84 + 50 * u64::from(u32::MAX)));
        assert_eq!(expected_size(u64::MAX), None);
    }

    #[test]
    fn stl_exceeds_total_never_overflows() {
        assert!(!exceeds_total(0, 10, 10));
        assert!(exceeds_total(0, 11, 10));
        assert!(!exceeds_total(10, 0, 10));
        assert!(exceeds_total(10, 1, 10));
        // `received + incoming` desbordaría u64.
        assert!(exceeds_total(u64::MAX - 1, u64::MAX, u64::MAX));
        assert!(!exceeds_total(u64::MAX - 1, 1, u64::MAX));
    }
}
