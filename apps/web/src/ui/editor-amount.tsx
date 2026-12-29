import { rateTerm } from "@honestonions/engines/core";
import {
  displayQuantity,
  displayRational,
  formatQuantity,
  formatRational,
  isCanonicalQuantity,
  isKitchen,
  isNamedUnit,
  parseLooseNumber,
  parseQuantity,
  parseRate,
  UNITS,
  type Implementation,
  type Node,
  type Quantity,
  type Rational,
  type Term,
} from "@honestonions/recipe-schema";
import { useId, useRef, useState } from "react";
import { amountOf, productOf, takesAmount } from "./draft.ts";

const measures = [...UNITS.values()].filter(
  ({ dimension }) => dimension === "mass" || dimension === "volume" || dimension === "length",
);
const NEW_COUNT = "new count";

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

/** Keep the whole expression in Advanced unless every term is a count, weight, volume or length. */
function editable(qty: Quantity): boolean {
  return qty.terms.every(({ unit }) => !unit || isNamedUnit(unit) || measures.some(({ code }) => code === unit));
}

/** A rate names a unit once, even if several params use it. A direct reference names a particular param. */
function amountChoices(node: Node, params: Implementation["params"]) {
  const rates = new Set<string>();
  const references = new Map<string, Quantity>();
  if (node.kind === "input" && node.per_batch) return { rates, references };
  for (const [name, param] of Object.entries(params)) {
    if (param.kind === "state" || !isCanonicalQuantity(param.default)) continue;
    const qty = parseQuantity(param.default);
    if (!editable(qty)) continue;
    const unit = rateTerm(qty)?.unit;
    if (unit && isNamedUnit(unit)) rates.add(unit);
    const ref = `$${name}`;
    if (takesAmount(node, ref)) references.set(ref, qty);
  }
  return { rates, references };
}

function amountFields(node: Node, params: Implementation["params"], amount: string) {
  const { rates, references } = amountChoices(node, params);
  const rate = parseRate(amount);
  const reference = references.get(amount);
  // A reference has no editable measures. Its exact default starts the amount if the author unlinks it.
  const qty = reference ?? rate?.qty ?? (amount.startsWith("$") ? undefined : parseQuantity(amount));
  const supported = qty !== undefined && editable(qty) && (!rate || rates.has(rate.per));
  return { amount, rates, references, rate, reference, qty: supported ? qty : undefined };
}

export type AmountFields = ReturnType<typeof amountFields> & { readonly named: ReadonlySet<string> };

/** Share only the Product's literal measures in Simple, never parameter defaults or rate denominators. */
export function editorAmounts({ nodes, params }: Implementation): ReadonlyMap<Node, AmountFields> {
  const amounts = new Map<Node, AmountFields>();
  const byProduct = new Map<string, Set<string>>();
  for (const node of nodes) {
    const product = productOf(node);
    const amount = amountOf(node);
    if (product === undefined || amount === undefined) continue;
    const fields = amountFields(node, params, amount);
    const named = byProduct.get(product) ?? new Set<string>();
    byProduct.set(product, named);
    if (fields.qty && !fields.reference) {
      for (const { unit } of fields.qty.terms) {
        if (unit && isNamedUnit(unit)) named.add(unit);
      }
    }
    amounts.set(node, { ...fields, named });
  }
  return amounts;
}

function withRate(qty: Quantity, per: string | undefined): string {
  const amount = formatQuantity(qty);
  return per ? `${amount} per ${per}` : amount;
}

function simpleMeasures({ terms }: Quantity): readonly Measure[] {
  return terms.map(({ approx, bound, lo, hi, unit }) => ({
    kind: hi ? "range" : (bound ?? "single"),
    approx,
    lo: numberText(lo),
    hi: hi ? numberText(hi) : undefined,
    unit: unit ?? "",
  }));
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

/** Name a count for this Product. Only a confirmed name replaces the previous unit. */
function NewCount(props: { readonly label: string; readonly onFinish: (unit?: string) => void }) {
  const { label, onFinish } = props;
  const error = useId();
  const input = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [touched, setTouched] = useState(false);
  const unit = `{${name.trim()}}`;
  const valid = isNamedUnit(unit);
  const invalid = touched && !valid;
  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (valid) onFinish(unit);
        else {
          setTouched(true);
          input.current?.focus();
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") onFinish();
      }}
    >
      <label>
        {`Count name${label}`}
        <input
          type="text"
          ref={input}
          autoFocus
          autoCapitalize="none"
          required
          placeholder="e.g. clove"
          value={name}
          aria-invalid={invalid}
          aria-describedby={invalid ? error : undefined}
          onChange={(event) => {
            setName(event.currentTarget.value);
          }}
          onBlur={() => {
            setTouched(true);
          }}
        />
      </label>
      <button type="submit" aria-label={`Use count${label}`}>
        Use count
      </button>{" "}
      <button
        type="button"
        aria-label={`Cancel count${label}`}
        onClick={() => {
          onFinish();
        }}
      >
        Cancel
      </button>
      {invalid ? (
        <p id={error} role="alert">
          Start with a lowercase letter. Use only a–z, 0–9 and hyphens.
        </p>
      ) : null}
    </form>
  );
}

export function EditorAmount(props: {
  readonly node: Node;
  readonly product: string;
  readonly fields: AmountFields;
  readonly bad: boolean;
  readonly onCommit: (qty: string | undefined) => void;
}) {
  const { node, product, fields, bad, onCommit } = props;
  const { amount, rates, references, rate, reference, qty } = fields;
  const id = node.id;
  const perBatch = node.kind === "input" && !!node.per_batch;
  const error = useId();
  const supported = qty !== undefined;
  const [advanced, setAdvanced] = useState(!supported);
  // A new count blocks saving until confirmed or cancelled, without putting a placeholder in the draft.
  const [naming, setNaming] = useState<number>();
  const focusMeasure = useRef<{ index: number; field: "lo" | "hi" | "unit" } | undefined>(undefined);
  // Follow view changes, added or removed measures and the new endpoint of a range.
  const measureRef =
    (index: number, field: "lo" | "hi" | "unit" = "lo") =>
    (input: HTMLInputElement | HTMLSelectElement | null) => {
      if (input && focusMeasure.current?.index === index && focusMeasure.current.field === field) {
        focusMeasure.current = undefined;
        input.focus();
        if (input instanceof HTMLInputElement) input.select();
      }
    };
  // While any number is invalid, keep edits to its siblings here and leave the draft untouched.
  const [pending, setPending] = useState<readonly Measure[]>();
  const simple = advanced || !supported ? undefined : (pending ?? (reference ? [] : simpleMeasures(qty)));
  const commitMeasures = (next: readonly Measure[]) => {
    const parts = next.map((measure) => checkMeasure(measure).term);
    if (parts.every((part) => part !== undefined)) {
      setPending(undefined);
      onCommit(withRate({ terms: parts }, rate?.per));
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

  const unitOptions = new Set([...named, ...fields.named]);
  const toggle = (
    <button
      type="button"
      aria-label={`${simple ? "Advanced" : "Simple"} amount for ${id}`}
      disabled={bad || !supported}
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
      {simple && qty && (rates.size > 0 || references.size > 0) ? (
        <div className="editor-amount">
          <label>
            {`Amount basis for ${id}`}
            <select
              ref={reference ? measureRef(0) : undefined}
              value={reference ? amount : (rate?.per ?? "")}
              disabled={bad}
              onChange={(event) => {
                rememberUnits();
                const basis = event.currentTarget.value;
                onCommit(references.has(basis) ? basis : withRate(qty, basis));
              }}
            >
              <option value="">Whole recipe</option>
              {[...rates].map((unit) => (
                <option key={unit} value={unit}>
                  Per {unit.slice(1, -1)}
                </option>
              ))}
              {[...references].map(([ref, value]) => (
                <option key={ref} value={ref}>
                  Use {ref.slice(1)} (default {displayQuantity(value)})
                </option>
              ))}
            </select>
          </label>
          {reference ? toggle : null}
        </div>
      ) : null}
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
          const changeUnit = (unit: string) => {
            rememberUnits();
            update({ unit });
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
                  disabled={naming !== undefined}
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
                  ref={measureRef(index, "unit")}
                  disabled={bad}
                  value={naming === index ? NEW_COUNT : measure.unit}
                  onChange={(event) => {
                    const unit = event.currentTarget.value;
                    if (unit === NEW_COUNT) {
                      setNaming(index);
                      onCommit(undefined);
                      return;
                    }
                    changeUnit(unit);
                  }}
                >
                  <option value="">Count</option>
                  {[...unitOptions].map((code) => (
                    <option key={code} value={code}>
                      {code.slice(1, -1)} (count)
                    </option>
                  ))}
                  {measures.map(({ code, singular }) => (
                    <option key={code} value={code}>
                      {code.endsWith("_us]") ? `US ${singular}` : code === "[oz_av]" ? "oz (weight)" : singular}
                    </option>
                  ))}
                  <option value={NEW_COUNT}>New named count…</option>
                </select>
              </label>
              {naming === index ? (
                <NewCount
                  key={product}
                  label={`${suffix} for ${id}`}
                  onFinish={(unit) => {
                    focusMeasure.current = { index, field: "unit" };
                    setNaming(undefined);
                    if (unit === undefined) onCommit(amount);
                    else changeUnit(unit);
                  }}
                />
              ) : null}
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
      {bad && !pending && naming === undefined ? (
        <p role="alert" id={error}>
          {perBatch ? "Enter one measure per batch, such as 1 or 1-2." : "That isn't a quantity we understand."}
        </p>
      ) : null}
    </>
  );
}
