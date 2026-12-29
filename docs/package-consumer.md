# Reusable package checks

Run `pnpm exec vitest run scripts/package-files.test.ts` from the repository root.
The test uses pnpm and tar to compare archive paths, file contents and the packed
manifest with the reviewed files in each package. It checks that pnpm rewrites
workspace dependencies to the versions of the corresponding reusable packages.

For a separate consumer check, run `sh scripts/check-package-consumer.sh` with
Node 24, the pinned pnpm and a populated offline cache. Use a temporary directory
outside the checkout for release evidence. The script creates a fresh project,
packs all five packages and installs only production dependencies with lifecycle
scripts disabled. Local overrides supply the unpublished recipe-schema and reference-data archives
to its dependents. The Node process can read only the consumer directory.

## Current blocker for #79

In a fresh directory outside the workspace with Node 24.22.3 and pnpm 12.11.2, installation
succeeded and the five exported data paths loaded. Node rejected all eight code
exports with `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`. The schema, converters,
techniques and five engine entry points resolve to TypeScript under `node_modules`.

The consumer command exits unsuccessfully while those imports fail. Passing the
archive checks alone leaves #79 open. An independent release still needs working
consumer imports and separate approval.
