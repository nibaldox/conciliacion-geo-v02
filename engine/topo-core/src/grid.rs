//! Grilla de planta `plan-grid.v1` (contrato TPG1): misma regla que `_rasterise` y
//! `plan_grid_spec` de `core/report_surface.py`.
//!
//! * [`plan_grid_spec`] calcula la rejilla (celda mínima de 0,5 m en pasos de 0,01 m que cabe en
//!   `max_nodes`) igual que Python, incluido el redondeo `round(cell, 6)`.
//! * [`plan_grid`] rasteriza: cada nodo toma el **mayor** `z` interpolado linealmente de los
//!   triángulos que lo cubren en planta (tolerancia `1e-9` en coordenadas de índice), `NaN` sin
//!   cobertura; los triángulos sin área en planta (verticales) y los no finitos se omiten.
//!
//! Las cuentas se hacen en `f64` con las mismas operaciones y orden que NumPy; solo el resultado
//! final baja a `f32` (formato TPG1). Sin `panic` alcanzable: las entradas inválidas son `Err`.

use crate::stl::Mesh;

const MIN_CELL_M: f64 = 0.5;
const CELL_STEP_M: f64 = 0.01;
const INSIDE_TOLERANCE: f64 = 1e-9;
const MIN_PLAN_AREA: f64 = 1e-12;
/// Tope de nodos que `plan_grid` acepta (el contrato usa 250 000; esto solo evita reservas absurdas).
pub const MAX_GRID_NODES: usize = 1 << 22;

/// Rejilla compartida entre servidor y navegador: el nodo `(i, j)` está en
/// `(x0 + i·cell_m, y0 + j·cell_m)`; `z` va por filas con `y` creciente.
#[derive(Debug, Clone, PartialEq)]
pub struct GridSpec {
    pub x0: f64,
    pub y0: f64,
    pub cell_m: f64,
    pub nx: usize,
    pub ny: usize,
    /// `[xmin, ymin, xmax, ymax]`.
    pub bounds: [f64; 4],
    pub max_nodes: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GridError {
    /// Origen, celda, tamaño o límites inválidos, o más de [`MAX_GRID_NODES`] nodos.
    InvalidSpec,
    /// Longitudes que no son múltiplo de 3 o un índice de cara fuera de los vértices.
    InvalidMesh,
    /// No hubo memoria para la grilla.
    OutOfMemory,
}

impl std::fmt::Display for GridError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            GridError::InvalidSpec => write!(f, "rejilla de planta inválida"),
            GridError::InvalidMesh => write!(f, "malla inválida para la grilla de planta"),
            GridError::OutOfMemory => write!(f, "memoria insuficiente para la grilla de planta"),
        }
    }
}

impl std::error::Error for GridError {}

/// `int(floor(span / cell + 1e-9)) + 1` (saturando; un `span` inválido da 1).
fn node_count(span: f64, cell: f64) -> u64 {
    let n = (span / cell + 1e-9).floor();
    if n.is_nan() || n < 0.0 {
        1
    } else {
        (n as u64).saturating_add(1)
    }
}

/// `round(cell, 6)` de Python (redondeo decimal exacto, empates al par).
fn round6(cell: f64) -> f64 {
    format!("{cell:.6}").parse().unwrap_or(cell)
}

/// `_grid_cell`: `None` si el cálculo no es finito.
fn grid_cell(width: f64, height: f64, max_nodes: usize) -> Option<f64> {
    let budget = max_nodes.max(1) as u64;
    let area = width * height;
    let perimeter = width + height;
    let mut cell = if budget <= 1 {
        width.max(height) * 2.0 + 1.0
    } else if area > 0.0 {
        let inverse = (-perimeter + (perimeter * perimeter + 4.0 * area * (budget - 1) as f64).sqrt()) / (2.0 * area);
        1.0 / inverse
    } else if perimeter > 0.0 {
        perimeter / (budget - 1) as f64
    } else {
        MIN_CELL_M
    };
    cell = MIN_CELL_M.max((cell / CELL_STEP_M - 1e-9).ceil() * CELL_STEP_M);
    while u128::from(node_count(width, cell)) * u128::from(node_count(height, cell)) > u128::from(budget) {
        let next = cell + CELL_STEP_M;
        if !next.is_finite() || next == cell {
            return None;
        }
        cell = next;
    }
    cell.is_finite().then(|| round6(cell))
}

/// `plan_grid_spec`: `None` sin límites, con límites no finitos, invertidos o inmanejables.
pub fn plan_grid_spec(bounds: Option<[f64; 4]>, max_nodes: usize) -> Option<GridSpec> {
    let [xmin, ymin, xmax, ymax] = bounds?;
    if ![xmin, ymin, xmax, ymax].iter().all(|v| v.is_finite()) || xmax < xmin || ymax < ymin {
        return None;
    }
    let (width, height) = (xmax - xmin, ymax - ymin);
    if !width.is_finite() || !height.is_finite() {
        return None;
    }
    let cell = grid_cell(width, height, max_nodes)?;
    Some(GridSpec {
        x0: xmin,
        y0: ymin,
        cell_m: cell,
        nx: usize::try_from(node_count(width, cell)).ok()?,
        ny: usize::try_from(node_count(height, cell)).ok()?,
        bounds: [xmin, ymin, xmax, ymax],
        max_nodes,
    })
}

/// Las tres esquinas `(x, y, z)` de la cara `f` si es utilizable (índices válidos y coordenadas finitas).
fn corners(mesh: &Mesh, f: usize) -> Option<[[f64; 3]; 3]> {
    let idx = mesh.faces.get(3 * f..3 * f + 3)?;
    let mut out = [[0.0; 3]; 3];
    for (k, &i) in idx.iter().enumerate() {
        let p = mesh.vertices.get(3 * i as usize..3 * i as usize + 3)?;
        if !p.iter().all(|c| c.is_finite()) {
            return None;
        }
        out[k] = [p[0], p[1], p[2]];
    }
    Some(out)
}

/// Límites `[xmin, ymin, xmax, ymax]` de las caras utilizables (los de `plan_surface_from_mesh`
/// con `bounds=None`); `None` si no hay ninguna.
pub fn mesh_plan_bounds(mesh: &Mesh) -> Option<[f64; 4]> {
    let mut b = [f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY];
    let mut any = false;
    for f in 0..mesh.faces.len() / 3 {
        if let Some(c) = corners(mesh, f) {
            any = true;
            for p in c {
                b = [b[0].min(p[0]), b[1].min(p[1]), b[2].max(p[0]), b[3].max(p[1])];
            }
        }
    }
    any.then_some(b)
}

fn validate(mesh: &Mesh, spec: &GridSpec) -> Result<usize, GridError> {
    let finite = [spec.x0, spec.y0, spec.cell_m].iter().chain(spec.bounds.iter()).all(|v| v.is_finite());
    if !finite || spec.cell_m <= 0.0 || spec.nx < 1 || spec.ny < 1 {
        return Err(GridError::InvalidSpec);
    }
    let nodes = spec.nx.checked_mul(spec.ny).filter(|n| *n <= MAX_GRID_NODES).ok_or(GridError::InvalidSpec)?;
    let n_vertices = mesh.vertices.len() / 3;
    if mesh.vertices.len() % 3 != 0 || mesh.faces.len() % 3 != 0 || mesh.faces.iter().any(|&i| i as usize >= n_vertices) {
        return Err(GridError::InvalidMesh);
    }
    Ok(nodes)
}

/// Grilla `ny × nx` (fila = `y` creciente) con el mayor `z` de las caras que cubren cada nodo;
/// `NaN` sin cobertura. Solo se consideran las caras que intersecan `spec.bounds`.
///
/// A diferencia de `plan_surface_from_mesh`, una grilla sin ningún nodo cubierto se devuelve
/// completa en `NaN`; quien la use decide (`plan_surface_from_grid` la trata como `None`).
pub fn plan_grid(mesh: &Mesh, spec: &GridSpec) -> Result<Vec<f32>, GridError> {
    let nodes = validate(mesh, spec)?;
    let mut z: Vec<f64> = Vec::new();
    z.try_reserve_exact(nodes).map_err(|_| GridError::OutOfMemory)?;
    z.resize(nodes, f64::NAN);

    let (nx, ny) = (spec.nx, spec.ny);
    let (nxf, nyf) = (nx as f64, ny as f64);
    let [bxmin, bymin, bxmax, bymax] = spec.bounds;
    let cell = spec.cell_m;

    for f in 0..mesh.faces.len() / 3 {
        let Some(c) = corners(mesh, f) else { continue };
        let (xs, ys) = ([c[0][0], c[1][0], c[2][0]], [c[0][1], c[1][1], c[2][1]]);
        let (x_min, x_max) = (xs[0].min(xs[1]).min(xs[2]), xs[0].max(xs[1]).max(xs[2]));
        let (y_min, y_max) = (ys[0].min(ys[1]).min(ys[2]), ys[0].max(ys[1]).max(ys[2]));
        if !(x_max >= bxmin && x_min <= bxmax && y_max >= bymin && y_min <= bymax) {
            continue;
        }
        let u = [(xs[0] - spec.x0) / cell, (xs[1] - spec.x0) / cell, (xs[2] - spec.x0) / cell];
        let v = [(ys[0] - spec.y0) / cell, (ys[1] - spec.y0) / cell, (ys[2] - spec.y0) / cell];
        let (u_min, u_max) = (u[0].min(u[1]).min(u[2]), u[0].max(u[1]).max(u[2]));
        let (v_min, v_max) = (v[0].min(v[1]).min(v[2]), v[0].max(v[1]).max(v[2]));
        let iu0 = (u_min - INSIDE_TOLERANCE).ceil().clamp(0.0, nxf) as i64;
        let iu1 = (u_max + INSIDE_TOLERANCE).floor().clamp(-1.0, nxf - 1.0) as i64;
        let iv0 = (v_min - INSIDE_TOLERANCE).ceil().clamp(0.0, nyf) as i64;
        let iv1 = (v_max + INSIDE_TOLERANCE).floor().clamp(-1.0, nyf - 1.0) as i64;
        if iu1 < iu0 || iv1 < iv0 {
            continue;
        }

        let (ax, ay) = (u[0], v[0]);
        let (e1x, e1y) = (u[1] - ax, v[1] - ay);
        let (e2x, e2y) = (u[2] - ax, v[2] - ay);
        let det = e1x * e2y - e2x * e1y;
        if det.is_nan() || det.abs() <= MIN_PLAN_AREA {
            continue;
        }
        let z0 = c[0][2];
        let dz1 = c[1][2] - z0;
        let dz2 = c[2][2] - z0;

        for jv in iv0..=iv1 {
            let pv = jv as f64 - ay;
            for ju in iu0..=iu1 {
                let pu = ju as f64 - ax;
                let w1 = (pu * e2y - e2x * pv) / det;
                let w2 = (e1x * pv - pu * e1y) / det;
                if w1 >= -INSIDE_TOLERANCE && w2 >= -INSIDE_TOLERANCE && w1 + w2 <= 1.0 + INSIDE_TOLERANCE {
                    let value = z0 + w1 * dz1 + w2 * dz2;
                    if let Some(slot) = z.get_mut(jv as usize * nx + ju as usize) {
                        // `f64::max` ignora NaN, como `np.fmax`.
                        *slot = slot.max(value);
                    }
                }
            }
        }
    }

    // TPG1 es f32 y rechaza ±Inf: un z que no cabe en f32 queda sin cobertura.
    Ok(z.into_iter()
        .map(|v| {
            let s = v as f32;
            if s.is_finite() {
                s
            } else {
                f32::NAN
            }
        })
        .collect())
}
