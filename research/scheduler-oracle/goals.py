"""Integer CP-SAT objectives corresponding to schedule/validation.ts and model.ts."""

from math import lcm

from ortools.sat.python import cp_model


GRID = 300
WINDOW = 1200
CEILING = 70 * WINDOW  # percent-seconds
ORDER = {"jit": "FS", "relaxed": "OFS"}


def rounded(model, numerator, denominator, upper, name):
    """Round one nonnegative sum, with half units rounded up."""
    score = model.new_int_var(0, upper, name)
    model.add_linear_constraint(numerator - denominator * score,
                                -(denominator // 2), (denominator - 1) // 2)
    return score


def freshness(model, tasks, starts, ends):
    terms = []
    upper = 0
    for task in tasks:
        end = ends[task["node"]]
        for edge in task["successors"]:
            limit = edge.get("freshnessMax")
            if limit:
                wait = starts[edge["op"]] + edge["lag"]["last"] - end
                terms.append((wait, limit))
                upper += 1000 * edge["allowedWait"] // limit + 1
        deadline = task.get("deadline", {})
        if deadline.get("max"):
            terms.append((deadline["at"] - end, deadline["max"]))
            upper += 1000
    denominator = lcm(*(limit for _, limit in terms))
    if denominator * max(upper, 1000) > cp_model.INT_MAX:
        raise OverflowError("freshness denominator exceeds integer model limits")
    total = sum(wait * (denominator // limit) for wait, limit in terms)
    return rounded(model, total * 1000, denominator, upper, "F")


def overload(model, loaded, earliest):
    if sum(min(duration, WINDOW) * load for _, duration, load in loaded) <= CEILING:
        return 0
    windows = range((earliest - WINDOW) // GRID * GRID, 0, GRID)
    if len(windows) * len(loaded) > 100_000:
        raise OverflowError("overload grid too large for this small-fixture model")
    excesses = []
    for w in windows:
        contributions = []
        for start, duration, load in loaded:
            # min(end, w + WINDOW) - max(start, w), clipped at zero.
            size = min(duration, WINDOW)
            raw = model.new_int_var(earliest - WINDOW, size, "")
            overlap = model.new_int_var(0, size, "")
            model.add_min_equality(raw, [size, start + duration - w, w + WINDOW - start])
            model.add_max_equality(overlap, [0, raw])
            contributions.append(load * overlap)
        excess = model.new_int_var(0, WINDOW * 100 - CEILING, "")
        model.add_max_equality(excess, [0, sum(contributions) - CEILING])
        excesses.append(excess)
    return rounded(model, sum(excesses), 100, len(windows) * WINDOW, "O")


def objectives(model, tasks, starts, ends, earliest):
    loaded = []
    for t in tasks:
        start = starts[t["node"]]
        if t["load"] and t["duration"]:
            loaded.append((start, t["duration"], t["load"]))
        for a in t["additions"]:
            if a["load"] and a["cost"]:
                loaded.append((start + a["at"], a["cost"], a["load"]))
    span = 0
    if loaded:
        span = model.new_int_var(0, -earliest, "S")
        model.add_max_equality(span, [-start for start, _, _ in loaded])
    return {
        "F": freshness(model, tasks, starts, ends),
        "S": span,
        "O": overload(model, loaded, earliest),
    }


def display(goal, value):
    return value / 1000 if goal == "F" else value


def limit(goal, optimum):
    # compareGoals tolerates a difference of 5% of the *larger* goal.
    bound = optimum * 20 // 19
    if goal != "F":
        return max(bound, optimum + 600)
    # The TS comparator subtracts the two rounded binary64 scores. At an
    # exact 5% boundary, this can put the last thousandth outside tolerance.
    x, y = display(goal, optimum), display(goal, bound)
    return bound - 1 if y - x > 0.05 * y else bound


def optimize_passes(model, solver, starts, ends, scores, result):
    order = ORDER[result["mode"]]
    result["passes"] = []
    for goal in order:
        model.minimize(scores[goal])
        status = solver.solve(model)
        if status == cp_model.INFEASIBLE and not result["passes"]:
            result["status"] = "infeasible"
            return
        if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
            # Keep a previous witness. A later failed pass cannot disprove it.
            result["solverStatus"] = solver.status_name(status)
            return
        result["schedule"] = [
            {"node": n, "start": solver.value(starts[n]), "end": solver.value(ends[n])}
            for n in starts
        ]
        result["goals"] = {g: display(g, solver.value(s)) for g, s in scores.items()}
        result["status"] = "feasible"
        if status == cp_model.FEASIBLE:
            result["solverStatus"] = solver.status_name(status)
            return
        proof = {"goal": goal, "optimum": result["goals"][goal]}
        result["passes"].append(proof)
        if goal != order[-1]:
            bound = limit(goal, solver.value(scores[goal]))
            model.add(scores[goal] <= bound)
            proof["limit"] = display(goal, bound)
    result["status"] = "optimal"
