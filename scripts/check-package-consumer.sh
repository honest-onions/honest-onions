#!/bin/sh
# Run from the repo root with a populated pnpm cache. See docs/package-consumer.md.
set -eu
export COREPACK_ENABLE_NETWORK=0 PNPM_CONFIG_IGNORE_SCRIPTS=true PNPM_CONFIG_OFFLINE=true
unset NODE_OPTIONS NODE_PATH
consumer=$(mktemp -d)
trap 'rm -rf "$consumer"' EXIT
node scripts/pack-consumer.ts "$consumer"
node --input-type=module - "$consumer" <<'JS'
import { deepStrictEqual } from 'node:assert'
import { readdirSync, writeFileSync } from 'node:fs'
import root from './package.json' with { type: 'json' }
const dir = process.argv[2]
const files = readdirSync(dir).sort()
deepStrictEqual(files, ['converters.tgz', 'engines.tgz', 'recipe-schema.tgz', 'reference-data.tgz', 'techniques.tgz'])
const dependencies = Object.fromEntries(files.map(file =>
  ['@honestonions/' + file.slice(0, -4), 'file:' + file]))
writeFileSync(dir + '/package.json', JSON.stringify({ private: true, packageManager: root.packageManager, dependencies }))
JS
(
  cd "$consumer"
  printf 'overrides:\n  "@honestonions/recipe-schema": file:recipe-schema.tgz\n  "@honestonions/reference-data": file:reference-data.tgz\n' > pnpm-workspace.yaml
  pnpm install --offline --ignore-scripts --prod --no-frozen-lockfile
  node --permission --allow-fs-read="$PWD" --no-global-search-paths --input-type=module <<'JS'
import { readFileSync } from 'node:fs'
import project from './package.json' with { type: 'json' }
for (const name of Object.keys(project.dependencies)) {
  const pkg = JSON.parse(readFileSync('node_modules/' + name + '/package.json'))
  for (const path of Object.keys(pkg.exports)) {
    const spec = name + path.slice(1).replace('*', 'typical-us-apartment')
    try {
      if (spec.endsWith('.jsonld')) JSON.parse(readFileSync(new URL(import.meta.resolve(spec))))
      else await import(spec, spec.endsWith('.json') ? { with: { type: 'json' } } : {})
      console.log(spec, 'OK')
    } catch (error) {
      console.error(spec, error.code || error.message)
      process.exitCode = 1
    }
  }
}
JS
)
