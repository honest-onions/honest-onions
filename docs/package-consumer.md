# Reusable package checks

Run both checks from the repository root with Node 24, the pinned pnpm, installed
workspace dependencies and tar.

## Inspect the archives

Run `pnpm exec vitest run scripts/package-files.test.ts`. For each of the five
reusable packages the test checks the paths, contents and manifest of the
original pnpm archive. It verifies the explicit file list against the source
modules, reviewed data and notices, and checks that pnpm resolves workspace
dependencies to the matching package versions.

The test repeats those checks on a local consumer archive. It permits one
additional JavaScript file per TypeScript module and compares the bytes with
a fresh compile from the workspace. Only the file list and code export targets
change in the packed manifest.

## Install in a clean consumer

Run `sh scripts/check-package-consumer.sh` with a populated offline cache and a
temporary directory outside the checkout. The script creates a fresh project,
installs the five consumer archives with production dependencies and lifecycle
scripts disabled, then checks all code and data exports. Local overrides supply
the unpublished recipe-schema and reference-data archives to their dependents.
The Node process can read only the consumer directory.

Node 24 rejects TypeScript under `node_modules` with
`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`. For these checks only,
`scripts/pack-consumer.ts` stages the files listed in each packed manifest plus
its license. The workspace TypeScript compiler emits ES modules alongside the
sources and rewrites relative TypeScript imports to JavaScript. It follows no
dependencies during emit. Run `pnpm typecheck` separately for type checking.

The staged code exports use the original TypeScript source for `types` and
JavaScript for `default`. There are no standalone declaration files yet.
TypeScript consumers check those sources with their own settings. A strict
TypeScript 7 consumer using NodeNext, ES2024 and `skipLibCheck` also needs
`allowImportingTsExtensions` when checking with `noEmit`.

Workspace exports and ordinary `pnpm pack` output remain unchanged. These checks exercise local archives only. Issue #79 stays
open pending release approval and evidence for the actual release archives.
