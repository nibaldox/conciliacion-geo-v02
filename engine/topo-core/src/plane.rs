//! Intersección plano-malla compatible con `trimesh.intersections.mesh_plane` (4.12.2).
//!
//! La paridad con Python depende del orden de las operaciones de coma flotante
//! (OpenBLAS usa FMA en `dot`). El modo se pasa como parámetro ([`FpMode`]); el
//! valor congelado (C1) es [`FpMode::DEFAULT`] = `FpMode(26)`.
//!
//! Bits de [`FpMode`]:
//! - `1`: `dot3` acumula con FMA en el orden `z, y, x` (inactivo si el bit 8 está activo).
//! - `2`: `dot2` usa FMA en el segundo término.
//! - `4`: `sumsq` suma `x² + (y² + z²)`.
//! - `8`: `dot3` acumula con FMA en el orden `x(y(z))` (estilo OpenBLAS; gana sobre el bit 1).
//! - `16`: el signo de cada vértice se calcula primero con el producto ingenuo y solo se
//!   rehace con `dot3` (FMA exacto) si el valor cae cerca del umbral de fusión.
//!
//! Modos medidos en F0: `10` = FMA estilo OpenBLAS en todos los productos (bit a bit con
//! Python), `26` = `10 + 16` (bit a bit y más rápido), `0` = sin FMA (≤ 1,5e-11 m).

use crate::stl::Mesh;
use std::fmt;

/// Segmento 3D `[extremo_a, extremo_b]`.
pub type Segment = [[f64; 3]; 2];

/// Modo de coma flotante (máscara de bits, ver documentación del módulo).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FpMode(pub u32);

impl FpMode {
    /// Modo congelado por el contrato C1: FMA estilo OpenBLAS, solo cerca del umbral.
    pub const DEFAULT: FpMode = FpMode(26);
}

impl Default for FpMode {
    fn default() -> Self {
        FpMode::DEFAULT
    }
}

/// Fallos de geometría que en trimesh serían una excepción.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlaneError {
    /// Una cara de segmento «básico» tiene una arista paralela al plano.
    BasicInvalid { face: usize },
}

impl fmt::Display for PlaneError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PlaneError::BasicInvalid { face } => write!(f, "cara {face}: arista paralela al plano"),
        }
    }
}

impl std::error::Error for PlaneError {}

/// Distancia de fusión de trimesh (`tol.merge`) usada para el signo de los vértices.
const TOL_MERGE: f64 = 1e-8;
/// `tol.zero` de trimesh.
const TOL_ZERO: f64 = 1e-13;

#[inline]
fn dot3(m: FpMode, a: [f64; 3], b: [f64; 3]) -> f64 {
    if m.0 & 8 != 0 {
        return a[0].mul_add(b[0], a[1].mul_add(b[1], a[2] * b[2]));
    }
    if m.0 & 1 != 0 {
        a[2].mul_add(b[2], a[1].mul_add(b[1], a[0] * b[0]))
    } else {
        a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
    }
}

/// Producto escalar 2D con el mismo criterio de modo (lo usará el recorte de la etapa A, F1.6).
#[inline]
pub fn dot2(m: FpMode, a: [f64; 2], b: [f64; 2]) -> f64 {
    if m.0 & 2 != 0 {
        a[1].mul_add(b[1], a[0] * b[0])
    } else {
        a[0] * b[0] + a[1] * b[1]
    }
}

#[inline]
fn sumsq(m: FpMode, v: [f64; 3]) -> f64 {
    let s = [v[0] * v[0], v[1] * v[1], v[2] * v[2]];
    if m.0 & 4 != 0 {
        s[0] + (s[1] + s[2])
    } else {
        s[0] + s[1] + s[2]
    }
}

#[inline]
fn sub(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

/// `plane_lines(line_segments=False)` para una arista: `Some(punto)` si `|b| > tol.zero`.
fn plane_line(m: FpMode, o: [f64; 3], n_unit: [f64; 3], e0: [f64; 3], e1: [f64; 3]) -> Option<[f64; 3]> {
    let v = sub(e1, e0);
    let norm = sumsq(m, v).sqrt();
    let dir = if norm > TOL_ZERO {
        let r = 1.0 / norm;
        [v[0] * r, v[1] * r, v[2] * r]
    } else {
        v
    };
    let t = dot3(m, n_unit, sub(o, e0));
    let b = dot3(m, n_unit, dir);
    if !(b.abs() > TOL_ZERO) {
        return None;
    }
    let d = t / b;
    Some([e0[0] + d * dir[0], e0[1] + d * dir[1], e0[2] + d * dir[2]])
}

/// Los dos índices de vértice (en orden ascendente de posición `0..3`) cuyo signo cumple
/// `pred`. Sustituye a un `Vec` por cara: los códigos 8 y 16 garantizan exactamente dos.
#[inline]
fn pick_two(signs: &[i8; 3], face: &[u32], pred: impl Fn(i8) -> bool) -> [u32; 2] {
    let mut out = [0u32; 2];
    let mut n = 0;
    for k in 0..3 {
        if pred(signs[k]) {
            out[n] = face[k];
            n += 1;
        }
    }
    debug_assert_eq!(n, 2);
    out
}

/// Segmentos de la intersección del plano `(normal, origin)` con la malla.
///
/// Mismo número, orden y valores que trimesh: primero los segmentos «básicos»
/// (la cara cruza el plano), luego los de un vértice sobre el plano y, al final,
/// las aristas contenidas en el plano. `normal` no necesita ser unitaria.
///
/// Devuelve `Err` donde trimesh lanzaría una excepción (arista «básica» paralela al
/// plano), para no abortar el wasm con un `panic`.
pub fn mesh_plane(mesh: &Mesh, normal: [f64; 3], origin: [f64; 3], mode: FpMode) -> Result<Vec<Segment>, PlaneError> {
    let m = mode;
    let vtx = |i: u32| -> [f64; 3] {
        let i = i as usize * 3;
        [mesh.vertices[i], mesh.vertices[i + 1], mesh.vertices[i + 2]]
    };
    let nv = mesh.vertices.len() / 3;
    let mut signs = vec![0i8; nv];
    for (i, sg) in signs.iter_mut().enumerate() {
        let v = sub(vtx(i as u32), origin);
        // Bit 16: producto ingenuo rápido; solo se rehace con FMA exacto si cae cerca del umbral.
        let d = if m.0 & 16 != 0 {
            let q = v[0] * normal[0] + v[1] * normal[1] + v[2] * normal[2];
            if (q.abs() - TOL_MERGE).abs() < 1e-6 {
                dot3(m, v, normal)
            } else {
                q
            }
        } else {
            dot3(m, v, normal)
        };
        *sg = if d < -TOL_MERGE {
            -1
        } else if d > TOL_MERGE {
            1
        } else {
            0
        };
    }
    let nn = {
        let s = dot3(m, normal, normal).sqrt();
        if s > TOL_ZERO {
            [normal[0] / s, normal[1] / s, normal[2] / s]
        } else {
            normal
        }
    };
    let (mut basic, mut vert, mut edge) = (Vec::new(), Vec::new(), Vec::new());
    for (fi, f) in mesh.faces.chunks_exact(3).enumerate() {
        let s = [signs[f[0] as usize], signs[f[1] as usize], signs[f[2] as usize]];
        let mut ss = s;
        ss.sort();
        let code = 14i32 + ((ss[0] as i32) << 3) + ((ss[1] as i32) << 2) + ((ss[2] as i32) << 1);
        match code {
            4 | 12 => {
                // Posición del signo solitario (unique_value_in_row con [-1, 1]; gana el último valor).
                let mut u = usize::MAX;
                for val in [-1i8, 1] {
                    if s.iter().filter(|&&x| x == val).count() == 1 {
                        u = s.iter().position(|&x| x == val).unwrap();
                    }
                }
                let a = vtx(f[u]);
                let p1 = plane_line(m, origin, nn, a, vtx(f[(u + 1) % 3])).ok_or(PlaneError::BasicInvalid { face: fi })?;
                let p2 = plane_line(m, origin, nn, a, vtx(f[(u + 2) % 3])).ok_or(PlaneError::BasicInvalid { face: fi })?;
                basic.push([p1, p2]);
            }
            8 => {
                let z = s.iter().position(|&x| x == 0).unwrap();
                let others = pick_two(&s, f, |sg| sg != 0);
                if let Some(p) = plane_line(m, origin, nn, vtx(others[0]), vtx(others[1])) {
                    vert.push([vtx(f[z]), p]);
                }
            }
            16 => {
                let zs = pick_two(&s, f, |sg| sg == 0);
                edge.push([vtx(zs[0]), vtx(zs[1])]);
            }
            _ => {}
        }
    }
    basic.extend(vert);
    basic.extend(edge);
    Ok(basic)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tri_mesh() -> Mesh {
        // Cara 0 cruza el plano x = 0.5; cara 1 tiene una arista sobre él y el tercer vértice en x > 0.5.
        Mesh {
            vertices: vec![0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.5, 0.0, 1.0, 0.5, 1.0, 1.0],
            faces: vec![0, 1, 2, 3, 4, 1],
            size_bytes: 0,
        }
    }

    #[test]
    fn basic_segment_then_edge_in_plane() {
        for mode in [0, 1, 2, 4, 8, 10, 16, 26] {
            let segs = mesh_plane(&tri_mesh(), [1.0, 0.0, 0.0], [0.5, 0.0, 0.0], FpMode(mode)).unwrap();
            assert_eq!(segs.len(), 2, "modo {mode}");
            assert_eq!(segs[0], [[0.5, 0.5, 0.0], [0.5, 0.0, 0.0]], "modo {mode}");
            assert_eq!(segs[1], [[0.5, 0.0, 1.0], [0.5, 1.0, 1.0]], "modo {mode}");
        }
    }

    #[test]
    fn basic_face_with_edge_parallel_to_plane_is_basic_invalid() {
        // Signos (-, -, +) con |d| apenas sobre el umbral de fusión (1e-8), pero aristas de
        // 1e6 m: dot(n, dir) = 4e-14 ≤ tol.zero ⇒ trimesh lanzaría una excepción.
        let mesh = Mesh {
            vertices: vec![-2e-8, 1e6, 0.0, -2e-8, -1e6, 0.0, 2e-8, 0.0, 0.0],
            faces: vec![0, 1, 2],
            size_bytes: 0,
        };
        for mode in [0, 26] {
            let err = mesh_plane(&mesh, [1.0, 0.0, 0.0], [0.0; 3], FpMode(mode)).unwrap_err();
            assert_eq!(err, PlaneError::BasicInvalid { face: 0 }, "modo {mode}");
        }
        assert_eq!(PlaneError::BasicInvalid { face: 7 }.to_string(), "cara 7: arista paralela al plano");
        // La cara con índice posterior informa su propio número.
        let two = Mesh {
            vertices: mesh.vertices.clone(),
            faces: vec![0, 0, 0, 0, 1, 2],
            size_bytes: 0,
        };
        let err = mesh_plane(&two, [1.0, 0.0, 0.0], [0.0; 3], FpMode::DEFAULT).unwrap_err();
        assert_eq!(err, PlaneError::BasicInvalid { face: 1 });
    }

    #[test]
    fn dot2_follows_fma_bit() {
        // a·b = 1·(-(1+2⁻²⁹)) + (1+2⁻³⁰)²: sin FMA el producto se redondea y la suma da 0;
        // con FMA (bit 2) queda el residuo exacto 2⁻⁶⁰.
        let e30 = 2f64.powi(-30);
        let a = [1.0, 1.0 + e30];
        let b = [-(1.0 + 2.0 * e30), 1.0 + e30];
        for mode in [0, 1, 4, 8, 16, 25] {
            assert_eq!(dot2(FpMode(mode), a, b), 0.0, "modo {mode}");
        }
        for mode in [2, 3, 10, 26] {
            assert_eq!(dot2(FpMode(mode), a, b), 2f64.powi(-60), "modo {mode}");
        }
        assert_eq!(dot2(FpMode::DEFAULT, [3.0, 4.0], [5.0, 6.0]), 39.0);
    }

    #[test]
    fn vertex_on_plane_and_edge_in_plane_keep_ascending_index_order() {
        // Cara con el vértice 0 sobre el plano y los otros dos a lados opuestos (código 8).
        let mesh = Mesh {
            vertices: vec![0.0, 0.0, 0.0, -1.0, 0.0, 0.0, 1.0, 2.0, 0.0],
            faces: vec![0, 1, 2],
            size_bytes: 0,
        };
        let segs = mesh_plane(&mesh, [1.0, 0.0, 0.0], [0.0; 3], FpMode::DEFAULT).unwrap();
        assert_eq!(segs, vec![[[0.0, 0.0, 0.0], [0.0, 1.0, 0.0]]]);
        // Arista v0→v2 contenida en el plano (código 16): el segmento sigue el orden de índices.
        let mesh = Mesh {
            vertices: vec![0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 3.0, 0.0],
            faces: vec![0, 1, 2],
            size_bytes: 0,
        };
        let segs = mesh_plane(&mesh, [1.0, 0.0, 0.0], [0.0; 3], FpMode::DEFAULT).unwrap();
        assert_eq!(segs, vec![[[0.0, 0.0, 0.0], [0.0, 3.0, 0.0]]]);
    }
}
