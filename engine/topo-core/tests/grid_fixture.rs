//! Grilla de planta contra `plan_grid_spec` / `plan_surface_from_mesh` de Python.

use std::path::PathBuf;
use std::time::Instant;

use topo_core::grid::{mesh_plan_bounds, plan_grid, plan_grid_spec, GridError, GridSpec};
use topo_core::stl::{Mesh, StlBuilder};

fn fixture_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/topo_local")
}

fn load_stl(bytes: &[u8]) -> Mesh {
    let mut b = StlBuilder::new(bytes.len() as u64);
    b.push(bytes).unwrap();
    b.finish().unwrap()
}

fn f(v: &serde_json::Value) -> f64 {
    v.as_f64().unwrap()
}

fn bounds_of(v: &serde_json::Value) -> [f64; 4] {
    let a = v.as_array().unwrap();
    [f(&a[0]), f(&a[1]), f(&a[2]), f(&a[3])]
}

fn spec_of(v: &serde_json::Value) -> GridSpec {
    GridSpec {
        x0: f(&v["x0"]),
        y0: f(&v["y0"]),
        cell_m: f(&v["cell_m"]),
        nx: v["nx"].as_u64().unwrap() as usize,
        ny: v["ny"].as_u64().unwrap() as usize,
        bounds: bounds_of(&v["bounds"]),
        max_nodes: v["max_nodes"].as_u64().unwrap() as usize,
    }
}

/// Cifras de la comparación: nodos, diferencias de máscara, `max|Δz|` donde ambos son finitos.
struct Cmp {
    nodes: usize,
    mask_diff: usize,
    max_dz: f64,
    n_nan_got: usize,
    n_nan_want: usize,
}

impl Cmp {
    fn mask_equal_fraction(&self) -> f64 {
        1.0 - self.mask_diff as f64 / self.nodes as f64
    }
}

fn compare(got: &[f32], want: &[Option<f64>]) -> Cmp {
    assert_eq!(got.len(), want.len());
    let mut c = Cmp { nodes: got.len(), mask_diff: 0, max_dz: 0.0, n_nan_got: 0, n_nan_want: 0 };
    for (g, w) in got.iter().zip(want) {
        c.n_nan_got += g.is_nan() as usize;
        c.n_nan_want += w.is_none() as usize;
        match (g.is_nan(), w) {
            (false, Some(w)) => c.max_dz = c.max_dz.max((f64::from(*g) - w).abs()),
            (true, None) => {}
            _ => c.mask_diff += 1,
        }
    }
    c
}

fn assert_parity(name: &str, c: &Cmp) {
    eprintln!(
        "grid {name}: {} nodos, NaN {} (Rust) vs {} (Python), máscara distinta en {} ({:.4} % iguales), max|Δz|={:e}",
        c.nodes,
        c.n_nan_got,
        c.n_nan_want,
        c.mask_diff,
        100.0 * c.mask_equal_fraction(),
        c.max_dz
    );
    assert!(c.mask_equal_fraction() >= 0.999, "{name}: máscara NaN igual en solo {:.4} %", 100.0 * c.mask_equal_fraction());
    assert!(c.max_dz <= 1e-3, "{name}: max|Δz|={:e} > 1e-3", c.max_dz);
}

fn small() -> (Mesh, serde_json::Value) {
    let mesh = load_stl(&std::fs::read(fixture_dir().join("pit_small.stlbin")).unwrap());
    let doc = serde_json::from_str(&std::fs::read_to_string(fixture_dir().join("oracle_grid_small.json")).unwrap()).unwrap();
    (mesh, doc)
}

fn z_of(entry: &serde_json::Value) -> Vec<Option<f64>> {
    entry["z"].as_array().unwrap().iter().map(|v| v.as_f64()).collect()
}

fn entry<'a>(doc: &'a serde_json::Value, name: &str) -> &'a serde_json::Value {
    doc["grids"].as_array().unwrap().iter().find(|g| g["name"] == name).unwrap()
}

#[test]
fn grid_spec_matches_python_for_every_oracle_entry() {
    let (mesh, doc) = small();
    for g in doc["grids"].as_array().unwrap() {
        let name = g["name"].as_str().unwrap();
        let max_nodes = g["max_nodes"].as_u64().unwrap() as usize;
        let bounds = if name == "mesh_bounds" { mesh_plan_bounds(&mesh) } else { g["bounds_input"].as_array().map(|_| bounds_of(&g["bounds_input"])) };
        let got = plan_grid_spec(bounds, max_nodes);
        let want = if g["spec"].is_null() { None } else { Some(spec_of(&g["spec"])) };
        assert_eq!(got, want, "{name}");
    }
}

#[test]
fn grid_spec_edge_cases_match_python_values() {
    // Valores de `plan_grid_spec` de Python: (límites, max_nodes) → (cell_m, nx, ny).
    let cases: [([f64; 4], usize, f64, usize, usize); 9] = [
        ([0.0, 0.0, 100.0, 100.0], 1, 201.0, 1, 1),
        ([0.0, 0.0, 100.0, 100.0], 0, 201.0, 1, 1),
        ([0.0, 0.0, 100.0, 100.0], 2, 241.43, 1, 1),
        ([5.0, 5.0, 5.0, 5.0], 100, 0.5, 1, 1),
        ([0.0, 0.0, 100.0, 0.0], 50, 2.05, 49, 1),
        ([0.0, 0.0, 0.0, 100.0], 7, 16.67, 1, 6),
        ([0.0, 0.0, 10.0, 10.0], 250_000, 0.5, 21, 21),
        ([1000.123, 2000.456, 1500.789, 2600.1], 250_000, 1.1, 456, 546),
        ([0.0, 0.0, 1.0, 1.0], 1_000_000_000, 0.5, 3, 3),
    ];
    for (b, max_nodes, cell, nx, ny) in cases {
        let s = plan_grid_spec(Some(b), max_nodes).unwrap_or_else(|| panic!("{b:?}"));
        assert_eq!((s.cell_m, s.nx, s.ny), (cell, nx, ny), "{b:?} {max_nodes}");
        assert_eq!((s.x0, s.y0, s.bounds, s.max_nodes), (b[0], b[1], b, max_nodes));
    }
}

#[test]
fn grid_spec_is_none_without_bounds_or_with_invalid_bounds() {
    assert_eq!(plan_grid_spec(None, 6000), None);
    assert_eq!(plan_grid_spec(Some([3.0, 3.0, 2.0, 5.0]), 10), None);
    assert_eq!(plan_grid_spec(Some([0.0, 0.0, f64::NAN, 5.0]), 10), None);
    assert_eq!(plan_grid_spec(Some([0.0, 0.0, f64::INFINITY, 5.0]), 10), None);
    assert_eq!(plan_grid_spec(Some([-f64::MAX, 0.0, f64::MAX, 5.0]), 10), None);
}

#[test]
fn grid_small_matches_plan_surface_from_mesh() {
    let (mesh, doc) = small();
    for name in ["sections_bounds", "mesh_bounds"] {
        let g = entry(&doc, name);
        let spec = spec_of(&g["spec"]);
        let got = plan_grid(&mesh, &spec).unwrap();
        let want = z_of(g);
        assert_eq!(got.len(), spec.nx * spec.ny);
        assert!(want.iter().any(|v| v.is_some()) && want.iter().any(|v| v.is_none()), "{name}: el oráculo debe mezclar nodos con y sin cobertura");
        assert_parity(name, &compare(&got, &want));
    }
}

#[test]
fn grid_without_coverage_is_all_nan() {
    let (mesh, doc) = small();
    let g = entry(&doc, "no_coverage");
    assert!(g["z"].is_null());
    let spec = spec_of(&g["spec"]);
    let got = plan_grid(&mesh, &spec).unwrap();
    assert_eq!(got.len(), spec.nx * spec.ny);
    assert!(got.iter().all(|v| v.is_nan()));
}

#[test]
fn grid_vertical_triangles_are_skipped_and_highest_z_wins() {
    // Cara 0: triángulo plano z = 10 + 2·(x−0)/10 ; cara 1: encima, z = 20 ; cara 2: vertical (plano x = 5).
    let mesh = Mesh {
        vertices: vec![
            0.0, 0.0, 10.0, 10.0, 0.0, 12.0, 0.0, 10.0, 10.0, // 0..2
            0.0, 0.0, 20.0, 10.0, 0.0, 20.0, 0.0, 10.0, 20.0, // 3..5
            5.0, 0.0, 99.0, 5.0, 10.0, 99.0, 5.0, 5.0, 50.0, // 6..8 (x constante)
        ],
        faces: vec![0, 1, 2, 3, 4, 5, 6, 7, 8],
        size_bytes: 0,
    };
    let spec = plan_grid_spec(Some([0.0, 0.0, 10.0, 10.0]), 250_000).unwrap();
    let z = plan_grid(&mesh, &spec).unwrap();
    let at = |x: f64, y: f64| z[(y / spec.cell_m).round() as usize * spec.nx + (x / spec.cell_m).round() as usize];
    assert_eq!(at(0.0, 0.0), 20.0); // la cara alta gana
    assert_eq!(at(2.0, 2.0), 20.0);
    assert!(at(9.0, 9.0).is_nan()); // fuera de ambos triángulos (x + y > 10)
    // Sin la cara alta, la interpolación lineal de la cara 0 y la vertical omitida.
    let only_low = Mesh { vertices: mesh.vertices.clone(), faces: vec![0, 1, 2, 6, 7, 8], size_bytes: 0 };
    let z = plan_grid(&only_low, &spec).unwrap();
    let at = |x: f64, y: f64| z[(y / spec.cell_m).round() as usize * spec.nx + (x / spec.cell_m).round() as usize];
    assert!((at(5.0, 2.0) - 11.0).abs() < 1e-6, "{}", at(5.0, 2.0));
    assert!((at(0.0, 0.0) - 10.0).abs() < 1e-6);
}

#[test]
fn grid_invalid_inputs_are_errors_not_panics() {
    let (mesh, doc) = small();
    let good = spec_of(&entry(&doc, "sections_bounds")["spec"]);
    for bad in [
        GridSpec { nx: 0, ..good.clone() },
        GridSpec { ny: 0, ..good.clone() },
        GridSpec { cell_m: 0.0, ..good.clone() },
        GridSpec { cell_m: -1.0, ..good.clone() },
        GridSpec { cell_m: f64::NAN, ..good.clone() },
        GridSpec { x0: f64::INFINITY, ..good.clone() },
        GridSpec { nx: usize::MAX, ny: 2, ..good.clone() },
        GridSpec { nx: 1 << 20, ny: 1 << 20, ..good.clone() },
    ] {
        assert_eq!(plan_grid(&mesh, &bad), Err(GridError::InvalidSpec), "{bad:?}");
    }
    let broken = Mesh { vertices: vec![0.0, 0.0, 0.0], faces: vec![0, 1, 2], size_bytes: 0 };
    assert_eq!(plan_grid(&broken, &good), Err(GridError::InvalidMesh));
    let ragged = Mesh { vertices: vec![0.0; 4], faces: vec![0, 0], size_bytes: 0 };
    assert_eq!(plan_grid(&ragged, &good), Err(GridError::InvalidMesh));
}

#[test]
fn grid_mesh_with_non_finite_vertex_skips_only_that_triangle() {
    let mesh = Mesh {
        vertices: vec![
            0.0, 0.0, 1.0, 10.0, 0.0, 1.0, 0.0, 10.0, 1.0, // triángulo bueno
            f64::NAN, 0.0, 1.0, 10.0, 10.0, 5.0, 10.0, 0.0, 5.0, // con NaN
        ],
        faces: vec![0, 1, 2, 3, 4, 5],
        size_bytes: 0,
    };
    let spec = plan_grid_spec(Some([0.0, 0.0, 10.0, 10.0]), 1000).unwrap();
    let z = plan_grid(&mesh, &spec).unwrap();
    assert_eq!(z[0], 1.0);
    assert!(z.iter().all(|v| v.is_nan() || *v == 1.0));
    assert_eq!(mesh_plan_bounds(&mesh), Some([0.0, 0.0, 10.0, 10.0]));
}

/// Real: `TOPO_REAL_DIR` con `topo.stl`, `grid_real.json`/`grid_real.f64` (spec por defecto,
/// `gen_grid_oracle.py`) y `oracle_real.json`/`oracle_real.bin` (grilla de las secciones, 399×612).
/// Ejecutar con `--release`.
#[test]
#[ignore]
fn grid_real_topography_matches_python() {
    let dir = PathBuf::from(std::env::var("TOPO_REAL_DIR").expect("define TOPO_REAL_DIR con topo.stl y grid_real.*"));
    let bytes = std::fs::read(dir.join("topo.stl")).unwrap();
    let t = Instant::now();
    let mesh = load_stl(&bytes);
    eprintln!("grid real: STL {} caras en {:?}", mesh.n_faces(), t.elapsed());

    // (a) spec por defecto (límites de la malla, 250 000 nodos).
    let doc: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(dir.join("grid_real.json")).unwrap()).unwrap();
    let bounds = mesh_plan_bounds(&mesh).unwrap();
    assert_eq!(bounds, bounds_of(&doc["bounds"]), "límites de la malla");
    let spec = plan_grid_spec(Some(bounds), doc["max_nodes"].as_u64().unwrap() as usize).unwrap();
    assert_eq!(
        (spec.x0, spec.y0, spec.cell_m, spec.nx, spec.ny),
        (f(&doc["x0"]), f(&doc["y0"]), f(&doc["cell_m"]), doc["nx"].as_u64().unwrap() as usize, doc["ny"].as_u64().unwrap() as usize)
    );
    let raw = std::fs::read(dir.join("grid_real.f64")).unwrap();
    let want: Vec<Option<f64>> = raw
        .chunks_exact(8)
        .map(|c| f64::from_le_bytes(c.try_into().unwrap()))
        .map(|v| if v.is_nan() { None } else { Some(v) })
        .collect();
    let t = Instant::now();
    let got = plan_grid(&mesh, &spec).unwrap();
    eprintln!("grid real (defecto {}×{}): plan_grid en {:?}", spec.nx, spec.ny, t.elapsed());
    assert_parity("real defecto", &compare(&got, &want));

    // (b) grilla de las secciones (399×612) de oracle_real.json.
    let doc: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(dir.join("oracle_real.json")).unwrap()).unwrap();
    let g = &doc["grid"];
    let spec = spec_of(&g["spec"]);
    assert_eq!((spec.nx, spec.ny), (612, 399));
    let bin = std::fs::read(dir.join("oracle_real.bin")).unwrap();
    let off = g["z"]["offset"].as_u64().unwrap() as usize;
    let n = g["z"]["shape"][0].as_u64().unwrap() as usize;
    assert_eq!(n, spec.nx * spec.ny);
    let want: Vec<Option<f64>> = bin[off..off + 8 * n]
        .chunks_exact(8)
        .map(|c| f64::from_le_bytes(c.try_into().unwrap()))
        .map(|v| if v.is_nan() { None } else { Some(v) })
        .collect();
    let t = Instant::now();
    let got = plan_grid(&mesh, &spec).unwrap();
    eprintln!("grid real (secciones 399×612): plan_grid en {:?}", t.elapsed());
    assert_parity("real secciones", &compare(&got, &want));
}
