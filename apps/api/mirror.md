# Reviewing a private recipe mirror

A [local export](src/mirror-selection.ts) uses only the library refs that a member chooses in one household.
Select one head per Implementation. Include each exact Version that the selected Locks require.
Each file contains the selected Version, its hash and the hashes of its parents in order.

The [temporary directory helper](src/mirror-directory.ts) keeps its selection in memory.
The [household API](src/routes/mirror.ts) retains the exact ref names, Version IDs and counters under an export ID in the household database.
The API stores no copies of the files or returned edits. It never reads or writes local files or contacts a remote.

## Start from the current household

Sign in and call `GET /api/v1/sync/scope` to read the account and household together.
Use that response as `scope` in every mirror request for this library, including every page of results.
Keep the scope fixed. If the account or household changes, reload the library and have the new caller select the heads again.
Any current household member can review a household export with their own verified scope.

POST strict UTF-8 JSON with `Content-Type: application/json` to the paths below.
The 1 MiB body limit applies to the entire request. Responses use `Cache-Control: private, no-store`.
The OpenAPI document at `GET /api/v1/openapi.json` describes all four operations under `mirror`.

## Export selected heads

Choose 1–100 entries from `GET /api/v1/library`. Exclude drafts.
Send each entry’s `ref` as `name`, with its exact `target` and `seq`, to `/api/v1/mirror/exports`.
The server never adds dependencies automatically.

```json
{
  "scope": { "account": "<user ID>", "household": "<household UUID>" },
  "refs": [{ "name": "stock", "target": "sha-256:…", "seq": 2 }]
}
```

A successful export returns `201` with `{ id, files }`.
Each file has a relative `path` and the complete pretty-printed JSON text in `contents`.
Keep the files and export ID private. Paths identify documents within this export.

## Find a saved selection

After a restart, send `{ scope }` to `/api/v1/mirror/records`.
The response contains up to 25 `{ id, refs }` records in ID order.
If `next` is non-null, send it as `after` with the same scope on the next request.
Match all original heads and counters. A hash alone cannot distinguish two exports made before and after a ref returned to the same target.

## Preview edits

Edit only `implementation` and `lock`. Preserve each path, `versionId`, ordered parents and other Version fields.
Send `{ scope, id, files }` to `/api/v1/mirror/preview` with any nonempty subset of the exported files.
Use valid database text without NUL characters. Every field must survive schema parsing, including map keys.
Omitting a file never proposes its deletion. Review never saves a Version or moves a ref.

Read `reviews` in submitted order. Each entry identifies the ref and the base, current and proposed Versions.
The [preview](src/mirror-preview.ts) reports `unchanged`, `proposed` or `stale`, a semantic diff and any [three-way merge](../../docs/domain-model.md#three-way-merge) conflicts.
In conflicts, `ours` is the current household value and `theirs` is the returned edit.
An edit is stale whenever the counter has advanced, even if the ref returned to its original target and the conflict list is empty.

Before validating edits, the HTTP preview counts up to 4,096 JSON values across the submitted Version bodies and their exported and current Versions.
Each scalar and each empty array or object counts once, including values inside maps such as outputs, choice options and settings.
It counts a saved Version only once if the ref still points to it.
Each list of produced ports, inputs, control edges or storage entries can have up to 64 entries.
Node IDs and output port names can use up to 256 characters.

The server checks the entire saved selection, including heads omitted from a partial return.
It follows parents and Locks from the exported and current heads so the review can resolve dependencies.
The history can contain up to 4,096 distinct Versions.

Comparing competing text edits takes memory proportional to the product of the line counts.
The HTTP preview allows up to 2,000 lines across all string fields that both sides changed differently in stale files.
It counts the base, current and returned values, including empty lines, across the whole request.
Exceeding any comparison limit returns `413`. Review smaller subsets separately if possible.
A fresh proposal or a field changed by only one side uses none of that allowance.

## Forget an export

When the household has finished reviewing, send `{ scope, id }` to `/api/v1/mirror/forget`.
A `204` removes only that export record. Anyone still holding a file retains their copy.

## Errors

A missing session returns `401`. A different account, lost access or a missing export returns `404`.
A missing or moved selection at export, or an unrelated current head at preview, returns `409`.
Malformed JSON returns `400`. Invalid selections, mismatched paths and invalid edits return `422`.
The server refuses the whole request and never guesses a replacement head.
