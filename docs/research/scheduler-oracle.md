# Scheduling oracle · feasibility

The [#33](https://github.com/richard-berg/honest-onions/issues/33) research script checks hard constraints on [exported scheduling problems](../../CONTRIBUTING.md#export-a-scheduling-problem). The [objective](../domain-model.md#cook-an-execution-instance) is a separate step. This experiment uses public development fixtures and the default kitchen.

## Results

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

- `feasible` includes one schedule in integer seconds relative to serving. It certifies the supported hard constraints only.
- `infeasible` requires a CP-SAT proof. For an unsupported export the script checks only `mandatoryOutputLoads` against cook capacity. These are fixed-duration outputs with zero wait and no storage alternative or transition. Dropping all other work can only free capacity.
- `inconclusive` covers an unsupported export without that contradiction, an unknown solver result (including timeouts), or an invalid model. The script uses one worker and a ten-second solve limit. No schedule is returned in these cases.

The full check supports fixed durations, cumulative cook and fixed-lane equipment capacity, first and last use lags, exported `allowedWait` including forced waits, start and finish controls, output deadlines, and merged availability windows. A terminal task with no output deadline must finish by zero, following the engine's placement rule. The cook consumes the exported integer percentage for the entire half-open task interval. That load already accounts for intermittent polling. Individual poll prompts do not reserve extra time. Additions must fit inside the task and have no availability restrictions. Outside the span of window and deadline anchors, idle gaps can be closed unless crossed by a control offset. The total durations plus absolute offsets therefore bound the extra time needed on either side.

The `unsupported` list identifies cases requiring more work, including variable durations, equipment alternatives, heat states and preheats, vessel holds, station transitions, storage transitions, pipelines and unresolved export issues. A full comparison still needs these constraints and a cross-check of witnesses with the engine validator. Neither mode optimizes F, S or O here. CP-SAT can report `OPTIMAL` for a satisfaction problem, which the script maps to feasibility only. No gap or tolerance adjustment follows from these runs.
