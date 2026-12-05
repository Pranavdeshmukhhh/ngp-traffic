"""Deterministic single-intersection queue simulator and multi-regime signal benchmark."""

from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path
from typing import Any

import numpy as np

ANALYTICS_ROOT = Path(__file__).resolve().parents[1]
if str(ANALYTICS_ROOT) not in sys.path:
    sys.path.insert(0, str(ANALYTICS_ROOT))

BENCHMARKS_DIR = ANALYTICS_ROOT / "benchmarks"
SIGNAL_JSON_PATH = BENCHMARKS_DIR / "signal_results.json"
SIGNAL_MD_PATH = BENCHMARKS_DIR / "signal_results.md"

DEMAND_REGIMES: tuple[str, ...] = (
    "balanced",
    "directional_peak_shift",
    "lane_capacity_incident",
)
DEFAULT_SEEDS: list[int] = list(range(42, 62))  # 20 reproducible seeds
INCIDENT_CAPACITY_REDUCTION = 0.45  # 45% saturation reduction -> 55% effective discharge

try:
    import gymnasium as gym
    from gymnasium import spaces

    GYMNASIUM_INSTALLED = True
    _BaseEnv = gym.Env
except ImportError:  # pragma: no cover - exercised when gymnasium is omitted locally
    GYMNASIUM_INSTALLED = False

    class _Discrete:
        def __init__(self, n: int) -> None:
            self.n = int(n)

        def contains(self, x: Any) -> bool:
            return isinstance(x, (int, np.integer)) and 0 <= int(x) < self.n

    class _Box:
        def __init__(self, low: np.ndarray, high: np.ndarray, dtype: Any = np.float32) -> None:
            self.low = np.asarray(low, dtype=dtype)
            self.high = np.asarray(high, dtype=dtype)
            self.shape = self.low.shape
            self.dtype = np.dtype(dtype)

        def contains(self, x: Any) -> bool:
            arr = np.asarray(x)
            return (
                arr.shape == self.shape
                and bool(np.all(arr >= self.low - 1e-6))
                and bool(np.all(arr <= self.high + 1e-6))
            )

    class _Spaces:
        Discrete = _Discrete
        Box = _Box

    spaces = _Spaces()

    class _BaseEnv:
        metadata: dict[str, Any] = {}
        np_random: np.random.Generator

        def reset(
            self,
            *,
            seed: int | None = None,
            options: dict[str, Any] | None = None,
        ) -> tuple[np.ndarray, dict[str, Any]]:
            self.np_random = np.random.default_rng(seed)
            return np.zeros(1, dtype=np.float32), {}


class SingleIntersectionEnv(_BaseEnv):
    """Gymnasium-compatible 4-approach, 2-phase discrete-time intersection queue simulator.

    Phases:
      - `0`: North/South green (`N`, `S` approaches discharge)
      - `1`: East/West green (`E`, `W` approaches discharge)
    Switching phases incurs `clearance_steps` lost time (all-red, zero departures).
    In `lane_capacity_incident`, stochastic incident windows reduce corridor saturation
    discharge capacity by 45% (simulating lane blockage rather than demand spikes alone).
    """

    metadata = {"render_modes": []}

    def __init__(
        self,
        *,
        regime: str = "directional_peak_shift",
        dt_sec: float = 5.0,
        horizon_steps: int = 360,
        saturation_veh_per_step: int = 3,
        clearance_steps: int = 1,
        max_queue: int = 100,
    ) -> None:
        super().__init__()
        if regime not in DEMAND_REGIMES:
            raise ValueError(f"Unknown regime {regime!r}; expected one of {DEMAND_REGIMES}")
        self.regime = regime
        self.dt_sec = float(dt_sec)
        self.horizon_steps = int(horizon_steps)
        self.saturation_veh_per_step = int(saturation_veh_per_step)
        self.clearance_steps = int(clearance_steps)
        self.max_queue = int(max_queue)

        self.action_space = spaces.Discrete(2)
        low = np.zeros(7, dtype=np.float32)
        high = np.array(
            [max_queue, max_queue, max_queue, max_queue, 1.0, float(horizon_steps), 1.0],
            dtype=np.float32,
        )
        self.observation_space = spaces.Box(low=low, high=high, dtype=np.float32)

        self.queues = np.zeros(4, dtype=np.int64)
        self.current_phase = 0
        self.phase_elapsed = 0
        self.step_count = 0
        self.clearance_remaining = 0
        self.total_arrivals = 0
        self.total_departures = 0
        self.total_dropped = 0
        self.total_queue_veh_steps = 0
        self.max_queue_observed = 0
        self.phase_switches = 0
        self.np_random = np.random.default_rng(0)
        self._rate_schedule = np.zeros((self.horizon_steps, 4), dtype=float)
        self._capacity_schedule = np.ones((self.horizon_steps, 4), dtype=float)
        self._cap_acc = np.zeros(4, dtype=float)

    def _build_schedules(
        self, regime: str, rng: np.random.Generator
    ) -> tuple[np.ndarray, np.ndarray]:
        """Build exogenous arrival rate and saturation capacity schedules per regime."""
        rates = np.zeros((self.horizon_steps, 4), dtype=float)
        cap_factors = np.ones((self.horizon_steps, 4), dtype=float)

        if regime == "balanced":
            rates[:] = np.array([0.75, 0.75, 0.75, 0.75], dtype=float)
            return rates, cap_factors

        if regime == "directional_peak_shift":
            half = self.horizon_steps // 2
            rates[:half] = np.array([1.25, 1.15, 0.35, 0.35], dtype=float)
            rates[half:] = np.array([0.35, 0.35, 1.25, 1.15], dtype=float)
            return rates, cap_factors

        # lane_capacity_incident: steady moderate arrivals + 45% lane-capacity drop on affected axis
        rates[:] = np.array([0.75, 0.75, 0.75, 0.75], dtype=float)
        t = 15
        while t < self.horizon_steps - 30:
            if rng.random() < 0.04:
                dur = int(rng.integers(45, 75))
                axis = int(rng.integers(0, 2))
                end = min(self.horizon_steps, t + dur)
                factor = 1.0 - INCIDENT_CAPACITY_REDUCTION
                if axis == 0:
                    cap_factors[t:end, 0:2] = factor
                else:
                    cap_factors[t:end, 2:4] = factor
                t = end + 20
            else:
                t += 1
        return rates, cap_factors

    def _get_obs(self) -> np.ndarray:
        return np.array(
            [
                float(self.queues[0]),
                float(self.queues[1]),
                float(self.queues[2]),
                float(self.queues[3]),
                float(self.current_phase),
                float(self.phase_elapsed),
                float(self.step_count / max(1, self.horizon_steps)),
            ],
            dtype=np.float32,
        )

    def reset(
        self,
        *,
        seed: int | None = None,
        options: dict[str, Any] | None = None,
    ) -> tuple[np.ndarray, dict[str, Any]]:
        if GYMNASIUM_INSTALLED:
            super().reset(seed=seed, options=options)
        else:
            self.np_random = np.random.default_rng(seed)

        regime = self.regime
        if isinstance(options, dict) and options.get("regime"):
            regime = str(options["regime"])
            if regime not in DEMAND_REGIMES:
                raise ValueError(f"Unknown regime {regime!r}")
            self.regime = regime

        self._rate_schedule, self._capacity_schedule = self._build_schedules(
            self.regime, self.np_random
        )
        self.queues = np.array([2, 2, 2, 2], dtype=np.int64)
        self.current_phase = 0
        self.phase_elapsed = 0
        self.step_count = 0
        self.clearance_remaining = 0
        self._cap_acc = np.zeros(4, dtype=float)
        self.total_arrivals = int(np.sum(self.queues))
        self.total_departures = 0
        self.total_dropped = 0
        self.total_queue_veh_steps = 0
        self.max_queue_observed = int(np.max(self.queues))
        self.phase_switches = 0
        return self._get_obs(), {"initial_queues": self.queues.tolist(), "regime": self.regime}

    def step(self, action: int) -> tuple[np.ndarray, float, bool, bool, dict[str, Any]]:
        if not isinstance(action, (int, np.integer)) or int(action) not in (0, 1):
            raise ValueError(f"Invalid phase action {action!r}; expected 0 (NS) or 1 (EW)")
        act = int(action)

        step_idx = min(self.step_count, self.horizon_steps - 1)
        arrivals = self.np_random.poisson(self._rate_schedule[step_idx]).astype(np.int64)
        self.total_arrivals += int(np.sum(arrivals))
        self.queues = self.queues + arrivals

        departures = np.zeros(4, dtype=np.int64)
        if act != self.current_phase:
            self.current_phase = act
            self.phase_elapsed = 0
            self.phase_switches += 1
            self.clearance_remaining = max(0, self.clearance_steps - 1)
            self._cap_acc[:] = 0.0
        elif self.clearance_remaining > 0:
            self.clearance_remaining -= 1
            self.phase_elapsed += 1
        else:
            self.phase_elapsed += 1
            active_idx = (0, 1) if self.current_phase == 0 else (2, 3)
            for idx in active_idx:
                eff_cap = self.saturation_veh_per_step * self._capacity_schedule[step_idx, idx]
                self._cap_acc[idx] += eff_cap
                budget = int(math.floor(self._cap_acc[idx] + 1e-9))
                self._cap_acc[idx] = max(0.0, self._cap_acc[idx] - budget)
                served = min(int(self.queues[idx]), budget)
                departures[idx] = served
                self.queues[idx] -= served

        overflow = np.maximum(0, self.queues - self.max_queue)
        if np.any(overflow > 0):
            self.total_dropped += int(np.sum(overflow))
            self.queues = np.minimum(self.queues, self.max_queue)

        step_departures = int(np.sum(departures))
        self.total_departures += step_departures
        total_q = int(np.sum(self.queues))
        self.total_queue_veh_steps += total_q
        self.max_queue_observed = max(self.max_queue_observed, int(np.max(self.queues)))
        self.step_count += 1

        terminated = False
        truncated = self.step_count >= self.horizon_steps
        reward = -float(total_q)
        info = {
            "arrivals": arrivals.tolist(),
            "departures": departures.tolist(),
            "step_departures": step_departures,
            "capacity_factors": self._capacity_schedule[step_idx].tolist(),
            "total_queue": total_q,
            "phase": self.current_phase,
            "phase_switches": self.phase_switches,
            "total_arrivals": self.total_arrivals,
            "total_departures": self.total_departures,
            "total_dropped": self.total_dropped,
        }
        return self._get_obs(), reward, terminated, truncated, info


class FixedTimeController:
    """Symmetric fixed-cycle traffic signal controller (alternates every `green_steps`)."""

    name = "fixed_time"

    def __init__(self, *, green_steps: int = 6) -> None:
        self.green_steps = int(green_steps)

    def select_action(self, obs: np.ndarray) -> int:
        phase = int(obs[4])
        elapsed = int(obs[5])
        if elapsed >= self.green_steps:
            return 1 - phase
        return phase


class QueuePressureActuatedController:
    """Isolated queue-pressure actuated controller with min/max green constraints.

    Selects phase from isolated intersection queue sums (does not model downstream
    network link pressure).
    """

    name = "queue_pressure_actuated"

    def __init__(
        self,
        *,
        min_green_steps: int = 2,
        max_green_steps: int = 12,
        switch_margin: int = 2,
    ) -> None:
        self.min_green_steps = int(min_green_steps)
        self.max_green_steps = int(max_green_steps)
        self.switch_margin = int(switch_margin)

    def select_action(self, obs: np.ndarray) -> int:
        ns_pressure = float(obs[0] + obs[1])
        ew_pressure = float(obs[2] + obs[3])
        phase = int(obs[4])
        elapsed = int(obs[5])

        cur_pressure = ns_pressure if phase == 0 else ew_pressure
        opp_pressure = ew_pressure if phase == 0 else ns_pressure

        if elapsed < self.min_green_steps:
            return phase
        if elapsed >= self.max_green_steps and opp_pressure > 0:
            return 1 - phase
        if cur_pressure == 0 and opp_pressure > 0:
            return 1 - phase
        if opp_pressure - cur_pressure >= self.switch_margin:
            return 1 - phase
        return phase


def _bootstrap_ci(
    values: list[float] | np.ndarray,
    *,
    n_boot: int = 2000,
    boot_seed: int = 2026,
) -> dict[str, float]:
    """Compute mean, std, and percentile 95% bootstrap confidence interval."""
    arr = np.asarray(values, dtype=float)
    mean_val = float(np.mean(arr))
    std_val = float(np.std(arr, ddof=0))
    if len(arr) < 2:
        return {
            "mean": round(mean_val, 4),
            "std": round(std_val, 4),
            "ci95_low": round(mean_val, 4),
            "ci95_high": round(mean_val, 4),
        }

    rng = np.random.default_rng(boot_seed)
    idx = rng.integers(0, len(arr), size=(n_boot, len(arr)))
    boot_means = np.mean(arr[idx], axis=1)
    ci_low, ci_high = np.percentile(boot_means, [2.5, 97.5])
    return {
        "mean": round(mean_val, 4),
        "std": round(std_val, 4),
        "ci95_low": round(float(ci_low), 4),
        "ci95_high": round(float(ci_high), 4),
    }


def evaluate_policy(
    controller: FixedTimeController | QueuePressureActuatedController,
    *,
    seeds: list[int],
    regime: str = "directional_peak_shift",
    env_kwargs: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Run seeded deterministic episodes and aggregate queue/delay stats with 95% bootstrap CIs."""
    kwargs = dict(env_kwargs or {})
    kwargs["regime"] = regime
    episodes: list[dict[str, Any]] = []

    for seed in seeds:
        env = SingleIntersectionEnv(**kwargs)
        obs, _ = env.reset(seed=seed)
        done = False
        while not done:
            action = controller.select_action(obs)
            obs, _reward, terminated, truncated, _info = env.step(action)
            done = terminated or truncated

        avg_queue = env.total_queue_veh_steps / max(1, env.step_count)
        avg_delay_sec = (env.total_queue_veh_steps * env.dt_sec) / max(1, env.total_arrivals)
        end_queue_veh = int(np.sum(env.queues))
        episodes.append(
            {
                "seed": seed,
                "avg_queue_length": round(float(avg_queue), 4),
                "avg_delay_sec_per_veh": round(float(avg_delay_sec), 4),
                "max_queue_length": int(env.max_queue_observed),
                "end_queue_veh": end_queue_veh,
                "spillback_dropped_veh": int(env.total_dropped),
                "total_departures": int(env.total_departures),
                "total_arrivals": int(env.total_arrivals),
                "phase_switches": int(env.phase_switches),
            }
        )

    return {
        "policy": controller.name,
        "regime": regime,
        "summary": {
            "avg_queue_length": _bootstrap_ci([e["avg_queue_length"] for e in episodes]),
            "avg_delay_sec_per_veh": _bootstrap_ci([e["avg_delay_sec_per_veh"] for e in episodes]),
            "max_queue_length": _bootstrap_ci([e["max_queue_length"] for e in episodes]),
            "end_queue_veh": _bootstrap_ci([e["end_queue_veh"] for e in episodes]),
            "spillback_dropped_veh": _bootstrap_ci([e["spillback_dropped_veh"] for e in episodes]),
            "total_departures": _bootstrap_ci([e["total_departures"] for e in episodes]),
            "phase_switches": _bootstrap_ci([e["phase_switches"] for e in episodes]),
        },
        "episodes": episodes,
    }


def _paired_diff_ci(
    ep_fixed: list[dict[str, Any]],
    ep_actuated: list[dict[str, Any]],
    metric: str,
) -> dict[str, float]:
    """Compute paired 95% bootstrap CI on `(queue_pressure_actuated - fixed_time)` per seed."""
    diffs = np.array([a[metric] - f[metric] for f, a in zip(ep_fixed, ep_actuated, strict=True)])
    return _bootstrap_ci(diffs, n_boot=2000, boot_seed=2027)


def run_signal_benchmark(
    seeds: list[int] | None = None,
    regimes: tuple[str, ...] | list[str] | None = None,
) -> dict[str, Any]:
    """Compare Fixed-Time vs Queue-Pressure Actuated across 3 regimes and 20 seeds."""
    eval_seeds = list(seeds) if seeds is not None else list(DEFAULT_SEEDS)
    eval_regimes = tuple(regimes) if regimes is not None else DEMAND_REGIMES

    regimes_out: dict[str, Any] = {}
    for regime in eval_regimes:
        fixed = evaluate_policy(
            FixedTimeController(green_steps=6), seeds=eval_seeds, regime=regime
        )
        queue_pressure = evaluate_policy(
            QueuePressureActuatedController(
                min_green_steps=2, max_green_steps=12, switch_margin=2
            ),
            seeds=eval_seeds,
            regime=regime,
        )
        fixed_q = fixed["summary"]["avg_queue_length"]["mean"]
        qp_q = queue_pressure["summary"]["avg_queue_length"]["mean"]
        fixed_d = fixed["summary"]["avg_delay_sec_per_veh"]["mean"]
        qp_d = queue_pressure["summary"]["avg_delay_sec_per_veh"]["mean"]

        ep_f = fixed["episodes"]
        ep_qp = queue_pressure["episodes"]
        regimes_out[regime] = {
            "policies": {
                "fixed_time": fixed,
                "queue_pressure_actuated": queue_pressure,
            },
            "comparison": {
                "queue_reduction_pct": round((fixed_q - qp_q) / max(1e-9, fixed_q) * 100.0, 2),
                "delay_reduction_pct": round((fixed_d - qp_d) / max(1e-9, fixed_d) * 100.0, 2),
                "paired_diff_queue_pressure_minus_fixed": {
                    "avg_queue_length": _paired_diff_ci(ep_f, ep_qp, "avg_queue_length"),
                    "avg_delay_sec_per_veh": _paired_diff_ci(
                        ep_f, ep_qp, "avg_delay_sec_per_veh"
                    ),
                    "max_queue_length": _paired_diff_ci(ep_f, ep_qp, "max_queue_length"),
                },
            },
        }

    return {
        "benchmark": "single_intersection_signal_control",
        "simulator_type": "deterministic_synthetic_queue_simulator",
        "gymnasium_installed": GYMNASIUM_INSTALLED,
        "n_seeds": len(eval_seeds),
        "seeds": eval_seeds,
        "regimes_evaluated": list(eval_regimes),
        "bootstrap_resamples": 2000,
        "methodology_notes": {
            "actuation_scope": (
                "QueuePressureActuatedController operates on isolated intersection queue sums "
                "(no downstream spillback coupling from neighboring intersections)."
            ),
            "right_censoring": (
                "Episodes terminate at fixed horizon T=360 steps (1800s). Accumulated vehicle-step "
                "delay excludes post-horizon delay for queued vehicles (`end_queue_veh`); "
                "all comparisons are finite-horizon right-censored at 1800s."
            ),
        },
        "env_config": {
            "dt_sec": 5.0,
            "horizon_steps": 360,
            "episode_duration_sec": 1800,
            "saturation_veh_per_step": 3,
            "incident_capacity_reduction": INCIDENT_CAPACITY_REDUCTION,
            "clearance_steps": 1,
            "max_queue": 100,
        },
        "regimes": regimes_out,
    }


def render_markdown_report(results: dict[str, Any]) -> str:
    """Format multi-regime signal benchmark JSON results into Markdown tables with paired CIs."""
    lines = [
        "# Single-Intersection Signal Control Benchmark (Multi-Regime, 20 Seeds)",
        "",
        f"> **Simulator:** `{results['simulator_type']}` | "
        f"`gymnasium` installed: `{results['gymnasium_installed']}` | "
        f"**Seeds:** `n={results['n_seeds']}` (`{results['seeds'][0]}..{results['seeds'][-1]}`) | "
        f"**Bootstrap:** `{results['bootstrap_resamples']}` resamples (95% CI)",
        "",
        f"> **Right-Censoring & Scope:** {results['methodology_notes']['right_censoring']} "
        f"{results['methodology_notes']['actuation_scope']}",
        "",
    ]
    for regime in results["regimes_evaluated"]:
        r_data = results["regimes"][regime]
        comp = r_data["comparison"]
        pdiff = comp["paired_diff_queue_pressure_minus_fixed"]
        dq = pdiff["avg_queue_length"]
        dd = pdiff["avg_delay_sec_per_veh"]
        lines.extend(
            [
                f"## Regime: `{regime}`",
                "",
                "| Policy | Avg Queue [95% CI] | Avg Delay [95% CI] (s/veh) "
                "| Max Queue [95% CI] | End Queue | Spillback Dropped |",
                "| --- | ---: | ---: | ---: | ---: | ---: |",
            ]
        )
        for p_key in ("fixed_time", "queue_pressure_actuated"):
            s = r_data["policies"][p_key]["summary"]
            aq = s["avg_queue_length"]
            ad = s["avg_delay_sec_per_veh"]
            mq = s["max_queue_length"]
            eq = s["end_queue_veh"]
            sp = s["spillback_dropped_veh"]
            lines.append(
                f"| `{p_key}` | "
                f"{aq['mean']:.2f} [{aq['ci95_low']:.2f}, {aq['ci95_high']:.2f}] | "
                f"{ad['mean']:.2f} [{ad['ci95_low']:.2f}, {ad['ci95_high']:.2f}] | "
                f"{mq['mean']:.1f} [{mq['ci95_low']:.1f}, {mq['ci95_high']:.1f}] | "
                f"{eq['mean']:.2f} | {sp['mean']:.2f} |"
            )
        lines.extend(
            [
                "",
                f"- **Paired difference (`queue_pressure_actuated - fixed_time`) in `{regime}`:** "
                f"queue={dq['mean']:+.2f} [{dq['ci95_low']:+.2f}, {dq['ci95_high']:+.2f}] veh "
                f"(`{comp['queue_reduction_pct']:+.2f}%`), "
                f"delay={dd['mean']:+.2f} [{dd['ci95_low']:+.2f}, {dd['ci95_high']:+.2f}] s/veh "
                f"(`{comp['delay_reduction_pct']:+.2f}%`).",
                "",
            ]
        )
    return "\n".join(lines)


def verify_signal_results(results: dict[str, Any]) -> None:
    """Assert seed count, 3-regime coverage, paired CI invariants, and determinism."""
    if results.get("n_seeds", 0) < 20:
        raise AssertionError(f"Expected >= 20 seeds, got {results.get('n_seeds')}")
    for regime in DEMAND_REGIMES:
        if regime not in results.get("regimes", {}):
            raise AssertionError(f"Missing regime {regime}")
        r_data = results["regimes"][regime]
        for p_key in ("fixed_time", "queue_pressure_actuated"):
            s = r_data["policies"][p_key]["summary"]
            for metric in ("avg_queue_length", "avg_delay_sec_per_veh", "max_queue_length"):
                m = s[metric]
                if not (m["ci95_low"] <= m["mean"] + 1e-9 and m["mean"] <= m["ci95_high"] + 1e-9):
                    raise AssertionError(f"Invalid CI bounds on {regime}.{p_key}.{metric}: {m}")
        pdiff = r_data["comparison"]["paired_diff_queue_pressure_minus_fixed"]
        for metric in ("avg_queue_length", "avg_delay_sec_per_veh", "max_queue_length"):
            d = pdiff[metric]
            if not (d["ci95_low"] <= d["mean"] + 1e-9 and d["mean"] <= d["ci95_high"] + 1e-9):
                raise AssertionError(f"Invalid paired diff CI on {regime}.{metric}: {d}")

    for asym_regime in ("directional_peak_shift", "lane_capacity_incident"):
        r_asym = results["regimes"][asym_regime]
        fixed_s = r_asym["policies"]["fixed_time"]["summary"]
        qp_s = r_asym["policies"]["queue_pressure_actuated"]["summary"]
        if qp_s["avg_queue_length"]["mean"] >= fixed_s["avg_queue_length"]["mean"]:
            raise AssertionError(f"[{asym_regime}] Expected Queue-Pressure avg_queue < Fixed-Time")
        if qp_s["avg_delay_sec_per_veh"]["mean"] >= fixed_s["avg_delay_sec_per_veh"]["mean"]:
            raise AssertionError(f"[{asym_regime}] Expected Queue-Pressure avg_delay < Fixed-Time")

    replay = run_signal_benchmark(seeds=results["seeds"][:2], regimes=results["regimes_evaluated"])
    for regime in results["regimes_evaluated"]:
        for p_key in ("fixed_time", "queue_pressure_actuated"):
            orig_eps = results["regimes"][regime]["policies"][p_key]["episodes"][:2]
            rep_eps = replay["regimes"][regime]["policies"][p_key]["episodes"]
            if orig_eps != rep_eps:
                raise AssertionError(
                    f"Signal benchmark failed seeded determinism on {regime}/{p_key}"
                )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Benchmark Fixed-Time vs Queue-Pressure signal control"
    )
    parser.add_argument("--write", action="store_true", help="Write JSON and Markdown reports")
    parser.add_argument("--verify", action="store_true", help="Verify invariants for CI")
    args = parser.parse_args(argv)

    results = run_signal_benchmark()

    if args.verify:
        verify_signal_results(results)

    if args.write:
        BENCHMARKS_DIR.mkdir(parents=True, exist_ok=True)
        SIGNAL_JSON_PATH.write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")
        SIGNAL_MD_PATH.write_text(render_markdown_report(results), encoding="utf-8")

    print(
        f"Signal benchmark [gymnasium_installed={results['gymnasium_installed']} | "
        f"n_seeds={results['n_seeds']} | regimes={results['regimes_evaluated']}]:"
    )
    for regime in results["regimes_evaluated"]:
        r = results["regimes"][regime]
        dq = r["comparison"]["paired_diff_queue_pressure_minus_fixed"]["avg_queue_length"]
        comp = r["comparison"]
        print(
            f"  {regime}: diff(QP-FT)={dq['mean']:+.2f} "
            f"[{dq['ci95_low']:+.2f},{dq['ci95_high']:+.2f}] veh "
            f"({comp['queue_reduction_pct']:+.1f}% queue, "
            f"{comp['delay_reduction_pct']:+.1f}% delay)"
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
