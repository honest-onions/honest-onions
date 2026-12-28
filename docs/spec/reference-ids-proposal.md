# Shared reference IDs

**Proposed for [#59](https://github.com/honest-onions/honest-onions/issues/59).** This draft has no effect on recipe-graph 1.0. The examples are unissued.

[ADR-013 §3](../technical-design.md#adr-013-public-surfaces-and-extension-points-early-settled-2026-10-11) settles opaque, never-reused IDs, resolvable IRIs and redirects for mutable slugs and aliases. [#60](../decision-log.md#product-registry) settles private household Products and explicit promotion. The choices below remain open.

## How would a shared ID be spelled?

Use 13 ASCII characters. A lowercase kind letter and hyphen precede ten random symbols and one check symbol. Lowercase fits the [existing grammar](recipe-graph-1.md#4-identifiers).

| Kind | Slug | Example ID | IRI path |
|---|---|---|---|
| Product | `stock-chicken` | `p-7q3k5rh2nu9` | `/p/p-7q3k5rh2nu9` |
| Technique | `transfer` | `t-42nz8uvsa7p` | `/t/t-42nz8uvsa7p` |
| EquipmentType | `bowl` | `e-6u5qxngz92b` | `/e/e-6u5qxngz92b` |

Number `23456789abcdefghjkmnpqrstuvwxyz` from 0 through 30. Start with the kind letter's index. For each random symbol from left to right, set `n = (2 × n + index(symbol)) mod 31`. Append the symbol at index `n`. For `p` start at 20. After `7q3k5rh2nu` the result is 7, giving `9`. Reject `p-7q3k5rh2nu8` as a mistyped shared ID. Check the kind, length and alphabet before the checksum.

## How would issuance prevent reuse?

An offline tool outside the schema and engines samples uniformly and retries collisions. In an append-only registry file, bind each shared ID to its first slug, e.g. `{"id":"p-7q3k5rh2nu9","slug":"stock-chicken"}`. Append another binding for each rename. Record each redirectable alias in the ledger when first assigned. Keep it reserved for that ID even after the alias is removed. Reserve all past names, legacy IDs and retired IDs. A candidate becomes issued only when its allocation lands on main. Validate against the latest main at integration, rejecting duplicate allocations, deleted or changed rows, reactivation of retired IDs and unallocated shared records. If two branches collide, regenerate the unissued candidate and its references. Deprecate separately and retain the original binding. Reject redirect cycles and cross-kind redirects.

Keep private Products usable locally without a public allocation. On explicit promotion, propose mapping the private ID to a shared ID inside the household. Keep private identifiers, aliases and recipe links out of the public ledger. Promotion leaves existing Versions and recipe visibility intact.

## What would a rename change?

A shared record carries `id`, `slug` and optional `aliases`. Index exact slugs and aliases that match the [identifier grammar](recipe-graph-1.md#4-identifiers) per kind and registry. Reject competing claims and reserve the shared ID syntax against new slugs and aliases. Resolve ambiguous household and shared matches only with an explicit scope. Keep free-text Product aliases and Technique synonyms searchable.

For example, rename `stock-chicken` to `chicken-stock` and retain `aliases: ["chicken broth", "stock-chicken"]`. Both slugs resolve to `p-7q3k5rh2nu9` in the library and redirect to `https://honestonions.org/p/p-7q3k5rh2nu9`. A Product edit changes its content ID. Recipes already using the opaque ID stay unchanged.

## How would migration preserve history?

Under D9 and the [version policy](recipe-graph-1.md#20-version-policy), introduce optional `slug` on Product and EquipmentType in a new minor version. Extend the separate Technique lexicon with `slug` and `aliases`. Require checked IDs and slugs only for new shared entries. Preserve existing Readers' rules for legacy documents, including IDs resembling the new syntax. Any requirement to reinterpret or reject existing documents needs a separate major-version decision.

1. Record each old ID's binding to its shared ID. Keep old documents and lexicon snapshots. Resolve legacy references against their original data, never by guessing from today's slug. Never substitute IDs during parsing or hashing.
2. Migrate fixture copies by typed reference, including `is_a`, state parameter targets, storage steps, equipment choices and kitchen snapshots. Preserve local node and slot names. Write new Versions for changed recipes, children first, updating affected pins and locks and retaining history parents.
3. Verify old canonical bytes, content IDs and locks unchanged. Compare old and migrated expansions and schedules under the mapping. Test collisions, retirement, renamed aliases, private scope and wrong-kind references before switching writers.
