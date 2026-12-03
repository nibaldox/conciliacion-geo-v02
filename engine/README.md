# engine/

Motor Rust de la topografía local (STL → malla → cortes), compilado a wasm y servido al navegador.

## Estructura

- `topo-core/`: núcleo puro, sin dependencias de plataforma ni `rayon`. Su única dependencia es `sha2 =0.10.9` (`default-features = false`).
  - `hash.rs`: `Sha256Stream::new/update/finalize_hex`, envoltura fina de `sha2`. No hay SHA-256 propio; la huella coincide con `sha256sum`.
  - `stl.rs`, `plane.rs`, `section.rs`, `contours.rs`, `grid.rs`: implementados, cada uno documentado en su cabecera `//!`. El decimado no vive en el núcleo: está en `web/src/engine/decimate.ts` (meshoptimizer).
- `Cargo.lock` se versiona: todos los comandos usan `--locked`.
- `topo-wasm/`: bindings `wasm-bindgen` sobre `topo-core` (lector JSON propio en `mini_json.rs`, errores `Error("<código>: <detalle>")` de C7). Expone `StlSession`, `Sha256Stream`, `cut_sections` y `contours` (lotes `CutBatch`/`ContourBatch`; `take_data()` entrega los datos sin duplicarlos y `free()` libera el lote), `plan_grid`, `mesh_positions`/`mesh_indices` (copias con reserva falible: `out_of_memory` en vez de abortar), `mesh_stats`, `dispose` e `info`. Se compila con `scripts/build_engine_wasm.sh`.

## Comandos

```sh
cd engine
cargo test --locked --offline -p topo-core hash
cargo build --locked --offline -p topo-core --target wasm32-unknown-unknown
```

`rust-toolchain.toml` (en la raíz del repositorio) fija Rust 1.97.1 y el target `wasm32-unknown-unknown`. `engine/target/` está ignorado por git.
