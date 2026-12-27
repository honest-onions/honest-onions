import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { checkStoreManifest } from "./store-preflight.ts";

const manifest: unknown = JSON.parse(readFileSync("research/store-preflight.json", "utf8"));
if (typeof manifest !== "object" || !manifest) throw new Error("Expected a sample manifest.");
const permission = readFileSync("LICENSE.app-store", "utf8");
it("links the sample build to its source, adopted notice and retention record", () => {
  expect(checkStoreManifest(manifest, permission)).toEqual([]);
  expect(checkStoreManifest(manifest, permission + "changed")).toContainEqual(
    expect.stringContaining("LICENSE.app-store"),
  );
});
it.each([
  [{ buildId: "" }, "identifier"],
  [{ sourceRevision: "a".repeat(40) }, "revision"],
  [{ sourceUrl: undefined }, "HTTPS"],
  [{ sourceUrl: "https://source.example.org/" + "b".repeat(40) }, "HTTPS"],
  [{ listingNotice: "" }, "listing notice"],
  [{ listingNotice: "Get the source at https://source.example.org" }, "listing notice"],
  [{ permissionSha256: undefined }, "LICENSE.app-store"],
  [{ retention: { owner: "team", whileOffered: true, yearsAfterLastOffer: 2 } }, "retention"],
  [{ retention: { owner: "team", whileOffered: false, yearsAfterLastOffer: 3 } }, "retention"],
  [{ retention: null }, "retention"],
] as const)("rejects incomplete evidence %j", (changes, reason) => {
  expect(checkStoreManifest({ ...manifest, ...changes }, permission)).toContainEqual(expect.stringContaining(reason));
});
