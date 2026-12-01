//! Curvas de nivel contra `_get_contours_cached` (`oracle_contours_small.json`, F1.2).
//!
//! Criterio del plan (F4.2): mismos niveles, suma de longitudes por nivel con diferencia
//! ≤ 0,1 % y número de polilíneas ±1, para `i = 15` y `i = 2,0`. La ruta heredada solo
//! devuelve ciclos cerrados (`Path3D.discrete`). En los niveles **sin** nodos de grado > 2 en el
//! grafo de segmentos se exige ese criterio (con conteo igual). En los niveles **con** algún nodo
//! de grado > 2 la salida de trimesh depende del orden interno de `np.unique`/`scipy`/`networkx`
//! (cubre parte de la componente, arrastra tramos colgantes y repite aristas); ahí se exige que la
//! unión de aristas de Rust sea exactamente la longitud del núcleo 2 del grafo (calculado aquí de
//! forma independiente) y se informan la unión de Python y los conteos.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::time::Instant;

use topo_core::contours::{contours, contours_with, ContourOptions, ContourSet};
use topo_core::plane::{mesh_plane, FpMode};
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

/// Longitud 2D de una polilínea.
fn poly_len(p: &[[f64; 2]]) -> f64 {
    p.windows(2).map(|w| (w[1][0] - w[0][0]).hypot(w[1][1] - w[0][1])).sum()
}

/// `(elevación, nº de polilíneas, longitud total)` por nivel del resultado de Rust.
fn rust_levels(set: &ContourSet) -> Vec<(f64, usize, f64)> {
    set.lines.iter().map(|l| (l.elevation, l.segments.len(), l.segments.iter().map(|p| poly_len(p)).sum())).collect()
}

/// Lo mismo para el JSON de Python.
fn python_levels(result: &serde_json::Value) -> Vec<(f64, usize, f64)> {
    result["lines"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| {
            let polys: Vec<Vec<[f64; 2]>> = l["segments"]
                .as_array()
                .unwrap()
                .iter()
                .map(|p| p.as_array().unwrap().iter().map(|q| [f(&q[0]), f(&q[1])]).collect())
                .collect();
            (f(&l["elevation"]), polys.len(), polys.iter().map(|p| poly_len(p)).sum())
        })
        .collect()
}

/// Longitud de la unión de aristas (soldadas a 1e-5 y sin repetir) de un conjunto de polilíneas.
fn union_len<'a>(polys: impl Iterator<Item = &'a Vec<[f64; 2]>>) -> f64 {
    let key = |p: &[f64; 2]| ((p[0] / 1e-5).round() as i64, (p[1] / 1e-5).round() as i64);
    let mut edges = std::collections::HashMap::new();
    for poly in polys {
        for w in poly.windows(2) {
            let (a, b) = (key(&w[0]), key(&w[1]));
            if a != b {
                edges.insert((a.min(b), a.max(b)), (w[1][0] - w[0][0]).hypot(w[1][1] - w[0][1]));
            }
        }
    }
    edges.values().sum()
}

/// `(elevación, unión Rust)` por nivel.
fn rust_unions(set: &ContourSet) -> Vec<(f64, f64)> {
    set.lines.iter().map(|l| (l.elevation, union_len(l.segments.iter()))).collect()
}

/// `(elevación, unión Python)` por nivel.
fn python_unions(result: &serde_json::Value) -> Vec<(f64, f64)> {
    result["lines"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| {
            let polys: Vec<Vec<[f64; 2]>> = l["segments"]
                .as_array()
                .unwrap()
                .iter()
                .map(|p| p.as_array().unwrap().iter().map(|q| [f(&q[0]), f(&q[1])]).collect())
                .collect();
            (f(&l["elevation"]), union_len(polys.iter()))
        })
        .collect()
}

fn union_at(v: &[(f64, f64)], z: f64) -> f64 {
    v.iter().find(|x| x.0 == z).map_or(f64::NAN, |x| x.1)
}

/// Resultado del análisis independiente del grafo de segmentos de un nivel.
struct LevelInfo {
    /// Hay algún nodo de grado > 2 (grafo simple, soldadura 1e-5).
    junction: bool,
    /// Longitud del núcleo 2 (poda iterativa de hojas), cada arista una vez.
    core2_len: f64,
}

fn level_info(mesh: &Mesh, z: f64) -> LevelInfo {
    type K = (i64, i64);
    let segs = mesh_plane(mesh, [0.0, 0.0, 1.0], [0.0, 0.0, z], FpMode::DEFAULT).unwrap();
    let key = |p: &[f64; 3]| -> K { ((p[0] / 1e-5).round() as i64, (p[1] / 1e-5).round() as i64) };
    let mut pos: HashMap<K, [f64; 2]> = HashMap::new();
    let mut adj: HashMap<K, HashSet<K>> = HashMap::new();
    for s in &segs {
        let (a, b) = (key(&s[0]), key(&s[1]));
        pos.entry(a).or_insert([s[0][0], s[0][1]]);
        pos.entry(b).or_insert([s[1][0], s[1][1]]);
        if a != b {
            adj.entry(a).or_default().insert(b);
            adj.entry(b).or_default().insert(a);
        }
    }
    let junction = adj.values().any(|n| n.len() > 2);
    let mut stack: Vec<K> = adj.iter().filter(|(_, n)| n.len() == 1).map(|(k, _)| *k).collect();
    while let Some(v) = stack.pop() {
        for w in adj.remove(&v).unwrap_or_default() {
            if let Some(n) = adj.get_mut(&w) {
                n.remove(&v);
                if n.len() == 1 {
                    stack.push(w);
                }
            }
        }
    }
    let mut core2_len = 0.0;
    for (a, ns) in &adj {
        for b in ns {
            if a < b {
                core2_len += (pos[a][0] - pos[b][0]).hypot(pos[a][1] - pos[b][1]);
            }
        }
    }
    LevelInfo { junction, core2_len }
}

/// Imprime la tabla de niveles con grado > 2 y exige unión de Rust == núcleo 2 (≤ 1e-9 relativo).
/// Devuelve el conjunto de niveles con nodos de grado > 2.
fn check_junction_levels(label: &str, mesh: &Mesh, set: &ContourSet, py_result: &serde_json::Value) -> Vec<f64> {
    let (ru, pu) = (rust_unions(set), python_unions(py_result));
    let mut junctions = Vec::new();
    println!("  {label}: niveles con nodos de grado > 2 (unión de aristas, m)");
    for l in &set.lines {
        let info = level_info(mesh, l.elevation);
        if !info.junction {
            continue;
        }
        junctions.push(l.elevation);
        let (r, p) = (union_at(&ru, l.elevation), union_at(&pu, l.elevation));
        println!(
            "    z={:>9.3} python={:>10.3} rust={:>10.3} núcleo2={:>10.3} Δrel(rust,núcleo2)={:.1e} Δrel(python,núcleo2)={:.2e} polilíneas rust={} py={}",
            l.elevation,
            p,
            r,
            info.core2_len,
            (r - info.core2_len).abs() / info.core2_len.max(1e-12),
            (p - info.core2_len).abs() / info.core2_len.max(1e-12),
            l.segments.len(),
            python_levels(py_result).iter().find(|x| x.0 == l.elevation).map_or(0, |x| x.1),
        );
        assert!(
            (r - info.core2_len).abs() <= 1e-9 * info.core2_len.max(1.0),
            "{label} z={}: unión de Rust {r} ≠ núcleo 2 {}",
            l.elevation,
            info.core2_len
        );
    }
    junctions
}

struct Row {
    z: f64,
    n_rust: usize,
    n_py: usize,
    len_rust: f64,
    len_py: f64,
}

impl Row {
    fn rel(&self) -> f64 {
        (self.len_rust - self.len_py).abs() / self.len_py.max(1e-12)
    }
}

/// Compara nivel a nivel; falla si los niveles no coinciden exactamente.
fn rows(label: &str, got: &[(f64, usize, f64)], want: &[(f64, usize, f64)]) -> Vec<Row> {
    let zg: Vec<f64> = got.iter().map(|g| g.0).collect();
    let zw: Vec<f64> = want.iter().map(|g| g.0).collect();
    assert_eq!(zg, zw, "{label}: niveles distintos");
    got.iter()
        .zip(want)
        .map(|(g, w)| Row { z: g.0, n_rust: g.1, n_py: w.1, len_rust: g.2, len_py: w.2 })
        .collect()
}

fn report(label: &str, rows: &[Row]) {
    println!("{label}: {} niveles", rows.len());
    for r in rows {
        println!(
            "  z={:>9.3} polilíneas rust={:>3} py={:>3} | longitud rust={:>12.4} py={:>12.4} Δrel={:.2e}",
            r.z,
            r.n_rust,
            r.n_py,
            r.len_rust,
            r.len_py,
            r.rel()
        );
    }
}

fn small() -> (Mesh, serde_json::Value) {
    let mesh = load_stl(&std::fs::read(fixture_dir().join("pit_small.stlbin")).unwrap());
    let doc: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(fixture_dir().join("oracle_contours_small.json")).unwrap())
            .unwrap();
    (mesh, doc)
}

#[test]
fn contours_small_matches_python_oracle() {
    let (mesh, doc) = small();
    let mut worst = 0f64;
    for entry in doc["results"].as_array().unwrap() {
        let interval = f(&entry["interval"]);
        let result = &entry["result"];
        let set = contours(&mesh, interval, FpMode::DEFAULT).unwrap();

        // Cabecera del resultado.
        assert_eq!(set.interval, interval);
        assert_eq!(set.elevation_min, f(&result["elevation_min"]));
        assert_eq!(set.elevation_max, f(&result["elevation_max"]));
        for (name, got) in [
            ("xmin", set.bounds.xmin),
            ("xmax", set.bounds.xmax),
            ("ymin", set.bounds.ymin),
            ("ymax", set.bounds.ymax),
            ("zmin", set.bounds.zmin),
            ("zmax", set.bounds.zmax),
        ] {
            assert_eq!(got, f(&result["bounds"][name]), "bounds.{name}");
        }

        let label = format!("i={interval}");
        let table = rows(&label, &rust_levels(&set), &python_levels(result));
        report(&label, &table);
        let junctions = check_junction_levels(&label, &mesh, &set, result);
        assert!(!table.is_empty(), "{label}: sin niveles");
        for r in &table {
            if !junctions.contains(&r.z) {
                assert_eq!(r.n_rust, r.n_py, "{label} z={}: polilíneas rust={} py={}", r.z, r.n_rust, r.n_py);
                assert!(r.rel() <= 1e-3, "{label} z={}: longitud rust={} py={} (Δrel={:.3e})", r.z, r.len_rust, r.len_py, r.rel());
                worst = worst.max(r.rel());
            }
        }
    }
    println!("peor Δrel de longitud en niveles sin nodos de grado > 2: {worst:.3e}");
}

#[test]
fn contours_small_is_deterministic_and_closed_rings_repeat_first_point() {
    let (mesh, _) = small();
    let a = contours(&mesh, 2.0, FpMode::DEFAULT).unwrap();
    let b = contours(&mesh, 2.0, FpMode::DEFAULT).unwrap();
    assert_eq!(a, b);
    for l in &a.lines {
        let junction = level_info(&mesh, l.elevation).junction;
        for p in &l.segments {
            assert!(p.len() >= 2, "polilínea con menos de 2 puntos");
            assert!(p.iter().all(|q| q[0].is_finite() && q[1].is_finite()));
            if !junction {
                // Sin nodos de grado > 2 todo es un anillo cerrado que repite su primer punto.
                assert!(p.len() >= 4, "anillo con menos de 3 aristas");
                assert_eq!(p.first(), p.last(), "la polilínea cerrada repite su primer punto");
            }
        }
    }
}

#[test]
fn contours_include_open_adds_the_curves_python_drops() {
    let (mesh, _) = small();
    let closed = contours(&mesh, 2.0, FpMode::DEFAULT).unwrap();
    let all = contours_with(&mesh, 2.0, FpMode::DEFAULT, &ContourOptions { include_open: true, ..Default::default() })
        .unwrap();
    // Python omite 3644, 3646, 3648, 3652, 3654 y 3656 (solo curvas abiertas).
    let zs = |s: &ContourSet| s.lines.iter().map(|l| l.elevation).collect::<Vec<_>>();
    for z in [3644.0, 3646.0, 3648.0, 3652.0, 3654.0, 3656.0] {
        assert!(!zs(&closed).contains(&z), "{z} no debe estar en el modo heredado");
        assert!(zs(&all).contains(&z), "{z} debe estar con include_open");
    }
    assert!(all.lines.len() > closed.lines.len());
}

#[test]
fn contours_small_levels_are_stable_across_fp_modes() {
    let (mesh, _) = small();
    for mode in [0, 10, 26] {
        let set = contours(&mesh, 15.0, FpMode(mode)).unwrap();
        assert_eq!(set.lines.iter().map(|l| l.elevation).collect::<Vec<_>>(), vec![3615.0, 3630.0, 3645.0], "modo {mode}");
    }
}

/// Compara con el oráculo real de Python: niveles iguales, y fuera de los niveles con nodos de
/// grado > 2 conteo igual y longitud ≤ 0,1 %; en esos niveles, unión == núcleo 2 (ver `check_junction_levels`).
fn compare_real(label: &str, mesh: &Mesh, set: &ContourSet, doc: &serde_json::Value) {
    let junctions = check_junction_levels(label, mesh, set, &doc["result"]);
    let want = python_levels(&doc["result"]);
    let got = rust_levels(set);
    let zg: Vec<f64> = got.iter().map(|g| g.0).collect();
    let zw: Vec<f64> = want.iter().map(|g| g.0).collect();
    println!("  [{label}] niveles iguales: {} (rust {}, python {})", zg == zw, zg.len(), zw.len());
    assert_eq!(zg, zw, "{label}: niveles distintos");
    let table = rows("real", &got, &want);
    let plain: Vec<&Row> = table.iter().filter(|r| !junctions.contains(&r.z)).collect();
    let worst_len = plain.iter().map(|r| r.rel()).fold(0f64, f64::max);
    let off_n = plain.iter().filter(|r| r.n_rust != r.n_py).count();
    println!(
        "  [{label}] niveles sin grado > 2: {} de {}; peor Δrel de longitud = {worst_len:.3e}; con distinto conteo = {off_n}",
        plain.len(),
        table.len()
    );
    assert_eq!(off_n, 0, "{label}: conteos distintos en niveles sin grado > 2");
    assert!(worst_len <= 1e-3, "{label}: longitud fuera del 0,1 %");
}

/// Real: `TOPO_REAL_DIR` con `topo.stl` y, si existen, `contours_real_15.json` /
/// `contours_real_2.json` generados con la ruta Python (`scratch/real/gen_contours_oracle.py`). Registra tiempos y cifras.
#[test]
#[ignore]
fn contours_real_timings_and_python_comparison() {
    let dir = PathBuf::from(std::env::var("TOPO_REAL_DIR").expect("define TOPO_REAL_DIR con topo.stl"));
    let t = Instant::now();
    let mesh = load_stl(&std::fs::read(dir.join("topo.stl")).unwrap());
    println!("carga topo.stl: {:.2?} ({} caras)", t.elapsed(), mesh.n_faces());

    for interval in [15.0, 2.0] {
        let t = Instant::now();
        let set = contours(&mesh, interval, FpMode::DEFAULT).unwrap();
        let dt = t.elapsed();
        let n_poly: usize = set.lines.iter().map(|l| l.segments.len()).sum();
        let n_pts: usize = set.lines.iter().flat_map(|l| &l.segments).map(|p| p.len()).sum();
        println!("TIEMPO i={interval}: {dt:.2?}, {} niveles, {n_poly} polilíneas, {n_pts} puntos", set.lines.len());

        let t = Instant::now();
        let all = contours_with(&mesh, interval, FpMode::DEFAULT, &ContourOptions { include_open: true, ..Default::default() })
            .unwrap();
        let n_all: usize = all.lines.iter().map(|l| l.segments.len()).sum();
        println!("  include_open=true: {:.2?}, {} niveles, {n_all} polilíneas", t.elapsed(), all.lines.len());

        let path = dir.join(format!("contours_real_{interval}.json"));
        let Ok(text) = std::fs::read_to_string(&path) else {
            println!("  (sin oráculo real {})", path.display());
            continue;
        };
        let doc: serde_json::Value = serde_json::from_str(&text).unwrap();
        println!("  Python: {:.2} s", f(&doc["python_seconds"]));
        compare_real(&format!("i={interval}"), &mesh, &set, &doc);
    }
}
