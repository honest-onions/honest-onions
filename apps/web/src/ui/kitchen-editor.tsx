import { useId, useRef, useState } from "react";
import { canServe, compareCodeUnits, resolveEquipment, type EquipmentRegistry } from "@honestonions/engines/core";
import { EquipmentItem, EquipmentSnapshot } from "@honestonions/recipe-schema";

interface KitchenEditorProps {
  readonly registry: EquipmentRegistry;
  readonly snapshot: EquipmentSnapshot;
  readonly requirements: readonly (string | readonly string[])[];
  readonly onConfirm: (snapshot: EquipmentSnapshot) => void;
  readonly onCancel: () => void;
}

interface Row {
  readonly key: number;
  readonly item: EquipmentItem;
  readonly initial: string;
  readonly text: string;
}

type Draft = readonly Row[];

function initialDraft(snapshot: EquipmentSnapshot, registry: EquipmentRegistry): Draft {
  return snapshot.items.map((item, key) => {
    const resolved = resolveEquipment({ ...snapshot, items: [item] }, registry);
    const count = resolved.items[0]?.count ?? item.count;
    const initial = count === undefined ? "" : String(count);
    return { key, item, initial, text: initial };
  });
}

function editedItem(row: Row): EquipmentItem | undefined {
  if (row.text === row.initial) return row.item;
  if (!/^[0-9]+$/u.test(row.text)) return undefined;

  const result = EquipmentItem.safeParse({
    ...row.item,
    count: Number(row.text),
  });
  return result.success ? result.data : undefined;
}

function preview(
  registry: EquipmentRegistry,
  kitchen: ReturnType<typeof resolveEquipment>,
  requirement: string | readonly string[],
): string {
  const options = typeof requirement === "string" ? [requirement] : requirement;
  const types = options.flatMap((id) => registry.types.get(id) ?? []);
  if (!types.length) return `Unknown requirement ${options.join(" or ")}`;
  const needs = types.filter((type) => !type.consumable);
  if (!needs.length) return `${types.map((type) => type.name).join(" or ")} is a consumable.`;

  const exact = needs.find((type) => kitchen.items.some((item) => item.type === type.id));
  if (exact) return `${exact.name} available`;
  const label = needs.map((type) => type.name).join(" or ");
  const substitute = kitchen.items.find((item) => needs.some((type) => canServe(registry, item.type, type.id)));
  if (!substitute) return `Missing ${label}`;

  const name = registry.types.get(substitute.type)?.name ?? substitute.type;
  return `Use ${name} for ${label}`;
}

/** Edit a private draft and return a fresh equipment snapshot on confirmation. */
export function KitchenEditor(props: KitchenEditorProps) {
  return <KitchenDraft key={JSON.stringify(props.snapshot)} {...props} />;
}

function KitchenDraft({ registry, snapshot, requirements, onConfirm, onCancel }: KitchenEditorProps) {
  const prefix = useId();
  const undo = useRef<HTMLButtonElement>(null);
  const [original] = useState(() => initialDraft(snapshot, registry));
  const [history, setHistory] = useState<readonly Draft[]>([]);
  const [selected, setSelected] = useState("");
  const rows = history[0] ?? original;
  const present = new Set(rows.map((row) => row.item.type));
  const additions = [...registry.types.values()]
    .filter((type) => !type.consumable && !present.has(type.id))
    .sort((a, b) => compareCodeUnits(a.name, b.name));
  const items = rows.map(editedItem);
  const valid = items.every((item) => item !== undefined);
  const kitchen = valid ? resolveEquipment({ ...snapshot, items }, registry) : undefined;
  const issues = [...registry.issues, ...(kitchen?.issues ?? [])];
  const ready = valid && issues.length === 0;

  function edit(next: Draft) {
    setHistory((previous) => [next, ...previous]);
  }

  function addItem() {
    if (!additions.some((type) => type.id === selected)) return;
    const [row] = initialDraft({ ...snapshot, items: [{ type: selected }] }, registry);
    if (!row) return;
    edit([...rows, { ...row, key: Math.max(-1, ...rows.map((item) => item.key)) + 1 }]);
    setSelected("");
  }

  function cancel() {
    setSelected("");
    setHistory([]);
    onCancel();
  }

  return (
    <form
      className="kitchen"
      aria-label="Kitchen equipment"
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready) return;
        onConfirm(EquipmentSnapshot.parse({ ...snapshot, items }));
      }}
    >
      <h2>{snapshot.name}</h2>
      <p>Enter a whole number of at least 1, or remove the item.</p>

      {requirements.length > 0 && (
        <section aria-label="Equipment preview">
          <h3>Equipment requirements</h3>
          <p>Check which types you have. Scheduling also checks quantities and capacity.</p>
          <div role="status">
            {ready && kitchen ? (
              <ul>
                {Array.from(new Set(requirements)).map((requirement) => (
                  <li key={String(requirement)}>{preview(registry, kitchen, requirement)}</li>
                ))}
              </ul>
            ) : (
              <p>Fix equipment errors to preview requirements.</p>
            )}
          </div>
        </section>
      )}

      <button
        ref={undo}
        type="button"
        aria-disabled={history.length === 0}
        onClick={() => {
          if (history.length > 0) {
            setSelected("");
            setHistory((previous) => previous.slice(1));
          }
        }}
      >
        Undo
      </button>

      <ul className="kitchen-items">
        {rows.map((row, index) => {
          const type = registry.types.get(row.item.type);
          const details = Object.entries(row.item.attributes ?? {})
            .map(([key, value]) => `${key} ${String(value)}`)
            .join(", ");
          const name = type?.name ?? row.item.type;
          const label = details ? `${name} (${details})` : name;
          const id = `${prefix}-${row.key}`;
          const invalid = items[index] === undefined;

          return (
            <li key={row.key}>
              <label htmlFor={id}>{label} count</label>
              <input
                id={id}
                type="text"
                inputMode="numeric"
                value={row.text}
                aria-invalid={invalid}
                aria-describedby={invalid ? `${id}-error` : undefined}
                onChange={(event) => {
                  const text = event.currentTarget.value;
                  edit(rows.map((current) => (current.key === row.key ? { ...current, text } : current)));
                }}
              />
              {invalid && (
                <span id={`${id}-error`} role="alert">
                  Enter a positive whole number.
                </span>
              )}
              <button
                type="button"
                aria-label={`Remove ${label}`}
                onClick={() => {
                  edit(rows.filter((current) => current.key !== row.key));
                  undo.current?.focus();
                }}
              >
                Remove
              </button>
            </li>
          );
        })}
      </ul>

      {issues.length > 0 && <p role="alert">{issues.join(". ")}</p>}

      {additions.length > 0 && (
        <div className="kitchen-add">
          <label htmlFor={`${prefix}-add`}>Equipment to add</label>
          <select
            id={`${prefix}-add`}
            value={selected}
            onChange={(event) => {
              setSelected(event.currentTarget.value);
            }}
          >
            <option value="">Select equipment</option>
            {additions.map((type) => (
              <option key={type.id} value={type.id}>
                {type.name}
              </option>
            ))}
          </select>
          <button type="button" disabled={!selected} onClick={addItem}>
            Add item
          </button>
        </div>
      )}

      <button type="submit" disabled={!ready}>
        Confirm kitchen
      </button>
      <button type="button" onClick={cancel}>
        Cancel
      </button>
    </form>
  );
}
