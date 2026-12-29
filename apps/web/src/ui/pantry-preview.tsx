import { usablePantryQuantity } from "@honestonions/engines/scale";
import { isCanonicalQuantity, parseQuantity } from "@honestonions/recipe-schema";
import { useCallback, useState, type ReactNode, type SubmitEvent } from "react";
import type { Schemas } from "../api/client.ts";
import { useApi } from "../api/context.ts";
import { useLoad } from "../api/useLoad.ts";
import { Loaded } from "./loaded.tsx";

type Item = Schemas["GroceryItem"];
type Stock = { id: string; qty: string }[];
type Purchase = Schemas["GroceryPreview"]["items"][number];
// A selected item without a fresh result must not offer the old or full quantity for purchase.
type Checklist = (purchases?: ReadonlyMap<string, Purchase | null>) => ReactNode;

function failureOf(status: number): string {
  if (status === 404) return "An item is no longer available. Reload the grocery list and try again.";
  if (status === 422) return "Check the amounts and enter stock only once per product.";
  return "Couldn't preview your shopping. Try again.";
}

/** The same purchase, pantry deduction and surplus in the preview and beside a checkbox. */
export function PantryPurchase({ text, purchase }: { text: string; purchase: Purchase | null }) {
  if (!purchase) return <span>{text} — pantry amount unavailable</span>;
  const { totals, unquantified, used, surplus } = purchase;
  return (
    <span className="pantry-purchase">
      <strong>{text}</strong>
      <span>{totals.length ? `Buy ${totals.join(", ")}` : "Pantry covers the measured amount."}</span>
      {unquantified.length > 0 && <span>Also needed — {unquantified.join(", ")}</span>}
      <span>{used.length ? `From pantry — ${used.join(", ")}` : "No pantry stock applied."}</span>
      {surplus.length > 0 && <span>Extra from purchase — {surplus.join(", ")}</span>}
    </span>
  );
}

function Preview({
  stock,
  items,
  shopping,
  toggle,
  children,
}: {
  stock: Stock;
  items: readonly Item[];
  shopping: boolean;
  toggle: () => void;
  children: Checklist;
}) {
  const api = useApi();
  const load = useLoad(
    useCallback(
      (signal: AbortSignal) => api.POST("/api/v1/grocery/preview", { body: { stock }, signal }),
      [api, stock],
    ),
  );
  if (shopping) {
    const purchases = new Map<string, Purchase | null>(stock.map(({ id }) => [id, null]));
    if (load.state === "ready") {
      for (const purchase of load.data.items) purchases.set(purchase.id, purchase);
    }
    return (
      <>
        <p>Pantry amounts apply only on this page. Checking an item updates the household list.</p>
        <button type="button" onClick={toggle}>
          Show full quantities
        </button>
        <Loaded load={load} failure={failureOf}>
          {() => null}
        </Loaded>
        {children(purchases)}
      </>
    );
  }
  const names = new Map(items.map(({ id, text }) => [id, text]));
  return (
    <>
      <Loaded load={load} failure={failureOf}>
        {(preview) => (
          <section aria-label="Shopping preview" aria-live="polite">
            <h2>Shopping preview</h2>
            <ul>
              {preview.items.map((purchase) => (
                <li key={purchase.id}>
                  <PantryPurchase text={names.get(purchase.id) ?? ""} purchase={purchase} />
                </li>
              ))}
            </ul>
            <button type="button" onClick={toggle}>
              Shop with these amounts
            </button>
          </section>
        )}
      </Loaded>
      {children()}
    </>
  );
}

function readStock(form: FormData, eligible: readonly Item[]): Stock | string {
  const stock: Stock = [];
  for (const { id, text } of eligible) {
    const value = form.get(id);
    if (typeof value !== "string") continue;
    const qty = value.trim();
    if (!qty) continue;
    if (!isCanonicalQuantity(qty) || !usablePantryQuantity(parseQuantity(qty))) {
      return `Enter an exact amount for ${text}, such as 250 g or 1/2 [cup_us].`;
    }
    stock.push({ id, qty });
  }
  if (stock.length === 0) return "Enter at least one pantry amount.";
  if (stock.length > 256) return "Preview up to 256 items at a time.";
  return stock;
}

/** Keep drafts across household refreshes. Only an approved shopping run carries stock into a new preview. */
export function PantryPreview({ items, children }: { items: readonly Item[]; children: Checklist }) {
  const [open, setOpen] = useState(false);
  const [submission, setSubmission] = useState<{ list: readonly Item[]; result: Stock | string; shopping: boolean }>();
  const eligible = items.filter((item) => item.product !== null && !item.checked && item.totals.length > 0);
  const shopping = submission?.shopping ?? false;
  const result = submission?.result;
  // New demand can hide behind identical rounded totals. Recheck the original exact amounts, and
  // never transfer stock from a checked or deleted row to another purchase of the same Product.
  if (submission && submission.list !== items) {
    const previous = new Map(submission.list.map(({ id, product }) => [id, product]));
    const ids = new Set(eligible.filter(({ id, product }) => previous.get(id) === product).map(({ id }) => id));
    const kept = shopping && Array.isArray(result) ? result.filter(({ id }) => ids.has(id)) : [];
    if (shopping && !kept.length) setOpen(false);
    setSubmission(kept.length ? { list: items, result: kept, shopping: true } : undefined);
  }
  if (!eligible.length) return children();

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmission({ list: items, result: readStock(new FormData(event.currentTarget), eligible), shopping: false });
  }

  return (
    <>
      <div hidden={shopping}>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => {
            setSubmission(undefined);
            setOpen(!open);
          }}
        >
          Check pantry
        </button>
        {open && (
          <form
            onSubmit={submit}
            onChange={() => {
              setSubmission(undefined);
            }}
          >
            <p>
              Enter the usable amount you have for each item, such as <code>250 g</code> or <code>1/2 [cup_us]</code>.
              Leave other items blank. This preview won't save your stock or change the grocery list.
            </p>
            {eligible.map(({ id, text, product }) => (
              <label key={`${id}/${product}`}>
                {text} on hand
                <input name={id} maxLength={256} autoComplete="off" />
              </label>
            ))}
            <button type="submit">Preview purchases</button>
            {typeof result === "string" && <p role="alert">{result}</p>}
          </form>
        )}
      </div>
      {Array.isArray(result) ? (
        <Preview
          stock={result}
          items={eligible}
          shopping={shopping}
          toggle={() => {
            setSubmission(shopping ? undefined : { list: items, result, shopping: true });
          }}
        >
          {children}
        </Preview>
      ) : (
        children()
      )}
    </>
  );
}
