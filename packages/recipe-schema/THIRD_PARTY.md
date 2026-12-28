# Third-party material

| What | Where | Source | License |
|---|---|---|---|
| Unit IRIs (identifiers only, matched by `qudt:ucumCode`, checked 2026-12-21) | `context/recipe-graph-1.jsonld` | [QUDT units vocabulary](https://github.com/qudt/qudt-public-repo), QUDT.org | CC BY 4.0 |

## Separate dependency

`src/canonical.ts` imports [canonicalize](https://github.com/erdtman/canonicalize) by Samuel Erdtman
and Anders Rundgren. The workspace lockfile selects version 5.1.0 (Apache-2.0).
The dependency ships its own `LICENSE` and is installed separately.
