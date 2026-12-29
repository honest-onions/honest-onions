import {
  displayRational,
  formatQuantity,
  formatRational,
  isKitchen,
  isNamedUnit,
  parseLooseNumber,
  parseQuantity,
  UNITS,
  type Term,
} from "@honestonions/recipe-schema";
import { useId, useState } from "react";

const measures = [...UNITS.values()].filter(({ dimension }) => dimension === "mass" || dimension === "volume");

/** A simple editor can only represent one exact count, weight or volume. Never flatten an expression. */
function simpleTerm(amount: string): Term | undefined {
  try {
    const { terms } = parseQuantity(amount);
    const [term] = terms;
    if (terms.length !== 1 || !term || term.approx || term.bound || term.hi) return undefined;
    if (!term.unit || isNamedUnit(term.unit) || measures.some(({ code }) => code === term.unit)) return term;
  } catch {
    // Rates and parameter references are amounts, but aren't quantities.
  }
  return undefined;
}

function amountWithNumber(text: string, term: Term): string | undefined {
  try {
    return formatQuantity({ terms: [{ ...term, lo: parseLooseNumber(text) }] });
  } catch {
    return undefined;
  }
}

export function EditorAmount(props: {
  readonly id: string;
  readonly product: string;
  readonly amount: string;
  readonly bad: boolean;
  readonly onCommit: (qty: string | undefined) => void;
}) {
  const { id, product, amount, bad, onCommit } = props;
  const error = useId();
  const term = simpleTerm(amount);
  const [advanced, setAdvanced] = useState(term === undefined);
  const simple = advanced ? undefined : term;
  const unit = simple?.unit;
  // Leaving a named unit via either control keeps it available on this ingredient for this Product.
  const [remembered, setRemembered] = useState<ReadonlyMap<string, ReadonlySet<string>>>(new Map());
  const named = new Set(remembered.get(product));
  if (unit && isNamedUnit(unit)) named.add(unit);
  const rememberUnit = () => {
    if (named.size > (remembered.get(product)?.size ?? 0)) {
      setRemembered(new Map(remembered).set(product, named));
    }
  };
  return (
    <>
      <div className="editor-amount">
        <label>
          {`Amount of ${id}`}
          <input
            key={simple ? "number" : "expression"}
            type="text"
            aria-invalid={bad}
            aria-describedby={bad ? error : undefined}
            placeholder={simple ? "e.g. 1 1/2" : undefined}
            defaultValue={
              simple ? (isKitchen(simple.lo) ? displayRational(simple.lo) : formatRational(simple.lo)) : amount
            }
            onBlur={(event) => {
              const text = event.currentTarget.value;
              onCommit(simple ? amountWithNumber(text, simple) : text);
            }}
          />
        </label>
        {simple ? (
          <label>
            {`Unit for ${id}`}
            <select
              disabled={bad}
              value={unit ?? ""}
              onChange={(event) => {
                const next = event.currentTarget.value;
                rememberUnit();
                onCommit(
                  formatQuantity({ terms: [{ approx: false, lo: simple.lo, ...(next ? { unit: next } : {}) }] }),
                );
              }}
            >
              <option value="">Count</option>
              {[...named].map((code) => (
                <option key={code} value={code}>
                  {code.slice(1, -1)} (count)
                </option>
              ))}
              {measures.map(({ code, singular }) => (
                <option key={code} value={code}>
                  {code.endsWith("_us]") ? `US ${singular}` : code === "[oz_av]" ? "oz (weight)" : singular}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <button
          type="button"
          aria-label={`${simple ? "Advanced" : "Simple"} amount for ${id}`}
          disabled={bad || !term}
          onClick={() => {
            rememberUnit();
            setAdvanced(!advanced);
          }}
        >
          {simple ? "Advanced" : "Simple"}
        </button>
      </div>
      {bad ? (
        <p role="alert" id={error}>
          {simple
            ? "Enter a number like 2, 0.5 or 1 1/2 and choose the unit separately."
            : "That isn't a quantity we understand."}
        </p>
      ) : null}
    </>
  );
}
