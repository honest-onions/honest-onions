"""Check feasibility or optimize a single hon schedule --export-problem JSON document."""

import argparse
import json
import sys
from collections import defaultdict

from ortools.sat.python import cp_model

from goals import GRID, WINDOW, objectives, optimize_passes


def fixed(task):
    return task["range"]["min"] == task["range"].get("max") == task["duration"]


def flexible(task, windows):
    """Only safe passive work can change duration to meet a window."""
    return bool(windows and task["safe"] and not task["load"]
                and task["duration"] and not fixed(task))


def unsupported(problem, lanes):
    """Gate positive results on the subset whose hard constraints we model."""
    reasons = set()
    tasks = problem["tasks"]
    if not tasks or problem["issues"] or problem["warnings"]:
        reasons.add("empty or flagged export")
    if not problem["forcedWaitsAvailable"]:
        reasons.add("unavailable forced waits")
    # closeAtStations only considers positive-duration cook work. An
    # addition can require the cook even when its parent is passive.
    stations = {
        t["station"] for t in tasks if "station" in t and (
            (t["load"] and t["duration"])
            or any(a["load"] and a["cost"] for a in t["additions"])
        )
    }
    if problem["move"] and len(stations) > 1:
        reasons.add("station moves")
    bindings = {}
    adjustable = {t["node"] for t in tasks if flexible(t, problem["windows"])}
    for task in tasks:
        bounds = task["range"]
        if task.get("personWindows"):
            reasons.add("performer availability")
        if len({entry.get("max") for entry in task.get("storage", [])}) > 1:
            reasons.add("different storage limits")
        if not 0 <= bounds["min"] <= task["duration"] <= bounds.get("max", task["duration"]):
            reasons.add("inconsistent duration range")
        if task["additions"] and (
            problem["windows"]
            or any(a["at"] + a["cost"] > task["duration"] for a in task["additions"])
        ):
            reasons.add("additions with windows or beyond task end")
        if task["heat"]:
            reasons.add("equipment states and preheats")
        if task.get("cleaning") or task.get("raw") or task.get("tethered"):
            reasons.add("cleaning, washing or tethering")
        if task.get("ahead") or any(
            "enter" in entry or "exit" in entry for entry in task.get("storage", [])
        ):
            reasons.add("storage choices or transitions")
        for edge in task["successors"]:
            if edge.get("requires") or "pipelined" in edge:
                reasons.add("required states or pipelines")
            if edge["op"] in adjustable and (edge.get("enters") or any(edge["lag"].values())):
                reasons.add("duration-dependent lag")
            if "max" in edge and type(edge.get("allowedWait")) is not int:
                reasons.add("unavailable forced waits")
        for need in task["needs"]:
            if len(need["lanes"]) != 1:
                reasons.add("equipment choices")
                continue
            lane = need["lanes"][0]
            binding = (lane, need["units"])
            first = bindings.setdefault(need["slot"], binding)
            if first != binding and (lanes[lane]["vessel"] or lanes[first[0]]["vessel"]):
                reasons.add("changing vessel bindings")
    return sorted(reasons)


def output_loads(problem):
    """Only fixed, mandatory, zero-hold outputs. Removing other work relaxes capacity."""
    for task in problem["tasks"]:
        deadline = task.get("deadline", {})
        if deadline.get("max") != 0 or not fixed(task) or not task["load"]:
            continue
        if task.get("ahead") or task.get("cleaning"):
            continue
        if any(
            entry.get("max") != 0 or "enter" in entry or "exit" in entry
            for entry in task.get("storage", [])
        ):
            continue
        yield {
            "node": task["node"],
            "start": deadline["at"] - task["duration"],
            "end": deadline["at"],
            "load": task["load"],
        }


def available(model, task, start, end, windows, grouped):
    if not windows or not task["duration"]:
        return
    if task["safe"] and not task["load"]:
        present = cp_model.Domain.from_intervals(windows)
        model.add_linear_expression_in_domain(start, present)
        model.add_linear_expression_in_domain(end, present)
        if not flexible(task, windows):
            return

        # availability.ts windowSpan and squeeze. A range is not a free
        # choice of duration. Both endpoints must still be present.
        typical = task["duration"]
        minimum = task["range"]["min"]
        normal = model.new_bool_var("")
        model.add(end == start + typical).only_enforce_if(normal)
        choices = [normal]
        if "max" not in task["range"] or task["range"]["max"] > typical:
            for (_, left), (right, _) in zip(windows, windows[1:]):
                # If the typical finish falls in this gap, stop at the
                # first available instant, never at a later window.
                stretch = model.new_bool_var("")
                model.add_linear_constraint(
                    start + typical, left + 1, right - 1
                ).only_enforce_if(stretch)
                model.add(end == right).only_enforce_if(stretch)
                choices.append(stretch)
        if not grouped and 0 < minimum < typical:
            # Keep the requested finish. The corresponding typical start
            # must have been outside every window.
            squeeze = model.new_bool_var("")
            model.add(end == start + minimum).only_enforce_if(squeeze)
            model.add_linear_expression_in_domain(
                end - typical, present.complement()
            ).only_enforce_if(squeeze)
            choices.append(squeeze)
        model.add_exactly_one(choices)
    else:
        fits = [[a, b - task["duration"]] for a, b in windows if b - a >= task["duration"]]
        model.add_linear_expression_in_domain(start, cp_model.Domain.from_intervals(fits))


def reserve_vessels(model, tasks, lanes, equipment, starts, ends, earliest, latest):
    """Match availability.ts heldIn for slots with fixed lane and unit count."""
    predecessors = defaultdict(set)
    vessels = {}
    for task in tasks:
        node = task["node"]
        vessels[node] = {
            n["slot"]: n for n in task["needs"] if lanes[n["lanes"][0]]["vessel"]
        }
        for edge in task["successors"]:
            predecessors[edge["op"]].add(node)

    # Two sources in the same slot leave the holder unspecified. Conversely,
    # multiple takers of one source share one hold until the last taker starts.
    takers = defaultdict(list)
    for node, slots in vessels.items():
        for slot in slots:
            sources = [p for p in predecessors[node] if slot in vessels[p]]
            if len(sources) == 1:
                takers[sources[0], slot].append(starts[node])

    for (source, slot), times in takers.items():
        need = vessels[source][slot]
        lane = need["lanes"][0]
        # A later addition can let a taker start before the source finishes.
        release = model.new_int_var(earliest, latest, "")
        model.add_max_equality(release, [ends[source], *times])
        wait = model.new_int_var(0, latest - earliest, "")
        hold = model.new_interval_var(ends[source], wait, release, f"hold@{source} {slot}")
        equipment[lane].append((hold, need["units"]))


def full_model(model, problem, lanes, optimize):
    tasks = problem["tasks"]
    # Outside the fixed anchors, close any idle gap not crossed by a control
    # offset. At most the sum of durations and absolute offsets need remain.
    windows = problem["windows"]
    anchors = [0, *(t for window in windows for t in window)]
    anchors.extend(t["deadline"]["at"] for t in tasks if "deadline" in t)
    # A changed duration has both endpoints within the window anchors.
    # Only typical durations can extend the horizon outside those anchors.
    span = sum(t["duration"] for t in tasks)
    span += sum(abs(c["offset"]) for t in tasks for c in t["control"])
    if optimize:
        # Preserve grid phase and keep disconnected blocks at least one
        # overload window apart. At most one such gap per task, including
        # the gap to the earliest anchor.
        span += len(tasks) * (WINDOW + GRID)
    earliest, latest = min(anchors) - span, max(anchors) + span
    starts = {
        t["node"]: model.new_int_var(earliest, latest, t["node"])
        for t in tasks
    }
    ends = {
        t["node"]: model.new_int_var(earliest, latest, "") if flexible(t, windows)
        else starts[t["node"]] + t["duration"]
        for t in tasks
    }
    # tryBuildGroups joins both endpoints of every no-wait edge.
    # Pipeline groups were already excluded in unsupported().
    grouped = {
        node for t in tasks for e in t["successors"] if e.get("max") == 0
        for node in (t["node"], e["op"])
    }
    cook = []
    equipment = defaultdict(list)
    for task in tasks:
        node = task["node"]
        start, end = starts[node], ends[node]
        if flexible(task, windows):
            bounds = task["range"]
            # Even with no written maximum, both endpoints must be present.
            # No legal stretch can exceed the span of all availability windows.
            # Keep a valid variable domain even when the windows cannot
            # fit the minimum. available() then proves infeasibility.
            span_limit = max(bounds["min"], windows[-1][1] - windows[0][0])
            duration = model.new_int_var(bounds["min"], bounds.get("max", span_limit), "")
            interval = model.new_interval_var(start, duration, end, node)
        else:
            interval = model.new_fixed_size_interval_var(start, task["duration"], node)
        cook.append((interval, task["load"]))
        for addition in task["additions"]:
            extra = model.new_fixed_size_interval_var(
                start + addition["at"], addition["cost"], addition["from"]
            )
            cook.append((extra, addition["load"]))
        for need in task["needs"]:
            equipment[need["lanes"][0]].append((interval, need["units"]))
        available(model, task, start, end, windows, node in grouped)
        if "deadline" in task:
            deadline = task["deadline"]
            model.add(end <= deadline["at"])
            if "max" in deadline:
                model.add(end >= deadline["at"] - deadline["max"])
        elif not task["successors"]:
            # placement.ts uses the latest serving time for every other sink.
            model.add(end <= 0)
        for edge in task["successors"]:
            consumer = starts[edge["op"]]
            model.add(consumer + edge["lag"]["first"] >= end)
            if "allowedWait" in edge:
                model.add(consumer + edge["lag"]["last"] - end <= edge["allowedWait"])
        for control in task["control"]:
            if control["kind"] == "start-when":
                model.add(start == starts[control["op"]] + control["offset"])
            elif control["kind"] == "finish-together":
                model.add(end == ends[control["op"]])
            else:
                raise ValueError(f"unknown control on {node}")
    intervals, loads = zip(*cook)
    model.add_cumulative(intervals, loads, problem["cook"])
    reserve_vessels(model, tasks, lanes, equipment, starts, ends, earliest, latest)
    for lane, needs in equipment.items():
        capacity = lanes[lane]["capacity"]
        if capacity != "unlimited":
            intervals, units = zip(*needs)
            model.add_cumulative(intervals, units, capacity)
    return starts, ends, earliest


def solve(problem, seconds=10, *, optimize=False):
    lanes = {lane["lane"]: lane for lane in problem["resources"]}
    reasons = unsupported(problem, lanes)
    result = {
        "root": problem["root"],
        "mode": problem["mode"],
        "status": "inconclusive",
        "unsupported": reasons,
        "issues": problem["issues"],
        "warnings": problem["warnings"],
    }
    model = cp_model.CpModel()
    solver = cp_model.CpSolver()
    solver.parameters.num_workers = 1
    solver.parameters.max_time_in_seconds = seconds
    if reasons:
        loads = list(output_loads(problem))
        result["mandatoryOutputLoads"] = loads
        if not loads:
            return result
        intervals = [
            model.new_fixed_size_interval_var(t["start"], t["end"] - t["start"], t["node"])
            for t in loads
        ]
        model.add_cumulative(intervals, [t["load"] for t in loads], problem["cook"])
    else:
        starts, ends, earliest = full_model(model, problem, lanes, optimize)
        if optimize:
            try:
                scores = objectives(model, problem["tasks"], starts, ends, earliest)
            except OverflowError as error:
                result["unsupported"].append(str(error))
                return result
            optimize_passes(model, solver, starts, ends, scores, result)
            return result

    status = solver.solve(model)
    if status == cp_model.INFEASIBLE:
        result["status"] = "infeasible"
    elif status in (cp_model.FEASIBLE, cp_model.OPTIMAL):
        # Satisfaction only. CP-SAT's OPTIMAL here says nothing about F, S or O.
        if not reasons:
            result["status"] = "feasible"
            result["schedule"] = [
                {"node": n, "start": solver.value(starts[n]), "end": solver.value(ends[n])}
                for n in starts
            ]
    else:
        result["solverStatus"] = solver.status_name(status)
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--optimize", action="store_true", help="prove the goals in mode order")
    args = parser.parse_args()
    print(json.dumps(solve(json.load(sys.stdin), optimize=args.optimize), indent=2))
