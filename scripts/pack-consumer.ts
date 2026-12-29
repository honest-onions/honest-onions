// Build local consumer archives without changing workspace package manifests or running hooks.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export function pack(cwd: string, output: string) {
  execFileSync("pnpm", ["pack", "--out", resolve(output), "--silent"], {
    cwd,
    env: {
      ...process.env,
      COREPACK_ENABLE_NETWORK: "0",
      PNPM_CONFIG_IGNORE_SCRIPTS: "true",
      PNPM_CONFIG_OFFLINE: "true",
    },
    timeout: 15_000,
  });
}

// Typecheck separately in the workspace. Only transpile listed modules, never follow
// imports into another package or bundle dependencies with a different license.
export function emitJavaScript(root: string, sources: string[], output: string) {
  if (!sources.length) return;
  execFileSync(
    process.execPath,
    [
      "node_modules/typescript/bin/tsc",
      "--ignoreConfig",
      "--target",
      "ES2024",
      "--module",
      "NodeNext",
      "--verbatimModuleSyntax",
      "--rewriteRelativeImportExtensions",
      "--noCheck",
      "--noResolve",
      "--rootDir",
      root,
      "--outDir",
      output,
      ...sources.map((file) => join(root, file)),
    ],
    { timeout: 15_000 },
  );
}

export function packConsumer(archive: string, output: string) {
  // Use pnpm's packed manifest, including resolved workspace dependency versions.
  const contents = (file: string) => execFileSync("tar", ["-xOzf", archive, `package/${file}`], { timeout: 5000 });
  const manifest = JSON.parse(contents("package.json").toString("utf8")) as {
    files: string[];
    exports: Record<string, string>;
  };
  const stage = mkdtempSync("node_modules/.consumer-");
  try {
    for (const file of ["LICENSE", ...manifest.files]) {
      // Never let an archive choose extraction paths or supply symlinks.
      if (!/^(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*$/.test(file)) throw new Error(`Invalid package path ${file}`);
      const path = join(stage, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents(file), { flag: "wx" });
    }

    const sources = manifest.files.filter((file) => file.endsWith(".ts"));
    const js = (file: string) => file.replace(/\.ts$/, ".js");
    const exports = Object.fromEntries(
      Object.entries(manifest.exports).map(([name, path]) => [
        name,
        path.endsWith(".ts") ? { types: path, default: js(path) } : path,
      ]),
    );
    const files = [...manifest.files, ...sources.map(js)];
    writeFileSync(join(stage, "package.json"), JSON.stringify({ ...manifest, files, exports }));
    emitJavaScript(stage, sources, stage);
    pack(stage, output);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const output = process.argv[2];
  if (!output) throw new Error("Expected a consumer directory");
  const scratch = mkdtempSync("node_modules/.source-");
  try {
    for (const name of ["converters", "engines", "recipe-schema", "reference-data", "techniques"]) {
      const archive = join(scratch, name + ".tgz");
      pack("packages/" + name, archive);
      packConsumer(archive, join(output, name + ".tgz"));
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
