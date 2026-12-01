//! Corte de sección (etapa A) contra los nodos de `cut_section_nodes` en los oráculos.
//!
//! `(dx, dy, lower, upper)` salen del bloque `wire` del oráculo (el navegador nunca recalcula
//! `sin/cos`). Se compara estado, avisos, número de nodos y valores; además se compone con una
//! etapa B de prueba (reparación de retrocesos + densificado, que en producción vive en Python)
//! contra el perfil del oráculo.

use std::path::PathBuf;

use topo_core::plane::FpMode;
use topo_core::section::{cut_nodes, CutOutcome, CutStatus, SectionError};
use topo_core::stl::{Mesh, StlBuilder};

fn fixture_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/topo_local")
}

fn load_stl(bytes: &[u8]) -> Mesh {
    let mut b = StlBuilder::new(bytes.len() as u64);
    b.push(bytes).unwrap();
    b.finish().unwrap()
}

struct Wire {
    origin: [f64; 2],
    dx: f64,
    dy: f64,
    lower: f64,
    upper: f64,
}

/// Perfil de la etapa B del oráculo.
enum WantProfile {
    /// `profile: null` (la etapa A ya falló).
    None,
    /// `distances: null`: la etapa B rechaza con `ambiguous_profile_geometry`.
    Rejected(Vec<String>),
    Dense { distances: Vec<f64>, elevations: Vec<f64>, warnings: Vec<String> },
}

struct Case {
    name: String,
    wire: Wire,
    warnings: Vec<String>,
    distances: Vec<f64>,
    elevations: Vec<f64>,
    profile: WantProfile,
}

fn wire_of(w: &serde_json::Value) -> Wire {
    let o = w["origin"].as_array().unwrap();
    Wire {
        origin: [o[0].as_f64().unwrap(), o[1].as_f64().unwrap()],
        dx: w["dx"].as_f64().unwrap(),
        dy: w["dy"].as_f64().unwrap(),
        lower: w["lower"].as_f64().unwrap(),
        upper: w["upper"].as_f64().unwrap(),
    }
}

fn strings(v: &serde_json::Value) -> Vec<String> {
    v.as_array().map(|a| a.iter().map(|x| x.as_str().unwrap().to_string()).collect()).unwrap_or_default()
}

/// Lista JSON de números, o `{offset, shape}` dentro de `bin` (f64 little-endian).
fn floats(v: &serde_json::Value, bin: Option<&[u8]>) -> Vec<f64> {
    if let Some(a) = v.as_array() {
        return a.iter().map(|x| x.as_f64().unwrap()).collect();
    }
    let bin = bin.expect("oráculo con bloques binarios");
    let off = v["offset"].as_u64().unwrap() as usize;
    let n = v["shape"][0].as_u64().unwrap() as usize;
    (0..n).map(|i| f64::from_le_bytes(bin[off + i * 8..off + i * 8 + 8].try_into().unwrap())).collect()
}

fn cases_of(doc: &serde_json::Value, bin: Option<&[u8]>) -> Vec<Case> {
    doc["sections"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| {
            let nodes = &s["nodes"];
            let profile = match &s["profile"] {
                p if p.is_null() => WantProfile::None,
                p if p["distances"].is_null() && p.get("distances").is_some() => {
                    WantProfile::Rejected(strings(&p["warnings"]))
                }
                p => WantProfile::Dense {
                    distances: floats(&p["distances"], bin),
                    elevations: floats(&p["elevations"], bin),
                    warnings: strings(&p["warnings"]),
                },
            };
            Case {
                name: s["name"].as_str().unwrap().to_string(),
                wire: wire_of(&s["wire"]),
                warnings: strings(&nodes["warnings"]),
                distances: floats(&nodes["distances"], bin),
                elevations: floats(&nodes["elevations"], bin),
                profile,
            }
        })
        .collect()
}

fn run(mesh: &Mesh, w: &Wire, mode: FpMode) -> CutOutcome {
    cut_nodes(mesh, w.origin, w.dx, w.dy, w.lower, w.upper, mode).unwrap()
}

/// `(máx |Δ|, bit a bit)` entre dos vectores del mismo largo.
fn diff(got: &[f64], want: &[f64]) -> (f64, bool) {
    assert_eq!(got.len(), want.len());
    let mut max = 0f64;
    let mut exact = true;
    for (g, w) in got.iter().zip(want) {
        assert!(g.is_finite());
        exact &= g.to_bits() == w.to_bits();
        max = max.max((g - w).abs());
    }
    (max, exact)
}

/// Compara un corte con el oráculo. Devuelve `(máx |Δ|, bit a bit)`.
fn check_nodes(c: &Case, got: &CutOutcome, mode: FpMode) -> (f64, bool) {
    let ok = c.warnings.is_empty();
    assert_eq!(got.status, if ok { CutStatus::Ok } else { CutStatus::Failed }, "{} {mode:?}: status", c.name);
    let w: Vec<&str> = got.warnings.iter().copied().collect();
    let want: Vec<&str> = c.warnings.iter().map(String::as_str).collect();
    assert_eq!(w, want, "{} {mode:?}: avisos", c.name);
    assert_eq!(got.distances.len(), c.distances.len(), "{} {mode:?}: n", c.name);
    assert_eq!(got.elevations.len(), c.elevations.len(), "{} {mode:?}: n cotas", c.name);
    let (dd, de) = diff(&got.distances, &c.distances);
    let (ed, ee) = diff(&got.elevations, &c.elevations);
    (dd.max(ed), de && ee)
}

/// Etapa B de prueba (`finish_profile_from_nodes` con resolución 0,1 y límite 0,1):
/// `Err(aviso)` si rechaza; `Ok((distancias, cotas, avisos))` si no.
fn stage_b(distances: &[f64], elevations: &[f64]) -> Result<(Vec<f64>, Vec<f64>, Vec<String>), String> {
    const TOL: f64 = 1e-3;
    let (res, repair) = (0.1f64, 0.1f64);
    let mut d = distances.to_vec();
    let mut hi = d[0];
    let mut rev = false;
    for i in 1..d.len() {
        if d[i] < hi {
            let ex = hi - d[i];
            if ex > repair + TOL {
                return Err("ambiguous_profile_geometry".into());
            }
            d[i] = hi;
            rev |= ex > TOL + 1e-9;
        } else {
            hi = d[i];
        }
    }
    let (mut dd, mut de) = (vec![d[0]], vec![elevations[0]]);
    for i in 0..d.len() - 1 {
        let (d0, d1, z0, z1) = (d[i], d[i + 1], elevations[i], elevations[i + 1]);
        let span = d1 - d0;
        let steps = 1i64.max((span / res).ceil() as i64);
        for st in 1..=steps {
            let fr = st as f64 / steps as f64;
            dd.push(d0 + fr * span);
            de.push(z0 + fr * (z1 - z0));
        }
    }
    let w = if rev { vec!["minor_profile_reversal_normalized".to_string()] } else { vec![] };
    Ok((dd, de, w))
}

/// Compone la etapa A de Rust con la etapa B de prueba y compara con el perfil del oráculo.
/// Devuelve `(válida, retroceso_menor, rechazada)`.
fn check_composition(c: &Case, got: &CutOutcome) -> (bool, bool, bool) {
    if got.status == CutStatus::Failed {
        assert!(matches!(c.profile, WantProfile::None), "{}: perfil esperado tras fallo de la etapa A", c.name);
        return (false, false, false);
    }
    match (&c.profile, stage_b(&got.distances, &got.elevations)) {
        (WantProfile::Rejected(w), Err(code)) => {
            assert_eq!(w, &vec![code], "{}", c.name);
            (false, false, true)
        }
        (WantProfile::Dense { distances, elevations, warnings }, Ok((dd, de, w))) => {
            assert_eq!(warnings, &w, "{}: avisos finales", c.name);
            assert_eq!(dd.len(), distances.len(), "{}: puntos del perfil", c.name);
            let (a, _) = diff(&dd, distances);
            let (b, _) = diff(&de, elevations);
            assert!(a <= 1e-9 && b <= 1e-9, "{}: perfil |Δd|={a:e} |Δz|={b:e}", c.name);
            (true, !w.is_empty(), false)
        }
        _ => panic!("{}: la composición no coincide con el oráculo", c.name),
    }
}

fn small() -> (Mesh, Vec<Case>) {
    let mesh = load_stl(&std::fs::read(fixture_dir().join("pit_small.stlbin")).unwrap());
    let doc: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(fixture_dir().join("oracle_small.json")).unwrap()).unwrap();
    (mesh, cases_of(&doc, None))
}

#[test]
fn section_small_matches_cut_section_nodes() {
    let (mesh, cases) = small();
    assert_eq!(cases.len(), 19);
    for mode in [FpMode::DEFAULT, FpMode(10), FpMode(0)] {
        let (mut worst, mut exact_n) = (0f64, 0usize);
        for c in &cases {
            let got = run(&mesh, &c.wire, mode);
            let (max, exact) = check_nodes(c, &got, mode);
            assert!(max <= 1e-9, "{} {mode:?}: |Δ|={max:e}", c.name);
            if mode != FpMode(0) {
                assert!(exact, "{} {mode:?}: no es bit a bit (|Δ|={max:e})", c.name);
            }
            worst = worst.max(max);
            exact_n += exact as usize;
        }
        eprintln!("section small {mode:?}: {exact_n}/{} bit a bit, max|Δ|={worst:e}", cases.len());
    }
}

#[test]
fn section_small_statuses_cover_every_stage_a_warning() {
    let (mesh, cases) = small();
    let mut seen = std::collections::BTreeSet::new();
    for c in &cases {
        let got = run(&mesh, &c.wire, FpMode::DEFAULT);
        for w in &got.warnings {
            seen.insert(*w);
        }
    }
    let want: std::collections::BTreeSet<&str> =
        ["no_section_intersection", "ambiguous_profile_geometry", "disconnected_profile_components"].into();
    assert_eq!(seen, want);
}

#[test]
fn section_small_composed_with_stage_b_matches_oracle_profile() {
    let (mesh, cases) = small();
    let (mut valid, mut minor, mut rejected) = (0, 0, 0);
    for c in &cases {
        let got = run(&mesh, &c.wire, FpMode::DEFAULT);
        let (v, m, r) = check_composition(c, &got);
        valid += v as usize;
        minor += m as usize;
        rejected += r as usize;
    }
    // 12 regulares/ventana/arista/vértices + 2 retrocesos menores; M-03 se rechaza en la etapa B.
    assert_eq!((valid, minor, rejected), (14, 2, 1));
}

#[test]
fn section_failed_outcomes_have_no_nodes_and_one_warning() {
    let (mesh, cases) = small();
    for c in cases.iter().filter(|c| !c.warnings.is_empty()) {
        let got = run(&mesh, &c.wire, FpMode::DEFAULT);
        assert_eq!(got.status, CutStatus::Failed, "{}", c.name);
        assert_eq!(got.warnings.len(), 1, "{}", c.name);
        assert!(got.distances.is_empty() && got.elevations.is_empty(), "{}", c.name);
    }
}

#[test]
fn section_cut_error_when_a_face_has_an_edge_parallel_to_the_plane() {
    // Misma malla que la prueba de plane.rs: `mesh_plane` falla y trimesh lanzaría ValueError.
    let mesh = Mesh {
        vertices: vec![-2e-8, 1e6, 0.0, -2e-8, -1e6, 0.0, 2e-8, 0.0, 0.0],
        faces: vec![0, 1, 2],
        size_bytes: 0,
    };
    // Plano de normal (dy, -dx, 0) = (1, 0, 0) → dx = 0, dy = 1; origen (0, 0).
    let got = cut_nodes(&mesh, [0.0, 0.0], 0.0, 1.0, -10.0, 10.0, FpMode::DEFAULT).unwrap();
    assert_eq!(got.status, CutStatus::Failed);
    assert_eq!(got.warnings, vec!["section_cut_error"]);
    assert!(got.distances.is_empty() && got.elevations.is_empty());
}

#[test]
fn section_insufficient_points_when_the_cut_collapses_to_one_node() {
    // Triángulo que cruza el plano x = 0.5 en un segmento de 0,0004 m de largo: ambos extremos se
    // sueldan en un nodo (tolerancia 1e-3) y no queda ninguna arista.
    let mesh = Mesh {
        vertices: vec![0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0004, 0.0],
        faces: vec![0, 1, 2],
        size_bytes: 0,
    };
    let got = cut_nodes(&mesh, [0.5, 0.0], 0.0, 1.0, -10.0, 10.0, FpMode::DEFAULT).unwrap();
    assert_eq!(got.status, CutStatus::Failed);
    assert_eq!(got.warnings, vec!["insufficient_section_points"]);
}

#[test]
fn section_invalid_input_is_an_error_not_a_panic() {
    let mesh = Mesh { vertices: vec![0.0; 9], faces: vec![0, 1, 2], size_bytes: 0 };
    let m = FpMode::DEFAULT;
    assert!(matches!(cut_nodes(&mesh, [f64::NAN, 0.0], 0.0, 1.0, -1.0, 1.0, m), Err(SectionError::NonFinite(_))));
    assert!(matches!(cut_nodes(&mesh, [0.0, 0.0], f64::INFINITY, 1.0, -1.0, 1.0, m), Err(SectionError::NonFinite(_))));
    assert!(matches!(cut_nodes(&mesh, [0.0, 0.0], 0.0, 1.0, f64::NAN, 1.0, m), Err(SectionError::NonFinite(_))));
    let bad_idx = Mesh { vertices: vec![0.0; 9], faces: vec![0, 1, 3], size_bytes: 0 };
    assert_eq!(cut_nodes(&bad_idx, [0.0, 0.0], 0.0, 1.0, -1.0, 1.0, m).unwrap_err(), SectionError::InvalidMesh);
    let bad_len = Mesh { vertices: vec![0.0; 8], faces: vec![], size_bytes: 0 };
    assert_eq!(cut_nodes(&bad_len, [0.0, 0.0], 0.0, 1.0, -1.0, 1.0, m).unwrap_err(), SectionError::InvalidMesh);
    assert_eq!(SectionError::InvalidMesh.to_string(), "malla inconsistente");
}

#[test]
fn section_finite_inputs_whose_distances_overflow_are_error_not_ok() {
    // Triángulo (-1,-1), (1,-1), (-1,1) en z = 0.
    let mesh = Mesh {
        vertices: vec![-1.0, -1.0, 0.0, 1.0, -1.0, 0.0, -1.0, 1.0, 0.0],
        faces: vec![0, 1, 2],
        size_bytes: 0,
    };
    let m = FpMode::DEFAULT;
    // Plano y = 0 (dirección (1, 0)). Origen 1e306: sd ≈ -1e306 → ·1000 = -Inf.
    let r = cut_nodes(&mesh, [1e306, 0.0], 1.0, 0.0, -1e308, 1e308, m);
    assert_eq!(r, Err(SectionError::NonFinite("distancia")));
    // Origen -1e306: sd ≈ +1e306 → ·1000 = +Inf.
    let r = cut_nodes(&mesh, [-1e306, 0.0], 1.0, 0.0, -1e308, 1e308, m);
    assert_eq!(r, Err(SectionError::NonFinite("distancia")));
    // Plano x = 0 (dirección (0, 1)) con origen (0, 1e306): sd ≈ -1e306 → -Inf.
    let r = cut_nodes(&mesh, [0.0, 1e306], 0.0, 1.0, -1e308, 1e308, m);
    assert_eq!(r, Err(SectionError::NonFinite("distancia")));
    // Las mismas entradas con escala razonable siguen devolviendo Ok.
    let ok = cut_nodes(&mesh, [0.0, 0.0], 0.0, 1.0, -10.0, 10.0, m).unwrap();
    assert_eq!(ok.status, CutStatus::Ok);
    assert!(ok.distances.iter().all(|d| d.is_finite()));
}

/// Real: `TOPO_REAL_DIR` con `topo.stl`, `oracle_real.json` y `oracle_real.bin`.
#[test]
#[ignore]
fn section_real_topography_92_sections_match_oracle() {
    let dir = PathBuf::from(std::env::var("TOPO_REAL_DIR").expect("define TOPO_REAL_DIR con topo.stl y oracle_real.*"));
    let mesh = load_stl(&std::fs::read(dir.join("topo.stl")).unwrap());
    let doc: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(dir.join("oracle_real.json")).unwrap()).unwrap();
    let bin = std::fs::read(dir.join("oracle_real.bin")).unwrap();
    let cases = cases_of(&doc, Some(&bin));
    assert_eq!(cases.len(), 92);

    for (mode, tol) in [(FpMode::DEFAULT, 0.0), (FpMode(10), 0.0), (FpMode(0), 1e-9)] {
        let t = std::time::Instant::now();
        let (mut exact_n, mut worst, mut nodes, mut ok) = (0usize, 0f64, 0usize, 0usize);
        let (mut valid, mut minor, mut rejected) = (0, 0, 0);
        for c in &cases {
            let got = run(&mesh, &c.wire, mode);
            let (max, exact) = check_nodes(c, &got, mode);
            assert!(max <= tol, "{} {mode:?}: |Δ|={max:e} > {tol:e}", c.name);
            exact_n += exact as usize;
            worst = worst.max(max);
            ok += (got.status == CutStatus::Ok) as usize;
            nodes += got.distances.len();
            let (v, m, r) = check_composition(c, &got);
            valid += v as usize;
            minor += m as usize;
            rejected += r as usize;
        }
        eprintln!(
            "section real {mode:?}: {ok} ok, {nodes} nodos, {exact_n}/92 bit a bit, max|Δ|={worst:e}, \
             composición {valid} válidas / {minor} retroceso menor / {rejected} rechazadas, {:?}",
            t.elapsed()
        );
        assert_eq!((ok, nodes), (92, 4441), "{mode:?}");
        assert_eq!((valid, minor, rejected), (89, 9, 3), "{mode:?}");
        if tol == 0.0 {
            assert_eq!(exact_n, 92, "{mode:?}");
        }
    }
}
