//! Parser STL contra los oráculos de `core.load_mesh` (sin fixtures en línea).

use std::path::PathBuf;
use std::time::Instant;

use topo_core::stl::{Mesh, StlBuilder, StlError};

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn fixture_dir() -> PathBuf {
    repo_root().join("tests/fixtures/topo_local")
}

fn parse_in_chunks(bytes: &[u8], chunk: usize) -> Result<Mesh, StlError> {
    let mut b = StlBuilder::new(bytes.len() as u64);
    for part in bytes.chunks(chunk.max(1)) {
        b.push(part)?;
    }
    b.finish()
}

struct Oracle {
    n_vertices: usize,
    n_faces: usize,
    vertices: Vec<f64>,
    faces: Vec<u32>,
}

fn small_oracle() -> Oracle {
    let text = std::fs::read_to_string(fixture_dir().join("oracle_small.json")).unwrap();
    let doc: serde_json::Value = serde_json::from_str(&text).unwrap();
    let mesh = &doc["mesh"];
    let vertices: Vec<f64> = mesh["vertices"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|v| v.as_array().unwrap().iter().map(|x| x.as_f64().unwrap()))
        .collect();
    let faces: Vec<u32> = mesh["faces"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|f| f.as_array().unwrap().iter().map(|x| x.as_u64().unwrap() as u32))
        .collect();
    Oracle {
        n_vertices: mesh["n_vertices"].as_u64().unwrap() as usize,
        n_faces: mesh["n_faces"].as_u64().unwrap() as usize,
        vertices,
        faces,
    }
}

fn assert_matches(mesh: &Mesh, oracle: &Oracle) {
    assert_eq!(mesh.vertices.len(), oracle.n_vertices * 3, "vertices");
    assert_eq!(mesh.faces.len(), oracle.n_faces * 3, "faces");
    assert_eq!(mesh.faces, oracle.faces, "índices de caras");
    for (i, (a, b)) in mesh.vertices.iter().zip(&oracle.vertices).enumerate() {
        assert_eq!(a.to_bits(), b.to_bits(), "vértice (aplanado) {i}: {a} != {b}");
    }
}

#[test]
fn stl_small_matches_load_mesh_oracle() {
    let bytes = std::fs::read(fixture_dir().join("pit_small.stlbin")).unwrap();
    let oracle = small_oracle();
    let mesh = parse_in_chunks(&bytes, bytes.len()).unwrap();
    assert_eq!(mesh.size_bytes, bytes.len() as u64);
    assert_eq!(mesh.n_vertices(), 4101);
    assert_eq!(mesh.n_faces(), 7940);
    assert_matches(&mesh, &oracle);
}

#[test]
fn stl_small_arbitrary_chunking_is_identical() {
    let bytes = std::fs::read(fixture_dir().join("pit_small.stlbin")).unwrap();
    let oracle = small_oracle();
    let single = parse_in_chunks(&bytes, bytes.len()).unwrap();
    for chunk in [1usize, 49, 50, 83, 84, 85, 4096, 8 * 1024 * 1024] {
        let mesh = parse_in_chunks(&bytes, chunk).unwrap();
        assert_eq!(mesh, single, "troceado {chunk}");
        assert_matches(&mesh, &oracle);
    }
    // Trozos de tamaños irregulares y vacíos intercalados.
    let sizes = [0usize, 7, 83, 1, 50, 0, 51, 4097, 3];
    let mut b = StlBuilder::new(bytes.len() as u64);
    let (mut pos, mut i) = (0usize, 0usize);
    while pos < bytes.len() {
        let n = sizes[i % sizes.len()].min(bytes.len() - pos);
        b.push(&bytes[pos..pos + n]).unwrap();
        pos += n;
        i += 1;
    }
    assert_eq!(b.finish().unwrap(), single);
}

#[test]
fn stl_small_truncated_and_oversized_are_errors() {
    let bytes = std::fs::read(fixture_dir().join("pit_small.stlbin")).unwrap();
    // El archivo declarado es más corto que lo que dice la cabecera.
    let cut = &bytes[..bytes.len() - 1];
    assert!(matches!(parse_in_chunks(cut, 1000), Err(StlError::NotBinary)));
    // Se declara el tamaño completo pero llegan menos bytes.
    let mut b = StlBuilder::new(bytes.len() as u64);
    b.push(&bytes[..bytes.len() - 1]).unwrap();
    assert!(matches!(b.finish(), Err(StlError::Truncated { .. })));
    // Llegan más bytes que el tamaño declarado.
    let mut b = StlBuilder::new(bytes.len() as u64);
    b.push(&bytes).unwrap();
    assert!(matches!(b.push(&[0]), Err(StlError::TooMuchData { .. })));
}

/// Prueba real: `TOPO_REAL_DIR` apunta a un directorio con `topo.stl`,
/// `oracle_real.json` y `oracle_real.bin`.
#[test]
#[ignore]
fn stl_real_topography_matches_oracle() {
    let dir = PathBuf::from(
        std::env::var("TOPO_REAL_DIR").expect("define TOPO_REAL_DIR con topo.stl y oracle_real.*"),
    );
    let stl = std::fs::read(dir.join("topo.stl")).unwrap();
    let doc: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(dir.join("oracle_real.json")).unwrap()).unwrap();
    let bin = std::fs::read(dir.join("oracle_real.bin")).unwrap();
    let m = &doc["mesh"];
    let nv = m["n_vertices"].as_u64().unwrap() as usize;
    let nf = m["n_faces"].as_u64().unwrap() as usize;
    assert_eq!((nv, nf), (417_669, 829_677));
    assert_eq!(m["vertices"]["dtype"], "<f8");
    assert_eq!(m["faces"]["dtype"], "<u4");
    let voff = m["vertices"]["offset"].as_u64().unwrap() as usize;
    let foff = m["faces"]["offset"].as_u64().unwrap() as usize;

    let t = Instant::now();
    let mesh = parse_in_chunks(&stl, stl.len()).unwrap();
    let elapsed = t.elapsed();
    eprintln!("stl real: {} vértices, {} caras en {elapsed:?}", mesh.n_vertices(), mesh.n_faces());
    assert_eq!(mesh.n_vertices(), nv);
    assert_eq!(mesh.n_faces(), nf);
    for (i, v) in mesh.vertices.iter().enumerate() {
        let o = voff + i * 8;
        let expected = f64::from_le_bytes(bin[o..o + 8].try_into().unwrap());
        assert_eq!(v.to_bits(), expected.to_bits(), "vértice (aplanado) {i}");
    }
    for (i, f) in mesh.faces.iter().enumerate() {
        let o = foff + i * 4;
        let expected = u32::from_le_bytes(bin[o..o + 4].try_into().unwrap());
        assert_eq!(*f, expected, "cara (aplanada) {i}");
    }
    assert!(elapsed.as_secs_f64() < 1.0, "parseo demasiado lento: {elapsed:?}");

    // Troceado de 8 MiB (como el Worker) y de tamaño irregular: mismo resultado.
    for chunk in [8 * 1024 * 1024usize, 1_000_003] {
        assert_eq!(parse_in_chunks(&stl, chunk).unwrap(), mesh, "troceado {chunk}");
    }
}

/// Cabecera de 84 B con `count = u32::MAX` y `total_size` consistente con ella.
fn oversized_header() -> (Vec<u8>, u64) {
    let mut header = vec![0u8; 80];
    header.extend(u32::MAX.to_le_bytes());
    let total = 84u64 + 50 * u64::from(u32::MAX);
    (header, total)
}

#[test]
fn stl_oversized_header_is_out_of_memory_not_abort() {
    let (header, total) = oversized_header();
    let mut b = StlBuilder::new(total);
    assert_eq!(b.push(&header).unwrap_err(), StlError::OutOfMemory);
    // El error es pegajoso, igual que el resto.
    assert_eq!(b.push(&[]).unwrap_err(), StlError::OutOfMemory);
    assert_eq!(b.finish().unwrap_err(), StlError::OutOfMemory);
}

#[test]
fn stl_total_size_near_u64_max_does_not_overflow() {
    // `received + len` desbordaría u64 si se sumara; aquí solo debe dar NotBinary (cabecera ≠ tamaño).
    let mut b = StlBuilder::new(u64::MAX);
    let mut header = vec![0u8; 80];
    header.extend(1u32.to_le_bytes());
    assert_eq!(b.push(&header).unwrap_err(), StlError::NotBinary);
}
