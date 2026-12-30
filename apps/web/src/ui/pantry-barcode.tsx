import { useLayoutEffect, useState } from "react";
import { flushSync } from "react-dom";
import { useOutletContext } from "react-router";
import type { Schemas } from "../api/client.ts";
import { useApi } from "../api/context.ts";
import {
  belongsTo,
  productLabel,
  useGroceryAccess,
  usePackageRequest,
  validBarcode,
  validPackageQuantity,
  type Item,
  type Packages,
} from "./household-packages.ts";
import { BarcodeField, PackageEditor, ProductOptions } from "./package-editor.tsx";

type Lookup = Schemas["HouseholdSkuLookup"];
type Review = Extract<Lookup["result"], { scan: unknown }>;
type Pack = Schemas["SkuCandidate"];
type Query = { barcode: string; requestedProduct: string };

interface Pantry {
  household: string;
  scope: string;
  items: readonly Item[];
  amount: (item: Item) => string | undefined;
  edit: (item: Item, qty: string) => void;
}

const reasons = {
  unknown: "No package matches this barcode.",
  "wrong-product": "This barcode matches a different Product.",
  "needs-mapping": "The shared package needs a reviewed link to a household Product.",
  stale: "The package or Product is out of date.",
};

function samePackage(left: Pack, right: Pack) {
  return (
    left.scope === right.scope &&
    left.sku === right.sku &&
    left.product === right.product &&
    left.quantity === right.quantity &&
    (left.scope !== "shared" || (right.scope === "shared" && left.sharedProduct === right.sharedProduct))
  );
}

function description(items: readonly Item[], pack: Pack) {
  const source = pack.scope === "household" ? "Household" : `Shared (${pack.sharedProduct})`;
  return `${pack.quantity} of ${productLabel(items, pack.product)} · ${source} SKU ${pack.sku}`;
}

function Scan({
  pantry,
  packages,
  query,
  saved,
  change,
  expire,
}: {
  pantry: Pantry;
  packages: Packages;
  query: Query;
  saved: boolean;
  change: (query: Query) => void;
  expire: () => void;
}) {
  const api = useApi();
  const { items, amount, edit } = pantry;
  const { pending, error, run, reset, block } = usePackageRequest(expire);
  const [lookup, setLookup] = useState<Lookup>();
  const [confirmed, setConfirmed] = useState<Pack>();
  const [message, setMessage] = useState(
    saved ? "Household packages saved. Look up the barcode again to confirm." : undefined,
  );
  const { barcode, requestedProduct } = query;
  const { result, revision } = lookup ?? {};
  const target = confirmed && items.find(({ product }) => product === confirmed.product);
  const previous = target && amount(target);
  const valid = validBarcode(barcode);

  function clear() {
    reset();
    setLookup(undefined);
    setConfirmed(undefined);
    setMessage(undefined);
  }

  function search() {
    if (pending || !valid || !requestedProduct) return;
    clear();
    void run(
      (options) =>
        api.POST("/api/v1/household/skus/lookup", { ...options, body: { ...query, binding: packages.binding } }),
      (data) => {
        const review = data.result;
        if (
          data.revision !== packages.revision ||
          ("scan" in review &&
            (review.scan.barcode !== barcode ||
              review.scan.requestedProduct !== requestedProduct ||
              !review.candidates.length ||
              review.candidates.some((pack) => !validPackageQuantity(pack.quantity))))
        )
          expire();
        else setLookup(data);
      },
      "Couldn't look up this barcode. Try again or enter the amount by hand.",
      // Unlike editing or confirmation, lookup has no revision precondition.
      // Its only conflict is a mismatched session binding.
      block,
    );
  }

  function confirm(review: Review, pack: Pack) {
    if (pending || revision === undefined) return;
    const { scan, scanBinding } = review;
    const choice = { confirmed: true, scope: pack.scope, sku: pack.sku, revision: review.revision } as const;
    void run(
      (options) =>
        api.POST("/api/v1/household/skus/confirm", {
          ...options,
          body: { scan, scanBinding, expected: revision, choice },
        }),
      (data) => {
        if (data.householdId !== pantry.household) block();
        else if (
          data.scan.barcode !== scan.barcode ||
          data.scan.requestedProduct !== scan.requestedProduct ||
          data.scan.scanId !== scan.scanId ||
          !samePackage(data.pack, pack) ||
          data.attribution?.source !== review.attribution?.source ||
          data.attribution?.link !== review.attribution?.link
        )
          expire();
        else setConfirmed(data.pack);
      },
      "Couldn't confirm this package. Check the label and try again.",
    );
  }

  return (
    <>
      <form
        aria-label="Package lookup"
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          search();
        }}
      >
        <label>
          Requested Product
          <select
            value={requestedProduct}
            onChange={(event) => {
              clear();
              change({ ...query, requestedProduct: event.target.value });
            }}
          >
            <ProductOptions items={items} />
          </select>
        </label>
        <BarcodeField
          label="Barcode"
          value={barcode}
          change={(value) => {
            clear();
            change({ ...query, barcode: value });
          }}
        />
        {barcode && !valid && (
          <p role="alert">Enter the exact barcode, up to 256 characters, without surrounding spaces.</p>
        )}
        <button type="submit" disabled={pending || !valid || !requestedProduct}>
          Look up barcode
        </button>
      </form>
      {pending && <p role="status">Checking package…</p>}
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      {result && (
        <section aria-label="Package review" aria-live="polite">
          <p>
            Barcode <code>{barcode}</code> for {productLabel(items, requestedProduct)}
          </p>
          {result.attribution && (
            <p>
              Source — {result.attribution.source} ({result.attribution.link})
            </p>
          )}
          {confirmed ? (
            <>
              <p>Confirmed {description(items, confirmed)}.</p>
              {target ? (
                <>
                  <p>Check how much is usable. You can edit the total before previewing or saving.</p>
                  <button
                    type="button"
                    onClick={() => {
                      edit(target, confirmed.quantity);
                      clear();
                      setMessage(`Entered ${confirmed.quantity} for ${target.text}. No stock saved.`);
                    }}
                  >
                    {previous ? `Replace ${previous} with` : "Use"} {confirmed.quantity} as the total for {target.text}
                  </button>
                </>
              ) : (
                <p>This package’s own Product has no eligible item. No amount can be entered for another Product.</p>
              )}
            </>
          ) : "scan" in result ? (
            <>
              <p>
                {result.status === "ambiguous" ? "Several packages match. " : ""}Check the barcode and package label
                before confirming.
              </p>
              <ul>
                {result.candidates.map((pack) => (
                  <li key={`${pack.scope}/${pack.sku}`}>
                    <button
                      type="button"
                      disabled={pending}
                      onClick={() => {
                        confirm(result, pack);
                      }}
                    >
                      Confirm {barcode} · {description(items, pack)}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p>{reasons[result.status]} Edit household packages or enter an amount by hand.</p>
          )}
        </section>
      )}
    </>
  );
}

interface Panel {
  mode: "lookup" | "edit" | "saved";
  scope: string;
  packages: Packages;
  query: Query;
}

function PackagePanel({
  pantry,
  panel,
  update,
  expire,
}: {
  pantry: Pantry;
  panel: Panel;
  update: (changes: Partial<Panel>) => void;
  expire: () => void;
}) {
  const { mode, packages, query } = panel;
  if (mode === "edit")
    return (
      <PackageEditor
        packages={packages}
        items={pantry.items}
        query={query}
        expire={expire}
        close={(saved) => {
          if (saved)
            update({ mode: "saved", packages: { ...packages, revision: saved.revision, snapshot: saved.snapshot } });
          else update({ mode: "lookup" });
        }}
      />
    );

  return (
    <>
      <Scan
        pantry={pantry}
        packages={packages}
        query={query}
        saved={mode === "saved"}
        change={(next) => {
          update({ query: next });
        }}
        expire={expire}
      />
      <button
        type="button"
        onClick={() => {
          update({ mode: "edit" });
        }}
      >
        Edit household packages
      </button>
    </>
  );
}

/** Read private packages on request only. Leaving the tab discards that
 * review and its pending work without disturbing ordinary pantry entries. */
export function PantryBarcode(pantry: Pantry) {
  const api = useApi();
  const { account } = useOutletContext<{ account: Schemas["Me"] | undefined }>();
  const { binding, block } = useGroceryAccess();
  const [panel, setPanel] = useState<Panel | "opening" | "expired">();
  // A review can refer to a previous unchecked item. A correction belongs
  // to the household Product and survives unrelated grocery changes.
  if (typeof panel === "object" && panel.scope !== pantry.scope) {
    if (panel.mode === "edit") {
      const { query } = panel;
      const current = pantry.items.some((item) => item.product === query.requestedProduct);
      setPanel({ ...panel, scope: pantry.scope, query: current ? query : { ...query, requestedProduct: "" } });
    } else setPanel(undefined);
  }
  function expire() {
    setPanel("expired");
  }
  const { pending, error, run, reset } = usePackageRequest(expire);

  useLayoutEffect(() => {
    function hide() {
      if (document.hidden)
        flushSync(() => {
          reset();
          setPanel(undefined);
        });
    }
    document.addEventListener("visibilitychange", hide);
    return () => {
      document.removeEventListener("visibilitychange", hide);
    };
  }, [reset]);

  function toggle() {
    if (!account?.id) return;
    if (panel) {
      reset();
      setPanel(undefined);
      return;
    }
    setPanel("opening");
    void run(
      (options) => api.GET("/api/v1/household/skus", options),
      (data) => {
        if (
          data.accountId !== account.id ||
          data.householdId !== pantry.household ||
          !/^[a-f0-9]{64}$/u.test(data.binding) ||
          (binding.current && binding.current !== data.binding) ||
          !belongsTo(data.snapshot, pantry.household)
        ) {
          block();
          return;
        }
        binding.current = data.binding;
        setPanel({ packages: data, mode: "lookup", scope: pantry.scope, query: { barcode: "", requestedProduct: "" } });
      },
      "Couldn't load household packages. Close and try again.",
    );
  }

  if (!account?.id) return null;
  return (
    <section className="pantry-barcode" aria-label="Barcode check">
      <button type="button" aria-expanded={!!panel} onClick={toggle}>
        {panel ? "Close barcode check" : "Check a barcode"}
      </button>
      {pending && <p role="status">Loading household packages…</p>}
      {error && <p role="alert">{error}</p>}
      {panel === "expired" && (
        <p role="alert">The package review changed. Close and reopen the barcode check to review it again.</p>
      )}
      {typeof panel === "object" && (
        <PackagePanel
          pantry={pantry}
          panel={panel}
          update={(changes) => {
            setPanel((current) => (typeof current === "object" ? { ...current, ...changes } : current));
          }}
          expire={expire}
        />
      )}
    </section>
  );
}
