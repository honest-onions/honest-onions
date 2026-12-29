import { usablePantryQuantity } from "@honestonions/engines/scale";
import { isCanonicalQuantity, parseQuantity } from "@honestonions/recipe-schema";
import { useCallback, useState, type SubmitEvent } from "react";
import type { Schemas } from "../api/client.ts";
import { useApi } from "../api/context.ts";
import { useLoad } from "../api/useLoad.ts";
import { Loaded } from "./loaded.tsx";

type Item = Schemas["GroceryItem"];
type Stock = { id: string; qty: string }[];

function failureOf(status: number): string {
  if (status === 404) return "An item is no longer available. Reload the grocery list and try again.";
  if (status === 422) return "Check the amounts and enter stock only once per product.";
  return "Couldn't preview your shopping. Try again.";
}

function Preview({ stock, items }: { stock: Stock; items: readonly Item[] }) {
  const api = useApi();
  const load = useLoad(
    useCallback(
      (signal: AbortSignal) => api.POST("/api/v1/grocery/preview", { body: { stock }, signal }),
      [api, stock],
    ),
  );
  const names = new Map(items.map(({ id, text }) => [id, text]));
  return (
    <Loaded load={load} failure={failureOf}>
      {(preview) => (
        <section aria-label="Shopping preview" aria-live="polite">
          <h2>Shopping preview</h2>
          <ul>
            {preview.items.map(({ id, totals, unquantified, used, surplus }) => (
              <li key={id}>
                <strong>{names.get(id)}</strong>
                <div>{totals.length ? `Buy ${totals.join(", ")}` : "Pantry covers the measured amount."}</div>
                {unquantified.length > 0 && <div>Also needed — {unquantified.join(", ")}</div>}
                <div>{used.length ? `From pantry — ${used.join(", ")}` : "No pantry stock applied."}</div>
                {surplus.length > 0 && <div>Extra from purchase — {surplus.join(", ")}</div>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </Loaded>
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

/** Keep drafts through household refreshes. An edit or successful refresh retires even a pending preview. */
export function PantryPreview({ items }: { items: readonly Item[] }) {
  const [open, setOpen] = useState(false);
  const [submission, setSubmission] = useState<{ list: readonly Item[]; result: Stock | string }>();
  const eligible = items.filter((item) => item.product !== null && !item.checked && item.totals.length > 0);
  // A fresh list can hide new demand behind the same rounded totals and recipe names.
  if (submission && submission.list !== items) setSubmission(undefined);
  if (!eligible.length) return null;

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const result = readStock(new FormData(event.currentTarget), eligible);
    setSubmission({ list: items, result });
  }

  return (
    <div>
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
          {eligible.map(({ id, text }) => (
            <label key={id}>
              {text} on hand
              <input name={id} maxLength={256} autoComplete="off" />
            </label>
          ))}
          <button type="submit">Preview purchases</button>
          {submission &&
            (typeof submission.result === "string" ? (
              <p role="alert">{submission.result}</p>
            ) : (
              <Preview stock={submission.result} items={eligible} />
            ))}
        </form>
      )}
    </div>
  );
}
