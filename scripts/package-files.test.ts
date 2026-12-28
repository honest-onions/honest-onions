import { execFileSync } from "node:child_process";
import { globSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";

// Each manifest names individual files. Independently check that the list includes
// all library modules, the reviewed data files and the notices. The CLI works with
// local fixtures and stays in the repo.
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

function manifestOf(dir: string) {
  return JSON.parse(readFileSync(`${dir}/package.json`, "utf8")) as {
    name: string;
    version: string;
    files?: string[];
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
}

const versions = new Map(
  Object.keys(assets).map((name) => {
    const pkg = manifestOf(`packages/${name}`);
    return [pkg.name, pkg.version];
  }),
);

test.each(Object.entries(assets))("%s packs only its library and notices", (name, data) => {
  const cwd = `packages/${name}`;
  const manifest = manifestOf(cwd);
  // Never run package hooks while inspecting the file list.
  for (const hook of ["prepack", "prepare", "postpack"]) expect(manifest.scripts?.[hook]).toBeUndefined();
  const sources = globSync("src/**/*.ts", { cwd, exclude: ["src/cli.ts"] }).map((file) => file.replaceAll("\\", "/"));
  const expected = ["THIRD_PARTY.md", ...sources, ...data].sort();
  expect(manifest.files?.toSorted()).toEqual(expected);

  const scratch = mkdtempSync("node_modules/.pack-");
  try {
    const archive = resolve(scratch, `${name}.tgz`);
    execFileSync("pnpm", ["pack", "--out", archive, "--silent"], {
      cwd,
      env: {
        ...process.env,
        COREPACK_ENABLE_NETWORK: "0",
        PNPM_CONFIG_IGNORE_SCRIPTS: "true",
        PNPM_CONFIG_OFFLINE: "true",
      },
      timeout: 15_000,
    });
    // Read the archive itself. Stream each file to stdout without extracting paths to disk.
    const files = execFileSync("tar", ["-tzf", archive], { encoding: "utf8", timeout: 5000 });
    expect(files.trimEnd().split(/\r?\n/).sort()).toEqual(
      ["LICENSE", "package.json", ...expected].map((file) => `package/${file}`).sort(),
    );
    const contents = (file: string) => execFileSync("tar", ["-xOzf", archive, `package/${file}`], { timeout: 5000 });
    for (const file of ["LICENSE", ...expected]) {
      expect(contents(file).equals(readFileSync(`${cwd}/${file}`)), file).toBe(true);
    }

    // pnpm replaces workspace:* with the dependency's own version when packing.
    for (const deps of [manifest.dependencies, manifest.devDependencies]) {
      if (!deps) continue;
      for (const [dep, range] of Object.entries(deps)) {
        if (range === "workspace:*") {
          expect(versions.has(dep), dep).toBe(true);
          deps[dep] = versions.get(dep)!;
        }
      }
    }
    expect(JSON.parse(contents("package.json").toString("utf8"))).toStrictEqual(manifest);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
