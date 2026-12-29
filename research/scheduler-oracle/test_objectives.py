"""Optional exact goal and comparison tests."""

import json
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

from ortools.sat.python import cp_model

from oracle import solve
from test_oracle import export, problem, task


def optimize(*tasks, **options):
    return solve(problem(*tasks, **options), optimize=True)


class Objectives(unittest.TestCase):
    def test_freshness_includes_last_use_and_output_wait_once_rounded(self):
        edge = {"op": "b", "lag": {"first": 0, "last": 1}, "max": 7200,
                "allowedWait": 7200, "freshnessMax": 2000}
        a = task("a", 30, 100, successors=[edge])
        b = task("b", 30, 0, deadline={"at": 0, "max": 2000})
        # On this window F = 1/2000 + 1/2000. Rounding separately gives .002.
        result = optimize(a, b, windows=[[-61, -1]])
        self.assertEqual(result["status"], "optimal")
        self.assertEqual(result["goals"], {"F": .001, "S": 61, "O": 0})
        self.assertEqual(result["passes"], [
            {"goal": "F", "optimum": .001, "limit": .001},
            {"goal": "S", "optimum": 61},
        ])

    def test_zero_max_and_zero_duration_do_not_contribute(self):
        a = task("a", 0, 100, deadline={"at": -1000, "max": 0})
        b = task("b", 100, 0, deadline={"at": 0, "max": 0}, additions=[
            {"from": "x", "at": 30, "cost": 5, "load": 100}
        ])
        self.assertEqual(optimize(a, b)["goals"], {"F": 0, "S": 70, "O": 0})

    def test_grid_clips_partial_overlaps_before_summing_and_rounding(self):
        # 15 min at 95% ending at -1 s. Two windows contain 900 and 899 s.
        a = task("a", 900, 95, deadline={"at": -1, "max": 0})
        # A third window starts -1500 but contains only 601 s.
        self.assertEqual(optimize(a)["goals"], {"F": 0, "S": 901, "O": 29})

    def test_relaxed_enables_idle_gaps_beyond_the_duration_bound(self):
        # Back-to-back costs 720 s of overload. Leaving space costs no overload.
        # With 600 s tolerated, S can then recover some of that space.
        a, b = task("a", 720, 100), task("b", 720, 100)
        jit = optimize(a, b)
        relaxed = optimize(a, b, mode="relaxed")
        self.assertEqual([p["goal"] for p in relaxed["passes"]], ["O", "F", "S"])
        self.assertEqual(relaxed["passes"][0], {"goal": "O", "optimum": 0, "limit": 600})
        self.assertEqual(jit["goals"]["S"], 1440)
        self.assertGreater(jit["goals"]["O"], 600)
        self.assertGreater(relaxed["goals"]["S"], 1440)
        self.assertLessEqual(relaxed["goals"]["O"], 600)
        self.assertGreater(relaxed["goals"]["O"], 0)

    def test_relative_tolerance_is_five_percent_of_the_larger_score(self):
        a = task("a", 1, 100, deadline={"at": 0, "max": 1000})
        result = optimize(a, windows=[[-58, -57]])
        self.assertEqual(result["passes"][0], {"goal": "F", "optimum": .057, "limit": .06})
        # compareGoals sees .2 - .19 as just above .05 * .2 in binary64.
        result = optimize(a, windows=[[-191, -190]])
        self.assertEqual(result["passes"][0], {"goal": "F", "optimum": .19, "limit": .199})
        b = task("b", 12000, 100, deadline={"at": 0, "max": 0})
        first = optimize(b, mode="relaxed")["passes"][0]
        self.assertGreater(first["optimum"], 12000)
        self.assertEqual(first["limit"], first["optimum"] * 20 // 19)

    def test_no_optimum_on_timeout_or_unsupported_model(self):
        p = problem(task("a", 30, 100))
        result = solve(p, seconds=0, optimize=True)
        self.assertEqual(result["status"], "inconclusive")
        self.assertNotIn("goals", result)
        p["issues"] = ["equipment missing"]
        self.assertEqual(solve(p, optimize=True)["status"], "inconclusive")

    def test_syrup_deadline_and_short_window(self):
        p = export("simple-syrup-1-1", "--start", "17:25")
        self.assertEqual(solve(p, optimize=True)["goals"], {"F": 0, "S": 2100, "O": 0})
        p["windows"] = [[-2040, 0]]
        self.assertEqual(solve(p, optimize=True)["status"], "infeasible")

    def test_unfinished_pass_keeps_witness_but_never_claims_optimality(self):
        real_solve = cp_model.CpSolver.solve
        calls = 0

        def stop_second_pass(solver, model):
            nonlocal calls
            calls += 1
            if calls == 2:
                return cp_model.UNKNOWN
            return real_solve(solver, model)

        with patch.object(cp_model.CpSolver, "solve", stop_second_pass):
            result = optimize(task("a", 30, 100))
        self.assertEqual(result["status"], "feasible")
        self.assertEqual(result["solverStatus"], "UNKNOWN")
        self.assertEqual(result["passes"], [{"goal": "F", "optimum": 0, "limit": 0}])
        self.assertEqual(len(result["schedule"]), 1)

    def test_comparison_checks_both_modes_and_skips_unsupported_gaps(self):
        script = Path(__file__).with_name("compare.mjs")
        rows = subprocess.check_output([
            "node", script, "--python", sys.executable,
            "simple-syrup-1-1", "chocolate-sauce-bitter-wd50", "irish-coffee", "rhubarb-fool",
        ], text=True).splitlines()
        self.assertEqual(len(rows), 8)
        for index, line in enumerate(rows):
            row = json.loads(line)
            self.assertEqual(row["mode"], ("jit", "relaxed")[index % 2])
            if index < 6:
                self.assertEqual(row["oracle"]["status"], "optimal")
                self.assertEqual(row["engineGoals"]["S"], (2100, 1800, 41)[index // 2])
                self.assertEqual(row["gap"], {"F": 0, "S": 0, "O": 0})
                self.assertEqual(row["comparison"], 0)
                if row["root"] == "irish-coffee":
                    tasks = {t["node"]: t for t in row["oracle"]["schedule"]}
                    waits = tasks["float"]["start"] > tasks["cream/whisk"]["end"]
                    self.assertEqual(row.get("storage", {}).get("cream/whisk"),
                                     "fridge" if waits else None)
            else:
                self.assertIn("station moves", row["oracle"]["unsupported"])
                self.assertNotIn("open-ended duration", row["oracle"]["unsupported"])
                self.assertNotIn("gap", row)

    def test_open_duration_against_the_engine(self):
        script = Path(__file__).with_name("compare.mjs")
        rows = subprocess.check_output([
            "node", script, "--python", sys.executable, "--cook-only", "rhubarb-fool",
        ], text=True).splitlines()
        self.assertEqual(len(rows), 2)
        for line in rows:
            row = json.loads(line)
            self.assertEqual(row["oracle"]["status"], "optimal")
            self.assertEqual(row["engineGoals"], {"F": .025, "S": 9180, "O": 0})
            self.assertEqual(row["gap"], {"F": 0, "S": 0, "O": 0})

    def test_comparison_checks_rounding_grouping_and_duration_adjustments(self):
        script = Path(__file__).with_name("boundaries.mjs")
        rows = json.loads(subprocess.check_output(["node", script, sys.executable]))
        for row, goal, score in [(rows[0], "O", 191), (rows[1], "F", .503)]:
            with self.subTest(goal=goal):
                self.assertEqual(row["oracle"]["status"], "optimal")
                self.assertEqual(row["oracle"]["goals"][goal], score)
                self.assertEqual(row["heuristic"]["goals"][goal], score)
                self.assertEqual(row["engineGoals"][goal], score)
                self.assertNotIn("scoreMismatch", row)
                self.assertEqual(row["gap"], {"F": 0, "S": 0, "O": 0})
                self.assertEqual(row["comparison"], 0)
        for row, goal, exact, engine in [(rows[6], "O", 192, 191), (rows[7], "F", .251, .503)]:
            with self.subTest(goal=goal):
                self.assertEqual(row["oracle"]["status"], "optimal")
                self.assertEqual(row["oracle"]["goals"][goal], exact)
                self.assertEqual(row["heuristic"]["goals"][goal], engine)
                self.assertEqual(row["scoreMismatch"], [goal])
                self.assertEqual(row["engineGoals"][goal], engine)
        self.assertEqual(rows[2]["heuristic"]["status"], "unavailable")
        self.assertIn("unavailable forced waits", rows[2]["oracle"]["unsupported"])
        for row in [rows[2], rows[6], rows[7]]:
            self.assertNotIn("gap", row)
            self.assertNotIn("comparison", row)
        self.assertEqual(rows[5]["oracle"]["status"], "optimal")
        self.assertEqual(rows[5]["gap"], {"F": 0, "S": 0, "O": 0})
        for row, start in [(rows[3], -40), (rows[4], -10)]:
            self.assertEqual(row["oracle"]["status"], "optimal")
            self.assertEqual(row["oracle"]["schedule"], [
                {"node": "chill", "start": start, "end": 0}
            ])
            self.assertEqual(row["engineGoals"], {"F": 0, "S": 0, "O": 0})
