import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Bundle } from "@honestonions/recipe-schema";
import { bundleGraph, type Score } from "./eval.ts";
import { revision, type Plan } from "./experiment.ts";
import { compare } from "./experiment-report.ts";
import { disagreements } from "./ingredient-hints.ts";
import { reviewGold } from "./review-gold.ts";
import type { ConversionSource } from "./source.ts";

function literal(text: string) {
  return "<pre>" + text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") + "</pre>";
}

export function reviewFlags(gold: Bundle, bundle: Bundle, score: Score) {
  const flags: string[] = [];
  const check = (key: keyof Omit<Score, "merged">, message: string) => {
    if (score[key].hit < score[key].total) flags.push(message);
  };
  check("ingredients", "Missing or unaligned ingredient");
  check("quantity", "Quantity changed");
  check("unit", "Check units");
  check("measurementOrder", "Check measurement order");
  check("dividedAmount", "Check lost or changed portions");
  check("ops", "Missing or merged explicit step");
  check("orderRecall", "Check omitted or reversed order, especially shared pots");
  check("dataRecall", "Check missing draws");
  const heat = (b: Bundle) => bundleGraph(b).ops.filter((op) => op.technique === "preheat").length;
  if (heat(bundle) > heat(gold)) flags.push("Check extra or duplicated preheat");
  for (const node of bundle.implementations[0]?.nodes ?? []) {
    if (node.provenance?.inferred) flags.push(`Inferred ${node.id} — necessary or invented?`);
  }
  return flags;
}

function card(source: ConversionSource, bundle: Bundle, flags: string[] = []) {
  const review = reviewGold(source.id, source, bundle);
  return new Map([
    ["Review", [review.status, ...flags].join("\n")],
    ...(review.sections ?? new Map([["Findings", review.report]])),
  ]);
}

function comparisonTable(cards: ReadonlyMap<string, string>[]) {
  const headings = new Set(cards.flatMap((c) => [...c.keys()]));
  const rows = ["<table><thead><tr><th>Reference</th><th>Build</th><th>After inference</th></tr></thead><tbody>"];
  for (const heading of headings) {
    if (heading === "Source") continue;
    rows.push('<tr><th colspan="3">' + heading + "</th></tr><tr>");
    for (const c of cards) rows.push("<td>" + literal(c.get(heading) ?? "") + "</td>");
    rows.push("</tr>");
  }
  return rows.join("") + "</tbody></table>";
}

const style = `
body{font:16px/1.5 system-ui;margin:2em;color:#1a302c;background:#fffdfa}
h1{font:600 2em Georgia,serif} h2{font-size:1.2em}
details{margin:1em 0}summary{cursor:pointer;font-weight:600}
table{width:100%;table-layout:fixed;border-spacing:4px}
td{vertical-align:top;padding:0 1em;background:#f1f5f3}
td:first-child{background:#f7f0e6}
th{text-align:left;padding:.5em 1em;background:#dce9e5}
thead{position:sticky;top:0}thead th{background:#23423c;color:white}
pre{white-space:pre-wrap;overflow-wrap:anywhere;font:14px/1.5 ui-monospace,monospace}
`;

/** No source text, model IDs or review notes are used to construct the shareable summary. */
export function writeReview(plan: Plan, gold: ReadonlyMap<string, Bundle>, fresh?: Set<string>) {
  const { summary, columns } = compare(plan, gold, fresh);
  const directory = mkdtempSync(join(plan.directory, "review-"));
  const write = (name: string, body: string) => {
    writeFileSync(join(directory, name), body, { flag: "wx", mode: 0o600 });
  };
  const index = [
    `Private comparison for plan ${plan.planId}`,
    `Reference revision ${revision([...gold])}`,
    ...columns.map(({ variant }) => "    " + variant.name + " = " + JSON.stringify(variant.config.model)),
    "Record each judgment below. Mark model error, parser conflict, reference error, alignment error, valid alternative or unresolved. Include the reason and affected variant.",
  ];
  let i = 0;
  for (const [id, reference] of gold) {
    const file = `recipe-${++i}.html`;
    index.push(`[Review ${i}](${file}) — unresolved`);
    const rows = [
      '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">',
      "<title>Private conversion review</title><style>" + style + "</style>",
      "<h1>Private conversion review</h1>",
      "<p>Compare each flag with the source. Record corrections and unresolved questions in judgments.md.</p>",
    ];
    let original: Map<string, string> | undefined;
    for (const { variant, results } of columns) {
      const cell = variant.cells.find((c) => c.source.id === id);
      if (!cell) throw new Error("Unexpected reference.");
      const { source, lines } = cell;
      if (!original) {
        original = card(source, reference);
        rows.push(literal(original.get("Source") ?? ""));
      }
      const result = results.get(id);
      rows.push("<h2>" + variant.name + "</h2>");
      if (lines.length)
        rows.push(
          "<details><summary>Parser suggestions by source line</summary>" +
            literal(JSON.stringify(lines, null, 2)) +
            "</details>",
        );
      if (!result) {
        rows.push(cell.noHints ? "<p>Skipped for lack of hints</p>" : "<p>Missing or unreadable</p>");
        continue;
      }
      const { data, build, final } = result;
      rows.push(
        literal(
          `${data.outcome} · ${result.fresh ? "new" : "reused"}\nThrough build ${JSON.stringify(data.build)}\nInference only ${JSON.stringify(data.inference)}`,
        ),
      );
      if (!data.built || !build.score || !final.score) continue;
      const render = (bundle: Bundle, score: Score) =>
        card(source, bundle, [...reviewFlags(reference, bundle, score), ...disagreements(lines, bundle)]);
      rows.push(
        comparisonTable([
          original,
          render(data.built, build.score),
          data.inferred ? render(data.inferred, final.score) : new Map([["Review", "Build retained"]]),
        ]),
      );
    }
    write(file, rows.join("\n"));
  }
  write("judgments.md", index.join("\n\n") + "\n");
  write("summary.md", summary);
  return { directory, summary };
}
