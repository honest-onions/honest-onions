import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { assets, checkedPackage, checkDataExport, dataFiles, stageArchive } from "./check-package-files.ts";

test.each(dataFiles)("%s exposes %s at its packaged path", checkDataExport);

test.each(Object.entries(assets))("%s packs only its library and notices", (name, data) => {
  checkedPackage(name, data);
});

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "archives-"));
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("the consumer rejects missing or extra archives instead of packing replacements", () => {
  const dir = scratch();
  const check = () => {
    const result = spawnSync("sh", ["scripts/check-package-consumer.sh", dir], { encoding: "utf8", timeout: 15_000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Expected exactly");
    expect(result.stdout).toBe("");
  };
  check();
  for (const name of [...Object.keys(assets), "other"]) writeFileSync(join(dir, name + ".tgz"), "");
  check();
});

test("the consumer receives the checked bytes and their SHA-256 even if the candidate is replaced", () => {
  const candidates = scratch();
  const consumer = scratch();
  const file = "example.tgz";
  const expected = Buffer.from("abc");
  writeFileSync(join(candidates, file), expected);
  const evidence = stageArchive(consumer, file, expected, candidates);
  writeFileSync(join(candidates, file), "changed");
  expect(readFileSync(join(consumer, file))).toEqual(expected);
  // SHA-256 test vector for "abc".
  expect(evidence).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  example.tgz");
});

test("the consumer never receives changed, truncated, extended or linked candidate files", () => {
  const candidates = scratch();
  const consumer = scratch();
  const expected = Buffer.from("abc");
  for (const bytes of ["xbc", "ab", "abcd"]) {
    writeFileSync(join(candidates, "example.tgz"), bytes);
    expect(() => stageArchive(consumer, "example.tgz", expected, candidates)).toThrow(/differs/);
  }
  writeFileSync(join(candidates, "example.tgz"), expected);
  symlinkSync("example.tgz", join(candidates, "link.tgz"));
  expect(() => stageArchive(consumer, "link.tgz", expected, candidates)).toThrow();
  expect(readdirSync(consumer)).toEqual([]);
});
