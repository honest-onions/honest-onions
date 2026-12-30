import { usablePantryQuantity } from "@honestonions/engines/scale";
import { isCanonicalQuantity, parseQuantity } from "@honestonions/recipe-schema";
import { useLayoutEffect, useRef, useState, type SubmitEvent } from "react";
import { accessLost, privateCall, privateRequest, type Schemas } from "../api/client.ts";
import { useApi } from "../api/context.ts";
import { useGrocerySession } from "./household-packages.ts";
import { PantryBarcode } from "./pantry-barcode.tsx";

type Item = Schemas["GroceryItem"];
type Balance = Schemas["HouseholdPantry"]["stock"][number];
export type Stock = { id: string; qty: string }[];

interface Draft {
  scope: string;
  values: ReadonlyMap<string, string>;
  loaded?: ReadonlyMap<string, Balance>;
  pending?: "Loading" | "Saving";
  error?: string;
  notice?: string;
}

const keyOf = (item: Item) => `${item.id}/${item.product}`;
const loadFailure = "Couldn't load the household pantry. Try again.";
const saveFailure = "Couldn't confirm the save. Reload the household pantry to check.";
const changed = "The grocery list changed. Load the household pantry again before saving.";

function readStock(items: readonly Item[], values: Draft["values"], baseline?: Draft["loaded"]): Stock | string {
  const stock: Stock = [];
  for (const item of items) {
    const qty = values.get(keyOf(item))?.trim();
    // The batch limit applies only to amounts we will actually send.
    if (!qty || baseline?.get(item.id)?.qty === qty) continue;
    if (!isCanonicalQuantity(qty) || !usablePantryQuantity(parseQuantity(qty))) {
      return `Enter an exact amount for ${item.text}, such as 250 g or 1/2 [cup_us].`;
    }
    stock.push({ id: item.id, qty });
  }
  if (stock.length === 0 && !baseline) return "Enter at least one pantry amount.";
  if (stock.length > 256) return "Use up to 256 items at a time.";
  return stock;
}

/** Load and save only on request. The ordinary preview needs no shared balances. */
export function PantryForm({
  household,
  items,
  shopping,
  preview,
}: {
  household: string;
  items: readonly Item[];
  shopping: boolean;
  preview: (stock?: Stock) => void;
}) {
  const api = useApi();
  const { account, legacy, accept, binding, block } = useGrocerySession(household);
  const keys = items.map(keyOf);
  const scope = JSON.stringify(keys);
  // A retired form must never continue from a delayed sign-in check to a write.
  const inFlight = useRef<AbortController | null>(null);
  useLayoutEffect(
    () => () => {
      inFlight.current?.abort();
      inFlight.current = null;
    },
    [scope],
  );
  const [draft, setDraft] = useState<Draft>({ scope, values: new Map() });
  const { values, loaded, pending } = draft;
  if (scope !== draft.scope) {
    // Preserve drafts for continuing items across refreshes. Never apply a
    // pending response or a saved quantity to a replacement grocery item.
    const active = new Set(keys);
    setDraft({
      scope,
      values: new Map([...values].filter(([key]) => active.has(key))),
      ...(loaded || pending ? { error: changed } : {}),
    });
  }

  const original = { scope, values, ...(loaded ? { loaded } : {}) };

  function edit(item: Item, qty: string) {
    preview();
    setDraft({ ...original, values: new Map(values).set(keyOf(item), qty) });
  }

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const stock = readStock(items, values);
    if (typeof stock === "string") setDraft({ ...original, error: stock });
    else {
      setDraft(original);
      preview(stock);
    }
  }

  async function load(signal: AbortSignal): Promise<Draft> {
    const { data } = await api.GET("/api/v1/household/pantry", {
      ...privateRequest,
      signal,
      params: { query: legacy ? { household } : { household, session: "true" } },
    });
    signal.throwIfAborted();
    if (!data || (!legacy && !accept(data.session))) return { ...original, error: loadFailure };
    const found = new Map(data.stock.map((entry) => [entry.id, entry]));
    const amounts = new Map<string, string>();
    for (const item of items) {
      const entry = found.get(item.id);
      if (!entry || entry.product !== item.product) return { scope, values, error: changed };
      amounts.set(keyOf(item), entry.qty ?? "");
    }
    return { scope, values: amounts, loaded: found, notice: "Household pantry loaded." };
  }

  async function save(signal: AbortSignal): Promise<Draft> {
    const entered = readStock(items, values, loaded);
    if (typeof entered === "string") return { ...original, error: entered };
    const stock = [];
    for (const { id, qty } of entered) {
      const entry = loaded?.get(id);
      if (!entry) return { scope, values, error: changed };
      stock.push({ ...entry, qty });
    }
    if (!stock.length) return { ...original, notice: "No changed amounts to save." };
    // A package conflict can also mean that another member signed in. Never
    // send this shopper's entries to a replacement account. The binding on
    // PATCH covers a second switch between this check and the write.
    const expected = binding.current;
    if (!legacy) {
      const call = privateCall(signal);
      const me = await api.GET("/api/v1/me", call.options).catch(() => undefined);
      signal.throwIfAborted();
      const failure = { ...original, error: "Couldn't check your sign-in. Nothing was saved." };
      if (!expected || accessLost(call.status) || (me?.data && me.data.id !== account?.id)) {
        block();
        return failure;
      }
      if (!me?.data) return failure;
    }
    const { data, response } = await api.PATCH("/api/v1/household/pantry", {
      ...privateRequest,
      signal,
      params: { query: { household } },
      body: { stock, ...(expected && { binding: expected }) },
    });
    if (response.status === 409 || response.status === 404)
      return { scope, values, error: "The pantry or grocery list changed. Nothing was saved. Load again to review." };
    if (!data) return { ...original, error: saveFailure };
    const saved = new Map(loaded);
    for (const entry of data.stock) saved.set(entry.id, entry);
    return { scope, values, loaded: saved, notice: "Changes saved to the household pantry." };
  }

  async function share(action: "Loading" | "Saving") {
    if (pending || inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    preview();
    const request = { ...original, pending: action };
    setDraft(request);
    let next: Draft;
    try {
      next = await (action === "Loading" ? load(controller.signal) : save(controller.signal));
    } catch {
      next = { ...original, error: action === "Loading" ? loadFailure : saveFailure };
    }
    if (controller.signal.aborted) return;
    inFlight.current = null;
    // A removed item invalidates this request, even if it later reappears.
    setDraft((current) => (current === request ? next : current));
  }

  return (
    <>
      <p>
        Enter the usable amount you have for each item, such as <code>250 g</code> or <code>1/2 [cup_us]</code>. Leave
        other items blank. This preview won't save your stock or change the grocery list.
      </p>
      {household && (account?.id || legacy) && (
        <>
          <button type="button" disabled={!!pending} onClick={() => void share("Loading")}>
            Load household pantry
          </button>
          <p>
            To save later, load the pantry before entering amounts. Loading replaces these entries. Check that saved
            amounts are still usable before shopping.
          </p>
        </>
      )}
      {household && !pending && !shopping && (
        <PantryBarcode
          scope={scope}
          household={household}
          items={items}
          amount={(item) => values.get(keyOf(item))}
          edit={edit}
        />
      )}
      <form onSubmit={submit}>
        {items.map((item) => {
          const key = keyOf(item);
          return (
            <label key={key}>
              {item.text} on hand
              <input
                name={item.id}
                maxLength={256}
                autoComplete="off"
                disabled={!!pending}
                value={values.get(key) ?? ""}
                onChange={(event) => {
                  edit(item, event.target.value);
                }}
              />
            </label>
          );
        })}
        <button type="submit" disabled={!!pending}>
          Preview purchases
        </button>
        {loaded && (
          <>
            <p>
              Save changed amounts for everyone in the household. Blank entries leave saved amounts alone. Enter 0 g for
              none.
            </p>
            <button type="button" disabled={!!pending} onClick={() => void share("Saving")}>
              Save household pantry
            </button>
          </>
        )}
        {pending && <p role="status">{pending} household pantry…</p>}
        {draft.notice && <p role="status">{draft.notice}</p>}
        {draft.error && <p role="alert">{draft.error}</p>}
      </form>
    </>
  );
}
