//! Corte de sección, etapa A (equivalente a `cut_section_nodes` de `core/section_cutter.py`).
//!
//! Plano → recorte a la ventana `[lower, upper]` → nodos soldados con cubetas de 1e-3 m →
//! grafo de un solo componente con grado ≤ 2 → orden desde el extremo de menor distancia →
//! distancias redondeadas a 3 decimales. La reparación de retrocesos y el densificado (etapa B)
//! quedan en Python (`finish_profile_from_nodes`).
//!
//! `(dx, dy)` y `(lower, upper)` los calcula el servidor (`section_wire`): aquí nunca se
//! recalcula `sin/cos`. La distancia sobre la sección usa [`dot2`] y la norma de la soldadura
//! usa el mismo modo de coma flotante que [`mesh_plane`] ([`FpMode`]).
//!
//! Las distancias se redondean con `round_ties_even(x·1000)/1000` (igual que `np.round`): un
//! empate exacto de redondeo podría dar saltos de 1e-3 m en otra CPU (no observado).

use std::collections::HashMap;
use std::fmt;

use crate::plane::{dot2, mesh_plane, FpMode};
use crate::stl::Mesh;

/// Tolerancia de soldadura de nodos (`ENDPOINT_TOLERANCE_M`).
const ENDPOINT_TOLERANCE_M: f64 = 1.0e-3;

/// Estado del corte: `Ok` con `n ≥ 2` nodos, o `Failed` con un aviso de la etapa A.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CutStatus {
    Ok,
    Failed,
}

/// Resultado de la etapa A. En `Failed`, `distances` y `elevations` van vacíos y `warnings`
/// trae un único código: `section_cut_error`, `no_section_intersection`,
/// `insufficient_section_points`, `disconnected_profile_components` o
/// `ambiguous_profile_geometry`. En `Ok`, `warnings` va vacío.
#[derive(Debug, Clone, PartialEq)]
pub struct CutOutcome {
    pub status: CutStatus,
    pub warnings: Vec<&'static str>,
    pub distances: Vec<f64>,
    pub elevations: Vec<f64>,
}

impl CutOutcome {
    fn failed(code: &'static str) -> Self {
        CutOutcome { status: CutStatus::Failed, warnings: vec![code], distances: Vec::new(), elevations: Vec::new() }
    }
}

/// Entradas inválidas (donde Python lanzaría una excepción no capturada por el cortador).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SectionError {
    /// Un parámetro de la sección o una coordenada del corte no es finita (o excede el rango
    /// de las cubetas), o una distancia/cota de salida desborda a ±Inf (`distancia`, `cota`).
    NonFinite(&'static str),
    /// `vertices`/`faces` no tienen un tamaño múltiplo de 3 o una cara apunta fuera de la malla.
    InvalidMesh,
}

impl fmt::Display for SectionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SectionError::NonFinite(what) => write!(f, "valor no finito o fuera de rango: {what}"),
            SectionError::InvalidMesh => write!(f, "malla inconsistente"),
        }
    }
}

impl std::error::Error for SectionError {}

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

type Key = (i64, i64, i64);

/// `int(round(v / tol))` de Python: redondeo half-even; `Err` si no cabe en una cubeta.
#[inline]
fn bucket_coord(v: f64) -> Result<i64, SectionError> {
    let s = (v / ENDPOINT_TOLERANCE_M).round_ties_even();
    // 9e18 deja margen para sumar ±1 sin desbordar `i64`.
    if !s.is_finite() || s.abs() >= 9.0e18 {
        return Err(SectionError::NonFinite("coordenada del nodo"));
    }
    Ok(s as i64)
}

fn check_mesh(mesh: &Mesh) -> Result<(), SectionError> {
    if mesh.vertices.len() % 3 != 0 || mesh.faces.len() % 3 != 0 {
        return Err(SectionError::InvalidMesh);
    }
    let nv = (mesh.vertices.len() / 3) as u64;
    if mesh.faces.iter().any(|&i| u64::from(i) >= nv) {
        return Err(SectionError::InvalidMesh);
    }
    Ok(())
}

/// Corta `mesh` con el plano vertical de la sección y devuelve los nodos ordenados.
///
/// `origin` = `(x, y)`; `(dx, dy)` = dirección de la sección (tal como la calcula el servidor);
/// `lower..upper` = ventana de distancias. Los estados fallidos se informan en
/// [`CutOutcome`]; `Err` solo para entradas inválidas o distancias/cotas de salida no finitas.
pub fn cut_nodes(
    mesh: &Mesh,
    origin: [f64; 2],
    dx: f64,
    dy: f64,
    lower: f64,
    upper: f64,
    mode: FpMode,
) -> Result<CutOutcome, SectionError> {
    for (v, what) in [
        (origin[0], "origin.x"),
        (origin[1], "origin.y"),
        (dx, "dx"),
        (dy, "dy"),
        (lower, "lower"),
        (upper, "upper"),
    ] {
        if !v.is_finite() {
            return Err(SectionError::NonFinite(what));
        }
    }
    check_mesh(mesh)?;

    let dir = [dx, dy];
    let lines = match mesh_plane(mesh, [dy, -dx, 0.0], [origin[0], origin[1], 0.0], mode) {
        Ok(l) => l,
        Err(_) => return Ok(CutOutcome::failed("section_cut_error")),
    };
    if lines.is_empty() {
        return Ok(CutOutcome::failed("no_section_intersection"));
    }

    // Distancia con signo sobre la sección: np.dot(p[:2] - origin, direction). OpenBLAS acumula
    // desde +0.0, así que un resultado -0.0 sale como +0.0 (`+ 0.0` solo cambia el signo del cero).
    let sd = |p: &[f64; 3]| dot2(mode, [p[0] - origin[0], p[1] - origin[1]], dir) + 0.0;

    // Recorte a la ventana.
    let mut clipped: Vec<[[f64; 3]; 2]> = Vec::with_capacity(lines.len());
    for s in &lines {
        let (a, b) = (s[0], s[1]);
        let (d1, d2) = (sd(&a), sd(&b));
        let delta = d2 - d1;
        if delta.abs() < 1.0e-12 {
            if lower <= d1 && d1 <= upper {
                clipped.push([a, b]);
            }
            continue;
        }
        let mut sf = 0f64.max(1f64.min((lower - d1) / delta));
        let mut ef = 0f64.max(1f64.min((upper - d1) / delta));
        if sf > ef {
            std::mem::swap(&mut sf, &mut ef);
        }
        if d1.max(d2) < lower || d1.min(d2) > upper {
            continue;
        }
        let ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        clipped.push([
            [a[0] + sf * ab[0], a[1] + sf * ab[1], a[2] + sf * ab[2]],
            [a[0] + ef * ab[0], a[1] + ef * ab[1], a[2] + ef * ab[2]],
        ]);
    }
    if clipped.is_empty() {
        return Ok(CutOutcome::failed("no_section_intersection"));
    }

    // Nodos soldados: cubetas de 1e-3 y comparación `≤ 1e-3` contra los 27 vecinos.
    let mut nodes: Vec<[f64; 3]> = Vec::new();
    let mut buckets: HashMap<Key, Vec<usize>> = HashMap::new();
    let mut node_for = |p: [f64; 3]| -> Result<usize, SectionError> {
        let k = (bucket_coord(p[0])?, bucket_coord(p[1])?, bucket_coord(p[2])?);
        for ox in -1i64..=1 {
            for oy in -1i64..=1 {
                for oz in -1i64..=1 {
                    if let Some(ids) = buckets.get(&(k.0 + ox, k.1 + oy, k.2 + oz)) {
                        for &id in ids {
                            let n = nodes[id];
                            let d = [n[0] - p[0], n[1] - p[1], n[2] - p[2]];
                            if dot3(mode, d, d).sqrt() <= ENDPOINT_TOLERANCE_M {
                                return Ok(id);
                            }
                        }
                    }
                }
            }
        }
        let id = nodes.len();
        nodes.push(p);
        buckets.entry(k).or_default().push(id);
        Ok(id)
    };
    let mut edges: Vec<(usize, usize)> = Vec::with_capacity(clipped.len());
    for s in &clipped {
        let a = node_for(s[0])?;
        let b = node_for(s[1])?;
        if a != b {
            edges.push((a.min(b), a.max(b)));
        }
    }
    if edges.is_empty() {
        return Ok(CutOutcome::failed("insufficient_section_points"));
    }
    edges.sort_unstable();
    edges.dedup();

    // Grafo (solo los nodos con aristas cuentan, como el `adjacency` de Python).
    let mut adj: Vec<Vec<usize>> = vec![Vec::new(); nodes.len()];
    for &(a, b) in &edges {
        adj[a].push(b);
        adj[b].push(a);
    }
    let in_graph: Vec<usize> = (0..nodes.len()).filter(|&i| !adj[i].is_empty()).collect();

    // Componentes conexas.
    let mut seen = vec![false; nodes.len()];
    let mut components = 0usize;
    for &s in &in_graph {
        if seen[s] {
            continue;
        }
        components += 1;
        seen[s] = true;
        let mut stack = vec![s];
        while let Some(c) = stack.pop() {
            for &n in &adj[c] {
                if !seen[n] {
                    seen[n] = true;
                    stack.push(n);
                }
            }
        }
    }
    if components != 1 {
        return Ok(CutOutcome::failed("disconnected_profile_components"));
    }
    if in_graph.iter().any(|&i| adj[i].len() > 2) {
        return Ok(CutOutcome::failed("ambiguous_profile_geometry"));
    }
    let ends: Vec<usize> = in_graph.iter().copied().filter(|&i| adj[i].len() == 1).collect();
    if ends.len() != 2 {
        return Ok(CutOutcome::failed("ambiguous_profile_geometry"));
    }

    // Empieza en el extremo de menor distancia (en un empate exacto, el de menor índice).
    let start = if sd(&nodes[ends[1]]) < sd(&nodes[ends[0]]) { ends[1] } else { ends[0] };
    let mut ordered = vec![start];
    let mut visited = vec![false; nodes.len()];
    visited[start] = true;
    let (mut prev, mut cur) = (usize::MAX, start);
    loop {
        let mut following = adj[cur].iter().copied().filter(|&n| n != prev);
        let Some(next) = following.next() else { break };
        if following.next().is_some() || visited[next] {
            return Ok(CutOutcome::failed("ambiguous_profile_geometry"));
        }
        visited[next] = true;
        ordered.push(next);
        prev = cur;
        cur = next;
    }
    if ordered.len() != in_graph.len() {
        return Ok(CutOutcome::failed("ambiguous_profile_geometry"));
    }

    let distances: Vec<f64> =
        ordered.iter().map(|&i| (sd(&nodes[i]) * 1000.0).round_ties_even() / 1000.0).collect();
    let elevations: Vec<f64> = ordered.iter().map(|&i| nodes[i][2]).collect();
    if distances.len() < 2 {
        return Ok(CutOutcome::failed("insufficient_section_points"));
    }
    // Finitud de salida: `sd · 1000` puede desbordar a ±Inf con entradas finitas extremas.
    if distances.iter().any(|d| !d.is_finite()) {
        return Err(SectionError::NonFinite("distancia"));
    }
    if elevations.iter().any(|z| !z.is_finite()) {
        return Err(SectionError::NonFinite("cota"));
    }
    Ok(CutOutcome { status: CutStatus::Ok, warnings: Vec::new(), distances, elevations })
}
