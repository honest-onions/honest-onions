import { stepPlaceholderPattern } from "@honestonions/engines/core";
import { draftStepWords } from "@honestonions/engines/render";
import type { Implementation, OpNode } from "@honestonions/recipe-schema";
import { Fragment, useRef, useState } from "react";
import { inputsOf } from "./editor-edges.ts";

/** Editable prose between references, including empty gaps before, between and after them. */
function segments(text: string) {
  let start = 0;
  const parts = [...text.matchAll(stepPlaceholderPattern())].map((match) => {
    const part = { start, end: match.index, id: match[1] };
    start = match.index + match[0].length;
    return part;
  });
  return [...parts, { start, end: text.length, id: undefined }];
}

/** A textarea represents both CRLF and CR as one LF. Edits to surrounding prose keep existing line endings. */
function storedProse(original: string, input: HTMLTextAreaElement, base: number) {
  const breaks = original.match(/\r\n?|\n/g);
  let line = 0;
  const value = input.value.replace(/\n/g, () => breaks?.[line++] ?? "\n");
  let start = input.selectionStart;
  let end = input.selectionEnd;
  for (const pair of value.matchAll(/\r\n/g)) {
    if (pair.index >= end) break;
    if (pair.index < start) start++;
    end++;
  }
  return { value, selection: { start: base + start, end: base + end } };
}

/** Connected inputs, other existing references, and declared states. Keep duplicate labels distinct. */
export function editorSteps(impl: Implementation, names: Readonly<Record<string, string>>) {
  if (impl.maturity === "L0")
    return { raw: true, label: (op: OpNode) => op.text, choices: () => new Map<string, string>() };
  const words = draftStepWords(impl, names);
  const states = Object.keys(impl.params).filter((id) => impl.params[id]?.kind === "state");
  const labels = new Map(impl.nodes.filter((n) => n.kind === "op").map((op) => [op, words(op)]));

  function choices(op: OpNode, at: number) {
    const ids = new Set([...inputsOf(op), ...states]);
    for (const [, id] of op.text.matchAll(stepPlaceholderPattern())) if (id) ids.add(id);
    const choices = new Map<string, string>();
    for (const id of ids) {
      const token = `{${id}}`;
      if (stepPlaceholderPattern().exec(token)?.[1] !== id) continue;
      const label = words(op, token, at);
      if (label !== token) choices.set(id, label);
    }
    const labelsOnly = [...choices.values()];
    for (const [id, label] of choices) {
      if (labelsOnly.indexOf(label) !== labelsOnly.lastIndexOf(label)) choices.set(id, `${label} (${id})`);
    }
    return choices;
  }

  return { raw: false, label: (op: OpNode) => labels.get(op) ?? words(op), choices };
}

export type EditorSteps = ReturnType<typeof editorSteps>;

function options(labels: ReadonlyMap<string, string>) {
  return [...labels].map(([id, label]) => (
    <option key={id} value={id}>
      {label}
    </option>
  ));
}

/** The text on either side of a reference can change without translating its label back to an ID. */
export function EditorStep({
  node,
  name,
  steps,
  onCommit,
}: {
  readonly node: OpNode;
  readonly name: string;
  readonly steps: EditorSteps;
  readonly onCommit: (node: OpNode, text: string) => void;
}) {
  const [advanced, setAdvanced] = useState(false);
  const [selection, setSelection] = useState<{ start: number; end: number }>();
  const focus = useRef<number | undefined>(undefined);
  const { text } = node;
  const parts = segments(steps.raw ? "" : text);
  const linked = !advanced && parts.length > 1;
  // Pasted text can become references on blur. Only replace a selection still inside one prose field.
  const range =
    selection && parts.some(({ start, end }) => start <= selection.start && selection.end <= end)
      ? selection
      : { start: text.length, end: text.length };
  const insertions = steps.choices(node, range.start);
  const [keys, setKeys] = useState(() => parts.map((_, index) => index));
  const nextKey = useRef(keys.length);
  const edit = (start: number, end: number, value: string) => {
    const next = text.slice(0, start) + value + text.slice(end);
    // A paste can add references during blur, while a click on an existing selector is in flight.
    // Keep each untouched selector's identity, even for repeated references to the same ingredient.
    const delta = segments(next).length - parts.length;
    if (delta && !steps.raw) {
      const index = parts.findIndex((part) => part.end >= start);
      const added = Array.from({ length: Math.max(0, delta) }, () => nextKey.current++);
      setKeys(keys.toSpliced(index, Math.max(0, -delta), ...added));
    }
    onCommit(node, next);
  };
  const box = (start: number, end: number, index: number) => {
    const value = text.slice(start, end);
    return (
      // The fragment follows the next reference. Bind the box to its previous reference too,
      // so a paste that leaves the same suffix cannot reuse a textarea containing the pasted token.
      <textarea
        key={`${keys[index - 1] ?? "first"}:${value}`}
        aria-label={linked ? `Text ${index + 1} of ${name}` : name}
        defaultValue={value}
        rows={linked ? 1 : 2}
        cols={linked ? Math.max(4, value.length + 1) : undefined}
        ref={(input) => {
          const position = focus.current;
          if (input && position !== undefined && start <= position && position <= end) {
            focus.current = undefined;
            const offset = text.slice(start, position).replace(/\r\n?/g, "\n").length;
            input.focus();
            input.setSelectionRange(offset, offset);
          }
        }}
        onSelect={(event) => {
          // The insertion menu can be read before the field blurs. A changed draft commits on blur.
          if (!insertions.size || advanced) return;
          const prose = storedProse(value, event.currentTarget, start);
          if (prose.value === value) setSelection(prose.selection);
        }}
        onBlur={(event) => {
          const prose = storedProse(value, event.currentTarget, start);
          setSelection(prose.selection);
          if (prose.value !== value) edit(start, end, prose.value);
        }}
      />
    );
  };
  const reference = (id: string, start: number, index: number) => {
    const choices = steps.choices(node, start);
    return (
      <select
        aria-label={`Reference ${index + 1} of ${name}`}
        value={id}
        onChange={(event) => {
          const next = event.currentTarget.value;
          setSelection(undefined);
          if (!next) focus.current = start;
          edit(start, start + id.length + 2, next ? `{${next}}` : "");
        }}
      >
        {choices.has(id) ? null : (
          <option disabled value={id}>
            Unresolved reference ({id})
          </option>
        )}
        {options(choices)}
        <option value="">Remove reference</option>
      </select>
    );
  };
  return (
    <>
      {linked ? (
        <>
          <p className="editor-step-preview">{steps.label(node)}</p>
          <div className="editor-step-parts" role="group" aria-label={name}>
            {parts.map(({ start, end, id }, index) => (
              <Fragment key={keys[index]}>
                {box(start, end, index)}
                {id === undefined ? null : reference(id, end, index)}
              </Fragment>
            ))}
          </div>
        </>
      ) : (
        <label>
          {name}
          {box(0, text.length, 0)}
        </label>
      )}
      {!advanced && insertions.size ? (
        <select
          aria-label={`Insert reference into ${name}`}
          value=""
          onChange={(event) => {
            const token = `{${event.currentTarget.value}}`;
            focus.current = range.start + token.length;
            setSelection(undefined);
            edit(range.start, range.end, token);
          }}
        >
          <option value="" disabled>
            Insert reference
          </option>
          {options(insertions)}
        </select>
      ) : null}
      {linked || advanced ? (
        <button
          type="button"
          aria-label={`${advanced ? "Simple" : "Advanced"} text for ${name}`}
          onClick={() => {
            setSelection(undefined);
            focus.current = 0;
            setAdvanced(!advanced);
          }}
        >
          {advanced ? "Simple" : "Advanced"}
        </button>
      ) : null}
    </>
  );
}
