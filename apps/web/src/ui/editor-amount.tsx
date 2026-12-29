import {
  displayRational,
  formatQuantity,
  formatRational,
  isCanonicalQuantity,
  isKitchen,
  isNamedUnit,
  parseLooseNumber,
  parseQuantity,
  UNITS,
  type Rational,
  type Term,
} from "@honestonions/recipe-schema";
import { useId, useRef, useState } from "react";

const measures = [...UNITS.values()].filter(({ dimension }) => dimension === "mass" || dimension === "volume");

/** Text stays editable even when an endpoint is missing or a range is backwards. */
interface Measure {
  readonly kind: "single" | "range" | ">=" | "<=";
  readonly approx: boolean;
  readonly lo: string | undefined;
  readonly hi: string | undefined;
  readonly unit: string;
}

function numberText(n: Rational): string {
  return isKitchen(n) ? displayRational(n) : formatRational(n);
}

/** Keep the whole expression in Advanced unless every term is a count, weight or volume. */
function simpleMeasures(amount: string): readonly Measure[] | undefined {
  try {
    const { terms } = parseQuantity(amount);
    for (const { unit } of terms) {
      if (unit && !isNamedUnit(unit) && !measures.some(({ code }) => code === unit)) return undefined;
    }
    return terms.map(({ approx, bound, lo, hi, unit }) => ({
      kind: hi ? "range" : (bound ?? "single"),
      approx,
      lo: numberText(lo),
      hi: hi ? numberText(hi) : undefined,
      unit: unit ?? "",
    }));
  } catch {
    // Rates and parameter references are amounts, but aren't quantities.
    return undefined;
  }
}

function readNumber(text: string): Rational | undefined {
  try {
    return parseLooseNumber(text);
  } catch {
    return undefined;
  }
}

function checkMeasure({ kind, lo, hi, approx, unit }: Measure): {
  term?: Term;
  invalidLo?: boolean;
  invalidHi?: boolean;
  problem?: string;
} {
  // A new range blocks saving immediately. Wait for blur before reporting an empty box.
  if (kind === "range" && (lo === undefined || hi === undefined)) return {};
  const lower = readNumber(lo ?? "");
  const upper = kind === "range" ? readNumber(hi ?? "") : undefined;
  const invalidHi = kind === "range" && !upper;
  if (!lower || invalidHi) {
    return {
      invalidLo: !lower,
      invalidHi,
      problem: "Enter a number like 2, 0.5 or 1 1/2 and choose the unit separately.",
    };
  }
  const term: Term = {
    approx,
    lo: lower,
    ...(upper ? { hi: upper } : {}),
    ...(kind === ">=" || kind === "<=" ? { bound: kind } : {}),
    ...(unit ? { unit } : {}),
  };
  if (upper && !isCanonicalQuantity(formatQuantity({ terms: [term] }))) {
    return { invalidLo: true, invalidHi: true, problem: "The maximum must be greater than the minimum." };
  }
  return { term };
}

/** Keep the applicable endpoint when moving between a one-sided bound and a range. */
function changeKind(measure: Measure, kind: Measure["kind"]): Measure {
  if (kind === "range" && measure.kind === "<=") return { ...measure, kind, lo: undefined, hi: measure.lo };
  const lo = kind === "<=" ? measure.hi || measure.lo : measure.lo || measure.hi;
  return { ...measure, kind, lo, hi: undefined };
}

export function EditorAmount(props: {
  readonly id: string;
  readonly product: string;
  readonly perBatch: boolean;
  readonly amount: string;
  readonly bad: boolean;
  readonly onCommit: (qty: string | undefined) => void;
}) {
  const { id, product, perBatch, amount, bad, onCommit } = props;
  const error = useId();
  const terms = simpleMeasures(amount);
  const [advanced, setAdvanced] = useState(terms === undefined);
  const focusMeasure = useRef<{ index: number; field: "lo" | "hi" } | undefined>(undefined);
  // Follow view changes, added or removed measures and the new endpoint of a range.
  const measureRef =
    (index: number, field: "lo" | "hi" = "lo") =>
    (input: HTMLInputElement | null) => {
      if (input && focusMeasure.current?.index === index && focusMeasure.current.field === field) {
        focusMeasure.current = undefined;
        input.focus();
        input.select();
      }
    };
  // While any number is invalid, keep edits to its siblings here and leave the draft untouched.
  const [pending, setPending] = useState<readonly Measure[]>();
  const simple = advanced ? undefined : (pending ?? terms);
  const commitMeasures = (next: readonly Measure[]) => {
    const parts = next.map((measure) => checkMeasure(measure).term);
    if (parts.every((part) => part !== undefined)) {
      setPending(undefined);
      onCommit(formatQuantity({ terms: parts }));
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
        focusMeasure.current = { index: 0, field: "lo" };
        setAdvanced(!advanced);
      }}
    >
      {simple ? "Advanced" : "Simple"}
    </button>
  );

  return (
    <>
      {simple ? (
        simple.map((measure, index) => {
          const number = index + 1;
          const suffix = simple.length > 1 ? ` ${number}` : "";
          const range = measure.kind === "range";
          const check = pending && checkMeasure(measure);
          const errorId = `${error}-${number}`;
          const update = (change: Partial<Measure>) => {
            commitMeasures(simple.with(index, { ...measure, ...change }));
          };
          const numberBox = (field: "lo" | "hi", label: string) => {
            const invalid = (field === "lo" ? check?.invalidLo : check?.invalidHi) ?? false;
            return (
              <label key={`${measure.kind}-${field}`}>
                {`${label}${suffix} of ${id}`}
                <input
                  type="text"
                  size={10}
                  ref={measureRef(index, field)}
                  aria-invalid={invalid}
                  aria-describedby={invalid ? errorId : undefined}
                  placeholder="e.g. 1 1/2"
                  required={range}
                  defaultValue={measure[field] ?? ""}
                  onBlur={(event) => {
                    update({ [field]: event.currentTarget.value });
                  }}
                />
              </label>
            );
          };
          // Remount the uncontrolled boxes on removal so a shifted measure gets its own value.
          return (
            <div className="editor-amount" key={`${simple.length}-${number}`}>
              <label>
                {`Amount type${suffix} for ${id}`}
                <select
                  value={measure.kind}
                  disabled={bad && !(range && check && !check.term)}
                  onChange={(event) => {
                    const next = changeKind(measure, event.currentTarget.value as Measure["kind"]);
                    if (next.kind === "range") {
                      focusMeasure.current = { index, field: next.lo ? "hi" : "lo" };
                    }
                    update(next);
                  }}
                >
                  <option value="single">Single value</option>
                  <option value=">=">At least</option>
                  <option value="<=">At most</option>
                  <option value="range">Range</option>
                </select>
              </label>
              {numberBox("lo", range ? "Minimum" : "Amount")}
              {range ? numberBox("hi", "Maximum") : null}
              <label>
                {`Unit${suffix} for ${id}`}
                <select
                  disabled={bad}
                  value={measure.unit}
                  onChange={(event) => {
                    rememberUnits();
                    update({ unit: event.currentTarget.value });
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
              <label>
                {`Precision${suffix} of ${id}`}
                <select
                  disabled={bad}
                  value={measure.approx ? "approximate" : "exact"}
                  onChange={(event) => {
                    update({ approx: event.currentTarget.value === "approximate" });
                  }}
                >
                  <option value="exact">Exact</option>
                  <option value="approximate">Approximate</option>
                </select>
              </label>
              {simple.length > 1 ? (
                <button
                  type="button"
                  aria-label={`Remove measure ${number} for ${id}`}
                  disabled={bad}
                  onClick={() => {
                    rememberUnits();
                    focusMeasure.current = { index: Math.min(index, simple.length - 2), field: "lo" };
                    commitMeasures(simple.toSpliced(index, 1));
                  }}
                >
                  Remove
                </button>
              ) : null}
              {index === simple.length - 1 && !perBatch ? (
                <button
                  type="button"
                  aria-label={`Add measure for ${id}`}
                  disabled={bad}
                  onClick={() => {
                    focusMeasure.current = { index: simple.length, field: "lo" };
                    commitMeasures([
                      ...simple,
                      { kind: "single", approx: false, lo: "1", hi: undefined, unit: measure.unit },
                    ]);
                  }}
                >
                  Add measure
                </button>
              ) : null}
              {index === simple.length - 1 ? toggle : null}
              {check?.problem ? (
                <p role="alert" id={errorId}>
                  {check.problem}
                </p>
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
      {bad && !pending ? (
        <p role="alert" id={error}>
          {perBatch ? "Enter one measure per batch, such as 1 or 1-2." : "That isn't a quantity we understand."}
        </p>
      ) : null}
    </>
  );
}
