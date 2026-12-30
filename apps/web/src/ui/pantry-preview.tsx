import { useCallback, useState, type ReactNode } from "react";
import type { Schemas } from "../api/client.ts";
import { useApi } from "../api/context.ts";
import { useLoad } from "../api/useLoad.ts";
import { Loaded } from "./loaded.tsx";
import { PantryForm, type Stock } from "./pantry-form.tsx";

type Item = Schemas["GroceryItem"];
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
  household,
  stock,
  items,
  shopping,
  toggle,
  children,
}: {
  household: string;
  stock: Stock;
  items: readonly Item[];
  shopping: boolean;
  toggle: () => void;
  children: Checklist;
}) {
  const api = useApi();
  const load = useLoad(
    useCallback(
      (signal: AbortSignal) => api.POST("/api/v1/grocery/preview", { body: { household, stock }, signal }),
      [api, household, stock],
    ),
  );
  if (shopping) {
    const purchases = new Map<string, Purchase | null>(stock.map(({ id }) => [id, null]));
    if (load.state === "ready") {
      for (const purchase of load.data.items) purchases.set(purchase.id, purchase);
    }
    return (
      <>
        <p>Checking an item updates the household list. Shopping leaves saved pantry amounts unchanged.</p>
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

/** Keep drafts across household refreshes. Only an approved shopping run carries stock into a new preview. */
export function PantryPreview({
  household,
  items,
  children,
}: {
  household: string;
  items: readonly Item[];
  children: Checklist;
}) {
  const [open, setOpen] = useState(false);
  const [submission, setSubmission] = useState<{ list: readonly Item[]; result: Stock; shopping: boolean }>();
  const eligible = items.filter((item) => item.product !== null && !item.checked && item.totals.length > 0);
  const shopping = submission?.shopping ?? false;
  const result = submission?.result;
  // New demand can hide behind identical rounded totals. Recheck the original exact amounts, and
  // never transfer stock from a checked or deleted row to another purchase of the same Product.
  if (submission && submission.list !== items) {
    const previous = new Map(submission.list.map(({ id, product }) => [id, product]));
    const ids = new Set(eligible.filter(({ id, product }) => previous.get(id) === product).map(({ id }) => id));
    const kept = shopping && result ? result.filter(({ id }) => ids.has(id)) : [];
    if (shopping && !kept.length) setOpen(false);
    setSubmission(kept.length ? { list: items, result: kept, shopping: true } : undefined);
  }
  if (!eligible.length) return children();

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
          <PantryForm
            items={eligible}
            household={household}
            shopping={shopping}
            preview={(stock) => {
              setSubmission(stock ? { list: items, result: stock, shopping: false } : undefined);
            }}
          />
        )}
      </div>
      {result ? (
        <Preview
          household={household}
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
