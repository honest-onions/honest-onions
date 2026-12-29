import { readFileSync } from "node:fs";
import { parseStrictJson } from "@honestonions/recipe-schema";
import { z } from "zod";
import { buildSkuRegistry, SharedSku } from "./sku-registry.ts";

const source = z.strictObject({
  packages: z.array(SharedSku),
  retired: z.array(SharedSku.shape.sku),
});

/** A repository snapshot contains only independently reviewed packages and permanent ID reservations. */
export function readSharedSkus(text: string) {
  const data = source.parse(parseStrictJson(text));
  const retired = new Set(data.retired);
  if (retired.size !== data.retired.length) throw new Error("Duplicate retired SKU");
  for (const { sku, barcodes } of data.packages) {
    if (retired.has(sku)) throw new Error("Retired SKU " + sku);
    // Without linked evidence each active package needs its own aliases. Distinct packages can share a code.
    if (!barcodes.length || new Set(barcodes).size !== barcodes.length)
      throw new Error("Missing or duplicate barcode on SKU " + sku);
  }
  return { packages: data.packages, retired, registry: buildSkuRegistry(data.packages) };
}

// The API image ships this file. Validate it once at startup, independent of the working directory.
export const { registry: sharedSkuRegistry } = readSharedSkus(
  readFileSync(new URL("../shared-skus.json", import.meta.url), "utf8"),
);
