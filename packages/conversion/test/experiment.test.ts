import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import manifest from "../gold-manifest.json" with { type: "json" };
import { prepareGold } from "../src/gold-run.ts";
import { EXAMPLE_BUNDLE, EXAMPLE_SOURCE } from "../src/example.ts";
import { execute, planExperiment, readResult, revision, type Plan } from "../src/experiment.ts";
import { compare } from "../src/experiment-report.ts";
import { writeReview } from "../src/experiment-review.ts";
import { productBindings } from "../src/references.ts";
import { validateDraft } from "../src/validate.ts";
import type { Complete } from "../src/pipeline.ts";
import type { ConversionSource } from "../src/source.ts";
import { meter, SpendLimitError, STOP_USD } from "../src/spend.ts";

const marker = "PRIVATE_SENTINEL";
const one = { ...EXAMPLE_SOURCE, id: "private-a", title: marker + " <script>secret</script>" };
const two = { ...one, id: "private-b" };
const bindings = productBindings([]);
const models = ["provider/private-model"];
const reply = (source: ConversionSource, wrong = false) =>
  JSON.stringify(EXAMPLE_BUNDLE)
    .replaceAll("src-garlic-toast", "src-" + source.id)
    .replace("1 {clove}", wrong ? "3 {clove}" : "1 {clove}");
function reference(source: ConversionSource, wrong = false) {
  const result = validateDraft(reply(source, wrong), source);
  if (!result.ok) throw new Error();
  return result.bundle;
}
const gold = new Map([
  [one.id, reference(one)],
  [two.id, reference(two)],
]);
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "synthetic-test-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});
const create = () => planExperiment(root, [one, two], models, bindings);

function fake(...drafts: string[]) {
  let n = 0;
  const complete = vi.fn<Complete>(() => {
    const draft = drafts[Math.floor(n / 3)];
    if (!draft) throw new Error(marker);
    const text = n++ % 3 === 0 ? "{}" : draft;
    return Promise.resolve({ text, costUsd: 0.25 });
  });
  return { complete, connect: () => Promise.resolve(complete) };
}

function file(plan: Plan, i = 0, j = 0) {
  return join(plan.directory, plan.variants[i]!.cells[j]!.key + ".json");
}

test("resumes complete variants independently, preserving provenance across a reference correction", async () => {
  const plan = create();
  expect(readdirSync(plan.directory)).toEqual([`plan-${plan.planId}.json`]);
  const manifest = readFileSync(join(plan.directory, `plan-${plan.planId}.json`), "utf8");
  for (const field of [
    "private-a",
    "private-b",
    models[0],
    "openrouter",
    "max_tokens",
    "maxRepairs",
    "products",
    "0.3.0",
    "volumetric_units_system",
  ])
    expect(manifest).toContain(field);
  expect(file(plan)).not.toBe(file(plan, 1));
  const first = fake(reply(one));
  await expect(execute(plan, first.connect)).rejects.toThrow(marker);
  expect(first.complete).toHaveBeenCalledTimes(4);
  const second = fake(reply(two), reply(one), reply(two));
  const fresh = await execute(create(), second.connect);
  expect(fresh.size).toBe(3);
  expect(second.complete).toHaveBeenCalledTimes(9);
  const summary = compare(plan, gold, fresh).summary;
  expect(summary).toContain("New 0.7500, reused 0.7500");
  expect(summary).toContain("New 1.5000, reused 0.0000");
  const offline = vi.fn(first.connect);
  expect((await execute(create(), offline)).size).toBe(0);
  const corrected = new Map(gold).set(one.id, reference(one, true));
  expect(compare(plan, corrected).summary).toContain("83.3% (5/6)");
  expect(offline).not.toHaveBeenCalled();
  if (process.platform !== "win32") expect(statSync(file(plan)).mode & 0o077).toBe(0);
});

test("settings, Product context, exact model ID and changed source lines invalidate only affected records", async () => {
  const original = create();
  await execute(original, fake(reply(one)).connect, 1);
  for (const plan of [
    planExperiment(root, [one], models, bindings, { infer: false, maxRepairs: 2 }),
    planExperiment(root, [one], models, bindings, { infer: true, maxRepairs: 1 }),
    planExperiment(root, [one], ["provider-private-model"], bindings),
    planExperiment(root, [one], models, { ...bindings, knownProducts: ["bread"] }),
    planExperiment(root, [one], models, { ...bindings, knownProductIds: new Map([["bread", "changed"]]) }),
    planExperiment(root, [{ ...one, ingredients: [...one.ingredients, "another"] }], models, bindings),
  ])
    expect(file(plan)).not.toBe(file(original));
  expect(() => planExperiment(root, [one], [...models, "provider-private-model"], bindings)).toThrow("ambiguous");
  expect(() => planExperiment(root, [one, one], models, bindings)).toThrow("distinct recipe");
  const expanded = planExperiment(root, [one, two], [...models, "other"], bindings);
  expect(file(expanded)).toBe(file(original));
  const { summary } = compare(expanded, gold);
  expect(summary).toContain("| Missing conversions | 1 | 2 | 2 | 2 |");
  expect(summary).toContain("Matched 0/2");
  expect(summary).toContain("Legacy records");
});

test("mismatched, corrupt or linked records cannot stand in for missing results", async () => {
  const plan = create();
  await execute(plan, fake(reply(one)).connect, 1);
  const cell = plan.variants[1]!.cells[0]!;
  const path = file(plan, 1);
  writeFileSync(path, readFileSync(file(plan)));
  expect(readResult(plan, plan.variants[1]!, cell).state).toBe("unreadable");
  writeFileSync(file(plan), marker);
  expect(compare(plan, gold).summary).toContain("| Unusable cache files | 1 | 1 |");
  await expect(execute(plan, fake().connect)).rejects.toThrow("unreadable");
  rmSync(path);
  symlinkSync(file(plan), path);
  expect(readResult(plan, plan.variants[1]!, cell).state).toBe("unreadable");
  expect(compare(plan, gold).summary).not.toContain(marker);
});

test("excludes unmatched recipes and shows a win and a loss behind equal averages", async () => {
  const plan = create();
  const model = fake(reply(one, true), reply(two), reply(one), reply(two, true));
  await execute(plan, model.connect, 3);
  const partial = compare(plan, gold).summary.split("### Model 1 baseline → Model 1 with hints")[1]!;
  expect(partial).toContain("Matched 1/2");
  expect(partial).toContain("| Quantity accuracy | 66.7% (2/3) | 100.0% (3/3) |");
  await execute(plan, model.connect);
  const { summary } = compare(plan, gold);
  expect(summary).toContain("| Quantity accuracy | 83.3% (5/6) | 83.3% (5/6) |");
  expect(summary).toContain("| Quantity | 1 | 1 | 0 | 2 | 0 |");
  expect(summary).toContain("| Measurement order | 0 | 0 | 0 | 0 | 2 |");
  expect(summary).toContain("| Recall: direct | n/a | n/a |");
  expect(summary).not.toMatch(/NaN|Infinity/);
});

test("charges failures and keeps both sides out of quality scores when one failed", async () => {
  const plan = planExperiment(root, [one], models, bindings, { maxRepairs: 0, infer: true });
  const response = ["{}", "bad", "{}", reply(one), "bad"];
  await execute(plan, () => Promise.resolve(() => Promise.resolve({ text: response.shift() ?? "", costUsd: 0.25 })));
  const { summary } = compare(plan, new Map([[one.id, reference(one)]]));
  expect(summary).toContain("USD 0.5000 represented");
  expect(summary).toContain("fallback 1");
  const paired = summary.split("### Model 1 baseline → Model 1 with hints")[1]!;
  expect(paired).toContain("| Valid | 1 | 0 | 0 | 1 | 0 |");
  expect(paired).toContain("| Quantity accuracy | n/a | n/a |");
});

test("missing elapsed time does not become a zero or a speed win", async () => {
  const plan = create();
  await execute(plan, fake(reply(one)).connect, 1);
  const record = JSON.parse(readFileSync(file(plan), "utf8")) as {
    data: { build: { seconds?: number } };
    key: string;
    digest: string;
  };
  delete record.data.build.seconds;
  record.digest = revision([record.key, record.data]);
  writeFileSync(file(plan), JSON.stringify(record));
  const { summary } = compare(plan, gold);
  expect(summary).toContain("Missing timing 1/1");
  expect(summary).toContain("| Faster | 0 | 0 | 0 | 0 | 1 |");
});

test("the local review keeps citations and timelines, escapes HTML and preserves prior judgments", async () => {
  const plan = create();
  const model = fake(reply(one, true));
  await execute(plan, model.connect, 1);
  const { summary, directory } = writeReview(plan, gold);
  const html = readFileSync(join(directory, "recipe-1.html"), "utf8");
  expect(html).toContain(marker);
  expect(html).not.toContain("<script>");
  for (const text of ["Timeline", "src-private-a ingredient 3", "Quantity changed", "After inference"])
    expect(html).toContain(text);
  for (const text of [one.id, two.id, marker, "private-model", root, "clove", "garlic", plan.planId])
    expect(summary).not.toContain(text);
  const notes = join(directory, "judgments.md");
  writeFileSync(notes, "alignment error");
  expect(writeReview(plan, gold).directory).not.toBe(directory);
  expect(readFileSync(notes, "utf8")).toBe("alignment error");
  expect(model.complete).toHaveBeenCalledTimes(3);
});

test("execution preserves the existing spend stop", async () => {
  const model = fake(reply(one));
  const complete = meter(model.complete, { spentUsd: STOP_USD, record: vi.fn(), warn: vi.fn() });
  await expect(execute(create(), () => Promise.resolve(complete))).rejects.toBeInstanceOf(SpendLimitError);
  expect(model.complete).not.toHaveBeenCalled();
});

const run = (...args: string[]) =>
  spawnSync(
    join(import.meta.dirname, "../../../node_modules/.bin/tsx"),
    [join(import.meta.dirname, "../src/experiment-cli.ts"), ...args],
    { encoding: "utf8", env: { PATH: process.env.PATH, TMPDIR: tmpdir() } },
  );
test("offline demonstration and invalid CLI requests never disclose private arguments", () => {
  const ok = run("--demo", root);
  expect(ok.status, ok.stderr).toBe(0);
  expect(ok.stdout).toContain("summary.md");
  expect(ok.stdout).not.toContain(root);
  const bad = run("--gold-run", root, "--model", marker);
  expect(bad.status).toBe(1);
  expect(bad.stderr).not.toContain(marker);
  expect(bad.stderr).not.toContain(root);
});

test("plans both variants of twenty synthetic recipes for each model offline and rejects changed inputs", () => {
  const input = join(root, "original");
  mkdirSync(join(input, "sources"), { recursive: true });
  for (const { id } of manifest.recipes) {
    writeFileSync(join(input, "sources", id + ".json"), JSON.stringify({ ...one, id }));
  }
  const { directory } = prepareGold(input);
  for (const { id } of manifest.recipes)
    writeFileSync(join(directory, id + ".json"), JSON.stringify(reference({ ...one, id })));
  const args = ["--gold-run", directory, "--model", "fake/one", "--model", "fake/two", "--model", "fake/three"];
  const report = run(...args);
  expect(report.status, report.stderr).toBe(0);
  const out = join(directory, "experiments", "v1");
  const files = readdirSync(out);
  const plan = JSON.parse(
    readFileSync(
      join(
        out,
        files.find((f) => f.startsWith("plan-"))!,
      ),
      "utf8",
    ),
  ) as { recipes: unknown[] }[];
  expect(plan.flatMap((v) => v.recipes)).toHaveLength(120);
  const summary = readFileSync(
    join(
      out,
      files.find((f) => f.startsWith("review-"))!,
      "summary.md",
    ),
    "utf8",
  );
  expect(summary).toContain("| Missing conversions | 20 | 20 | 20 | 20 | 20 | 20 |");
  expect(summary).not.toContain(marker);
  expect(run(...args, "--execute", "wrong-plan").status).toBe(1);
  const id = manifest.recipes[0]!.id;
  writeFileSync(join(directory, "sources", id + ".json"), JSON.stringify({ ...one, id, title: "Different text" }));
  const stale = run(...args);
  expect(stale.status).toBe(1);
  expect(stale.stderr).not.toContain(directory);
});

test("missing parser output is counted and excluded from paired parser gains", async () => {
  const source = { ...one, ingredients: ["salt", "salt", "salt"] };
  const plan = planExperiment(root, [source], models, bindings);
  const model = fake(reply(source), reply(source));
  const fresh = await execute(plan, model.connect);
  expect(model.complete).toHaveBeenCalledTimes(3);
  expect(fresh.size).toBe(1);
  expect((await execute(plan, model.connect)).size).toBe(0);
  expect(model.complete).toHaveBeenCalledTimes(3);
  const { summary } = compare(plan, new Map([[source.id, reference(source)]]));
  expect(summary).toContain("missing 3/3");
  expect(summary).toContain("1 without usable hints");
  expect(summary).toContain("| Skipped for lack of hints | 0 | 1 |");
  expect(summary).toContain("| Missing conversions | 0 | 0 |");
});

test("paired latency averages only recipes timed on both sides", async () => {
  const plan = create();
  await execute(plan, fake(reply(one), reply(two), reply(one), reply(two)).connect);
  for (const [i, j, seconds] of [
    [0, 0, 1],
    [0, 1, undefined],
    [1, 0, 2],
    [1, 1, 1000],
  ] as const) {
    const path = file(plan, i, j);
    const record = JSON.parse(readFileSync(path, "utf8")) as {
      data: { build: { seconds: number | undefined }; inference: { seconds: number } };
      key: string;
      digest: string;
    };
    record.data.build.seconds = seconds;
    record.data.inference.seconds = 0;
    record.digest = revision([record.key, record.data]);
    writeFileSync(path, JSON.stringify(record));
  }
  const { summary } = compare(plan, gold);
  expect(summary).toContain("| Seconds per recipe | 1.000 | 501.000 |");
  const paired = summary.split("### Model 1 baseline → Model 1 with hints")[1]!.split("###")[0]!;
  expect(paired).toContain("| Faster | 0 | 1 | 0 | 1 | 1 |");
  expect(paired).toContain("| Seconds per recipe | 1.000 | 2.000 |");
});
