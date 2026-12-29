import { spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { checkStoreFiles, checkStoreManifest } from "./store-preflight.ts";

const sample = "research/store-preflight.json";
const manifest: unknown = JSON.parse(readFileSync(sample, "utf8"));
if (typeof manifest !== "object" || !manifest) throw new Error("Expected a sample manifest.");
const permission = readFileSync("LICENSE.app-store", "utf8");
it("links the sample build to its source, adopted notice and retention record", () => {
  expect(checkStoreManifest(manifest, permission)).toEqual([]);
  expect(checkStoreManifest(manifest, permission + "changed")).toContainEqual(
    expect.stringContaining("LICENSE.app-store"),
  );
});
it.each([
  [{ buildId: "" }, "identifier"],
  [{ sourceRevision: "a".repeat(40) }, "revision"],
  [{ sourceUrl: undefined }, "HTTPS"],
  [{ sourceUrl: "https://source.example.org/" + "b".repeat(40) }, "HTTPS"],
  [{ listingNotice: "" }, "listing notice"],
  [{ listingNotice: "Get the source at https://source.example.org" }, "listing notice"],
  [{ permissionSha256: undefined }, "LICENSE.app-store"],
  [{ retention: { owner: "team", whileOffered: true, yearsAfterLastOffer: 2 } }, "retention"],
  [{ retention: { owner: "team", whileOffered: false, yearsAfterLastOffer: 3 } }, "retention"],
  [{ retention: null }, "retention"],
] as const)("rejects incomplete evidence %j", (changes, reason) => {
  expect(checkStoreManifest({ ...manifest, ...changes }, permission)).toContainEqual(expect.stringContaining(reason));
});

const buildBytes = Buffer.from([0, 255, 254, 13, 10]);
const sourceBytes = Buffer.alloc(128 * 1024 + 1, 0x80);
const record = {
  ...manifest,
  buildSha256: hash("sha256", buildBytes),
  sourceSha256: hash("sha256", sourceBytes),
};

function run(...args: string[]) {
  return spawnSync(process.execPath, ["scripts/store-preflight.ts", ...args], { encoding: "utf8", timeout: 10_000 });
}

function candidate(changes: object = {}) {
  const dir = mkdtempSync(join(tmpdir(), "store-preflight-"));
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const evidence = join(dir, "record.json");
  const build = join(dir, "candidate.aab");
  const source = join(dir, "source.tar.gz");
  writeFileSync(evidence, JSON.stringify({ ...record, ...changes }));
  writeFileSync(build, buildBytes);
  writeFileSync(source, sourceBytes);
  const args = [sample, "--evidence", evidence, build, source];
  return { evidence, build, source, args };
}

it("distinguishes a manifest check from checking the recorded build and source bytes", () => {
  const basic = run(sample);
  expect(basic.status).toBe(0);
  expect(basic.stdout).toContain("Manifest checks passed");
  expect(basic.stdout).not.toContain("Local files match");

  const result = run(...candidate().args);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Local files match");
  expect(result.stdout).toContain("Live source");
});

it.each([
  [{ buildId: "another-platform-23" }, "buildId"],
  [{ buildRevision: "b".repeat(40) }, "buildRevision"],
  [{ sourceRevision: "b".repeat(40) }, "sourceRevision"],
  [{ sourceUrl: "https://elsewhere.example.org/archive" }, "sourceUrl"],
  [{ buildSha256: undefined }, "buildSha256"],
  [{ sourceSha256: "invalid" }, "sourceSha256"],
  [{ sourceSha256: record.buildSha256 }, "distinct"],
] as const)("rejects evidence from another candidate or missing digests %j", (changes, reason) => {
  expect(checkStoreFiles(candidate(changes).args)).toContainEqual(expect.stringContaining(reason));
});

it.each(["build", "source"] as const)("detects a changed final byte in the %s", (kind) => {
  const files = candidate();
  const changed = Buffer.from(kind === "build" ? buildBytes : sourceBytes);
  changed[changed.length - 1] = 0;
  writeFileSync(files[kind], changed);
  expect(checkStoreFiles(files.args)).toContainEqual(expect.stringContaining(kind + "Sha256"));
});

it("rejects an empty build even when its digest was recorded", () => {
  const files = candidate({ buildSha256: hash("sha256", "") });
  writeFileSync(files.build, "");
  expect(checkStoreFiles(files.args)).toContainEqual(expect.stringContaining("buildSha256"));
});

it("fails if an evidence argument is omitted or misspelled", () => {
  const { args, evidence, build, source } = candidate();
  expect(checkStoreFiles([sample, "--evidence", evidence, build])).toContainEqual(expect.stringContaining("Usage"));
  expect(checkStoreFiles([sample, "--evidnce", evidence, build, source])).toContainEqual(
    expect.stringContaining("Usage"),
  );
  expect(checkStoreFiles([...args, "extra"])).toContainEqual(expect.stringContaining("Usage"));
});

it("exits with an error if the local source archive is missing", () => {
  const { args, source } = candidate();
  rmSync(source);
  const result = run(...args);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("sourceSha256");
  expect(result.stdout).toBe("");
});

it("rejects an unreadable build record without echoing its contents", () => {
  const { args, evidence } = candidate();
  writeFileSync(evidence, "malformed record");
  const errors = checkStoreFiles(args);
  expect(errors).toContainEqual(expect.stringContaining("build record"));
  expect(errors.join(" ")).not.toContain("malformed record");
});

it("still checks the listing notice when both local files match", () => {
  const { args, evidence } = candidate();
  const file = evidence + ".manifest";
  writeFileSync(file, JSON.stringify({ ...record, listingNotice: "" }));
  expect(checkStoreFiles([file, ...args.slice(1)])).toContainEqual(expect.stringContaining("listing notice"));
});
