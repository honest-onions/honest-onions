import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Bundle } from "@honestonions/recipe-schema";
import { afterEach, beforeEach, expect, test } from "vitest";
import { evaluationReport } from "../src/eval-cli.ts";
import { EXAMPLE_BUNDLE, EXAMPLE_SOURCE } from "../src/example.ts";
import { validateDraft } from "../src/validate.ts";

let data: string;
beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), "conversion-eval-"));
  mkdirSync(join(data, "normalized"));
});
afterEach(() => {
  rmSync(data, { recursive: true, force: true });
});

function recipe(id: string, title: string, url?: string) {
  return {
    corpus: "sample",
    id,
    title,
    url,
    ingredients: EXAMPLE_SOURCE.ingredients,
    steps: EXAMPLE_SOURCE.steps.map((text, i) => ({ number: i + 1, text })),
    entities: [],
    edges: [],
  };
}

const toast = recipe("01", "Garlic toast", "https://example.invalid/private");
const herbs = recipe("02", "Herbs");
const soup = recipe("03", "Soup");
const result = validateDraft(JSON.stringify(EXAMPLE_BUNDLE), EXAMPLE_SOURCE);
if (!result.ok) throw new Error("invalid example");
const success = { bundle: result.bundle, failures: [], calls: 3, costUsd: 0.01, seconds: 10 };
const failed = { failures: [{ stage: "build", problems: ["private error"] }], calls: 4, costUsd: 0.03 };

// Recompute the names written by earlier prompts, independently of the current cache writer.
function fileOf(r: ReturnType<typeof recipe>, id: string): string {
  const source = {
    id,
    title: r.title,
    url: r.url,
    ingredients: EXAMPLE_SOURCE.ingredients,
    steps: EXAMPLE_SOURCE.steps,
  };
  const digest = createHash("sha256").update(JSON.stringify(source)).digest("hex").slice(0, 12);
  return `sample-${r.id}-${digest}.json`;
}

function cache(prompt: string, files: Record<string, unknown>) {
  const directory = join(data, "conversions", "m", prompt);
  mkdirSync(directory, { recursive: true });
  for (const [name, value] of Object.entries(files)) {
    writeFileSync(join(directory, name), typeof value === "string" ? value : JSON.stringify(value));
  }
}

test("a missing cache still reports the size of the gold set", async () => {
  writeFileSync(join(data, "normalized/sample.json"), JSON.stringify([toast]));
  await expect(evaluationReport(data, "sample")).resolves.toBe("No conversions to score for 1 gold recipe.");
});

test("only model slugs and numbered prompt directories become headers, including empty runs", async () => {
  writeFileSync(join(data, "normalized/sample.json"), JSON.stringify([toast]));
  cache("prompt-1", { [fileOf(toast, "garlic-toast")]: success });
  const root = join(data, "conversions");
  mkdirSync(join(root, "vendor-model_2", "prompt-12"), { recursive: true });
  const marker = process.platform === "win32" ? "Synthetic private title" : "Synthetic private title | marker";
  mkdirSync(join(root, "m", marker));
  mkdirSync(join(root, marker, "prompt-1"), { recursive: true });
  mkdirSync(join(root, "m", "prompt-1-draft"));
  mkdirSync(join(root, "private--model", "prompt-1"), { recursive: true });
  const table = await evaluationReport(data, "sample");
  expect(table.split("\n")[0]).toBe("| Metric | m, prompt-1 | vendor-model_2, prompt-12 |");
  expect(table).toContain("| Recipes | 1 | 0 |");
  expect(table).not.toMatch(/private|marker|draft/i);
});

test("a projection error stays private and leaves other current conversions in the report", async () => {
  writeFileSync(join(data, "normalized/sample.json"), JSON.stringify([toast, herbs]));
  const broken = structuredClone(success.bundle);
  const impl = broken.implementations[0]!;
  const bread = impl.nodes.find((n) => n.id === "bread");
  if (bread?.kind !== "input") throw new Error("missing bread");
  bread.qty = "$servings";
  // The schema accepts this state key. Expansion rejects its non-NFC form while resolving the amount.
  const input = { product: bread.product, qty: "1 g", state: { "private-key-e\u0301": "soft" } };
  impl.nodes.push({ id: "extra", kind: "choice", default: "a", options: { a: { inputs: [input] } } });
  expect(Bundle.safeParse(broken).success).toBe(true);
  const other = structuredClone(success);
  other.bundle.implementations[0]!.id = "herbs";
  cache("prompt-1", {
    [fileOf(toast, "garlic-toast")]: { ...success, bundle: broken, costUsd: 77 },
    [fileOf(herbs, "herbs")]: other,
  });
  const table = await evaluationReport(data, "sample");
  expect(table).toContain("| Unusable cache files | 1 |");
  expect(table).toContain("| Missing conversions | 0 |");
  expect(table).toContain("| Scored recipes | 1 |");
  expect(table).toContain("| Cost per recipe (USD) | 0.0100 |");
  expect(table).not.toMatch(/private|herbs|toast/i);
});

test("the CLI diagnoses unreadable corpus and gold inputs without printing private content or paths", () => {
  const root = join(import.meta.dirname, "../../..");
  const corpus = relative(join(root, "research/data/normalized"), join(data, "normalized/sample"));
  const gold = join(data, "private-gold");
  mkdirSync(gold);
  const run = () =>
    spawnSync(
      join(root, "node_modules/.bin/tsx"),
      ["packages/conversion/src/eval-cli.ts", "--corpus", corpus, "--gold", gold],
      { cwd: root, encoding: "utf8" },
    );
  const path = join(data, "normalized/sample.json");
  writeFileSync(path, "private-corpus");
  const badCorpus = run();
  expect(badCorpus.status).toBe(1);
  expect(badCorpus.stderr).toContain("--corpus");
  expect(badCorpus.stdout + badCorpus.stderr).not.toMatch(/private|SyntaxError|eval-cli\.ts/i);
  writeFileSync(path, JSON.stringify([toast]));
  writeFileSync(join(gold, "private-file.json"), '{"private-key":1,"private-key":2}');
  const badGold = run();
  expect(badGold.status).toBe(1);
  expect(badGold.stderr).toContain("--gold");
  expect(badGold.stdout + badGold.stderr).not.toMatch(/private|StrictJsonError|eval-cli\.ts/i);
});

test("malformed failures and impossible outcomes do not enter cost or validity", async () => {
  const infer = { stage: "infer", problems: ["private problem"] };
  const invalid = [
    { failures: [], calls: 0, costUsd: 77 },
    { failures: [12345], calls: 3, costUsd: 88 },
    { ...failed, failures: [] },
    { ...failed, failures: [infer] },
    { ...failed, failures: [{ stage: "other", problems: ["private problem"] }] },
    { ...failed, failures: [{ stage: "build", problems: [] }] },
    { ...failed, failures: [{ stage: "build", problems: [123] }] },
    { ...failed, calls: 1 },
  ];
  const recipes = invalid.map((_, i) => recipe(`bad-${i}`, `bad-${i}`));
  writeFileSync(join(data, "normalized/sample.json"), JSON.stringify([toast, herbs, ...recipes]));
  cache("prompt-1", {
    ...Object.fromEntries(recipes.map((r, i) => [fileOf(r, r.title), invalid[i]])),
    // An older untimed run can still score the draft kept after inference failed.
    [fileOf(toast, "garlic-toast")]: { bundle: success.bundle, failures: [infer], calls: 3, costUsd: 0.01 },
    [fileOf(herbs, "herbs")]: failed,
  });
  const table = await evaluationReport(data, "sample");
  expect(table).toContain(`| Unusable cache files | ${invalid.length} |`);
  expect(table).toContain("| Failed conversions | 1 |");
  expect(table).toContain("| Scored recipes | 1 |");
  expect(table).toContain("| Valid | 50.0% |");
  expect(table).toContain("| Cost per recipe (USD) | 0.0200 |");
  expect(table).toContain("| Timed recipes | 0 |");
  expect(table).not.toContain("private");
});

test("a repaired build needs enough calls and must precede inference", async () => {
  writeFileSync(join(data, "normalized/sample.json"), JSON.stringify([toast]));
  const file = fileOf(toast, "garlic-toast");
  const repaired = { ...success, failures: failed.failures, calls: 4 };
  cache("prompt-1", { [file]: { ...repaired, calls: 3 } });
  cache("prompt-2", {
    [file]: { ...repaired, failures: [{ stage: "infer", problems: ["private"] }, ...failed.failures] },
  });
  cache("prompt-3", { [file]: repaired });
  const table = await evaluationReport(data, "sample");
  expect(table).toContain("| Unusable cache files | 1 | 1 | 0 |");
  expect(table).toContain("| Scored recipes | 0 | 0 | 1 |");
  expect(table).toContain("| Valid on the first try | n/a | n/a | 0.0% |");
});

test.each(["$servings", "1 {slice} per {slice}"])(
  "compares %s with the hand gold amount at the default yield",
  async (qty) => {
    writeFileSync(join(data, "normalized/sample.json"), JSON.stringify([toast]));
    const gold = join(data, "gold");
    mkdirSync(gold);
    const draft = structuredClone(EXAMPLE_BUNDLE);
    const bread = draft.implementations[0]!.nodes.find((n) => n.id === "bread")!;
    Object.assign(bread, { qty });
    const result = validateDraft(JSON.stringify(draft), EXAMPLE_SOURCE);
    if (!result.ok) throw new Error(result.problems.join("\n"));
    const goldFile = join(gold, "one.json");
    writeFileSync(goldFile, JSON.stringify(success.bundle));
    cache("prompt-1", { [fileOf(toast, "garlic-toast")]: { ...success, bundle: result.bundle } });
    const table = await evaluationReport(data, "sample", gold);
    expect(table).toContain("| Quantity accuracy | 100.0% |");
    expect(table).toContain("| Unit accuracy | 100.0% |");
    expect(table).not.toContain(qty);

    writeFileSync(goldFile, JSON.stringify(result.bundle));
    cache("prompt-2", { [fileOf(toast, "garlic-toast")]: success });
    expect(await evaluationReport(data, "sample", gold)).toContain("| Quantity accuracy | 100.0% | 100.0% |");
  },
);

test("only the current source counts, once per model and prompt, with missing and failed conversions separate", async () => {
  writeFileSync(join(data, "normalized/sample.json"), JSON.stringify([toast, herbs, soup]));
  cache("prompt-1", {
    [fileOf(toast, "garlic-toast")]: success,
    "sample-01-aaaaaaaaaaaa.json": { ...failed, costUsd: 99 },
    [fileOf(herbs, "herbs")]: failed,
    "sample-03-bbbbbbbbbbbb.json": failed,
  });
  cache("prompt-7", { [fileOf(toast, "garlic-toast")]: success });
  cache("prompt-8", {});
  const table = await evaluationReport(data, "sample");
  expect(table).toContain("| Recipes | 2 | 1 | 0 |");
  expect(table).toContain("| Metric | m, prompt-1 | m, prompt-7 | m, prompt-8 |");
  expect(table).toContain("| Gold recipes | 3 | 3 | 3 |");
  expect(table).toContain("| Missing conversions | 1 | 2 | 3 |");
  expect(table).toContain("| Unusable cache files | 0 | 0 | 0 |");
  expect(table).toContain("| Failed conversions | 1 | 0 | 0 |");
  expect(table).toContain("| Scored recipes | 1 | 1 | 0 |");
  expect(table).toContain("| Valid | 50.0% | 100.0% | n/a |");
  expect(table).toContain("| Cost per recipe (USD) | 0.0200 | 0.0100 | n/a |");
  expect(table).toContain("| Timed recipes | 1 | 1 | 0 |");
  expect(table).toContain("| Seconds per recipe | 10 | 10 | n/a |");
  expect(table).not.toMatch(/private|toast/i);
});

test("hand gold limits the cohort, including gold missing from the corpus and unusable files", async () => {
  const extra = recipe("04", "Extra");
  const unrelated = recipe("05", "Unrelated");
  writeFileSync(join(data, "normalized/sample.json"), JSON.stringify([toast, herbs, soup, extra, unrelated]));
  const gold = join(data, "gold");
  mkdirSync(gold);
  for (const id of ["garlic-toast", "herbs", "soup", "extra", "absent"]) {
    const bundle = { ...success.bundle, implementations: success.bundle.implementations.map((i) => ({ ...i, id })) };
    writeFileSync(join(gold, id + ".json"), JSON.stringify(bundle));
  }
  cache("prompt-1", {
    [fileOf(toast, "garlic-toast")]: success,
    [fileOf(herbs, "herbs")]: "private malformed JSON",
    [fileOf(soup, "soup")]: { ...success, bundle: {} },
    [fileOf(extra, "extra")]: success, // the right file, but a different Implementation
    [fileOf(unrelated, "unrelated")]: failed,
  });
  const table = await evaluationReport(data, "sample", gold);
  expect(table).toContain("| Gold recipes | 5 |");
  expect(table).toContain("| Missing conversions | 1 |");
  expect(table).toContain("| Unusable cache files | 3 |");
  expect(table).toContain("| Failed conversions | 0 |");
  expect(table).toContain("| Scored recipes | 1 |");
  expect(table).toContain("| Data edge F1 | 100.0 |");
  expect(table).not.toMatch(/private|toast|unrelated/i);
});

test("two corpus matches or two bundles for one hand gold id stop the comparison", async () => {
  const gold = join(data, "gold");
  mkdirSync(gold);
  writeFileSync(join(gold, "one.json"), JSON.stringify(success.bundle));
  const duplicate = recipe("09", "Garlic Toast!");
  writeFileSync(join(data, "normalized/sample.json"), JSON.stringify([toast, duplicate]));
  await expect(evaluationReport(data, "sample", gold)).rejects.toThrow("Multiple corpus recipes");
  writeFileSync(join(gold, "two.json"), JSON.stringify(success.bundle));
  await expect(evaluationReport(data, "sample", gold)).rejects.toThrow("distinct id");
});
