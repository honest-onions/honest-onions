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

    def test_vessel_keeps_all_units_until_the_last_taker_starts(self):
        pans = {"lane": "pan", "capacity": 4, "vessel": True}
        need = {"slot": "sauce/pan", "lanes": ["pan"], "units": 2}
        source = task("source", 10, 0, deadline={"at": -40, "max": 0}, needs=[need],
                      successors=[{"op": node, "lag": {"first": 0, "last": 0}}
                                  for node in ("first", "last")])
        first = task("first", 10, 0, deadline={"at": -20, "max": 0}, needs=[need])
        last = task("last", 10, 0, deadline={"at": 0, "max": 0}, needs=[need])
        other = task("other", 10, 0, deadline={"at": -10, "max": 0},
                     needs=[{**need, "slot": "side/pan", "units": 3}])
        p = problem(source, first, last, other, resources=[pans])
        # The other step fits between takers, but two pans still hold the sauce.
        self.assertEqual(solve(p)["status"], "infeasible")
        other["needs"][0]["units"] = 2
        self.assertEqual(solve(p, optimize=True)["status"], "optimal")

    def test_vessel_hold_is_empty_when_a_late_addition_allows_overlap(self):
        bowl = {"lane": "bowl", "capacity": 2, "vessel": True}
        need = {"slot": "bowl", "lanes": ["bowl"], "units": 1}
        edge = {"op": "mix", "lag": {"first": 10, "last": 10}}
        a = task("a", 10, 100, needs=[need], successors=[edge], deadline={"at": -10, "max": 0})
        mix = task("mix", 20, 0, needs=[need], deadline={"at": 0, "max": 0},
                   additions=[{"from": "a", "at": 10, "cost": 5, "load": 100}])
        p = problem(a, mix, resources=[bowl])
        self.assertEqual(solve(p)["status"], "feasible")
        mix["needs"] = [{**need, "units": 2}]
        self.assertIn("changing vessel bindings", solve(p)["unsupported"])
        mix["needs"] = [{**need, "lanes": ["bowl", "pot"]}]
        p["resources"].append({**bowl, "lane": "pot"})
        self.assertIn("equipment choices", solve(p)["unsupported"])

    def test_two_sources_for_one_slot_do_not_infer_a_hold(self):
        bowl = {"lane": "bowl", "capacity": 1, "vessel": True}
        need = {"slot": "bowl", "lanes": ["bowl"], "units": 1}
        edge = {"op": "mix", "lag": {"first": 0, "last": 0}}
        a = task("a", 10, 0, needs=[need], successors=[edge])
        b = task("b", 10, 0, needs=[need], successors=[edge])
        mix = task("mix", 10, 0, needs=[need])
        self.assertEqual(solve(problem(a, b, mix, resources=[bowl]))["status"], "feasible")

    def test_passive_station_needs_no_move_unless_it_has_an_active_addition(self):
        a = task("a", 30, 100, station="stove")
        b = task("b", 30, 0, station="counter")
        p = problem(a, b, move=30)
        self.assertEqual(solve(p)["status"], "feasible")
        b["additions"] = [{"from": "x", "at": 5, "cost": 5, "load": 100}]
        self.assertIn("station moves", solve(p)["unsupported"])
        b.update(load=10, additions=[])
        self.assertIn("station moves", solve(p)["unsupported"])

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

    def test_unsupported_storage_does_not_force_a_deadline(self):
        a = task("a", 30, 100, deadline={"at": 0, "max": 0})
        for option in ({"ahead": {"max": 30}}, {"storage": [{"max": 0, "exit": {}}]}):
            b = task("b", 30, 100, deadline={"at": 0, "max": 0}, **option)
            with self.subTest(option=option):
                result = solve(problem(a, b))
                self.assertEqual(result["status"], "inconclusive")
                self.assertEqual([t["node"] for t in result["mandatoryOutputLoads"]], ["a"])

        # Loaded tasks use typical durations even without a maximum.
        b = task("b", 30, 100, deadline={"at": 0, "max": 0}, range={"min": 15})
        self.assertEqual(solve(problem(a, b))["status"], "infeasible")
        # Both loaded tasks use typical durations even with bounded ranges.
        b = task("b", 30, 100, deadline={"at": 0, "max": 0}, range={"min": 15, "max": 30})
        self.assertEqual(solve(problem(a, b))["status"], "infeasible")

    def test_storage_choices_with_different_limits_are_inconclusive(self):
        step = task("store", 30, 0, storage=[
            {"condition": "fridge", "max": 3600},
            {"condition": "freezer", "max": 7200},
        ])
        self.assertIn("different storage limits", solve(problem(step))["unsupported"])

    def test_performer_windows_are_not_the_global_windows(self):
        step = task("serve", 30, 100, range={"min": 30}, deadline={"at": 0, "max": 0},
                    assignment={"person": "Ben"}, personWindows=[[-30, -1]])
        for bounds in ({"min": 30}, {"min": 30, "max": 30}):
            step["range"] = bounds
            result = solve(problem(step), optimize=True)
            self.assertEqual(result["status"], "inconclusive")
            self.assertIn("performer availability", result["unsupported"])

    def test_open_ranges_are_constrained_by_window_edges(self):
        chill = task("chill", 30, 0, safe=True, range={"min": 10},
                     deadline={"at": 0, "max": 0})
        p = problem(chill, windows=[[-600, -600], [0, 0]])
        result = solve(p, optimize=True)
        self.assertEqual(result["status"], "optimal")
        self.assertEqual(result["schedule"], [{"node": "chill", "start": -600, "end": 0}])
        # A typical finish in a gap can only reach the very next window.
        p["windows"].insert(1, [-5, -5])
        self.assertEqual(solve(p)["status"], "infeasible")
        p["windows"] = [[-10, 0]]
        self.assertEqual(solve(p)["status"], "feasible")
        p["windows"] = [[0, 0]]
        self.assertEqual(solve(p)["status"], "infeasible")
        p["windows"] = []
        self.assertEqual(solve(p)["schedule"], [{"node": "chill", "start": -30, "end": 0}])
        chill["range"]["min"] = 31
        self.assertIn("inconsistent duration range", solve(p)["unsupported"])

    def test_stretch_stops_at_the_first_window_and_honors_the_maximum(self):
        chill = task("chill", 30, 0, safe=True, range={"min": 10, "max": 50},
                     deadline={"at": 0, "max": 100})
        p = problem(chill, windows=[[-50, -50], [-15, -14], [0, 0]])
        result = solve(p, optimize=True)
        self.assertEqual(result["status"], "optimal")
        self.assertEqual(result["schedule"], [{"node": "chill", "start": -50, "end": -15}])
        self.assertEqual(result["goals"], {"F": .15, "S": 0, "O": 0})
        chill["range"]["max"] = 34
        self.assertEqual(solve(p)["status"], "infeasible")

    def test_squeezed_interval_releases_equipment_at_its_actual_end(self):
        rack = {"lane": "rack", "capacity": 1, "vessel": False}
        need = {"slot": "rack", "lanes": ["rack"], "units": 1}
        a = task("a", 30, 0, safe=True, range={"min": 10, "max": 50},
                 deadline={"at": -5, "max": 0}, needs=[need])
        b = task("b", 5, 100, deadline={"at": 0, "max": 0}, needs=[need])
        p = problem(a, b, windows=[[-15, 0]], resources=[rack])
        self.assertEqual(solve(p)["status"], "feasible")
        # A one-second overlap still violates capacity.
        b["deadline"]["at"] = -1
        self.assertEqual(solve(p)["status"], "infeasible")
        rack["capacity"] = 2
        self.assertEqual(solve(p)["status"], "feasible")

    def test_squeeze_requires_absent_typical_start_and_a_singleton_group(self):
        chill = task("chill", 30, 0, safe=True, range={"min": 10, "max": 50},
                     deadline={"at": 0, "max": 0})
        edge = {"op": "chill", "lag": {"first": 0, "last": 0}, "max": 1, "allowedWait": 1}
        prep = task("prep", 5, 100, successors=[edge])
        p = problem(prep, chill, windows=[[-15, 0]])
        result = solve(p, optimize=True)
        self.assertEqual(result["status"], "optimal")
        self.assertEqual(result["goals"], {"F": 0, "S": 15, "O": 0})
        # The earlier window permits the typical start, but cannot fit prep.
        p["windows"].insert(0, [-30, -30])
        self.assertEqual(solve(p)["status"], "infeasible")
        p["windows"].pop(0)
        edge.update(max=0, allowedWait=0)
        self.assertEqual(solve(p)["status"], "infeasible")

    def test_only_safe_unloaded_work_can_adjust_to_windows(self):
        a = task("a", 30, 0, safe=True, range={"min": 10, "max": 50})
        p = problem(a, windows=[[-10, 0]])
        self.assertEqual(solve(p)["status"], "feasible")
        a["safe"] = False
        self.assertEqual(solve(p)["status"], "infeasible")
        a.update(safe=True, load=1)
        self.assertEqual(solve(p)["status"], "infeasible")
        p["windows"] = []
        self.assertEqual(solve(p, optimize=True)["goals"]["S"], 30)

    def test_variable_consumers_with_interjections_remain_unsupported(self):
        edge = {"op": "chill", "lag": {"first": 5, "last": 5}}
        prep = task("prep", 5, 100, successors=[edge])
        chill = task("chill", 30, 0, safe=True, range={"min": 10, "max": 50},
                     additions=[{"from": "prep", "at": 5, "cost": 1, "load": 100}])
        p = problem(prep, chill, windows=[[-50, 0]])
        result = solve(p)
        self.assertEqual(result["status"], "inconclusive")
        self.assertIn("duration-dependent lag", result["unsupported"])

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
