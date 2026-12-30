import { useState } from "react";
import type { Schemas } from "../api/client.ts";
import { useApi } from "../api/context.ts";
import {
  belongsTo,
  productLabel,
  usePackageRequest,
  validBarcode,
  validPackageQuantity,
  type Item,
  type Packages,
} from "./household-packages.ts";

type Snapshot = Schemas["ChangeHouseholdSkus"]["snapshot"];
type Override = Snapshot["overrides"][number];

export function ProductOptions({ items, current }: { items: readonly Item[]; current?: string }) {
  return (
    <>
      <option value="">Select an item</option>
      {current && !items.some(({ product }) => current === product) && <option value={current}>{current}</option>}
      {items.map(
        ({ id, product, text }) =>
          product && (
            <option key={id} value={product}>
              {text} ({product})
            </option>
          ),
      )}
    </>
  );
}

/** Browsers strip line breaks from single-line inputs. Reject a multiline
 * paste instead of silently concatenating two identifiers. */
export function BarcodeField({
  label,
  value,
  change,
}: {
  label: string;
  value: string;
  change: (code: string) => void;
}) {
  const [multiline, setMultiline] = useState(false);
  if (/[\r\n]/u.test(value)) {
    return (
      <>
        <label>
          {label}
          <input type="text" readOnly value={JSON.stringify(value)} />
        </label>
        <p>This saved barcode contains line breaks, shown here as escape sequences.</p>
        <button
          type="button"
          onClick={() => {
            change("");
          }}
        >
          Replace {label}
        </button>
      </>
    );
  }
  return (
    <>
      <label>
        {label}
        <input
          type="text"
          spellCheck={false}
          autoCapitalize="none"
          autoCorrect="off"
          value={value}
          aria-invalid={multiline || (!!value && !validBarcode(value))}
          onPaste={(event) => {
            if (/[\r\n]/u.test(event.clipboardData.getData("text/plain"))) {
              event.preventDefault();
              change("");
              setMultiline(true);
            }
          }}
          onChange={(event) => {
            setMultiline(false);
            change(event.target.value);
          }}
        />
      </label>
      {multiline && <p role="alert">Paste one barcode without line breaks.</p>}
    </>
  );
}

interface EditorProps {
  packages: Packages;
  items: readonly Item[];
  query: { barcode: string; requestedProduct: string };
  close: (saved?: Pick<Packages, "revision" | "snapshot">) => void;
  expire: () => void;
}

function problem(snapshot: Snapshot) {
  const seen = new Set<string>();
  for (const [i, row] of snapshot.overrides.entries()) {
    if (!row.product) return `Choose a Product for package ${i + 1}.`;
    if (!validPackageQuantity(row.quantity))
      return `Enter one positive exact quantity for package ${i + 1}, such as 250 g, 1/2 L or 6.`;
    for (const code of row.barcodes) {
      if (!validBarcode(code))
        return `Enter an exact barcode for package ${i + 1}, up to 256 characters without surrounding spaces.`;
      if (seen.has(code)) return `Barcode ${code} appears more than once. Keep it on just one household package.`;
      seen.add(code);
    }
  }
}

// Only a barcode edit preserves the private SKU. A Product or size change
// removes the original package and asks the server to assign a new ID.
function forReview(original: Packages["snapshot"], draft: Snapshot): Snapshot {
  const overrides = draft.overrides.map((row) => {
    const old = original.overrides.find((saved) => saved.sku === row.sku);
    if (old && old.product === row.product && old.quantity === row.quantity) return row;
    const { sku: _, ...replacement } = row;
    return replacement;
  });
  return { overrides, links: draft.links };
}

function Summary({ items, snapshot }: { items: readonly Item[]; snapshot: Snapshot }) {
  return (
    <ul>
      {snapshot.overrides.map((row, index) => (
        <li key={index}>
          {row.sku ? `SKU ${row.sku}` : "New package"} · {productLabel(items, row.product)} · {row.quantity} ·{" "}
          {row.barcodes.map((code) => (
            <code key={code}>{JSON.stringify(code)} </code>
          ))}
        </li>
      ))}
      {snapshot.links.map(({ sharedProduct, product }) => (
        <li key={sharedProduct}>
          Shared Product {sharedProduct} linked to {productLabel(items, product)}
        </li>
      ))}
    </ul>
  );
}

export function PackageEditor({ packages, items, query, close, expire }: EditorProps) {
  const api = useApi();
  const { snapshot, householdId, revision, binding } = packages;
  const [draft, setDraft] = useState<Snapshot>(snapshot);
  const [review, setReview] = useState<Snapshot>();
  const { pending, error, run, reset, block } = usePackageRequest(expire);
  const { overrides, links } = draft;
  const [message, setMessage] = useState<string>();

  function update(next: Snapshot) {
    setMessage(undefined);
    setDraft(next);
  }

  function edit(index: number, row: Override) {
    update({ ...draft, overrides: overrides.with(index, row) });
  }

  if (review) {
    const removed = {
      links: snapshot.links.filter((row) => !review.links.includes(row)),
      overrides: snapshot.overrides.filter((row) => !review.overrides.includes(row)),
    };
    return (
      <section aria-label="Review household packages">
        <h2>Review household packages</h2>
        <p>Saving replaces this household’s package list. Pantry balances stay unchanged.</p>
        {removed.links.length > 0 && (
          <p>Removing a Product link can stop shared barcode matches. You cannot restore links here.</p>
        )}
        {(removed.links.length > 0 || removed.overrides.length > 0) && (
          <>
            <h3>Removing or replacing</h3>
            <Summary items={items} snapshot={removed} />
          </>
        )}
        <h3>Complete list after saving</h3>
        {!review.overrides.length && !review.links.length ? (
          <p>No household packages or links.</p>
        ) : (
          <Summary items={items} snapshot={review} />
        )}
        <button
          type="button"
          disabled={pending}
          onClick={() => {
            void run(
              (options) =>
                api.PUT("/api/v1/household/skus", {
                  ...options,
                  body: { binding, expected: revision, reviewed: true, snapshot: review },
                }),
              (saved) => {
                if (!belongsTo(saved.snapshot, householdId)) block();
                else if (!saved.revision || saved.revision === revision) expire();
                else close(saved);
              },
              "Couldn't confirm the save. Close and reopen to check the household package list.",
            );
          }}
        >
          Save household packages
        </button>
        <button
          type="button"
          disabled={pending}
          onClick={() => {
            reset();
            setReview(undefined);
          }}
        >
          Back to editing
        </button>
        {pending && <p role="status">Saving household packages…</p>}
        {error && <p role="alert">{error}</p>}
      </section>
    );
  }

  return (
    <form
      aria-label="Edit household packages"
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault();
        const issue = problem(draft);
        if (issue) setMessage(issue);
        else if (draft !== snapshot) setReview(forReview(snapshot, draft));
      }}
    >
      <h2>Household packages</h2>
      <p>
        These barcodes take priority over shared matches for everyone in your household. Changing the Product or size
        creates a new package.
      </p>
      {overrides.map((row, index) => (
        <fieldset key={row.sku ?? index}>
          <legend>
            Package {index + 1}
            {row.sku && ` · SKU ${row.sku}`}
          </legend>
          <label>
            Household Product
            <select
              value={row.product}
              onChange={(event) => {
                edit(index, { ...row, product: event.target.value });
              }}
            >
              <ProductOptions items={items} current={row.product} />
            </select>
          </label>
          <label>
            Package quantity
            <input
              type="text"
              placeholder="250 g"
              value={row.quantity}
              onChange={(event) => {
                edit(index, { ...row, quantity: event.target.value });
              }}
            />
          </label>
          {row.barcodes.map((code, n) => (
            <div key={n} className="package-code">
              <BarcodeField
                label={`Barcode ${n + 1}`}
                value={code}
                change={(value) => {
                  edit(index, { ...row, barcodes: row.barcodes.with(n, value) });
                }}
              />
              {row.barcodes.length > 1 && (
                <button
                  type="button"
                  onClick={() => {
                    edit(index, { ...row, barcodes: row.barcodes.toSpliced(n, 1) });
                  }}
                >
                  Remove barcode {n + 1}
                </button>
              )}
            </div>
          ))}
          <button
            type="button"
            disabled={row.barcodes.length >= 16}
            onClick={() => {
              edit(index, { ...row, barcodes: [...row.barcodes, ""] });
            }}
          >
            Add barcode
          </button>
          <button
            type="button"
            onClick={() => {
              update({ ...draft, overrides: overrides.toSpliced(index, 1) });
            }}
          >
            Remove package {index + 1}
          </button>
        </fieldset>
      ))}
      <button
        type="button"
        disabled={overrides.length >= 256}
        onClick={() => {
          const row = { householdId, product: query.requestedProduct, quantity: "", barcodes: [query.barcode] };
          update({ ...draft, overrides: [...overrides, row] });
        }}
      >
        Add household package
      </button>
      {links.length > 0 && (
        <>
          <h3>Reviewed Product links</h3>
          <ul>
            {links.map(({ sharedProduct, product }, index) => (
              <li key={sharedProduct}>
                Shared Product {sharedProduct} linked to {productLabel(items, product)}{" "}
                <button
                  type="button"
                  onClick={() => {
                    update({ ...draft, links: links.toSpliced(index, 1) });
                  }}
                >
                  Remove link for {sharedProduct}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      <button type="submit" disabled={draft === snapshot}>
        Review household packages
      </button>
      <button
        type="button"
        onClick={() => {
          close();
        }}
      >
        Cancel edits
      </button>
      {message && <p role="alert">{message}</p>}
    </form>
  );
}
