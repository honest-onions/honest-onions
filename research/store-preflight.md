# Local store preflight

Run `node scripts/store-preflight.ts research/store-preflight.json` from the repository root. The example uses an invented build and an example.org address. The command reads local files only. A missing or inconsistent record exits with an error.

Keep one manifest per candidate. Record the platform and build number in `buildId`, the full commit from the build record in `buildRevision` and the archive's commit in `sourceRevision`. Use an HTTPS source URL with the revision as a path segment. Copy the complete `listingNotice` into the proposed listing, including the same URL. The sample uses this exact wording to make it checkable. `permissionSha256` pins the bytes of the [adopted permission](../LICENSE.app-store). `retention` records who will keep this source available and for how long.

## Check a candidate against its build record

The manifest command alone skips the files. Before submission, use the record saved when the build and source archive were produced. Keep the candidate files and record outside the checkout. Pass their local paths in this order.

```sh
node scripts/store-preflight.ts "$manifest" --evidence "$record" "$build" "$source_archive"
```

The record is a separate JSON object. Its build ID, revisions and source URL must match the manifest exactly. Record distinct SHA-256 digests as 64 lowercase hexadecimal characters. Use digests from the original build and archive records. Computing both from the files under review would hide a later substitution.

This synthetic example matches the sample manifest. The digests cover the literal strings `synthetic Android 23 build` and `synthetic Android 23 archive` without trailing newlines.

```json
{
  "buildId": "synthetic-android-23",
  "buildRevision": "0123456789abcdef0123456789abcdef01234567",
  "sourceRevision": "0123456789abcdef0123456789abcdef01234567",
  "sourceUrl": "https://source.example.org/archive/0123456789abcdef0123456789abcdef01234567/source.tar.gz",
  "buildSha256": "d578f594b5430d0c3636cfa27a7f486dd386e8314ebaf0d8175ece1ab6942cab",
  "sourceSha256": "6270c2a8e6b3e1bf5abac6cd2bf00a1e6929e96ece9902a73abf2917769dfe08"
}
```

The command checks the manifest and hashes both nonempty files without extracting or executing them. It cannot authenticate the record, prove the build came from that source or check what the URL serves. During the separate live check, compare the public download with the recorded source digest too.

## Sample listing

View household recipes and scale ingredient amounts.

Honest Onions is free software under the GNU Affero General Public License version 3. Get the complete Corresponding Source at https://source.example.org/archive/0123456789abcdef0123456789abcdef01234567/source.tar.gz

## Evidence a local check cannot supply

For each proposed platform, complete these checks separately before seeking release approval.

- [ ] **iOS** — Match the App Store build number and version to the archived iOS build, revision and corresponding source. Inspect the rendered listing for the whole notice and working link.
- [ ] **Android** — Match the Play version code and version name to the archived Android build, revision and corresponding source. Inspect the rendered listing for the whole notice and working link.
- [ ] Test every advertised feature in that build. Remove any unsupported claim.
- [ ] Verify that anyone can download the complete source at no charge without an account from a server outside store control. Check the actual archive, build instructions, license and scope of the permission for included components. Confirm no additional source restrictions.
- [ ] Have the named owner confirm retention and monitor availability while the build is offered. Record the last offer date on withdrawal. Keep the archive available for at least three years after that date.

A passing local check cannot establish these facts or authorize a release.
