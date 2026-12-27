// Local consistency check only. Never contact an archive, a store, or a signing service.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sourceFor(value: unknown, revision: string): value is string {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.hash &&
    !url.search &&
    url.href === value &&
    url.pathname.split("/").includes(revision)
  );
}

/** Check a proposed build's source, listing notice and retention evidence against LICENSE.app-store. */
export function checkStoreManifest(input: unknown, permission: string): string[] {
  const m = isRecord(input) ? input : {};
  const errors: string[] = [];
  if (typeof m.buildId !== "string" || !m.buildId.trim()) errors.push("Missing build identifier.");
  if (typeof m.buildRevision !== "string" || !/^[a-f0-9]{40}$/.test(m.buildRevision))
    errors.push("Expected the full build revision.");
  if (
    typeof m.sourceRevision !== "string" ||
    m.sourceRevision !== m.buildRevision ||
    !/^[a-f0-9]{40}$/.test(m.sourceRevision)
  ) {
    errors.push("Source revision must match the full build revision.");
  } else if (!sourceFor(m.sourceUrl, m.sourceRevision)) {
    errors.push("Expected an HTTPS source URL with the exact revision in its path.");
  } else if (
    m.listingNotice !==
    "Honest Onions is free software under the GNU Affero General Public License version 3. Get the complete Corresponding Source at " +
      m.sourceUrl
  ) {
    errors.push("Missing or incorrect listing notice, license or source link.");
  }
  if (!permission.trim() || m.permissionSha256 !== createHash("sha256").update(permission).digest("hex"))
    errors.push("Permission digest must match LICENSE.app-store.");
  const retention = isRecord(m.retention) ? m.retention : {};
  if (
    typeof retention.owner !== "string" ||
    !retention.owner.trim() ||
    retention.whileOffered !== true ||
    typeof retention.yearsAfterLastOffer !== "number" ||
    !Number.isSafeInteger(retention.yearsAfterLastOffer) ||
    retention.yearsAfterLastOffer < 3
  ) {
    errors.push(
      "Record a retention owner and keep source while offered and for at least three years after the last offer.",
    );
  }
  return errors;
}

if (import.meta.main) {
  const file = process.argv[2];
  if (!file) throw new Error("Usage: node scripts/store-preflight.ts <manifest.json>");
  const errors = checkStoreManifest(
    JSON.parse(readFileSync(file, "utf8")),
    readFileSync(new URL("../LICENSE.app-store", import.meta.url), "utf8"),
  );
  if (errors.length) {
    for (const error of errors) console.error(error);
    process.exitCode = 1;
  } else {
    console.log(
      "Manifest checks passed. Live source, retention and store evidence still required. See research/store-preflight.md.",
    );
  }
}
