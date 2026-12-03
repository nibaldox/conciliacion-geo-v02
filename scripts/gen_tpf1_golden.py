#!/usr/bin/env python
"""Genera los golden de transporte TPF1 (contrato C3, tarea W0.3).

Escribe en ``tests/fixtures/topo_local/``:

* ``tpf1_golden.bin``          lote ``section`` de 3 items (2 ``ok`` y 1 ``failed``).
* ``tpf1_station_golden.bin``  lote ``station`` con ``sector`` y ``longitudinal_step``.
* ``tpf1_golden.json``         los mismos lotes en claro, para que el codificador
  TypeScript (F1.10) reconstruya los bytes y los compare byte a byte. Las claves
  de cada lote siguen el orden canónico de la cabecera TPF1: ``kind``, [``sector``,
  ``longitudinal_step``], ``topo_sha256``, ``cutter_version``, ``engine``,
  ``items`` (más ``bin_sha256`` al final); los items ``failed`` llevan
  ``offset = 0``.

Los datos son sintéticos y deterministas (sin aleatoriedad ni reloj).

Uso::

    python scripts/gen_tpf1_golden.py            # reescribe los archivos
    python scripts/gen_tpf1_golden.py --check    # falla si difieren del disco
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from api import topo_local_contract as c  # noqa: E402

OUT_DIR = ROOT / "tests" / "fixtures" / "topo_local"
TOPO_SHA256 = hashlib.sha256(b"conciliacion-topo-local/tpf1-golden/synthetic").hexdigest()
ENGINE = c.EngineInfo(kind="wasm", version="0.1.0", fp_mode=c.ENGINE_FP_MODE)

# Secciones sintéticas: (origen, acimut en grados, largo). dx/dy como las calcula el servidor.
_SECTIONS = [
    ((1000.0, 2000.0), 30.0, 200.0),
    ((1050.5, 2010.25), 120.0, 150.0),
    ((1100.0, 2020.0), 0.0, 100.0),
    ((1010.0, 2005.0), 45.0, 80.0),
    ((1020.0, 2005.0), 45.0, 80.0),
]
_STATION_SECTOR = "Sector Ñ-1"  # no ASCII a propósito: JSON.stringify no escapa
_STATION_STEP = 2.0


def _key(i: int) -> str:
    (ox, oy), az, length = _SECTIONS[i]
    rad = np.deg2rad(az)
    return c.section_key((ox, oy), float(np.sin(rad)), float(np.cos(rad)), -length / 2.0, length / 2.0)


def _item(i: int, dists, elevs) -> c.TpfItem:
    d = np.round(np.asarray(dists, dtype=np.float64), c.NODE_DISTANCE_DECIMALS)
    return c.TpfItem(_key(i), "ok", [], d, np.asarray(elevs, dtype=np.float64))


def section_batch() -> c.TpfBatch:
    items = [
        _item(0, [-100.0, -62.417, -20.003, 0.0, 41.25, 99.999], [3101.234567891, 3104.5, 3110.0000001, 3112.75, 3109.125, 3103.333333333]),
        _item(1, [-75.0, -10.5, 60.125], [3098.0, 3099.987654321, 3105.5]),
        c.TpfItem(_key(2), "failed", ["no_section_intersection"]),
    ]
    return c.TpfBatch("section", TOPO_SHA256, c.CUTTER_VERSION, ENGINE, items)


def station_batch() -> c.TpfBatch:
    items = [
        _item(3, [-40.0, -12.345, 0.0, 17.5, 40.0], [3100.5, 3101.25, 3102.0, 3101.8125, 3100.0625]),
        _item(4, [-40.0, 0.0, 40.0], [3099.0, 3100.123456789, 3098.5]),
    ]
    return c.TpfBatch(
        "station", TOPO_SHA256, c.CUTTER_VERSION, ENGINE, items,
        sector=_STATION_SECTOR, longitudinal_step=_STATION_STEP,
    )


def _plain(batch: c.TpfBatch, body: bytes) -> dict:
    parsed = c.parse_tpf1(body)
    # Mismo orden canónico que la cabecera TPF1 (ver api/topo_local_contract.py):
    # kind, [sector, longitudinal_step], topo_sha256, cutter_version, engine, items.
    out: dict = {"kind": batch.kind}
    if batch.kind == "station":
        out["sector"] = batch.sector
        out["longitudinal_step"] = batch.longitudinal_step
    out["topo_sha256"] = batch.topo_sha256
    out["cutter_version"] = batch.cutter_version
    out["engine"] = {"kind": ENGINE.kind, "version": ENGINE.version, "fp_mode": ENGINE.fp_mode}
    out["items"] = [
        {
            "section_key": it.section_key,
            "status": it.status,
            "warnings": list(it.warnings),
            "n": it.n,
            "offset": it.offset,
            "distances": it.distances.tolist(),
            "elevations": it.elevations.tolist(),
        }
        for it in parsed.items
    ]
    out["bin_sha256"] = hashlib.sha256(body).hexdigest()
    return out


def build_all() -> dict[str, bytes]:
    sec, sta = section_batch(), station_batch()
    sec_body, sta_body = c.encode_tpf1(sec), c.encode_tpf1(sta)
    doc = {
        "contract": c.CONTRACT_NAME,
        "note": "Golden de transporte TPF1 (W0.3). 'section' -> tpf1_golden.bin, 'station' -> tpf1_station_golden.bin.",
        "section": _plain(sec, sec_body),
        "station": _plain(sta, sta_body),
    }
    return {
        "tpf1_golden.bin": sec_body,
        "tpf1_station_golden.bin": sta_body,
        "tpf1_golden.json": (json.dumps(doc, indent=2, ensure_ascii=False) + "\n").encode("utf-8"),
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Genera los golden de transporte TPF1")
    ap.add_argument("--check", action="store_true", help="solo comparar con los archivos en disco")
    args = ap.parse_args(argv)
    files = build_all()
    bad = []
    for name, data in files.items():
        path = OUT_DIR / name
        if args.check:
            if not path.exists() or path.read_bytes() != data:
                bad.append(name)
        else:
            OUT_DIR.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
            print(f"escrito {path.relative_to(ROOT)} ({len(data)} B)")
    if bad:
        print("difieren del generador:", ", ".join(bad), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
