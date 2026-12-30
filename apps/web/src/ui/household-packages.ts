import { usablePantryQuantity } from "@honestonions/engines/scale";
import {
  canonicalProblems,
  cmp,
  isCanonicalQuantity,
  measureKey,
  parseQuantity,
  ZERO,
} from "@honestonions/recipe-schema";
import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useOutletContext } from "react-router";
import { accessLost, privateCall, type Schemas } from "../api/client.ts";
import type { operations } from "../api/schema.ts";
import type { timingSession } from "../api/timing.ts";
import type { ApiResult } from "../api/useLoad.ts";

export type Packages = operations["loadHouseholdSkus"]["responses"][200]["content"]["application/json"];
export type Item = Schemas["GroceryItem"];

/** All editors and balances on this visit belong to the same login. */
export const GroceryAccess = createContext<{ binding: RefObject<string | undefined>; block: () => void } | undefined>(
  undefined,
);

export function useGroceryAccess() {
  const access = useContext(GroceryAccess);
  if (!access) throw new Error("Missing grocery visit");
  return access;
}

/** Pantry loads and package reviews must agree on the first signed-in session. */
export function useGrocerySession(household: string) {
  const { account, legacy } = useOutletContext<ReturnType<typeof timingSession>>();
  const { binding, block } = useGroceryAccess();

  function accept(session: Schemas["HouseholdPantry"]["session"]) {
    if (
      !session ||
      !account?.id ||
      session.accountId !== account.id ||
      session.householdId !== household ||
      typeof session.binding !== "string" ||
      !/^[a-f0-9]{64}$/u.test(session.binding) ||
      (binding.current && binding.current !== session.binding)
    ) {
      block();
      return false;
    }
    binding.current = session.binding;
    return true;
  }

  return { account, legacy, accept, binding, block };
}

export function belongsTo(snapshot: Packages["snapshot"], household: string) {
  return [...snapshot.links, ...snapshot.overrides].every((row) => row.householdId === household);
}

export function productLabel(items: readonly Item[], product: string) {
  const item = items.find((item) => item.product === product);
  return item ? `${item.text} (${product})` : product;
}

// Keep identifiers opaque. Never coerce, trim or normalize a code before lookup.
export function validBarcode(text: string) {
  return (
    text.length > 0 &&
    text.length <= 256 &&
    text === text.trim() &&
    !text.includes("\0") &&
    !canonicalProblems(text).length
  );
}

export function validPackageQuantity(text: string) {
  if (text.length > 256 || !isCanonicalQuantity(text)) return false;
  const qty = parseQuantity(text);
  const [term] = qty.terms;
  if (!term || qty.terms.length !== 1 || !usablePantryQuantity(qty) || cmp(term.lo, ZERO) <= 0) return false;
  const key = measureKey(term);
  return key === "mass" || key === "volume" || key === "count" || key.startsWith("named:");
}

/** A new scan, a closed panel or a replacement grocery row retires even a
 * request whose transport ignores cancellation. Never retry a stale review. */
export function usePackageRequest(expire: () => void) {
  const { block } = useGroceryAccess();
  const request = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  useLayoutEffect(() => () => request.current?.abort(), []);

  const reset = useCallback(() => {
    request.current?.abort();
    request.current = null;
    setPending(false);
    setError(undefined);
  }, []);

  async function run<T>(
    send: (options: ReturnType<typeof privateCall>["options"]) => Promise<ApiResult<T>>,
    accept: (data: T) => void,
    failure: string,
    conflict = expire,
  ) {
    if (request.current) return;
    const current = new AbortController();
    request.current = current;
    setPending(true);
    setError(undefined);
    const call = privateCall(current.signal);
    try {
      const reply = await send(call.options).catch(() => undefined);
      // privateCall also aborts its transport to discard error bodies.
      // Only the caller's signal tells us whether the review was cancelled.
      if (current.signal.aborted) return;
      if (call.status === 409) conflict();
      else if (accessLost(call.status)) block();
      else if (call.status === 413)
        setError("The household package list is too large. Remove some entries and review again.");
      else if (call.status === 422) setError("Check the barcodes, quantities and Products. Remove any obsolete links.");
      else if (reply?.data) accept(reply.data);
      else setError(failure);
    } catch {
      if (!current.signal.aborted) setError(failure);
    } finally {
      if (!current.signal.aborted) {
        request.current = null;
        setPending(false);
      }
    }
  }

  return { pending, error, run, reset, block };
}
