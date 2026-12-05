"""Tests for SingleIntersectionEnv, lane capacity incidents, and QueuePressure control."""

from __future__ import annotations

import numpy as np
import pytest

from benchmarks.eval_signal_env import (
    DEMAND_REGIMES,
    FixedTimeController,
    SingleIntersectionEnv,
    run_signal_benchmark,
    verify_signal_results,
)


def test_env_contract_seeded_determinism_and_conservation() -> None:
    env_a = SingleIntersectionEnv(regime="lane_capacity_incident", horizon_steps=120)
    env_b = SingleIntersectionEnv(regime="lane_capacity_incident", horizon_steps=120)

    obs_a, info_a = env_a.reset(seed=123)
    obs_b, _ = env_b.reset(seed=123)
    assert env_a.observation_space.contains(obs_a)
    assert obs_a.dtype == np.float32
    assert info_a["regime"] == "lane_capacity_incident"
    np.testing.assert_array_equal(obs_a, obs_b)

    with pytest.raises(ValueError, match="Invalid phase action"):
        env_a.step(2)

    policy = FixedTimeController(green_steps=6)
    seen_reduced_capacity = False
    done = False
    while not done:
        act_a = policy.select_action(obs_a)
        act_b = policy.select_action(obs_b)
        obs_a, r_a, term_a, trunc_a, info = env_a.step(act_a)
        obs_b, r_b, term_b, trunc_b, _ = env_b.step(act_b)
        assert r_a == r_b
        assert (term_a, trunc_a) == (term_b, trunc_b)
        np.testing.assert_array_equal(obs_a, obs_b)
        if min(info["capacity_factors"]) < 1.0:
            seen_reduced_capacity = True
            assert min(info["capacity_factors"]) == pytest.approx(0.55)
        done = term_a or trunc_a

    assert seen_reduced_capacity
    remaining = int(np.sum(env_a.queues))
    assert info["total_arrivals"] - info["total_departures"] - info["total_dropped"] == remaining


def test_clearance_lost_time_on_phase_switch() -> None:
    env = SingleIntersectionEnv(clearance_steps=1, horizon_steps=10)
    obs, _ = env.reset(seed=9)
    assert int(obs[4]) == 0
    _obs, _reward, _term, _trunc, info = env.step(1)
    assert info["step_departures"] == 0
    assert info["phase_switches"] == 1


def test_multi_regime_20_seed_signal_benchmark_with_paired_diff_cis() -> None:
    results = run_signal_benchmark()
    verify_signal_results(results)
    assert results["n_seeds"] == 20
    assert tuple(results["regimes_evaluated"]) == DEMAND_REGIMES
    assert "right_censoring" in results["methodology_notes"]
    for regime in ("directional_peak_shift", "lane_capacity_incident"):
        comp = results["regimes"][regime]["comparison"]
        assert comp["queue_reduction_pct"] > 0.0
        assert comp["delay_reduction_pct"] > 0.0
        assert comp["paired_diff_queue_pressure_minus_fixed"]["avg_queue_length"]["mean"] < 0.0
