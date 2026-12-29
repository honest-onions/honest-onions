// Local consistency check only. Never contact an archive, a store, or a signing service.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";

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

function readRecord(file: string): Record<string, unknown> | undefined {
  try {
    if (!statSync(file).isFile()) return;
    const input: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isRecord(input) ? input : undefined;
  } catch {
    // Report the failing input by role without echoing its contents.
    return;
  }
}

// Bound memory even for large builds. Never unpack either file.
function fileDigest(file: string): string | undefined {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !stat.size) return;
    const hash = createHash("sha256");
    const block = Buffer.alloc(64 * 1024);
    let total = 0;
    for (let n = readSync(fd, block); n; n = readSync(fd, block)) {
      hash.update(block.subarray(0, n));
      total += n;
    }
    return total === stat.size ? hash.digest("hex") : undefined;
  } finally {
    closeSync(fd);
  }
}

/** Only command-line arguments supply paths. A manifest or build record cannot select files to read. */
export function checkStoreFiles(args: readonly string[]): string[] {
  const [file, option, record, build, source] = args;
  if (!file || (args.length !== 1 && (args.length !== 5 || option !== "--evidence" || !record || !build || !source))) {
    return [
      "Usage: node scripts/store-preflight.ts <manifest.json> [--evidence <record.json> <build> <source-archive>]",
    ];
  }

  const manifest = readRecord(file);
  if (!manifest) return ["Expected a readable JSON manifest."];
  const errors = checkStoreManifest(manifest, readFileSync(new URL("../LICENSE.app-store", import.meta.url), "utf8"));
  if (errors.length || !record || !build || !source) return errors;

  const evidence = readRecord(record);
  if (!evidence) return ["Expected a readable JSON build record."];
  for (const key of ["buildId", "buildRevision", "sourceRevision", "sourceUrl"]) {
    if (evidence[key] !== manifest[key]) errors.push(`Build record ${key} must match the manifest.`);
  }
  if (evidence.buildSha256 === evidence.sourceSha256)
    errors.push("Record distinct buildSha256 and sourceSha256 digests.");

  for (const [key, path] of [
    ["buildSha256", build],
    ["sourceSha256", source],
  ] as const) {
    const digest = evidence[key];
    if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) {
      errors.push(`Expected a lowercase SHA-256 digest for ${key}.`);
      continue;
    }
    try {
      if (fileDigest(path) !== digest) errors.push(`Expected a nonempty file matching ${key}.`);
    } catch {
      errors.push(`Could not read the file for ${key}.`);
    }
  }
  return errors;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const errors = checkStoreFiles(args);
  if (errors.length) {
    for (const error of errors) console.error(error);
    process.exitCode = 1;
  } else {
    console.log(
      "Manifest checks passed. " +
        (args.length > 1 ? "Local files match the build record. " : "") +
        "Live source, retention and store evidence still required. See research/store-preflight.md.",
    );
  }
}
