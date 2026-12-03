import dataclasses

import pytest

from core.config import INSTABILITY, InstabilityDefaults


def test_instability_default_closure_tolerance():
    assert InstabilityDefaults().closure_tolerance_m == 0.01


def test_instability_default_elevation_tolerance():
    assert InstabilityDefaults().elevation_tolerance_m == 0.5


def test_instability_default_bench_level_tolerance():
    assert InstabilityDefaults().bench_level_tolerance_m == 1.0


def test_instability_singleton_is_instance():
    assert isinstance(INSTABILITY, InstabilityDefaults)


def test_instability_defaults_is_frozen():
    with pytest.raises(dataclasses.FrozenInstanceError):
        INSTABILITY.closure_tolerance_m = 0.02
