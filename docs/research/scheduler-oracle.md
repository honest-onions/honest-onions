# Scheduling oracle · feasibility and objectives

The [#33](https://github.com/richard-berg/honest-onions/issues/33) research script checks [exported scheduling problems](../../CONTRIBUTING.md#export-a-scheduling-problem) against the engine's [scheduling objective](../domain-model.md#cook-an-execution-instance). All samples below use public development fixtures or synthetic tasks. The optimizer covers fixed durations and ranges with or without a maximum under the planner's availability rules. The single-circulator menu has a separate infeasibility proof.

## Comparison using engine and fixtures from `0a16e85`

Times are in seconds relative to serving. Each triple is **F, S, O**. The gap subtracts the final oracle schedule's scores from the heuristic's. A negative O gap means the heuristic used less overload. Both schedules must pass `validateTimeline`, every pass needs an optimality proof for the integer model, and the engine must reproduce the oracle schedule’s scores to report a gap. The last column uses the engine's `compareGoals`.

| Fixture | Configuration | Mode | Heuristic | Oracle | Gap | Comparison |
|---|---|---|---|---|---|---|
| `simple-syrup-1-1` | default | both | 0, 2100, 0 | 0, 2100, 0 | 0, 0, 0 | tie |
| `cheese-sauce-cheddar-sous-vide` | cook only | both | 0, 1380, 0 | 0, 1380, 0 | 0, 0, 0 | tie |
| `chicken-bouillon-fat-duck` | cook only | both | 0, 13200, 0 | 0, 13200, 0 | 0, 0, 0 | tie |
| `red-cabbage-gazpacho-fat-duck` | cook only | jit | .006, 9060, 720 | .006, 9060, 720 | 0, 0, 0 | tie |
| same gazpacho | cook only | relaxed | .092, 9660, 0 | .006, 9118, 600 | +.086, +542, −600 | oracle wins |
| `cucumber-brunoise-compressed-fat-duck` | cook only | jit | 0, 2100, 1560 | 0, 2100, 1560 | 0, 0, 0 | tie |
| same cucumber | cook only | relaxed | .100, 2820, 120 | .044, 2420, 660 | +.056, +400, −540 | oracle wins |
| `guava-sponge-alinea` | cook only | jit | 0, 19920, 840 | 0, 19920, 840 | 0, 0, 0 | tie |
| same sponge | cook only | relaxed | .050, 20280, 120 | feasible only | — | O optimum 60 proved, F unfinished |
| `ganache-squares-wd50` | cook only | both | storage violation | infeasible | — | no valid pair |

The default configuration uses the typical US apartment kitchen, stations and polling lexicon. The cook-only runs omit equipment and stations from **both** engine calls, retaining the lexicon. They isolate the objective on more small recipes. Their results do not establish feasibility in a particular kitchen. Proof completion can vary with machine speed.

**Tolerance assessment.** Keep the defaults pending more kitchen-constrained evidence. The 600 s allowance materially changes the relaxed result. Gazpacho can reach zero overload, but allowing 600 s recovers 542 s of span and .086 of freshness cost over the heuristic. Cucumber's first pass proved 60 s of overload, allowing 660 s. Its next pass proved F = .042, allowing .044 in the span pass. The final schedule uses both allowances. These comparisons show a cost to insisting on very low overload. They give little evidence about the relative 5% time threshold or which trade a cook prefers.

## Vessel comparisons using engine and fixtures from `7c6f9ff`

All four default-kitchen exports previously returned `inconclusive` because multiple steps used the same vessel slot. Both sauces also have a passive step at the counter while the loaded steps with a named station use the stove. Each row below covers both modes. CP-SAT proved all passes and the engine validated and rescored every witness.

| Fixture | Heuristic F, S, O | Oracle F, S, O | Gap F, S, O |
|---|---|---|---|
| `mayonnaise-red-wine-fat-duck` | 0, 420, 0 | 0, 420, 0 | 0, 0, 0 |
| `butter-clarified-mcah` | 0, 1200, 0 | 0, 1200, 0 | 0, 0, 0 |
| `chocolate-sauce-bitter-wd50` | 0, 1800, 0 | 0, 1800, 0 | 0, 0, 0 |
| `black-currant-mezcal-sauce-wd50` | 0, 2820, 0 | 0, 2820, 0 | 0, 0, 0 |

These schedules tie without spending any tolerance. The steps sharing a vessel run back to back in the returned schedules. A synthetic regression forces a wait with competing demand and checks that the held pans still count against capacity.

## Bounded durations using engine and fixtures from `edc745b`

The default kitchen export of `irish-coffee` previously returned `inconclusive`. All three tasks have duration ranges. With no availability restrictions the planner uses 11 seconds to whisk the cream, 15 to mix the drink and 15 to float the cream. All three need the entire cook, so the minimum span is 41 seconds. One ingredient must wait while the other is prepared. Even the shorter wait costs 11 / 7,200, which rounds to .002.

| Fixture | Mode | Heuristic F, S, O | Oracle F, S, O | Gap F, S, O |
|---|---|---|---|---|
| `irish-coffee` | jit and relaxed | .002, 41, 0 | .002, 41, 0 | 0, 0, 0 |

The optional tests also send two synthetic 10–50 second chills through the engine and the oracle. Both must finish at zero. With the cook present only at −40 and 0, the typical 30 seconds would end in a gap, so the task stretches to 40 seconds. With the cook present only from −10 to 0, the typical start is unavailable, so the task takes 10 seconds. The engine accepted both witnesses.

## Feasibility with the default kitchen

| Export | Mode | Result | Evidence |
|---|---|---|---|
| `menu-chefsteps-tasting`, all outputs due at 18:00 | jit and relaxed | Proven infeasible | Mandatory output work needs 200% of the cook for the last minute. |
| Same menu, canapé due at 17:59, others at 18:00 | jit | Inconclusive | Mandatory output intervals touch. Other constraints remain unchecked. |
| `simple-syrup-1-1`, start at 17:25 | jit | Feasible | Dissolve from 17:25 to 17:30 at 9% load, then cool until 18:00 at 0%. |
| Same syrup, start at 17:26 | jit | Proven infeasible | The 35-minute chain cannot fit in 34 minutes. Even safe cooling needs both endpoints inside availability. |

### Why the single-circulator menu fails

The default export has 89 tasks and one circulator with four places. The ten missing-equipment issues remain visible in the result. Two outputs alone prove infeasibility even if all equipment constraints are removed.

| Task | Fixed duration | Serve by | Written maximum wait | Required cook interval |
|---|---|---|---|---|
| `canape/assemble` | 600 s | 18:00 | 0 s | 17:50–18:00 at 100% |
| `poutine/plate_up` | 60 s | 18:00 | 0 s | 17:59–18:00 at 100% |

Neither has a longer storage option or an enter or exit step. The deadline and zero wait force both ends to coincide. Every schedule would need both intervals, yet the cook has capacity 100. This proof leaves open whether the heuristic's four-hour beef wait could be reduced. It gives no reason to blame the circulator or the placement heuristic for the menu's infeasibility.

## Hot-pan freshness and storage

The [hot-pan regression](../../research/scheduler-oracle/test_hot_pan.py)
uses the engine export and two availability windows to force a 12-minute wait
after sautéing. It checks the [#569 decision](https://github.com/honest-onions/honest-onions/issues/569)
in the scheduler and the oracle. This synthetic case omits kitchen equipment and station constraints.

| Recipe limit | Time allowed for freshness | Hard limit | Result |
|---|---|---|---|
| Omitted | 10 min | 2 h | Optimal, F = 1.2 |
| Written as 2 h | 2 h | 2 h | Optimal, F = 0.1 |
| Written as 10 min | 10 min | 10 min | Infeasible |

The solver uses `freshnessMax` for the score and `allowedWait` for feasibility.
Both feasible results match the engine on all three goals.

## Reproduce

Start at the repository root after [Node and pnpm setup](../../CONTRIBUTING.md). Python and OR-Tools are optional and independent of builds and `pnpm test`. Tested on Linux x86-64 with uv 0.14.0, CPython 3.12.16 and OR-Tools 9.15.6755. The first setup may download Python and binary wheels. Keep the environment local under ignored `node_modules`.

```sh
dir=research/scheduler-oracle
envdir=node_modules/.scheduler-oracle
uv venv --python 3.12.16 "$envdir"
py="$envdir/bin/python"
uv pip install --python "$py" --only-binary :all: -r "$dir/requirements.txt"
uv pip check --python "$py"
"$py" -B -m unittest discover -s "$dir" -v

# Optimize one export, or compare both modes as JSON Lines.
pnpm --silent hon schedule simple-syrup-1-1 --mode relaxed --export-problem |
  "$py" -B "$dir/oracle.py" --optimize
node "$dir/compare.mjs" --python "$py" simple-syrup-1-1 menu-chefsteps-tasting
node "$dir/compare.mjs" --python "$py" irish-coffee rhubarb-fool
node "$dir/compare.mjs" --python "$py" mayonnaise-red-wine-fat-duck butter-clarified-mcah \
  chocolate-sauce-bitter-wd50 black-currant-mezcal-sauce-wd50
node "$dir/compare.mjs" --python "$py" --cook-only cheese-sauce-cheddar-sous-vide \
  chicken-bouillon-fat-duck red-cabbage-gazpacho-fat-duck \
  cucumber-brunoise-compressed-fat-duck guava-sponge-alinea ganache-squares-wd50

# Without --optimize the script checks feasibility alone.
for mode in jit relaxed; do
  pnpm --silent hon schedule menu-chefsteps-tasting --mode "$mode" --export-problem |
    "$py" -B "$dir/oracle.py"
done
pnpm --silent hon schedule menu-chefsteps-tasting --serve-by canape=17:59 --serve-by 18:00 --export-problem |
  "$py" -B "$dir/oracle.py"
for start in 17:25 17:26; do
  pnpm --silent hon schedule simple-syrup-1-1 --start "$start" --export-problem |
    "$py" -B "$dir/oracle.py"
done
```

## Interpreting JSON

- `optimal` requires CP-SAT to prove every pass of the integer model in the selected order. Each entry of `passes` records a proved optimum and, where applicable, the upper limit imposed on later passes. `goals` describes the returned schedule, which can spend the earlier tolerances. The adapter's `comparison` is positive if the oracle wins, zero for a tie and negative if the heuristic wins.
- `feasible` includes a witness in integer seconds relative to serving. This covers satisfaction alone, an unproved incumbent and a previous witness if a later pass times out. A satisfaction solver's `OPTIMAL` means only feasible.
- `infeasible` requires a CP-SAT proof. For an unsupported export the script checks only `mandatoryOutputLoads` against cook capacity. These are fixed-duration outputs with zero wait and no storage alternative or transition. Dropping all other work can only free capacity.
- `inconclusive` covers an unsupported export without that contradiction, an unknown solver result (including timeouts), or an invalid model. The script uses one worker and a ten-second limit per solve. No schedule is returned in these cases.

For each supported recipe step the oracle returns only its node, start and end. The adapter checks the node against the original operations and restores `kind: "step"` before storage selection and timeline validation. The [Node regression](../../research/scheduler-oracle/compare.test.mjs) replays an Irish coffee schedule with a 15-second fridge wait in `pnpm test` without starting Python.

The comparison adapter replays the engine's duration rules on each witness because `validateTimeline` checks availability without choosing a duration. After validation, the engine’s `measure` scores that same schedule, including additions. `engineGoals` gives this second result alongside the integer model’s `oracle.goals`. A disagreement lists the affected goals in `scoreMismatch` and suppresses both `gap` and `comparison`. If grouping cannot determine forced waits, the adapter keeps the oracle result and marks `heuristic.status` as `unavailable` without attempting placement or validation.

### Rounding boundaries

Both implementations round the total once, with half units rounding up. The engine sums exact fractions for F and integer percent-seconds for O. CP-SAT uses scaled integers. The [boundary regressions](../../research/scheduler-oracle/boundaries.mjs) cover two cases where floating-point addition previously put the engine just below the rounding boundary.

| Case | Goal | Exact total | Rounded score | Previous engine score |
|---|---|---|---|---|
| Output waits 3,618 s of its 7,200 s limit | F | .5025 | .503 | .502 |
| 1,275 s at 86% load ending 6 s before zero | O | 190.5 s | 191 s | 190 s |

In the overload case only two windows exceed the allowance. They contain 981 and 1,194 seconds of work, with excesses of 366 and 18,684 percent-seconds. The comparison tests also send deliberately inconsistent exports to verify that a mismatch on either goal still suppresses the gap.

## Objective and limits

The optimizer models the [engine's scores](../../packages/engines/src/schedule/validation.ts) on the supported exports. Just in time minimizes F then S. Relaxed minimizes O then F then S. O is still measured for just in time. For a proved optimum `x`, [compareGoals](../../packages/engines/src/schedule/model.ts) tolerates 5% of the larger score, giving an integer ceiling of `floor(20x/19)`, raised to at least `x + 600` for seconds. For F the script checks the last thousandth against the engine's floating-point subtraction. For example, .200 − .190 lands just above 5% of .200.

- F sums last-use waits divided by `freshnessMax` and waits until serving divided by the output's positive deadline maximum. A common denominator preserves the ratios until rounding the sum to thousandths. The hard limit remains `allowedWait`.
- S starts at the first positive-duration cook load, including an addition, or is zero with no load.
- O sums the positive excess over 84,000 percent-seconds in every 1,200 s window starting at a negative multiple of 300 s, then rounds to whole seconds. Each task contributes its exact overlap times its load. An excessive integer scale or a grid above 100,000 window and load pairs can leave optimization inconclusive.

The full check supports cumulative cook and fixed-lane equipment capacity, first and last use lags, exported `allowedWait` including forced waits, start and finish controls, output deadlines, and merged availability windows. A terminal task with no output deadline must finish by zero, following the engine's placement rule. The cook consumes the exported integer percentage for the entire half-open task interval. That load already accounts for intermittent polling. Individual poll prompts do not reserve extra time. Additions must fit inside the task and have no availability restrictions.

For duration ranges, the oracle follows [`windowSpan` and `squeeze`](../../packages/engines/src/schedule/availability.ts). The exported typical duration applies unless a safe passive task needs an adjustment to meet availability. Both endpoints must fall inside windows, including their boundaries. The model allows exactly three cases.

- Use the typical duration.
- If the typical finish falls strictly in a gap, end at the first instant of the next window, within the maximum duration if one is given.
- If the typical start for the chosen finish falls outside all windows, shorten to the positive minimum. [Placement](../../packages/engines/src/schedule/placement.ts) allows this only for a task outside a no-wait group.

The interval's actual end determines equipment use, control edges, waits and deadlines. Adjusted tasks have no cook load or additions, so the overload and span calculations still use the exported durations for all loaded work.

Outside the span of window and deadline anchors, idle gaps can be closed unless crossed by a control offset. For feasibility the sum of typical durations and absolute offsets bounds the extra time needed on either side. Both endpoints of any adjusted task are already within the window anchors. For optimization a gap can be shortened in multiples of 300 s until it is under 1,500 s, leaving at least a full window between previously isolated blocks. This preserves their grid phase and overload while only reducing waits and span. The horizon adds that allowance for each task, including the gap to the earliest anchor.

For fixed equipment lanes the oracle also models [vessel holds](../../packages/engines/src/schedule/availability.ts) when a slot has a consistent lane and unit count. A consumer with exactly one predecessor using that slot keeps the predecessor's vessels occupied from the predecessor's end until the consumer starts. Multiple consumers share one hold until the last starts. A nonpositive wait consumes no extra capacity. When two predecessors use that slot, the engine infers no hold for that consumer. The oracle checks for possible station moves among positive-duration tasks and additions that need the cook. Passive work alone at another station requires no move.

The `unsupported` list identifies cases requiring more work, including performer availability, alternatives with different storage limits, additions with availability windows, duration-dependent lags on adjustable tasks, equipment alternatives, heat states and preheats, changing vessel bindings, station transitions, storage transitions, pipelines and unresolved export issues. The comparison script checks witnesses against the engine before reporting results. The standalone solver takes the exported constraints as given.

## Durations without a maximum

With the engine and fixtures from `e9e1fd7`, the cook-only comparison for `rhubarb-fool` proves an optimum in both modes. Each witness passes engine validation. The heuristic and the oracle both score F = .025, S = 9,180 seconds and O = 0. The default kitchen remains inconclusive because it requires station moves.

Run `node "$dir/compare.mjs" --python "$py" --cook-only rhubarb-fool` after the setup above.

The comparison reconstructs named storage conditions for the solver’s task times before validation. The result includes `storage` when a wait needs a condition. The solver excludes alternatives with different limits and storage transitions.

An open maximum lets a safe passive step stretch to the next available instant when its typical finish falls in a gap. Both endpoints must be in the cook's windows. The first and last window edges therefore bound any adjusted duration. Without availability windows, the typical duration applies. Loaded steps also keep their typical duration. A synthetic case stretches a 30-second chill to 600 seconds. Adding a window at −5 seconds forces an earlier finish and makes the zero-wait deadline infeasible.
