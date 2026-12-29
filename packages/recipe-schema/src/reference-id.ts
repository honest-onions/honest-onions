import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import * as z from "zod";

export type ReferenceKind = "p" | "e" | "t";
export const referenceAlphabet = "23456789abcdefghjkmnpqrstuvwxyz";
const payloadPattern = new RegExp(`^[${referenceAlphabet}]{10}$`);
const body = `[${referenceAlphabet}]{11}`;

/** Append the check character to a ten-symbol payload. This does not allocate the ID. */
export function referenceId(kind: ReferenceKind, payload: string): string {
  if (!["p", "e", "t"].includes(kind) || !payloadPattern.test(payload))
    throw new TypeError("invalid reference kind or payload");
  let n = referenceAlphabet.indexOf(kind);
  for (const symbol of payload) n = (2 * n + referenceAlphabet.indexOf(symbol)) % referenceAlphabet.length;
  return `${kind}-${payload}${referenceAlphabet[n]}`;
}

/**
 * A deterministic candidate for a new private or synthetic record, or the initial migration.
 * Check for collisions and persist the result. Never derive a reference from a current slug.
 */
export function localReferenceId(kind: ReferenceKind, seed: string): string {
  const digest = sha256(utf8ToBytes(JSON.stringify([kind, seed])));
  let n = BigInt("0x" + bytesToHex(digest.subarray(0, 8)));
  let payload = "";
  for (let i = 0; i < 10; i++) {
    payload = referenceAlphabet.charAt(Number(n % 31n)) + payload;
    n /= 31n;
  }
  return referenceId(kind, payload);
}

/** New private records must not inherit the shared allocation for an identical slug. */
export function privateProductId(seed: string): string {
  return localReferenceId("p", "private:" + seed);
}

function checkedId(kind: ReferenceKind) {
  return z
    .string()
    .regex(new RegExp(`^${kind}-${body}$`), { message: `expected a checked ${kind}- reference ID`, abort: true })
    .refine((id) => referenceId(kind, id.slice(2, -1)) === id, "invalid reference ID checksum");
}

export const ProductId = checkedId("p");
export const EquipmentTypeId = checkedId("e");
export const TechniqueId = checkedId("t");

/** Reserve even mistyped checksums so that an invalid ID cannot resolve as a name. */
const reserved = new RegExp(`^[pet]-${body}$`);
export const ReferenceAlias = z
  .string()
  .min(1)
  .refine((s) => !reserved.test(s), "reserved reference ID syntax");
export const ReferenceSlug = ReferenceAlias.regex(/^[a-z0-9][a-z0-9_-]*$/, "slugs are lowercase [a-z0-9_-]");

export const ProductStateRef = z
  .string()
  .regex(new RegExp(`^p-${body}\\.[a-z0-9][a-z0-9_-]*$`))
  .refine((s) => ProductId.safeParse(s.split(".")[0]).success, "expected a checked Product ID before the state");

export type ProductId = z.infer<typeof ProductId>;
export type EquipmentTypeId = z.infer<typeof EquipmentTypeId>;
export type TechniqueId = z.infer<typeof TechniqueId>;
