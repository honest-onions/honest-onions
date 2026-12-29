# Shared reference IDs

Before adding a shared Product, Technique or EquipmentType, run `pnpm reference-id p stock-chicken` with the appropriate kind (`p`, `t` or `e`) and slug. Use the printed ID in the definition and every typed reference. Commit the appended line with the record. The allocation becomes permanent on main. If another branch claimed a name or candidate first, resolve the collision before merging.

Keep all prior lines of [the ledger](reference-ids.jsonl) intact. For a rename or redirectable alias, append a line with the existing ID and the new name in the `alias` field. Only an initial allocation uses the `slug` field. Update the record and retain its former slug in `aliases` for offline lookup. To retire a record, remove it from the active data and append a line with its ID and `"retired":true` in place of the slug. Never reissue names or IDs. Never record private household data here.

The initial allocation includes historical Products and station hazards. Standalone conformance examples use synthetic IDs. See the [reference ID contract](../docs/spec/reference-ids.md) for checksums and canonical URLs.
