import { execFileSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";

// Each manifest names individual files. Independently check that the list includes
// all library modules, the reviewed data files and the notices, then ask pnpm what
// it would actually pack. The CLI works with local fixtures and stays in the repo.
const assets = {
  converters: ["README.md"],
  engines: [],
  "recipe-schema": ["context/recipe-graph-1.jsonld", "schema/recipe-graph-1.schema.json"],
  "reference-data": [
    "equipment-types.json",
    "kitchens/typical-us-apartment.json",
    "stations.json",
    "storage-conditions.json",
  ],
  techniques: ["techniques.json"],
};

test.each(Object.entries(assets))("%s packs only its library and notices", (name, data) => {
  const cwd = `packages/${name}`;
  const manifest = JSON.parse(readFileSync(`${cwd}/package.json`, "utf8")) as {
    files?: string[];
    scripts?: Record<string, string>;
  };
  // Never run package hooks while inspecting the file list.
  for (const hook of ["prepack", "prepare", "postpack"]) expect(manifest.scripts?.[hook]).toBeUndefined();
  const output = execFileSync("pnpm", ["pack", "--dry-run", "--json"], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, PNPM_CONFIG_IGNORE_SCRIPTS: "true", PNPM_CONFIG_OFFLINE: "true" },
    timeout: 15_000,
  });
  const packed = JSON.parse(output) as { files: { path: string }[] };
  const sources = globSync("src/**/*.ts", { cwd, exclude: ["src/cli.ts"] }).map((file) => file.replaceAll("\\", "/"));
  const expected = ["THIRD_PARTY.md", ...sources, ...data].sort();
  expect(packed.files.map((file) => file.path).sort()).toEqual(["LICENSE", "package.json", ...expected].sort());
  expect(manifest.files?.toSorted()).toEqual(expected);
});
