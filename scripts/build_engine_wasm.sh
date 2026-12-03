#!/usr/bin/env bash
# Compila `engine/topo-wasm` a wasm y genera el artefacto versionado (F1.7).
#
#   bash scripts/build_engine_wasm.sh
#
# Salida: web/src/engine/wasm/* (topo_wasm.js, topo_wasm_bg.wasm y sus .d.ts) y
# engine/ARTIFACT.sha256 (formato `sha256sum`, rutas relativas a la raíz del repo).
#
# Reproducible: el resultado no depende del directorio del repo, de $HOME ni de desde dónde
# se invoque el script (las rutas se remapean con --remap-path-prefix). Requisitos: la
# cadena de Rust de rust-toolchain.toml (con el objetivo wasm32-unknown-unknown) y
# `wasm-bindgen` CLI en la MISMA versión que el crate (0.2.130). No usa wasm-pack ni wasm-opt.
# Para trabajar sin red: `CARGO_NET_OFFLINE=true bash scripts/build_engine_wasm.sh`.
set -euo pipefail

WASM_BINDGEN_VERSION="0.2.130"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
OUT_DIR="$ROOT/web/src/engine/wasm"
CARGO_HOME_DIR="${CARGO_HOME:-$HOME/.cargo}"
RUSTUP_HOME_DIR="${RUSTUP_HOME:-$HOME/.rustup}"

# 1. La CLI debe coincidir exactamente con el crate `wasm-bindgen` (si no, el JS y el wasm no casan).
if ! command -v wasm-bindgen >/dev/null 2>&1; then
  echo "error: falta 'wasm-bindgen' (CLI ${WASM_BINDGEN_VERSION}); instálelo con: cargo install --locked --version ${WASM_BINDGEN_VERSION} wasm-bindgen-cli" >&2
  exit 1
fi
CLI_VERSION="$(wasm-bindgen --version | awk '{print $2}')"
if [ "$CLI_VERSION" != "$WASM_BINDGEN_VERSION" ]; then
  echo "error: wasm-bindgen CLI es ${CLI_VERSION}; se requiere ${WASM_BINDGEN_VERSION}" >&2
  exit 1
fi

# 2. Compilación. RUSTFLAGS se fija aquí (ignora el entorno) para que el artefacto sea el mismo en todos lados.
export RUSTFLAGS="--remap-path-prefix=${ROOT}=/repo --remap-path-prefix=${CARGO_HOME_DIR}=/cargo --remap-path-prefix=${RUSTUP_HOME_DIR}=/rustup"
unset CARGO_ENCODED_RUSTFLAGS
export CARGO_INCREMENTAL=0

cd "$ROOT/engine"
cargo build --release --locked --target wasm32-unknown-unknown -p topo-wasm

TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/engine/target}"
WASM_IN="$TARGET_DIR/wasm32-unknown-unknown/release/topo_wasm.wasm"
if [ ! -f "$WASM_IN" ]; then
  echo "error: no se encontró $WASM_IN" >&2
  exit 1
fi

# 3. Bindings (módulo ES para navegador y Node). Se limpia la salida para no dejar archivos viejos.
mkdir -p "$OUT_DIR"
find "$OUT_DIR" -mindepth 1 -maxdepth 1 -type f -delete
wasm-bindgen --target web --out-dir "$OUT_DIR" --out-name topo_wasm "$WASM_IN"

# 4. Huellas del artefacto (orden fijo, rutas relativas a la raíz).
cd "$ROOT"
( find web/src/engine/wasm -type f | LC_ALL=C sort | xargs sha256sum ) > engine/ARTIFACT.sha256

echo "artefacto: $(wc -c < "$OUT_DIR/topo_wasm_bg.wasm") B en web/src/engine/wasm/topo_wasm_bg.wasm"
cat engine/ARTIFACT.sha256
