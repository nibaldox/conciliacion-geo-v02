//! `mesh_plane` contra los segmentos crudos (`raw`) de trimesh en los oráculos.
//!
//! Número, orden y valores de los segmentos. El plano sale del bloque `wire`
//! de cada sección: normal `(dy, -dx, 0)` y origen `(ox, oy, 0)`, igual que el corte
//! del servidor. Las mallas se cargan con el parser de `topo_core::stl`.

use std::path::PathBuf;

use topo_core::plane::{mesh_plane, FpMode, Segment};
use topo_core::stl::{Mesh, StlBuilder};

fn fixture_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/topo_local")
}

fn load_stl(bytes: &[u8]) -> Mesh {
    let mut b = StlBuilder::new(bytes.len() as u64);
    b.push(bytes).unwrap();
    b.finish().unwrap()
}

struct Case {
    name: String,
    origin: [f64; 3],
    normal: [f64; 3],
    raw: Vec<Segment>,
}

fn wire_plane(wire: &serde_json::Value) -> ([f64; 3], [f64; 3]) {
    let o = wire["origin"].as_array().unwrap();
    let (ox, oy) = (o[0].as_f64().unwrap(), o[1].as_f64().unwrap());
    let (dx, dy) = (wire["dx"].as_f64().unwrap(), wire["dy"].as_f64().unwrap());
    ([ox, oy, 0.0], [dy, -dx, 0.0])
}

/// Máxima diferencia absoluta y cantidad de segmentos bit a bit idénticos.
fn compare(name: &str, mode: FpMode, got: &[Segment], want: &[Segment]) -> (f64, bool) {
    assert_eq!(got.len(), want.len(), "{name} {mode:?}: número de segmentos");
    let mut max = 0f64;
    let mut exact = true;
    for (i, (g, w)) in got.iter().zip(want).enumerate() {
        for e in 0..2 {
            for k in 0..3 {
                let (a, b) = (g[e][k], w[e][k]);
                assert!(a.is_finite(), "{name} {mode:?}: seg {i} no finito");
                if a.to_bits() != b.to_bits() {
                    exact = false;
                }
                max = max.max((a - b).abs());
            }
        }
    }
    (max, exact)
}

fn small_cases() -> (Mesh, Vec<Case>) {
    let mesh = load_stl(&std::fs::read(fixture_dir().join("pit_small.stlbin")).unwrap());
    let doc: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(fixture_dir().join("oracle_small.json")).unwrap())
            .unwrap();
    let cases = doc["sections"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| {
            let (origin, normal) = wire_plane(&s["wire"]);
            let raw = s["raw"]
                .as_array()
                .unwrap()
                .iter()
                .map(|r| {
                    let v: Vec<f64> = r.as_array().unwrap().iter().map(|x| x.as_f64().unwrap()).collect();
                    assert_eq!(v.len(), 6);
                    [[v[0], v[1], v[2]], [v[3], v[4], v[5]]]
                })
                .collect();
            Case { name: s["name"].as_str().unwrap().to_string(), origin, normal, raw }
        })
        .collect();
    (mesh, cases)
}

#[test]
fn plane_fp_mode_default_is_frozen_26() {
    assert_eq!(FpMode::DEFAULT, FpMode(26));
}

#[test]
fn plane_small_matches_trimesh_raw_segments() {
    let (mesh, cases) = small_cases();
    assert!(!cases.is_empty());
    let mut total = 0usize;
    for c in &cases {
        for mode in [FpMode::DEFAULT, FpMode(10), FpMode(0)] {
            let got = mesh_plane(&mesh, c.normal, c.origin, mode).unwrap();
            let (max, exact) = compare(&c.name, mode, &got, &c.raw);
            assert!(max <= 1e-9, "{} {mode:?}: |Δ|={max:e}", c.name);
            if mode != FpMode(0) {
                assert!(exact, "{} {mode:?}: no es bit a bit (|Δ|={max:e})", c.name);
            }
        }
        total += c.raw.len();
    }
    assert!(total > 0, "el oráculo sintético no trae segmentos");
}

#[test]
fn plane_empty_when_plane_misses_the_mesh() {
    let (mesh, _) = small_cases();
    // Plano x = 0, muy lejos de la malla (x ≈ 93 400).
    let got = mesh_plane(&mesh, [1.0, 0.0, 0.0], [0.0, 0.0, 0.0], FpMode::DEFAULT).unwrap();
    assert!(got.is_empty());
}

/// Real: `TOPO_REAL_DIR` con `topo.stl`, `oracle_real.json` y `oracle_real.bin`.
#[test]
#[ignore]
fn plane_real_topography_92_sections_match_oracle() {
    let dir = PathBuf::from(
        std::env::var("TOPO_REAL_DIR").expect("define TOPO_REAL_DIR con topo.stl y oracle_real.*"),
    );
    let mesh = load_stl(&std::fs::read(dir.join("topo.stl")).unwrap());
    let doc: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(dir.join("oracle_real.json")).unwrap()).unwrap();
    let bin = std::fs::read(dir.join("oracle_real.bin")).unwrap();
    let sections = doc["sections"].as_array().unwrap();
    assert_eq!(sections.len(), 92);

    let mut cases = Vec::new();
    for s in sections {
        let (origin, normal) = wire_plane(&s["wire"]);
        let off = s["raw"]["offset"].as_u64().unwrap() as usize;
        let shape = s["raw"]["shape"].as_array().unwrap();
        let (n, w) = (shape[0].as_u64().unwrap() as usize, shape[1].as_u64().unwrap() as usize);
        assert_eq!(w, 6);
        let f = |i: usize| f64::from_le_bytes(bin[off + i * 8..off + i * 8 + 8].try_into().unwrap());
        let raw = (0..n)
            .map(|r| {
                let b = r * 6;
                [[f(b), f(b + 1), f(b + 2)], [f(b + 3), f(b + 4), f(b + 5)]]
            })
            .collect();
        cases.push(Case { name: s["name"].as_str().unwrap().to_string(), origin, normal, raw });
    }

    for (mode, tol) in [(FpMode::DEFAULT, 0.0), (FpMode(10), 0.0), (FpMode(0), 1.5e-11)] {
        let (mut exact_n, mut worst, mut segs) = (0usize, 0f64, 0usize);
        for c in &cases {
            let got = mesh_plane(&mesh, c.normal, c.origin, mode).unwrap();
            let (max, exact) = compare(&c.name, mode, &got, &c.raw);
            assert!(max <= tol, "{} {mode:?}: |Δ|={max:e} > {tol:e}", c.name);
            exact_n += exact as usize;
            worst = worst.max(max);
            segs += got.len();
        }
        eprintln!("plane real {mode:?}: {exact_n}/92 bit a bit, max|Δ|={worst:e}, {segs} segmentos");
        if tol == 0.0 {
            assert_eq!(exact_n, 92, "{mode:?}");
        }
    }
}
