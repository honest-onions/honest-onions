import { spawnSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import manifest from "../gold-manifest.json" with { type: "json" };
import { startConversions } from "../src/cli.ts";
import { EXAMPLE_BUNDLE, EXAMPLE_SOURCE } from "../src/example.ts";
import { prepareGold } from "../src/gold-run.ts";
import { PROMPT_VERSION } from "../src/prompts.ts";
import { validateDraft } from "../src/validate.ts";

const root = join(import.meta.dirname, "../../..");
const marker = "Synthetic private text";
const first = manifest.recipes[0]!.id;
const source = (id: string) => ({
  ...EXAMPLE_SOURCE,
  id,
  title: marker,
  url: "https://example.invalid/private",
  // Already split by textPieces. The escaped break tag decoded to literal text.
  steps: [...EXAMPLE_SOURCE.steps, "A <br> B &amp; C"],
});
let parent: string;
let legacy: string;
const originals = () => join(legacy, "sources");
const runs = () => readdirSync(parent).filter((name) => name.startsWith("gold-run-"));

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), "hon-private-"));
  legacy = join(parent, "old");
  mkdirSync(originals(), { recursive: true });
  for (const { id } of manifest.recipes) writeFileSync(join(originals(), id + ".json"), JSON.stringify(source(id)));
  writeFileSync(join(legacy, first + ".json"), '{"format":"recipe-graph/0-draft"}');
  writeFileSync(join(originals(), "unrelated.json"), "invalid");
});
afterEach(() => {
  rmSync(parent, { force: true, recursive: true });
});

function cli(script: string, ...args: string[]) {
  const result = spawnSync(
    join(root, "node_modules/.bin/tsx"),
    ["packages/conversion/src/" + script + ".ts", ...args],
    {
      cwd: root,
      encoding: "utf8",
      env: { PATH: process.env.PATH, TMPDIR: tmpdir() },
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.stdout + result.stderr).not.toContain(marker);
  expect(result.stdout + result.stderr).not.toContain(parent);
  return result;
}

function prepareFromCli() {
  const { status, stdout, stderr } = cli("prepare-gold-cli", "--gold", legacy);
  expect(status, stderr).toBe(0);
  expect(stdout).toContain("20 sources");
  const name = runs().find((n) => stdout.includes(n))!;
  return join(parent, name);
}

test("prepares only the twenty manifest sources in a fresh private sibling without reading or copying old bundles", () => {
  const run = prepareFromCli();
  const snapshot = join(run, "sources");
  const ids = manifest.recipes.map(({ id }) => id);
  expect(readdirSync(snapshot).sort()).toEqual(ids.map((id) => id + ".json").sort());
  for (const id of ids) {
    const path = join(snapshot, id + ".json");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(source(id));
    if (process.platform !== "win32") expect(statSync(path).mode & 0o077).toBe(0);
  }
  if (process.platform !== "win32") expect(statSync(run).mode & 0o077).toBe(0);
  expect(readdirSync(run).filter((name) => name.endsWith(".json"))).toEqual([]);
  expect(prepareGold(legacy).directory).not.toEqual(run);
  expect(readdirSync(legacy).sort()).toEqual([first + ".json", "sources"].sort());
  expect(readFileSync(join(legacy, first + ".json"), "utf8")).toBe('{"format":"recipe-graph/0-draft"}');
  expect(readFileSync(join(originals(), first + ".json"), "utf8")).toBe(JSON.stringify(source(first)));
});

test("refuses incomplete or misnumbered sources before writing any private copy", () => {
  const path = join(originals(), first + ".json");
  rmSync(path);
  expect(() => prepareGold(legacy)).toThrow(first);
  writeFileSync(path, '{"' + marker + '":1,"' + marker + '":2}');
  const result = cli("prepare-gold-cli", "--gold", legacy);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(first);
  for (const value of [
    JSON.stringify(source("wrong")),
    JSON.stringify({ ...source(first), ingredients: [" "] }),
    JSON.stringify({ ...source(first), steps: ["a\nb"] }),
  ]) {
    writeFileSync(path, value);
    expect(() => prepareGold(legacy)).toThrow(first);
    expect(runs()).toHaveLength(0);
  }
});

test("private inputs cannot resolve inside this checkout or follow a source link", () => {
  const alias = join(parent, "alias");
  symlinkSync(root, alias, "junction");
  for (const path of [".", root, alias]) {
    expect(() => prepareGold(path)).toThrow("outside the checkout");
  }
  const file = join(originals(), first + ".json");
  rmSync(file);
  const elsewhere = join(parent, "elsewhere");
  writeFileSync(elsewhere, JSON.stringify(source(first)));
  linkSync(elsewhere, file);
  expect(() => prepareGold(legacy)).toThrow(first);
  expect(runs()).toHaveLength(0);
});

const args = (run: string) => ({
  "gold-run": run,
  model: "example",
  concurrency: "1",
  "retry-failed": false,
  limit: "1",
});

function draft(id: string) {
  return JSON.stringify(EXAMPLE_BUNDLE).replaceAll("src-garlic-toast ", `src-${id} `);
}

test("start and eval use the same private cache and source ids, with no implicit gold or fallback corpus", async () => {
  const run = prepareGold(legacy).directory;
  const messages: string[] = [];
  const fake = () =>
    startConversions(args(run), (prompt) => {
      messages.push(JSON.stringify(prompt));
      return Promise.resolve({ text: draft(first), costUsd: 0 });
    });
  await fake();
  await fake();
  expect(messages).toHaveLength(3);
  expect(messages[0]).toContain(`src-${first}`);
  expect(messages[0]).toContain("3. A <br> B &amp; C");
  const prompt = join(run, "conversions", "example", `prompt-${PROMPT_VERSION}`);
  const [file] = readdirSync(prompt);
  expect(file).toMatch(new RegExp(`^gold-${first}-[a-f0-9]{12}\\.json$`));
  if (process.platform !== "win32") expect(statSync(join(prompt, file!)).mode & 0o077).toBe(0);

  const evaluate = () => cli("eval-cli", "--gold-run", run);
  const missing = evaluate();
  expect(missing.status).toBe(1);
  expect(missing.stderr).toContain("review-gold");
  for (const { id } of manifest.recipes) {
    const result = validateDraft(draft(id), source(id));
    if (!result.ok) throw new Error(result.problems.join("\n"));
    writeFileSync(join(run, id + ".json"), JSON.stringify(result.bundle));
  }
  const report = evaluate();
  expect(report.status, report.stderr).toBe(0);
  expect(report.stdout).toContain("| Gold recipes | 20 |");
  expect(report.stdout).toContain("| Missing conversions | 19 |");
  expect(report.stdout).toContain("| Scored recipes | 1 |");
  expect(report.stdout).toContain("| Data edge F1 | 100.0 |");
  writeFileSync(join(run, first + ".json"), '{"format":"recipe-graph/0-draft"}');
  expect(evaluate().status).toBe(1);
});

test("conflicting corpus flags fail and start still needs a model and a key", () => {
  for (const script of ["cli", "eval-cli"]) {
    const mixed = cli(script, "--gold-run", legacy, "--corpus", "other");
    expect(mixed.status).toBe(1);
    expect(mixed.stderr).toContain("without --corpus");
  }
  expect(cli("eval-cli", "--gold-run", legacy, "--gold", legacy).status).toBe(1);
  const missingKey = cli("cli", "--gold-run", legacy, "--model", "example");
  expect(missingKey.status).toBe(1);
  expect(missingKey.stderr).toContain("OPENROUTER_API_KEY");
});

test("changes to a source or links in the cache stop conversion before any call", async () => {
  const run = prepareGold(legacy).directory;
  let calls = 0;
  const start = () =>
    startConversions(args(run), () => {
      calls++;
      return Promise.resolve({ text: "{}", costUsd: 0 });
    });
  const original = JSON.stringify(source(first));
  const path = join(run, "sources", first + ".json");
  writeFileSync(path, original.replace("A <br> B", "A B"));
  await expect(start()).rejects.toThrow("unchanged");
  expect(cli("eval-cli", "--gold-run", run).status).toBe(1);
  writeFileSync(path, original);
  symlinkSync(legacy, join(run, "conversions", "example"), "junction");
  await expect(start()).rejects.toThrow("without links");
  expect(calls).toBe(0);
});
