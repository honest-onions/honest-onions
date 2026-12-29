import { dependencies } from "@honestonions/engines/core";
import type { Implementation, Node } from "@honestonions/recipe-schema";
import type { Schemas } from "../api/client.ts";
import type { Review } from "../pages/edit.tsx";
import { actionOf, amountOf, labelOf, productOf, type Finding } from "./draft.ts";
import { EditorAmount } from "./editor-amount.tsx";

type Match = Schemas["ProductMatch"];

/** One node's section of the editor: its boxes, actions, and findings. */
export function EditorNode(props: {
  readonly node: Node;
  readonly names: Readonly<Record<string, string>>;
  readonly nodes: readonly Node[];
  readonly params: Implementation["params"];
  readonly settled: number;
  readonly bad: boolean;
  readonly ticked: boolean;
  readonly matches: readonly Match[];
  readonly findings: readonly Finding[];
  readonly review: Review | undefined;
  readonly inlineDisabled: boolean;
  readonly onToggle: (id: string) => void;
  readonly onCommitStep: (node: Node, text: string) => void;
  readonly onCommitAmount: (node: Node, qty: string | undefined) => void;
  readonly onSearch: (id: string, q: string) => Promise<void>;
  readonly onPick: (node: Node, product: string) => void;
  readonly onConnect: (from: string, to: string) => void;
  readonly onDisconnect: (from: string, to: string) => void;
  readonly onDrop: (id: string) => void;
  readonly onInline: (node: string) => Promise<void>;
}) {
  const { node, nodes, settled, bad, ticked, matches, findings, review, inlineDisabled } = props;
  const steps = nodes.filter((other) => other.kind === "op");
  const nameOf = (id: string) => {
    const index = steps.findIndex((step) => step.id === id);
    const step = steps[index];
    if (!step) return id;
    const action = actionOf(step);
    return `Step ${String(index + 1)}${action ? " (" + action + ")" : ""}`;
  };
  const name = nameOf(node.id);
  const amount = amountOf(node);
  const product = productOf(node);
  return (
    <section aria-label={name} className="editor-node">
      {review === undefined ? (
        <label className="editor-select">
          <input
            type="checkbox"
            checked={ticked}
            onChange={() => {
              props.onToggle(node.id);
            }}
          />
          {`Select ${name}`}
        </label>
      ) : (
        <button
          type="button"
          aria-pressed={review.selected === node.id}
          onClick={() => {
            review.onSelect(node.id);
          }}
        >
          {`Show source for ${name}`}
        </button>
      )}
      {review !== undefined && node.provenance?.inferred === true ? (
        <p className="review-inferred">Added by the conversion</p>
      ) : null}
      {node.kind === "op" ? (
        <label>
          {name}
          <textarea
            key={settled}
            defaultValue={node.text}
            onBlur={(event) => {
              props.onCommitStep(node, event.currentTarget.value);
            }}
          />
        </label>
      ) : null}
      {product === undefined ? null : (
        <>
          <p className="editor-product">{labelOf(node, props.names)}</p>
          {node.kind === "input" && node.per_batch ? <p>Amount per {node.per_batch} batch</p> : null}
          {amount === undefined ? null : (
            <EditorAmount
              key={settled}
              node={node}
              params={props.params}
              product={product}
              amount={amount}
              bad={bad}
              onCommit={(qty) => {
                props.onCommitAmount(node, qty);
              }}
            />
          )}
          <label>
            {`Search products for ${node.id}`}
            <input
              type="text"
              onChange={(event) => {
                void props.onSearch(node.id, event.target.value);
              }}
            />
          </label>
          {matches.map((match) => (
            <button
              key={match.id}
              type="button"
              onClick={() => {
                props.onPick(node, match.id);
              }}
            >
              {match.name}
            </button>
          ))}
        </>
      )}
      {review === undefined && node.kind === "use" && "implementation" in node.select ? (
        <button
          type="button"
          disabled={inlineDisabled}
          onClick={() => {
            void props.onInline(node.id);
          }}
        >
          {`Inline ${node.id}`}
        </button>
      ) : null}
      <div className="editor-node-actions">
        <button
          type="button"
          onClick={() => {
            props.onDrop(node.id);
          }}
        >
          {`Delete ${name}`}
        </button>
        {[...new Set(dependencies(node))].map((from) => (
          <button
            key={from}
            type="button"
            onClick={() => {
              props.onDisconnect(from, node.id);
            }}
          >
            {`Remove ${nameOf(from)} from ${name}`}
          </button>
        ))}
      </div>
      {node.kind === "op" || node.kind === "discard" ? (
        <label>
          {`Add an input to ${name}`}
          <select
            value=""
            onChange={(event) => {
              props.onConnect(event.target.value, node.id);
            }}
          >
            <option value="">Choose a node</option>
            {nodes
              .filter((other) => other.id !== node.id && !dependencies(node).includes(other.id))
              .map((other) => (
                <option key={other.id} value={other.id}>
                  {labelOf(other, props.names)}
                </option>
              ))}
          </select>
        </label>
      ) : null}
      {findings.map((finding) => (
        <p key={`${finding.rule}:${finding.at}:${finding.message}`} className="editor-finding">
          {finding.message}
        </p>
      ))}
    </section>
  );
}
