import {
  displayRational,
  formatQuantity,
  formatRational,
  isKitchen,
  isNamedUnit,
  ONE,
  parseLooseNumber,
  parseQuantity,
  UNITS,
  type Term,
} from "@honestonions/recipe-schema";
import { useId, useRef, useState } from "react";

const measures = [...UNITS.values()].filter(({ dimension }) => dimension === "mass" || dimension === "volume");

/** Keep the whole expression in Advanced unless every term is an exact count, weight or volume. */
function simpleTerms(amount: string): readonly Term[] | undefined {
  try {
    const { terms } = parseQuantity(amount);
    for (const { approx, bound, hi, unit } of terms) {
      if (approx || bound || hi) return undefined;
      if (unit && !isNamedUnit(unit) && !measures.some(({ code }) => code === unit)) return undefined;
    }
    return terms;
  } catch {
    // Rates and parameter references are amounts, but aren't quantities.
    return undefined;
  }
}

function withNumber(term: Term, text: string): Term | undefined {
  try {
    return { ...term, lo: parseLooseNumber(text) };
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
  const terms = simpleTerms(amount);
  const [advanced, setAdvanced] = useState(terms === undefined);
  const simple = advanced ? undefined : terms;
  const focusMeasure = useRef<number | undefined>(undefined);
  // The button that changes the view or the number of measures unmounts on click.
  const measureRef = (index: number) => (input: HTMLInputElement | null) => {
    if (input && focusMeasure.current === index) {
      focusMeasure.current = undefined;
      input.focus();
      input.select();
    }
  };
  // While any number is invalid, keep edits to its siblings here and leave the draft untouched.
  const [pending, setPending] = useState<readonly (Term | undefined)[]>();
  const commitMeasures = (next: readonly (Term | undefined)[]) => {
    if (next.every((part) => part !== undefined)) {
      setPending(undefined);
      onCommit(formatQuantity({ terms: next }));
    } else {
      setPending(next);
      onCommit(undefined);
    }
  };
  // Leaving a named unit keeps it available on this ingredient for this Product.
  const [remembered, setRemembered] = useState<ReadonlyMap<string, ReadonlySet<string>>>(new Map());
  const named = new Set(remembered.get(product));
  for (const { unit } of simple ?? []) {
    if (unit && isNamedUnit(unit)) named.add(unit);
  }
  const rememberUnits = () => {
    if (named.size > (remembered.get(product)?.size ?? 0)) {
      setRemembered(new Map(remembered).set(product, named));
    }
  };

  const toggle = (
    <button
      type="button"
      aria-label={`${simple ? "Advanced" : "Simple"} amount for ${id}`}
      disabled={bad || !terms}
      onClick={() => {
        rememberUnits();
        focusMeasure.current = 0;
        setAdvanced(!advanced);
      }}
    >
      {simple ? "Advanced" : "Simple"}
    </button>
  );

  return (
    <>
      {simple ? (
        simple.map((term, index) => {
          const number = index + 1;
          const suffix = simple.length > 1 ? ` ${number}` : "";
          const invalid = bad && pending?.[index] === undefined;
          // Remount the uncontrolled boxes on removal so a shifted measure gets its own value.
          return (
            <div className="editor-amount" key={`${simple.length}-${number}`}>
              <label>
                {`Amount${suffix} of ${id}`}
                <input
                  type="text"
                  ref={measureRef(index)}
                  aria-invalid={invalid}
                  aria-describedby={invalid ? error : undefined}
                  placeholder="e.g. 1 1/2"
                  defaultValue={isKitchen(term.lo) ? displayRational(term.lo) : formatRational(term.lo)}
                  onBlur={(event) => {
                    commitMeasures((pending ?? simple).with(index, withNumber(term, event.currentTarget.value)));
                  }}
                />
              </label>
              <label>
                {`Unit${suffix} for ${id}`}
                <select
                  disabled={bad}
                  value={term.unit ?? ""}
                  onChange={(event) => {
                    const unit = event.currentTarget.value;
                    rememberUnits();
                    const next = { approx: false, lo: term.lo, ...(unit ? { unit } : {}) };
                    commitMeasures(simple.with(index, next));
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
              {simple.length > 1 ? (
                <button
                  type="button"
                  aria-label={`Remove measure ${number} for ${id}`}
                  disabled={bad}
                  onClick={() => {
                    rememberUnits();
                    focusMeasure.current = Math.min(index, simple.length - 2);
                    commitMeasures(simple.toSpliced(index, 1));
                  }}
                >
                  Remove
                </button>
              ) : null}
              {index === simple.length - 1 ? (
                <>
                  <button
                    type="button"
                    aria-label={`Add measure for ${id}`}
                    disabled={bad}
                    onClick={() => {
                      focusMeasure.current = simple.length;
                      commitMeasures([...simple, { ...term, lo: ONE }]);
                    }}
                  >
                    Add measure
                  </button>
                  {toggle}
                </>
              ) : null}
            </div>
          );
        })
      ) : (
        <div className="editor-amount">
          <label>
            {`Amount of ${id}`}
            <input
              type="text"
              ref={measureRef(0)}
              aria-invalid={bad}
              aria-describedby={bad ? error : undefined}
              defaultValue={amount}
              onBlur={(event) => {
                onCommit(event.currentTarget.value);
              }}
            />
          </label>
          {toggle}
        </div>
      )}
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
