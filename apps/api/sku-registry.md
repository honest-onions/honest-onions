# Reviewing a scanned package (#106)

The operator chose a shared SKU registry with private household overrides.
The shopper confirms the barcode and package on every scan.
The [shared registry](src/sku-registry.ts) stays in memory. The [household store](src/sku-store.ts)
persists private corrections and reviewed Product links in PostgreSQL.
The [examples](test/sku-registry.test.ts) use synthetic data from the [#647 comparison](test/barcode-comparison.test.ts).
There is no route, catalog download or shared editing authority here.

## Identity and corrections

A SKU identifies one package of one Product within its scope. Keep it stable
when a barcode changes. Give a different size or Product its own SKU.
A snapshot requires unique SKU IDs and one positive exact quantity per package
(mass, volume, count or a Product-scoped named unit). A barcode is an opaque
string. `001` and `1` differ. Several aliases may identify the same package,
and one code may lead to several packages.

Call `buildSkuRegistry` with independently authored shared packages. For each
`lookup`, supply the authorized household ID, its current Product library and
its private view. Each shared Product needs an explicit, reviewed link to a
household Product, even when the IDs match. Slugs and names never establish
identity. The actual household Product must satisfy the requested Product
through the existing `isA` rule.

A correction is a separately entered household package with its own SKU,
Product, quantity and exact barcode aliases. It shadows only those codes,
survives catalog refreshes and can cover an unknown code. An incompatible or
stale correction blocks the match until the household fixes or removes it.
Removal restores ordinary lookup. Foreign rows, duplicate links and competing
private corrections invalidate the supplied view.

## Review and confirmation

1. Give each scan a fresh server-side `scanId`, the exact barcode and the
   requested household Product. Show the shopper the code, Product, package
   quantity and attribution when present. Both `review` and `ambiguous`
   require an explicit choice. Candidate order has no priority.
2. On confirmation, repeat lookup against current snapshots with the same
   scan and `{ confirmed: true, revision, scope, sku }`. The revision covers
   the household, scan, eligible packages and displayed attribution. A changed
   review returns `stale`. Unknown codes, absent links, missing Products and
   incompatible packages offer no selection. Correct them or enter amounts
   manually.
3. A confirmed package can suggest an amount for **its own household Product**.
   The shopper still enters or accepts the usable amount and explicitly saves
   that Product's balance through the existing pantry flow. Never credit an
   ancestor, deduct stock, match a grocery row or change a recipe automatically.
   An existing `buy.sku` remains opaque. Lookup leaves pins, locks and Version
   hashes untouched.

## Private storage

Pass the authenticated account and the household the action was prepared for
as `actor`. The [membership check](src/household-member.ts) holds both rows
through commit. All three operations return `undefined` without a current
membership. The `household_skus` table enforces tenant isolation, including
for the table owner. It keeps one snapshot per household so that an alias
can move between packages in a single checked edit.

- `loadHouseholdSkus(db, actor)` returns `{ revision, snapshot }`. The first
  read returns a null revision and empty `links` and `overrides` arrays.
  A missing Product leaves its correction visible for repair.
- `saveHouseholdSkus(db, actor, registry, { reviewed: true, expected, snapshot })`
  replaces the whole snapshot after review. Pass the loaded revision as
  `expected`. Include the household ID on every row. Omit `sku` on a new
  override and keep the returned private ID when changing aliases. To change
  Product or quantity, replace the package with a new one. Omit a row to
  remove it. Each successful save returns a fresh revision and the saved
  snapshot, even when clearing the last entry. Reload and review after a
  conflict. Missing household Products, shared Products absent from the
  supplied registry, and malformed or competing rows refuse the entire edit.
- `lookupHouseholdSku(db, actor, registry, scan)` returns `{ revision, result }`.
  To confirm, repeat with a fifth argument `{ expected, choice }`. Use the
  outer storage revision for `expected` and the displayed package revision
  from `result` in the explicit `choice` above. A change to either invalidates
  the review. Supply the current shared registry each time. A lookup and a
  confirmation both leave the private snapshot and pantry balances alone.

See the [storage tests](test/sku-store.test.ts) for concurrent edits, changed
membership, exact aliases and a catalog refresh.

## Boundaries for follow-up work

A future API must bind the active scan to the authenticated session and
check the current pantry revision on a separate, explicit balance save for
the confirmed Product. Shared ID allocation, retirement, review and write
permissions remain separate operational decisions.

Under [ADR-011](../../docs/technical-design.md#adr-011-nutrition-and-food-data-settled-2026-10-11),
linked evidence stays separate. The optional input carries only reviewed
barcode-to-shared-SKU links and a source with its attribution URL. Even a
corrected or unresolved scan retains attribution when that source has a hit.
Keep external records and joins out of household data and CC0 reference data.
A live Open Food Facts integration and its [ODbL review](../../docs/legal-posture.md#6-open-food-facts-next-to-cc0-data)
remain open.
