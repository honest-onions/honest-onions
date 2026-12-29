import { execFileSync } from "node:child_process";
import { globSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { expect, test } from "vitest";
// Use the same TypeScript parser as boundaries.test.ts.
import ts from "../tooling/eslint/node_modules/typescript/lib/typescript.js";
import { emitModules, pack, packConsumer } from "./pack-consumer.ts";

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
    files: string[];
    exports: Record<string, string>;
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

// Checking only declared exports misses a shipped file whose export was omitted.
const dataFiles = Object.entries(assets).flatMap(([name, files]) =>
  files.filter((file) => /\.json(ld)?$/.test(file)).map((file) => [name, file] as const),
);

test.each(dataFiles)("%s exposes %s at its packaged path", (name, file) => {
  const cwd = `packages/${name}`;
  const fromPackage = createRequire(resolve(cwd, "package.json"));
  expect(fromPackage.resolve(`${manifestOf(cwd).name}/${file}`)).toBe(resolve(cwd, file));
});

test.each(Object.entries(assets))("%s packs only its library and notices", (name, data) => {
  const cwd = `packages/${name}`;
  const manifest = manifestOf(cwd);
  // Never run package hooks while inspecting the file list.
  for (const hook of ["prepack", "prepare", "postpack"]) expect(manifest.scripts?.[hook]).toBeUndefined();
  const sources = globSync("src/**/*.ts", { cwd, exclude: ["src/cli.ts"] }).map((file) => file.replaceAll("\\", "/"));
  const expected = ["THIRD_PARTY.md", ...sources, ...data].sort();
  expect(manifest.files.toSorted()).toEqual(expected);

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

  const scratch = mkdtempSync("node_modules/.pack-");
  try {
    const archive = resolve(scratch, `${name}.tgz`);
    pack(cwd, archive);
    const paths = new Map(["LICENSE", ...expected].map((file) => [file, `${cwd}/${file}`]));
    checkArchive(archive, paths, manifest);

    // Compare both emitted files per module against a fresh workspace compile.
    const consumer = resolve(scratch, "consumer.tgz");
    packConsumer(cwd, archive, consumer);
    emitModules(cwd, sources, scratch);
    const modules = manifest.files.filter((source) => source.endsWith(".ts")).map((source) => source.slice(0, -3));
    const js = modules.map((name) => name + ".js");
    const declarations = modules.map((name) => "types/" + name + ".d.ts");
    for (const file of declarations) paths.set(file, resolve(scratch, file));
    for (const file of js) {
      const path = resolve(scratch, file);
      paths.set(file, path);
      // The compiler must rewrite relative imports and re-exports for Node.
      const { importedFiles } = ts.preProcessFile(readFileSync(path, "utf8"));
      for (const { fileName } of importedFiles) {
        if (fileName.startsWith(".")) expect(fileName, file).toMatch(/\.(js|json)$/);
      }
    }
    const exports = Object.fromEntries(
      Object.entries(manifest.exports).map(([key, target]) => {
        if (!target.endsWith(".ts")) return [key, target];
        expect(sources).toContain(target.slice(2));
        return [key, { types: "./types/" + target.slice(2, -3) + ".d.ts", default: target.slice(0, -3) + ".js" }];
      }),
    );
    checkArchive(consumer, paths, {
      ...manifest,
      files: [...manifest.files, ...js, ...declarations],
      exports,
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

// Read each archive itself. Stream files to stdout without extracting paths to disk.
function checkArchive(archive: string, paths: Map<string, string>, manifest: unknown) {
  const files = execFileSync("tar", ["-tzf", archive], { encoding: "utf8", timeout: 5000 });
  expect(files.trimEnd().split(/\r?\n/).sort()).toEqual(
    ["package.json", ...paths.keys()].map((file) => `package/${file}`).sort(),
  );
  const contents = (file: string) => execFileSync("tar", ["-xOzf", archive, `package/${file}`], { timeout: 5000 });
  for (const [file, path] of paths) expect(contents(file).equals(readFileSync(path)), file).toBe(true);
  expect(JSON.parse(contents("package.json").toString("utf8"))).toStrictEqual(manifest);
}
