# engine/

Motor Rust de la topografía local (STL → malla → cortes), compilado a wasm y servido al navegador.

## Estructura

- `topo-core/`: núcleo puro, sin dependencias de plataforma ni `rayon`. Su única dependencia es `sha2 =0.10.9` (`default-features = false`).
  - `hash.rs`: `Sha256Stream::new/update/finalize_hex`, envoltura fina de `sha2`. No hay SHA-256 propio; la huella coincide con `sha256sum`.
  - `stl.rs`, `plane.rs`, `section.rs`, `decimate.rs`, `contours.rs`, `grid.rs`: vacíos, cada uno con su dueño indicado en el primer comentario.
- `Cargo.lock` se versiona: todos los comandos usan `--locked`.
- `topo-wasm` (bindings) lo agrega F1.7.

## Comandos

```sh
cd engine
cargo test --locked --offline -p topo-core hash
cargo build --locked --offline -p topo-core --target wasm32-unknown-unknown
```

`rust-toolchain.toml` (en la raíz del repositorio) fija Rust 1.97.1 y el target `wasm32-unknown-unknown`. `engine/target/` está ignorado por git.
