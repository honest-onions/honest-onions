// The eval's results table: one column per (model, prompt version), so that a prompt change can be compared.
import { total, type Count, type Score } from "./eval.ts";

/** One cached conversion's record, with its score when it passed the checks and has a gold graph. */
export interface EvalRecord {
  readonly valid: boolean;
  /** Passed with no repair. */
  readonly firstTry: boolean;
  readonly calls: number;
  readonly costUsd: number;
  readonly seconds?: number | undefined;
  readonly score?: Score | undefined;
}

export interface EvalRun {
  readonly name: string;
  readonly records: readonly EvalRecord[];
  /** Matching files that could not supply a conversion record. */
  readonly unusable?: number;
  /** Planned assisted conversions without parser suggestions. */
  readonly skipped?: number;
}

function percent({ hit, total: all }: Count): string {
  return all === 0 ? "n/a" : `${((100 * hit) / all).toFixed(1)}%`;
}

function labelled(c: Count): string {
  return c.total === 0 ? "n/a" : `${percent(c)} (${c.hit}/${c.total})`;
}

/** F1 from a precision and a recall count. */
export function f1(precision: Count, recall: Count): string {
  if (precision.total === 0 || recall.total === 0) return "n/a";
  const p = precision.hit / precision.total;
  const r = recall.hit / recall.total;
  return p + r === 0 ? "0.0" : ((200 * p * r) / (p + r)).toFixed(1);
}

function mean(values: readonly number[]): number | undefined {
  return values.length === 0 ? undefined : values.reduce((a, b) => a + b, 0) / values.length;
}

/** A markdown table of the runs, a column each. Edge metrics cover the valid conversions that have gold. */
export function resultsTable(runs: readonly EvalRun[], expected?: number, pairedGold = false): string {
  const rate = pairedGold ? labelled : percent;
  const rows: [string, (run: EvalRun) => string][] = [
    ["Recipes", (run) => String(run.records.length)],
    ["Failed conversions", (run) => String(run.records.filter((r) => !r.valid).length)],
    ["Scored recipes", (run) => String(run.records.filter((r) => r.score !== undefined).length)],
    ["Valid", (run) => rate({ hit: run.records.filter((r) => r.valid).length, total: run.records.length })],
    [
      "Valid on the first try",
      (run) => rate({ hit: run.records.filter((r) => r.firstTry).length, total: run.records.length }),
    ],
    ["Model calls per recipe", (run) => mean(run.records.map((r) => r.calls))?.toFixed(1) ?? "n/a"],
    ["Cost per recipe (USD)", (run) => mean(run.records.map((r) => r.costUsd))?.toFixed(4) ?? "n/a"],
    ["Timed recipes", (run) => String(run.records.filter((r) => r.seconds !== undefined).length)],
    [
      "Seconds per recipe",
      (run) =>
        mean(run.records.flatMap((r) => (r.seconds === undefined ? [] : [r.seconds])))?.toFixed(pairedGold ? 3 : 0) ??
        "n/a",
    ],
  ];
  if (expected !== undefined) {
    if (runs.some((run) => run.skipped)) rows.unshift(["Skipped for lack of hints", (run) => String(run.skipped ?? 0)]);
    rows.unshift(
      ["Gold recipes", () => String(expected)],
      [
        "Missing conversions",
        (run) => String(expected - run.records.length - (run.unusable ?? 0) - (run.skipped ?? 0)),
      ],
      ["Unusable cache files", (run) => String(run.unusable ?? 0)],
    );
  }
  const scored: [string, (s: Score) => string][] = [
    ["Gold steps matched", (s) => rate(s.ops)],
    ["Gold ingredients matched", (s) => rate(s.ingredients)],
    ["Data edge precision", (s) => rate(s.dataPrecision)],
    ["Data edge recall", (s) => rate(s.dataRecall)],
    ["Data edge F1", (s) => f1(s.dataPrecision, s.dataRecall)],
    ["Recall: direct", (s) => (pairedGold ? "n/a" : rate(s.directRecall))],
    ["Recall: identity (eq)", (s) => rate(s.eqRecall)],
    ["Recall: part of", (s) => rate(s.partRecall)],
    ["Recall: set", (s) => rate(s.setRecall)],
    ["Precision: ingredient to step", (s) => rate(s.ingredientEdgePrecision)],
    ["Recall: ingredient to step", (s) => rate(s.ingredientEdgeRecall)],
    ["F1: ingredient to step", (s) => f1(s.ingredientEdgePrecision, s.ingredientEdgeRecall)],
    ["Precision: step to step", (s) => rate(s.stepEdgePrecision)],
    ["Recall: step to step", (s) => rate(s.stepEdgeRecall)],
    ["F1: step to step", (s) => f1(s.stepEdgePrecision, s.stepEdgeRecall)],
    ["After edge precision / recall", (s) => `${rate(s.afterPrecision)} / ${rate(s.afterRecall)}`],
    ["After edge F1", (s) => f1(s.afterPrecision, s.afterRecall)],
    ["Order (partial) precision", (s) => rate(s.orderPrecision)],
    ["Order (partial) recall", (s) => rate(s.orderRecall)],
    ["Gold edges inside one step", (s) => String(s.merged)],
    ["Quantity accuracy", (s) => rate(s.quantity)],
    ["Unit accuracy", (s) => rate(s.unit)],
    ["Measurement order accuracy", (s) => labelled(s.measurementOrder)],
    ["Divided amount accuracy", (s) => labelled(s.dividedAmount)],
    ["Product resolution", (s) => rate(s.product)],
    ["Optional precision / recall", (s) => `${rate(s.optionalPrecision)} / ${rate(s.optionalRecall)}`],
    ["Plausible step times", (s) => rate(s.time)],
  ];
  const sums = runs.map((run) => total(run.records.flatMap((r) => (r.score === undefined ? [] : [r.score]))));
  const line = (cells: readonly string[]): string => `| ${cells.join(" | ")} |`;
  return [
    line(["Metric", ...runs.map((run) => run.name)]),
    line(["---", ...runs.map(() => "---")]),
    ...rows.map(([label, value]) => line([label, ...runs.map(value)])),
    ...scored.map(([label, value]) => line([label, ...sums.map((sum) => (sum === undefined ? "n/a" : value(sum)))])),
  ].join("\n");
}
