import type { Bundle } from "@honestonions/recipe-schema";
import { bundleGraph, score, type Count, type ScoredGraph } from "./eval.ts";
import { readResult, type Plan, type Variant } from "./experiment.ts";
import { disagreements } from "./ingredient-hints.ts";
import { resultsTable, type EvalRecord, type EvalRun } from "./report.ts";
import type { Evidence } from "./stage-evidence.ts";

function evaluation(gold: ScoredGraph, data: Evidence, final: boolean): EvalRecord {
  const { build, inference, built, inferred, outcome } = data;
  const extra = final ? inference : { costUsd: 0, seconds: 0, calls: 0, repairs: 0 };
  const bundle = final ? (inferred ?? built) : built;
  const seconds =
    build.seconds === undefined || extra.seconds === undefined ? undefined : build.seconds + extra.seconds;
  return {
    valid: !!bundle,
    firstTry: !!bundle && !build.repairs && !extra.repairs && !(final && outcome === "fallback"),
    calls: build.calls + extra.calls,
    costUsd: build.costUsd + extra.costUsd,
    seconds,
    ...(bundle && { score: score(gold, bundle) }),
  };
}

export interface Observation {
  data: Evidence;
  build: EvalRecord;
  final: EvalRecord;
  fresh: boolean;
  conflicts: number;
}
interface Column {
  variant: Variant;
  results: Map<string, Observation>;
  unreadable: number;
  skipped: Set<string>;
}

function rate(c?: Count) {
  return c?.total ? c.hit / c.total : undefined;
}
const measures: [string, (r: EvalRecord) => number | undefined][] = [
  ["Valid", (r) => Number(r.valid)],
  ["First try", (r) => Number(r.firstTry)],
  ["Quantity", (r) => rate(r.score?.quantity)],
  ["Unit", (r) => rate(r.score?.unit)],
  ["Product", (r) => rate(r.score?.product)],
  ["Measurement order", (r) => rate(r.score?.measurementOrder)],
  ["Divided amounts", (r) => rate(r.score?.dividedAmount)],
  ["Data precision", (r) => rate(r.score?.dataPrecision)],
  ["Data recall", (r) => rate(r.score?.dataRecall)],
  ["Order recall", (r) => rate(r.score?.orderRecall)],
  ["Time plausibility", (r) => rate(r.score?.time)],
  ["Lower cost", (r) => -r.costUsd],
  ["Faster", (r) => (r.seconds === undefined ? undefined : -r.seconds)],
];

/** A single plan fixes settings, source revisions and manifest IDs across all columns. */
function comparison(a: Column, b: Column) {
  const stages = a === b;
  const left: EvalRun = { name: stages ? "Build" : a.variant.name, records: [] };
  const right: EvalRun = { name: stages ? "After inference" : b.variant.name, records: [] };
  const pairs: [EvalRecord, EvalRecord][] = [];
  let missing = 0,
    noHints = 0,
    noInference = 0;
  for (const { source } of a.variant.cells) {
    if (a.skipped.has(source.id) || b.skipped.has(source.id)) {
      noHints++;
      continue;
    }
    const x = a.results.get(source.id),
      y = b.results.get(source.id);
    if (!x || !y) {
      missing++;
      continue;
    }
    if (stages && (x.data.outcome === "failed" || x.data.outcome === "skipped")) {
      noInference++;
      continue;
    }
    pairs.push([stages ? x.build : x.final, y.final]);
  }
  const lines = [
    stages ? `### ${a.variant.name} · inference` : `### ${left.name} → ${right.name}`,
    `Matched ${pairs.length}/${a.variant.cells.length}. Excluded ${missing} missing or unreadable, ${noHints} without usable hints and ${noInference} without inference.`,
  ];
  if (!pairs.length) return lines.join("\n\n");
  lines.push(
    "| Right versus left | Wins | Losses | Ties | Paired | Unavailable |\n|---|---:|---:|---:|---:|---:|" +
      measures
        .map(([name, measure]) => {
          let wins = 0,
            losses = 0,
            ties = 0;
          for (const [l, r] of pairs) {
            const x = measure(l),
              y = measure(r);
            if (x === undefined || y === undefined) continue;
            if (x === y) ties++;
            else if (y > x) wins++;
            else losses++;
          }
          const n = wins + losses + ties;
          return `\n| ${name} | ${wins} | ${losses} | ${ties} | ${n} | ${pairs.length - n} |`;
        })
        .join(""),
  );
  // Validity and cost use every attempt. Scores and timings each require evidence on both sides.
  function paired(record: EvalRecord, peer: EvalRecord): EvalRecord {
    return {
      ...record,
      score: peer.score && record.score,
      seconds: peer.seconds === undefined ? undefined : record.seconds,
    };
  }
  lines.push(
    resultsTable(
      [
        { ...left, records: pairs.map(([x, y]) => paired(x, y)) },
        { ...right, records: pairs.map(([x, y]) => paired(y, x)) },
      ],
      undefined,
      true,
    ),
  );
  return lines.join("\n\n");
}

function coverage({ variant, results }: Column) {
  const trials = [...results.values()];
  const lines = variant.cells.flatMap((cell) => cell.lines);
  const parserCounts = ["parsed", "partial", "missing", "failed"].map(
    (status) => `${status} ${lines.filter((line) => line.status === status).length}/${lines.length}`,
  );
  const count = (outcome: Evidence["outcome"]) => trials.filter((r) => r.data.outcome === outcome).length;
  const totals = (fresh: boolean) =>
    trials.filter((r) => r.fresh === fresh).reduce((sum, r) => sum + r.final.costUsd, 0);
  const extra = trials.map((r) => r.data.inference).filter((r) => r.calls > 0);
  const seconds = extra.flatMap((r) => (r.seconds === undefined ? [] : [r.seconds]));
  const repairs = trials.filter((r) => r.data.build.repairs + r.data.inference.repairs > 0);
  return [
    `### ${variant.name}`,
    `USD ${(totals(true) + totals(false)).toFixed(4)} represented. New ${totals(true).toFixed(4)}, reused ${totals(false).toFixed(4)}. Missing timing ${trials.filter((r) => r.final.seconds === undefined).length}/${trials.length}.`,
    `Repairs attempted on ${repairs.length} recipes, ${repairs.filter((r) => r.final.valid && r.data.outcome !== "fallback").length} repaired. Build failures ${count("failed")}. Inference changed ${count("changed")}, unchanged ${count("unchanged")}, fallback ${count("fallback")}, skipped ${count("skipped")}.`,
    `Inference alone (included above) ${extra.reduce((s, r) => s + r.calls, 0)} calls, ${extra.reduce((s, r) => s + r.repairs, 0)} repairs, USD ${extra.reduce((s, r) => s + r.costUsd, 0).toFixed(4)} over ${extra.length} attempts, ${seconds.reduce((s, n) => s + n, 0).toFixed(2)} s over ${seconds.length} timed attempts.`,
    ...(variant.assisted
      ? [
          `Parser lines in plan — ${parserCounts.join(", ")}. Possible conflicts on ${trials.reduce((n, t) => n + t.conflicts, 0)} lines with a valid final prediction.`,
        ]
      : []),
  ].join("\n\n");
}

export function compare(plan: Plan, gold: ReadonlyMap<string, Bundle>, fresh = new Set<string>()) {
  if (plan.variants[0]?.cells.length !== gold.size) throw new Error("Reference count does not match the plan.");
  const graphs = new Map([...gold].map(([id, bundle]) => [id, bundleGraph(bundle)]));
  const columns = plan.variants.map((variant) => {
    const results = new Map<string, Observation>();
    let unreadable = 0;
    const skipped = new Set<string>();
    for (const cell of variant.cells) {
      const graph = graphs.get(cell.source.id);
      if (!graph) throw new Error("Missing reference.");
      if (cell.noHints) {
        skipped.add(cell.source.id);
        continue;
      }
      const saved = readResult(plan, variant, cell);
      if (saved.state === "missing") continue;
      if (saved.state === "unreadable") {
        unreadable++;
        continue;
      }
      try {
        const { data } = saved;
        results.set(cell.source.id, {
          data,
          build: evaluation(graph, data, false),
          final: evaluation(graph, data, true),
          fresh: fresh.has(cell.key),
          conflicts: data.built && cell.prompt ? disagreements(cell.lines, data.inferred ?? data.built).length : 0,
        });
      } catch {
        unreadable++;
      }
    }
    return { variant, results, unreadable, skipped };
  });
  const summary = [
    "# Conversion comparison",
    "Overall coverage includes failures. Paired quality scores require two scored results. Costs in comparisons repeat the same trials. Use the coverage totals for spend and the ledger for interrupted requests.",
    "Legacy records lack verified settings and are excluded. Direct and coreference labels are unavailable on private gold. F1 uses the precision and recall counts shown.",
    resultsTable(
      columns.map(({ variant, results, unreadable, skipped }) => ({
        name: variant.name,
        records: [...results.values()].map((r) => r.final),
        unusable: unreadable,
        skipped: skipped.size,
      })),
      graphs.size,
      true,
    ),
    ...columns.map(coverage),
    "## Matched comparisons",
  ];
  for (const [i, a] of columns.entries()) {
    summary.push(comparison(a, a));
    for (const b of columns.slice(i + 1)) {
      if (a.variant.config.model === b.variant.config.model || a.variant.assisted === b.variant.assisted)
        summary.push(comparison(a, b));
    }
  }
  return { summary: summary.join("\n\n") + "\n", columns };
}
