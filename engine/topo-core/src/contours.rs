// dueño: F4.2
//! Curvas de nivel horizontales sobre una malla, compatibles con la ruta heredada
//! `api/routers/meshes.py::_get_contours_cached` (`trimesh.section` + `Path3D.discrete`).
//!
//! Algoritmo, por nivel `z`:
//! 1. Niveles como `np.arange(floor(zmin/i)·i, zmax + i, i)` (misma aritmética que numpy).
//! 2. Segmentos de [`mesh_plane`] con plano `z = nivel` (normal `(0,0,1)`).
//! 3. Soldadura de extremos en XY con rejilla de [`ContourOptions::weld`] (1e-5 m por defecto, los
//!    5 decimales de `tol.path.merge_digits` de trimesh) y construcción de un grafo simple (sin
//!    lazos ni aristas repetidas).
//! 4. Encadenado a polilíneas por componente conexa.
//!
//! # Qué devuelve la ruta heredada (y por tanto este módulo por defecto)
//! `Path3D.discrete` solo entrega *ciclos cerrados*: una curva que sale por el borde de la
//! malla (abierta) se descarta, y un nivel cuyas curvas son todas abiertas no aparece. Con
//! `include_open = false` (por defecto) la regla es:
//! - una componente conexa del grafo de segmentos sin ciclo (`E − V + 1 ≤ 0`: cadena o árbol)
//!   no produce nada;
//! - de una componente con ciclo se emite su **núcleo 2** completo (poda iterativa de nodos de
//!   grado 1, o sea sin tramos colgantes), cubriendo cada arista exactamente una vez:
//!   - si todo nodo del núcleo tiene grado 2, un anillo cerrado (el primer punto se repite al final);
//!   - si no, se corta en los nodos de grado ≠ 2 y cada cadena es una polilínea (cerrada si empieza
//!     y termina en el mismo nodo). Incluye las aristas puente entre dos ciclos.
//!
//!   Sin saltos ni aristas repetidas; orden determinista por índice de nodo.
//!
//! En niveles sin nodos de grado > 2 esto coincide con trimesh (mismos anillos). Donde hay un nodo
//! de grado > 2, trimesh emite el número ciclomático de polilíneas pero con tramos que dependen del
//! orden interno de `np.unique`/`scipy`/`networkx`: cubre solo parte de la componente, puede
//! arrastrar tramos colgantes y repetir aristas (en la topo real, nivel 3044 m a 2 m: una polilínea
//! de 1 780 m cuando el núcleo 2 suma 44 m). Esa salida no es reproducible geométricamente; aquí se
//! garantiza la unión exacta del núcleo 2 y el conteo de polilíneas puede diferir.
//!
//! Con `include_open = true` se emiten además las componentes sin ciclo y los tramos colgantes:
//! toda componente se descompone en cadenas entre nodos de grado ≠ 2 (o anillo), cada arista una
//! vez. Esto añade niveles que el servidor no devuelve.
//!
//! Sin `panic` alcanzable: la malla se valida antes (índices, coordenadas finitas) y los fallos
//! de [`mesh_plane`] se propagan como [`ContourError::Plane`].

use std::collections::{HashMap, HashSet};
use std::fmt;

use crate::plane::{mesh_plane, FpMode, PlaneError, Segment};
use crate::stl::Mesh;

/// Soldadura por defecto (m) de los extremos de segmento: 1e-5, igual que trimesh
/// (`lines_to_path` agrupa con `digits = tol.path.merge_digits = 5`).
///
/// No es 1e-3 (la tolerancia de extremos del cortador de secciones) porque para curvas la
/// paridad con Python es el objetivo y una rejilla 100× más gruesa cierra «cuellos» de menos de
/// 1 mm que trimesh deja separados: en la topo real a 2,0 m eso añadía el nivel 3108 (una cadena
/// abierta que se cerraba sobre sí misma en un anillo inexistente en Python) y una polilínea
/// de más en el nivel 3106. Con 1e-5 los 130 niveles y todos los conteos coinciden.
pub const WELD_M: f64 = 1e-5;
/// Tope de niveles por llamada (protege la memoria con un intervalo diminuto).
pub const MAX_LEVELS: usize = 100_000;

const NONE: u32 = u32::MAX;

/// Caja de la malla (solo vértices usados por alguna cara), como `tmesh.bounds`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ContourBounds {
    pub xmin: f64,
    pub xmax: f64,
    pub ymin: f64,
    pub ymax: f64,
    pub zmin: f64,
    pub zmax: f64,
}

/// Polilíneas de un nivel. Las cerradas repiten su primer punto al final.
#[derive(Debug, Clone, PartialEq)]
pub struct ContourLevel {
    pub elevation: f64,
    pub segments: Vec<Vec<[f64; 2]>>,
}

/// Resultado: mismo contenido que el JSON del servidor (`bounds`, `elevation_min/max`, `interval`, `lines`).
#[derive(Debug, Clone, PartialEq)]
pub struct ContourSet {
    pub bounds: ContourBounds,
    pub elevation_min: f64,
    pub elevation_max: f64,
    pub interval: f64,
    pub lines: Vec<ContourLevel>,
}

/// Opciones de [`contours_with`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ContourOptions {
    /// Tamaño (m) de la rejilla de soldadura de extremos; debe ser finito y > 0.
    pub weld: f64,
    /// Incluir también las curvas abiertas (que la ruta heredada descarta).
    pub include_open: bool,
}

impl Default for ContourOptions {
    fn default() -> Self {
        ContourOptions { weld: WELD_M, include_open: false }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum ContourError {
    /// `interval` no es finito o es ≤ 0.
    InvalidInterval,
    /// `weld` no es finito o es ≤ 0.
    InvalidWeld,
    /// La malla no tiene caras.
    EmptyMesh,
    /// Malla inconsistente (tamaños, índices fuera de rango, coordenadas no finitas).
    InvalidMesh(&'static str),
    /// Más niveles que [`MAX_LEVELS`].
    TooManyLevels { levels: f64 },
    /// Fallo geométrico de `mesh_plane` en ese nivel.
    Plane { elevation: f64, source: PlaneError },
}

impl fmt::Display for ContourError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ContourError::InvalidInterval => write!(f, "el intervalo debe ser un número finito mayor que 0"),
            ContourError::InvalidWeld => write!(f, "la tolerancia de soldadura debe ser un número finito mayor que 0"),
            ContourError::EmptyMesh => write!(f, "la malla no tiene caras"),
            ContourError::InvalidMesh(why) => write!(f, "malla inválida: {why}"),
            ContourError::TooManyLevels { levels } => {
                write!(f, "demasiados niveles ({levels:.0}); el máximo es {MAX_LEVELS}")
            }
            ContourError::Plane { elevation, source } => write!(f, "nivel {elevation}: {source}"),
        }
    }
}

impl std::error::Error for ContourError {}

/// Curvas de nivel con las opciones por defecto (paridad con la ruta heredada).
pub fn contours(mesh: &Mesh, interval: f64, mode: FpMode) -> Result<ContourSet, ContourError> {
    contours_with(mesh, interval, mode, &ContourOptions::default())
}

/// Curvas de nivel cada `interval` metros.
pub fn contours_with(
    mesh: &Mesh,
    interval: f64,
    mode: FpMode,
    opts: &ContourOptions,
) -> Result<ContourSet, ContourError> {
    if !(interval.is_finite() && interval > 0.0) {
        return Err(ContourError::InvalidInterval);
    }
    if !(opts.weld.is_finite() && opts.weld > 0.0) {
        return Err(ContourError::InvalidWeld);
    }
    let bounds = validate_and_bounds(mesh)?;
    let levels = levels(bounds.zmin, bounds.zmax, interval)?;

    let mut lines = Vec::new();
    for z in levels {
        let segs = mesh_plane(mesh, [0.0, 0.0, 1.0], [0.0, 0.0, z], mode)
            .map_err(|source| ContourError::Plane { elevation: z, source })?;
        if segs.is_empty() {
            continue;
        }
        let segments = polylines(&segs, opts);
        if !segments.is_empty() {
            lines.push(ContourLevel { elevation: z, segments });
        }
    }
    Ok(ContourSet { bounds, elevation_min: bounds.zmin, elevation_max: bounds.zmax, interval, lines })
}

/// Valida la malla y calcula la caja de los vértices referenciados por caras.
fn validate_and_bounds(mesh: &Mesh) -> Result<ContourBounds, ContourError> {
    if mesh.vertices.len() % 3 != 0 {
        return Err(ContourError::InvalidMesh("el arreglo de vértices no es múltiplo de 3"));
    }
    if mesh.faces.len() % 3 != 0 {
        return Err(ContourError::InvalidMesh("el arreglo de caras no es múltiplo de 3"));
    }
    if mesh.faces.is_empty() {
        return Err(ContourError::EmptyMesh);
    }
    let nv = mesh.vertices.len() / 3;
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for &i in &mesh.faces {
        let i = i as usize;
        if i >= nv {
            return Err(ContourError::InvalidMesh("índice de vértice fuera de rango"));
        }
        for k in 0..3 {
            let v = mesh.vertices[i * 3 + k];
            if !v.is_finite() {
                return Err(ContourError::InvalidMesh("coordenada no finita"));
            }
            if v < lo[k] {
                lo[k] = v;
            }
            if v > hi[k] {
                hi[k] = v;
            }
        }
    }
    Ok(ContourBounds { xmin: lo[0], xmax: hi[0], ymin: lo[1], ymax: hi[1], zmin: lo[2], zmax: hi[2] })
}

/// `np.arange(floor(zmin/i)·i, zmax + i, i)`: `a[0] = start`, `a[1] = start + i`,
/// `a[k] = start + k·((start + i) − start)` (así llena numpy un `float64`).
fn levels(zmin: f64, zmax: f64, interval: f64) -> Result<Vec<f64>, ContourError> {
    let start = (zmin / interval).floor() * interval;
    let stop = zmax + interval;
    let n = ((stop - start) / interval).ceil();
    if !n.is_finite() {
        return Err(ContourError::InvalidInterval);
    }
    if n > MAX_LEVELS as f64 {
        return Err(ContourError::TooManyLevels { levels: n });
    }
    if n < 1.0 {
        return Ok(Vec::new());
    }
    let n = n as usize;
    let second = start + interval;
    let delta = second - start;
    Ok((0..n)
        .map(|k| match k {
            0 => start,
            1 => second,
            _ => start + k as f64 * delta,
        })
        .collect())
}

/// Grafo simple no dirigido en CSR.
struct Graph {
    xy: Vec<[f64; 2]>,
    offsets: Vec<usize>,
    adj: Vec<u32>,
}

impl Graph {
    fn n(&self) -> usize {
        self.xy.len()
    }

    fn neighbors(&self, v: u32) -> &[u32] {
        let v = v as usize;
        &self.adj[self.offsets[v]..self.offsets[v + 1]]
    }

    fn degree(&self, v: u32) -> usize {
        let v = v as usize;
        self.offsets[v + 1] - self.offsets[v]
    }
}

/// Suelda los extremos y arma el grafo simple (sin lazos ni aristas repetidas).
fn build_graph(segs: &[Segment], weld: f64) -> Graph {
    let mut ids: HashMap<(i64, i64), u32> = HashMap::with_capacity(segs.len());
    let mut xy: Vec<[f64; 2]> = Vec::with_capacity(segs.len());
    let mut edges: Vec<(u32, u32)> = Vec::with_capacity(segs.len());
    let mut node = |p: [f64; 3]| -> u32 {
        let key = ((p[0] / weld).round() as i64, (p[1] / weld).round() as i64);
        *ids.entry(key).or_insert_with(|| {
            xy.push([p[0], p[1]]);
            (xy.len() - 1) as u32
        })
    };
    for s in segs {
        let a = node(s[0]);
        let b = node(s[1]);
        if a != b {
            edges.push((a.min(b), a.max(b)));
        }
    }
    edges.sort_unstable();
    edges.dedup();

    let n = xy.len();
    let mut offsets = vec![0usize; n + 1];
    for &(a, b) in &edges {
        offsets[a as usize + 1] += 1;
        offsets[b as usize + 1] += 1;
    }
    for i in 0..n {
        offsets[i + 1] += offsets[i];
    }
    let mut fill = offsets.clone();
    let mut adj = vec![NONE; offsets[n]];
    for &(a, b) in &edges {
        adj[fill[a as usize]] = b;
        fill[a as usize] += 1;
        adj[fill[b as usize]] = a;
        fill[b as usize] += 1;
    }
    for v in 0..n {
        adj[offsets[v]..offsets[v + 1]].sort_unstable();
    }
    Graph { xy, offsets, adj }
}

/// Memoria de trabajo de [`polylines`]: grafo «activo» = el grafo menos los nodos podados.
struct Active {
    /// Nodos podados (fuera del núcleo 2).
    removed: Vec<bool>,
    /// Grado dentro del grafo activo.
    deg: Vec<u32>,
}

impl Active {
    fn neighbors<'a>(&'a self, g: &'a Graph, v: u32) -> impl Iterator<Item = u32> + 'a {
        g.neighbors(v).iter().copied().filter(move |&w| !self.removed[w as usize])
    }
}

/// Polilíneas de un nivel a partir de sus segmentos 3D.
fn polylines(segs: &[Segment], opts: &ContourOptions) -> Vec<Vec<[f64; 2]>> {
    let g = build_graph(segs, opts.weld);
    let n = g.n();
    let mut out: Vec<Vec<[f64; 2]>> = Vec::new();
    let mut seen = vec![false; n];
    let mut used: HashSet<(u32, u32)> = HashSet::new();
    let mut act = Active { removed: vec![false; n], deg: vec![0; n] };

    for s in 0..n as u32 {
        if seen[s as usize] {
            continue;
        }
        // Componente conexa de `s` (nodos en orden ascendente).
        let mut comp = vec![s];
        seen[s as usize] = true;
        let mut head = 0;
        while head < comp.len() {
            let v = comp[head];
            head += 1;
            for &w in g.neighbors(v) {
                if !seen[w as usize] {
                    seen[w as usize] = true;
                    comp.push(w);
                }
            }
        }
        comp.sort_unstable();
        for &v in &comp {
            act.deg[v as usize] = g.degree(v) as u32;
        }
        if !opts.include_open {
            // Sin ciclo (E − V + 1 ≤ 0) no sale nada; con ciclo, núcleo 2 = poda iterativa de hojas.
            let edges: usize = comp.iter().map(|&v| g.degree(v)).sum::<usize>() / 2;
            if edges + 1 <= comp.len() {
                continue;
            }
            prune_leaves(&g, &comp, &mut act);
        }
        emit_chains(&g, &comp, &act, &mut used, &mut out);
    }
    out
}

/// Poda iterativa de nodos de grado 1: deja el núcleo 2 de la componente.
fn prune_leaves(g: &Graph, comp: &[u32], act: &mut Active) {
    let mut stack: Vec<u32> = comp.iter().copied().filter(|&v| act.deg[v as usize] == 1).collect();
    while let Some(v) = stack.pop() {
        act.removed[v as usize] = true;
        for &w in g.neighbors(v) {
            if !act.removed[w as usize] {
                let d = &mut act.deg[w as usize];
                *d = d.saturating_sub(1);
                if *d == 1 {
                    stack.push(w);
                }
            }
        }
    }
}

/// Cubre todas las aristas activas de la componente, una sola vez: un anillo si todo nodo activo
/// tiene grado 2; si no, una polilínea por cadena entre nodos de grado ≠ 2 (cerrada si empieza y
/// termina en el mismo nodo). Orden por índice de nodo.
fn emit_chains(g: &Graph, comp: &[u32], act: &Active, used: &mut HashSet<(u32, u32)>, out: &mut Vec<Vec<[f64; 2]>>) {
    let key = |a: u32, b: u32| (a.min(b), a.max(b));
    let alive = |v: &&u32| !act.removed[**v as usize];
    let mut anchors = comp.iter().filter(alive).filter(|&&v| act.deg[v as usize] != 2).peekable();
    if anchors.peek().is_none() {
        if let Some(&start) = comp.iter().find(|v| alive(v)) {
            out.push(walk_ring(g, act, start, comp.len()));
        }
        return;
    }
    for &a in anchors {
        for first in act.neighbors(g, a) {
            if !used.insert(key(a, first)) {
                continue;
            }
            let mut poly = vec![g.xy[a as usize]];
            let (mut prev, mut cur) = (a, first);
            loop {
                poly.push(g.xy[cur as usize]);
                if act.deg[cur as usize] != 2 {
                    break;
                }
                let Some(next) = act.neighbors(g, cur).find(|&w| w != prev) else {
                    break;
                };
                if !used.insert(key(cur, next)) {
                    break;
                }
                prev = cur;
                cur = next;
            }
            out.push(poly);
        }
    }
}

/// Anillo (todo nodo activo con grado 2) desde `start`; repite el primer punto al final.
fn walk_ring(g: &Graph, act: &Active, start: u32, len: usize) -> Vec<[f64; 2]> {
    let mut poly = Vec::with_capacity(len + 1);
    let (mut prev, mut cur) = (NONE, start);
    for _ in 0..=len {
        poly.push(g.xy[cur as usize]);
        let Some(next) = act.neighbors(g, cur).find(|&w| w != prev) else {
            break;
        };
        prev = cur;
        cur = next;
        if cur == start {
            poly.push(g.xy[start as usize]);
            break;
        }
    }
    poly
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Pirámide de base cuadrada (ápice en z = 10, base en z = 0 con semilado 10).
    fn pyramid() -> Mesh {
        Mesh {
            vertices: vec![0.0, 0.0, 10.0, -10.0, -10.0, 0.0, 10.0, -10.0, 0.0, 10.0, 10.0, 0.0, -10.0, 10.0, 0.0],
            faces: vec![0, 1, 2, 0, 2, 3, 0, 3, 4, 0, 4, 1],
            size_bytes: 0,
        }
    }

    /// Plano inclinado `z = x` sobre `[0,10]²` (dos triángulos).
    fn ramp() -> Mesh {
        Mesh {
            vertices: vec![0.0, 0.0, 0.0, 10.0, 0.0, 10.0, 10.0, 10.0, 10.0, 0.0, 10.0, 0.0],
            faces: vec![0, 1, 2, 0, 2, 3],
            size_bytes: 0,
        }
    }

    fn len(p: &[[f64; 2]]) -> f64 {
        p.windows(2).map(|w| (w[1][0] - w[0][0]).hypot(w[1][1] - w[0][1])).sum()
    }

    #[test]
    fn levels_follow_numpy_arange() {
        // np.arange(np.floor(3603.375/2)*2, 3657.078125+2, 2) → 3602 … 3658 (29 valores)
        let l = levels(3603.375, 3657.078125, 2.0).unwrap();
        assert_eq!((l.len(), l[0], l[28]), (29, 3602.0, 3658.0));
        // np.arange(3600, 3672.078125, 15) = [3600, 3615, 3630, 3645, 3660]
        assert_eq!(levels(3603.375, 3657.078125, 15.0).unwrap(), vec![3600.0, 3615.0, 3630.0, 3645.0, 3660.0]);
        // Nivel negativo: floor hacia −∞.
        assert_eq!(levels(-3.0, 3.0, 2.0).unwrap(), vec![-4.0, -2.0, 0.0, 2.0, 4.0]);
    }

    #[test]
    fn pyramid_gives_closed_rings_at_base_and_midheight() {
        let set = contours(&pyramid(), 5.0, FpMode::DEFAULT).unwrap();
        let zs: Vec<f64> = set.lines.iter().map(|l| l.elevation).collect();
        assert_eq!(zs, vec![0.0, 5.0]); // el nivel 10 solo toca el ápice
        assert_eq!((set.elevation_min, set.elevation_max, set.interval), (0.0, 10.0, 5.0));
        assert_eq!(set.bounds.xmin, -10.0);
        let base = &set.lines[0].segments;
        let mid = &set.lines[1].segments;
        assert_eq!((base.len(), mid.len()), (1, 1));
        assert_eq!(base[0].len(), 5);
        assert_eq!(base[0].first(), base[0].last());
        assert!((len(&base[0]) - 80.0).abs() < 1e-9);
        assert!((len(&mid[0]) - 40.0).abs() < 1e-9);
    }

    #[test]
    fn open_curves_only_with_include_open() {
        let m = ramp();
        let heritage = contours(&m, 5.0, FpMode::DEFAULT).unwrap();
        assert!(heritage.lines.is_empty(), "la ruta heredada descarta las curvas abiertas");
        let all = contours_with(&m, 5.0, FpMode::DEFAULT, &ContourOptions { include_open: true, ..Default::default() })
            .unwrap();
        // Nivel 0: la arista x = 0 está sobre el plano (una cadena de 2 puntos); nivel 5: la recta x = 5.
        let zs: Vec<f64> = all.lines.iter().map(|l| l.elevation).collect();
        assert_eq!(zs, vec![0.0, 5.0]);
        assert_eq!(all.lines[0].segments, vec![vec![[0.0, 0.0], [0.0, 10.0]]]);
        let polys = &all.lines[1].segments;
        assert_eq!(polys.len(), 1);
        assert_eq!(polys[0].len(), 3);
        assert!((len(&polys[0]) - 10.0).abs() < 1e-9);
        assert_ne!(polys[0].first(), polys[0].last());
    }

    #[test]
    fn welding_joins_endpoints_that_differ_by_less_than_the_grid() {
        // Anillo roto en cuatro tramos cuyos extremos difieren 2e-6 m (< la rejilla de 1e-5).
        let e = 2e-6;
        let segs: Vec<Segment> = vec![
            [[0.0, 0.0, 1.0], [1.0, 0.0, 1.0]],
            [[1.0 + e, 0.0, 1.0], [1.0, 1.0, 1.0]],
            [[1.0, 1.0 + e, 1.0], [0.0, 1.0, 1.0]],
            [[0.0, 1.0 - e, 1.0], [0.0, e, 1.0]],
        ];
        let p = polylines(&segs, &ContourOptions::default());
        assert_eq!(p.len(), 1);
        assert_eq!(p[0].len(), 5);
        assert_eq!(p[0].first(), p[0].last());
        // Con una soldadura más fina que la separación no se cierra y la ruta heredada lo omite.
        let fine = polylines(&segs, &ContourOptions { weld: 1e-8, include_open: false });
        assert!(fine.is_empty());
        // Una separación de 2e-4 m solo se suelda con la rejilla gruesa de 1e-3.
        let e = 2e-4;
        let gap: Vec<Segment> = vec![
            [[0.0, 0.0, 1.0], [1.0, 0.0, 1.0]],
            [[1.0 + e, 0.0, 1.0], [1.0, 1.0, 1.0]],
            [[1.0, 1.0 + e, 1.0], [0.0, 1.0, 1.0]],
            [[0.0, 1.0 - e, 1.0], [0.0, e, 1.0]],
        ];
        assert!(polylines(&gap, &ContourOptions::default()).is_empty());
        assert_eq!(polylines(&gap, &ContourOptions { weld: 1e-3, include_open: false }).len(), 1);
    }

    #[test]
    fn figure_eight_gives_two_cycles_and_two_chains() {
        // Dos cuadrados que comparten el vértice (1,1): nodo de grado 4 ⇒ 2 ciclos.
        let sq = |x: f64, y: f64| -> Vec<Segment> {
            let p = [[x, y, 0.0], [x + 1.0, y, 0.0], [x + 1.0, y + 1.0, 0.0], [x, y + 1.0, 0.0]];
            (0..4).map(|i| [p[i], p[(i + 1) % 4]]).collect()
        };
        let mut segs = sq(0.0, 0.0);
        segs.extend(sq(1.0, 1.0));
        let cyc = polylines(&segs, &ContourOptions::default());
        assert_eq!(cyc.len(), 2);
        assert!(cyc.iter().all(|p| p.len() == 5 && p.first() == p.last()));
        assert!((cyc.iter().map(|p| len(p)).sum::<f64>() - 8.0).abs() < 1e-12);
        let chains = polylines(&segs, &ContourOptions { include_open: true, ..Default::default() });
        // Dos cadenas cerradas que parten del nodo de grado 4: las 8 aristas una sola vez.
        assert_eq!(chains.len(), 2);
        assert!((chains.iter().map(|p| len(p)).sum::<f64>() - 8.0).abs() < 1e-12);
    }

    /// Dos cuadrados unidos por un puente de 1 m, con un tramo colgante de 2 m en el primero.
    fn dumbbell_with_tail() -> Vec<Segment> {
        let sq = |x: f64, y: f64| -> Vec<Segment> {
            let p = [[x, y, 0.0], [x + 1.0, y, 0.0], [x + 1.0, y + 1.0, 0.0], [x, y + 1.0, 0.0]];
            (0..4).map(|i| [p[i], p[(i + 1) % 4]]).collect()
        };
        let mut segs = sq(0.0, 0.0);
        segs.extend(sq(2.0, 0.0));
        segs.push([[1.0, 0.0, 0.0], [2.0, 0.0, 0.0]]); // puente entre ambos ciclos
        segs.push([[0.0, 1.0, 0.0], [0.0, 2.0, 0.0]]); // tramo colgante (hoja en (0,2))
        segs.push([[0.0, 2.0, 0.0], [0.0, 3.0, 0.0]]);
        segs
    }

    #[test]
    fn core2_includes_bridges_between_cycles_and_drops_dangling_tails() {
        let segs = dumbbell_with_tail();
        let default = polylines(&segs, &ContourOptions::default());
        // Dos ciclos de 4 m + puente de 1 m; la cola de 2 m queda fuera. Cada arista una vez.
        let total: f64 = default.iter().map(|p| len(p)).sum();
        assert!((total - 9.0).abs() < 1e-12, "longitud {total}");
        assert_eq!(default.len(), 3); // lazo en (1,0), puente, lazo en (2,0)
        assert_eq!(default.iter().filter(|p| p.first() == p.last()).count(), 2);
        assert!(default.iter().all(|p| p.iter().all(|q| q[1] <= 1.0)), "sin tramos colgantes");
        // Determinista.
        assert_eq!(default, polylines(&segs, &ContourOptions::default()));
        // include_open cubre además la cola: 9 + 2 m, cada arista una vez.
        let all = polylines(&segs, &ContourOptions { include_open: true, ..Default::default() });
        let total: f64 = all.iter().map(|p| len(p)).sum();
        assert!((total - 11.0).abs() < 1e-12, "longitud {total}");
    }

    #[test]
    fn components_without_a_cycle_vanish_unless_include_open() {
        // Un cuadrado aislado y, aparte, un árbol en T (sin ciclos).
        let mut segs: Vec<Segment> = vec![
            [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0]],
            [[1.0, 0.0, 0.0], [1.0, 1.0, 0.0]],
            [[1.0, 1.0, 0.0], [0.0, 1.0, 0.0]],
            [[0.0, 1.0, 0.0], [0.0, 0.0, 0.0]],
        ];
        segs.extend([
            [[10.0, 0.0, 0.0], [11.0, 0.0, 0.0]],
            [[11.0, 0.0, 0.0], [12.0, 0.0, 0.0]],
            [[11.0, 0.0, 0.0], [11.0, 1.0, 0.0]],
        ]);
        let d = polylines(&segs, &ContourOptions::default());
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].len(), 5);
        let o = polylines(&segs, &ContourOptions { include_open: true, ..Default::default() });
        assert_eq!(o.len(), 1 + 3); // el anillo + 3 ramas del árbol
    }

    #[test]
    fn duplicate_and_zero_length_segments_are_ignored() {
        let a = [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0]];
        let b = [[1.0, 0.0, 0.0], [1.0, 1.0, 0.0]];
        let c = [[1.0, 1.0, 0.0], [0.0, 0.0, 0.0]];
        let zero = [[0.5, 0.5, 0.0], [0.5, 0.5, 0.0]];
        let p = polylines(&[a, b, c, a, [a[1], a[0]], zero], &ContourOptions::default());
        assert_eq!(p.len(), 1);
        assert_eq!(p[0].len(), 4);
    }

    #[test]
    fn invalid_inputs_return_errors_instead_of_panicking() {
        let m = pyramid();
        for bad in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            assert_eq!(contours(&m, bad, FpMode::DEFAULT).unwrap_err(), ContourError::InvalidInterval);
        }
        assert_eq!(
            contours_with(&m, 1.0, FpMode::DEFAULT, &ContourOptions { weld: 0.0, include_open: false }).unwrap_err(),
            ContourError::InvalidWeld
        );
        let empty = Mesh { vertices: vec![], faces: vec![], size_bytes: 0 };
        assert_eq!(contours(&empty, 1.0, FpMode::DEFAULT).unwrap_err(), ContourError::EmptyMesh);
        let bad_index = Mesh { faces: vec![0, 1, 9], ..pyramid() };
        assert!(matches!(contours(&bad_index, 1.0, FpMode::DEFAULT), Err(ContourError::InvalidMesh(_))));
        let bad_len = Mesh { vertices: vec![0.0; 10], faces: vec![0, 1, 2], size_bytes: 0 };
        assert!(matches!(contours(&bad_len, 1.0, FpMode::DEFAULT), Err(ContourError::InvalidMesh(_))));
        let mut nan = pyramid();
        nan.vertices[2] = f64::NAN;
        assert!(matches!(contours(&nan, 1.0, FpMode::DEFAULT), Err(ContourError::InvalidMesh(_))));
        // 10 m de relieve con intervalo 1e-9 ⇒ demasiados niveles.
        assert!(matches!(contours(&m, 1e-9, FpMode::DEFAULT), Err(ContourError::TooManyLevels { .. })));
        assert!(!ContourError::TooManyLevels { levels: 1e9 }.to_string().is_empty());
    }

    #[test]
    fn plane_failure_is_propagated_with_the_level() {
        // Cara «básica» con una arista paralela al plano (ver plane.rs): 1e6 m de arista.
        let mesh = Mesh {
            vertices: vec![1e6, 0.0, -2e-8, -1e6, 0.0, -2e-8, 0.0, 0.0, 2e-8],
            faces: vec![0, 1, 2],
            size_bytes: 0,
        };
        let err = contours(&mesh, 1.0, FpMode::DEFAULT).unwrap_err();
        assert!(matches!(
            err,
            ContourError::Plane { elevation, source: PlaneError::BasicInvalid { face: 0 } } if elevation == 0.0
        ));
        assert!(err.to_string().contains("nivel 0"));
    }
}
