"""Deterministic synthetic instability DXF files for tests that must run without real mine data.

The two files mirror the naming convention of the field deliverables
(``INES_<phase>_B<bench>_M<pattern>[_M<pattern>].dxf``) so the filename parser yields phase,
declared bench level and pattern ids, but every coordinate here is invented. Files are written
with ezdxf into a per-process temporary directory (nothing binary is committed).
"""

from __future__ import annotations

import atexit
import functools
import shutil
import tempfile
from pathlib import Path

import ezdxf
import pytest

F12_NAME = "INES_F12_B3095_M18_M19.dxf"
F9_NAME = "INES_F9_B2930_M33.dxf"
F12_STEM = F12_NAME[:-4]
F9_STEM = F9_NAME[:-4]

F12_RINGS = (
    ((92291.5, 21027.5, 3110.0), (92302.0, 21030.0, 3110.0), (92306.0, 21041.0, 3104.0),
     (92296.0, 21044.0, 3098.5), (92288.0, 21036.0, 3106.0)),
    ((92112.0, 21160.0, 3110.0), (92130.0, 21158.0, 3105.0), (92131.0, 21176.0, 3098.0),
     (92113.0, 21178.0, 3095.0)),
    ((92095.0, 21150.0, 3110.0), (92108.0, 21144.0, 3110.0), (92121.0, 21152.0, 3102.0),
     (92122.0, 21167.0, 3097.0), (92109.0, 21173.0, 3095.0), (92096.0, 21165.0, 3103.0)),
    ((92250.0, 21040.0, 3110.0), (92270.0, 21040.0, 3110.0), (92270.0, 21052.0, 3108.0),
     (92258.0, 21052.0, 3103.0), (92258.0, 21068.0, 3098.0), (92250.0, 21068.0, 3095.5)),
)
F12_OVERLAP_INDEXES = (1, 2)

F9_RINGS = (
    ((92700.0, 20850.0, 2945.0), (92712.0, 20846.0, 2945.0), (92718.0, 20858.0, 2940.0),
     (92708.0, 20866.0, 2936.0), (92698.0, 20860.0, 2945.0)),
    ((92740.0, 20800.0, 2945.0), (92756.0, 20816.0, 2945.0), (92756.0, 20800.0, 2938.0),
     (92740.0, 20816.0, 2930.0)),
    ((92780.0, 20900.0, 2945.0), (92786.0, 20900.0, 2945.0), (92786.0, 20906.0, 2940.0),
     (92780.0, 20906.0, 2938.0)),
    ((92800.0, 20700.0, 2945.0), (92824.0, 20700.0, 2945.0), (92824.0, 20712.0, 2940.0),
     (92812.0, 20712.0, 2936.0), (92812.0, 20724.0, 2933.0), (92824.0, 20724.0, 2931.0),
     (92824.0, 20736.0, 2930.0), (92800.0, 20736.0, 2945.0)),
    ((92850.0, 20600.0, 2945.0), (92858.0, 20600.0, 2945.0), (92854.0, 20608.0, 2938.0)),
)
F9_BOWTIE_INDEX = 1
F9_CONCAVE_INDEX = 3


def shoelace_area(ring) -> float:
    total = 0.0
    for (x0, y0, *_), (x1, y1, *_) in zip(ring, ring[1:] + ring[:1]):
        total += x0 * y1 - x1 * y0
    return abs(total) / 2.0


def write_instability_dxf(path: Path, rings, layers, *, units: int | None = 6) -> Path:
    document = ezdxf.new("R2007")
    if units is not None:
        document.header["$INSUNITS"] = units
    for layer in dict.fromkeys(layers):
        document.layers.add(layer)
    modelspace = document.modelspace()
    for ring, layer in zip(rings, layers):
        modelspace.add_polyline3d([tuple(vertex) for vertex in ring], close=True, dxfattribs={"layer": layer})
    document.saveas(str(path))
    return path


def write_synthetic_f12(directory: Path, name: str = F12_NAME) -> Path:
    return write_instability_dxf(Path(directory) / name, F12_RINGS, [F12_STEM] * len(F12_RINGS))


def write_synthetic_f9(directory: Path, name: str = F9_NAME) -> Path:
    layers = [f"{F9_STEM}_{index}" for index in range(1, len(F9_RINGS) + 1)]
    return write_instability_dxf(Path(directory) / name, F9_RINGS, layers)


@functools.lru_cache(maxsize=1)
def synthetic_instability_dir() -> Path:
    directory = Path(tempfile.mkdtemp(prefix="synthetic-instability-dxf-"))
    atexit.register(shutil.rmtree, directory, ignore_errors=True)
    write_synthetic_f12(directory)
    write_synthetic_f9(directory)
    return directory


def synthetic_f12_path() -> Path:
    return synthetic_instability_dir() / F12_NAME


def synthetic_f9_path() -> Path:
    return synthetic_instability_dir() / F9_NAME


REAL_DATA_INPUT = Path(__file__).resolve().parents[2] / "data-input"
REAL_DATA_SKIP_REASON = "requires the real data-input DXF files"
SOURCES = ("synthetic", "real")


def source_paths(source: str) -> tuple[Path, Path]:
    if source == "synthetic":
        return synthetic_f12_path(), synthetic_f9_path()
    paths = (REAL_DATA_INPUT / F12_NAME, REAL_DATA_INPUT / F9_NAME)
    if not all(path.exists() for path in paths):
        pytest.skip(REAL_DATA_SKIP_REASON)
    return paths


def require_real_dxf(path: Path) -> Path:
    if not path.exists():
        pytest.skip(REAL_DATA_SKIP_REASON)
    return path


def source_path(source: str, label: str) -> Path:
    f12, f9 = source_paths(source)
    return f12 if label == "F12" else f9
