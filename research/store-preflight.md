# Local store preflight

Run `node scripts/store-preflight.ts research/store-preflight.json` from the repository root. The example uses an invented build and an example.org address. The command reads local files only. A missing or inconsistent record exits with an error.

Keep one manifest per candidate. Record the platform and build number in `buildId`, the full commit from the build record in `buildRevision` and the archive's commit in `sourceRevision`. Use an HTTPS source URL with the revision as a path segment. Copy the complete `listingNotice` into the proposed listing, including the same URL. The sample uses this exact wording to make it checkable. `permissionSha256` pins the bytes of the [adopted permission](../LICENSE.app-store). `retention` records who will keep this source available and for how long.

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
