"""Check the scheduler's hot-pan export against the exact optimizer."""

import json
import subprocess
import sys
import unittest
from pathlib import Path


class HotPan(unittest.TestCase):
    def test_twelve_minutes_changes_quality_unless_the_recipe_sets_a_hard_limit(self):
        script = Path(__file__).with_name("hot-pan.mjs")
        inferred, written, short = json.loads(
            subprocess.check_output(["node", script, sys.executable])
        )
        for result, allowance, score in [(inferred, 600, 1.2), (written, 7200, .1)]:
            with self.subTest(allowance=allowance):
                self.assertEqual(result["edge"]["allowedWait"], 7200)
                self.assertEqual(result["edge"]["freshnessMax"], allowance)
                self.assertEqual(result["oracle"]["status"], "optimal")
                self.assertEqual(result["oracle"]["goals"]["F"], score)
                self.assertEqual(result["heuristic"]["goals"]["F"], score)
                self.assertEqual(result["gap"], {"F": 0, "S": 0, "O": 0})
        self.assertEqual(short["edge"]["allowedWait"], 600)
        self.assertEqual(short["oracle"]["status"], "infeasible")
        self.assertNotIn("gap", short)
