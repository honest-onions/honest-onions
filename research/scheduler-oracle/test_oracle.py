"""Optional tests against synthetic constraints and fresh public CLI exports."""

import json
import subprocess
import unittest
from pathlib import Path

from oracle import solve


def export(root, *options):
    command = ["pnpm", "--silent", "hon", "schedule", root, "--export-problem", *options]
    return json.loads(subprocess.check_output(command, cwd=Path(__file__).resolve().parents[2]))


def task(node, duration, load, **kwargs):
    return {
        "node": node,
        "duration": duration,
        "range": {"min": duration, "max": duration},
        "load": load,
        "needs": [],
        "heat": [],
        "safe": False,
        "additions": [],
        "successors": [],
        "control": [],
        **kwargs,
    }


def problem(*tasks, **kwargs):
    return {
        "root": "test",
        "mode": "jit",
        "cook": 100,
        "move": 0,
        "wash": 0,
        "windows": [],
        "forcedWaitsAvailable": True,
        "issues": [],
        "warnings": [],
        "resources": [],
        "tasks": tasks,
        **kwargs,
    }


class Feasibility(unittest.TestCase):
    def test_start_when_capacity_and_long_offset(self):
        a = task("a", 30, 75, poll={"count": 3, "cost": 6})
        b = task("b", 30, 25, control=[{"kind": "start-when", "op": "a", "offset": 0}])
        p = problem(a, b)
        self.assertEqual(solve(p)["status"], "feasible")
        b["load"] = 26
        self.assertEqual(solve(p)["status"], "infeasible")
        b["control"][0]["offset"] = 100000
        self.assertEqual(solve(p)["status"], "feasible")

    def test_unserved_terminal_step_must_end_by_zero(self):
        plated = task("plate", 30, 100, deadline={"at": 0, "max": 0})
        other = task("other", 31, 0, control=[
            {"kind": "start-when", "op": "plate", "offset": 0}
        ])
        p = problem(plated, other)
        self.assertEqual(solve(p)["status"], "infeasible")
        plated["deadline"]["max"] = 1
        self.assertEqual(solve(p)["status"], "feasible")

    def test_finish_together_and_equipment_capacity(self):
        need = {"slot": "rack", "lanes": ["rack"], "units": 2}
        a = task("a", 60, 0, needs=[need])
        b = task("b", 30, 0, needs=[need], control=[
            {"kind": "finish-together", "op": "a", "offset": 0}
        ])
        rack = {"lane": "rack", "capacity": 3, "vessel": False}
        p = problem(a, b, resources=[rack])
        self.assertEqual(solve(p)["status"], "infeasible")
        rack["capacity"] = "unlimited"
        self.assertEqual(solve(p)["status"], "feasible")

    def test_first_and_last_use_and_forced_wait(self):
        edge = {"op": "b", "lag": {"first": 10, "last": 25}, "max": 0, "allowedWait": 15}
        a = task("a", 10, 100, successors=[edge])
        b = task("b", 30, 0, additions=[
            {"from": "a", "at": at, "cost": 5, "load": 100} for at in (10, 25)
        ])
        p = problem(a, b)
        self.assertEqual(solve(p)["status"], "feasible")
        edge["allowedWait"] = 14
        self.assertEqual(solve(p)["status"], "infeasible")
        edge["allowedWait"] = "unavailable"
        p["forcedWaitsAvailable"] = False
        self.assertEqual(solve(p)["status"], "inconclusive")

    def test_addition_takes_the_rest_of_the_cook(self):
        a = task("a", 30, 20, additions=[{"from": "x", "at": 10, "cost": 5, "load": 80}])
        b = task("b", 5, 1, control=[{"kind": "start-when", "op": "a", "offset": 10}])
        self.assertEqual(solve(problem(a, b))["status"], "infeasible")

    def test_only_safe_passive_work_can_bridge_a_gap(self):
        a = task("a", 30, 0, safe=True, deadline={"at": -10, "max": 0})
        p = problem(a, windows=[[-40, -35], [-10, 0]])
        self.assertEqual(solve(p)["status"], "feasible")
        a["load"] = 1
        self.assertEqual(solve(p)["status"], "infeasible")
        a.update(load=0, safe=False)
        self.assertEqual(solve(p)["status"], "infeasible")
        a.update(safe=True, deadline={"at": -9, "max": 0})
        p["windows"][0][0] = -38
        self.assertEqual(solve(p)["status"], "infeasible")

    def test_never_force_a_deadline_when_storage_or_timing_can_change(self):
        a = task("a", 30, 100, deadline={"at": 0, "max": 0})
        for option in ({"ahead": {"max": 30}}, {"storage": [{"max": 0, "exit": {}}]},
                       {"range": {"min": 15, "max": 30}}):
            b = task("b", 30, 100, deadline={"at": 0, "max": 0}, **option)
            with self.subTest(option=option):
                self.assertEqual(solve(problem(a, b))["status"], "inconclusive")

    def test_unknown_solve_never_returns_a_schedule(self):
        result = solve(problem(task("a", 30, 100)), seconds=0)
        self.assertEqual(result["status"], "inconclusive")
        self.assertEqual(result["solverStatus"], "UNKNOWN")
        self.assertNotIn("schedule", result)


class PublicExports(unittest.TestCase):
    def test_simple_syrup_exactly_fits_35_minutes(self):
        p = export("simple-syrup-1-1", "--start", "17:25")
        result = solve(p)
        self.assertEqual(result["status"], "feasible")
        self.assertCountEqual(result["schedule"], [
            {"node": "dissolve", "start": -2100, "end": -1800},
            {"node": "cool", "start": -1800, "end": 0},
        ])
        p["windows"] = [[-2040, 0]]
        self.assertEqual(solve(p)["status"], "infeasible")

    def test_single_circulator_menu_conflict_does_not_depend_on_equipment(self):
        p = export("menu-chefsteps-tasting")
        heat = next(t["heat"][0] for t in p["tasks"] if t["node"] == "beef/cook")
        bath = next(r for r in p["resources"] if r["lane"] == heat["lane"])
        self.assertEqual(bath["items"], [4])
        result = solve(p)
        self.assertEqual(result["status"], "infeasible")
        self.assertIn("equipment states and preheats", result["unsupported"])
        self.assertEqual(result["mandatoryOutputLoads"], [
            {"node": "canape/assemble", "start": -600, "end": 0, "load": 100},
            {"node": "poutine/plate_up", "start": -60, "end": 0, "load": 100},
        ])
        self.assertEqual(p["cook"], 100)
        staggered = export("menu-chefsteps-tasting", "--serve-by", "canape=17:59",
                           "--serve-by", "18:00")
        result = solve(staggered)
        self.assertEqual(result["status"], "inconclusive")
        self.assertNotIn("schedule", result)
