import { displayQuantity, isCanonicalQuantity, parseQuantity } from "@honestonions/recipe-schema";
import type { Middleware } from "openapi-fetch";
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type SubmitEvent,
} from "react";
import { flushSync } from "react-dom";
import { useBlocker } from "react-router";
import type { Schemas } from "../api/client.ts";
import { useApi } from "../api/context.ts";
import { useLoad } from "../api/useLoad.ts";
import { Loaded } from "./loaded.tsx";
import { useWrite } from "./useWrite.ts";

type Batches = Schemas["CookBatches"];
type Operation = Batches["operations"][number];
type Item = Operation["items"][number];
type Assignment = Schemas["CookBatchAssignment"];
type Draft = Pick<Operation, "from" | "assignments">;
type Close = { close: () => void };

const privateRequest = { mode: "same-origin", redirect: "error", cache: "no-store" } as const;
const keyOf = ({ path, slot }: Operation) => JSON.stringify([path, slot]);
const itemKey = ({ row, unit }: Item | Assignment) => `${row}/${unit}`;
const amount = (qty: string) => displayQuantity(parseQuantity(qty));

const zeroDemand = ({ plan, issues }: Operation) => !plan && issues.length === 0;

function Results(operation: Operation) {
  const { plan, issues } = operation;
  return (
    <>
      {plan && (
        <>
          <p>
            {amount(plan.demand)} · {plan.batches} {plan.batches === "1" ? "batch" : "batches"} · {plan.rounds}{" "}
            {plan.rounds === "1" ? "round" : "rounds"} minimum
          </p>
          <ul aria-label="Consumables">
            {plan.consumables.map(({ name, qty }, index) => (
              <li key={index}>
                {name} · {amount(qty)}
              </li>
            ))}
          </ul>
        </>
      )}
      {zeroDemand(operation) && <p>No batches needed.</p>}
      {issues.length > 0 && (
        <ul aria-label="Unresolved batch requirements">
          {issues.map((issue, index) => (
            <li key={index}>{issue}</li>
          ))}
        </ul>
      )}
    </>
  );
}

function validLimit({ usableCapacity }: Assignment) {
  const limit = usableCapacity?.trim();
  return !limit || (limit.length <= 256 && isCanonicalQuantity(limit));
}

function Assignments({
  operation,
  draft,
  edit,
  showPath,
}: {
  operation: Operation;
  draft: Draft | undefined;
  edit: (next: Draft) => void;
  showPath: boolean;
}) {
  const { items, sources, text, slot } = operation;
  const { from, assignments } = draft ?? operation;
  const rows = assignments.toSorted((a, b) => a.batch - b.batch);
  const needsItems = !!draft || rows.length > 0 || !zeroDemand(operation);
  function change(next: Assignment[]) {
    if (from) edit({ from, assignments: next });
  }

  function picker(index: number, current?: Assignment) {
    const batch = index + 1;
    return (
      <label>
        {current ? `Item for batch ${batch}` : `Add batch ${batch}`}
        <select
          value={current ? itemKey(current) : ""}
          onChange={(event) => {
            const selected = items.find((item) => itemKey(item) === event.target.value);
            if (!selected) return;
            // Changing the physical item also clears the previous item's limit.
            const next = { batch, row: selected.row, unit: selected.unit };
            change(current ? rows.with(index, next) : [...rows, next]);
          }}
        >
          <option value="" disabled>
            Choose an item
          </option>
          {items.map((item) => (
            <option key={itemKey(item)} value={itemKey(item)}>
              {item.name} (row {item.row + 1}, unit {item.unit + 1})
            </option>
          ))}
        </select>
      </label>
    );
  }

  return (
    <fieldset>
      <legend>
        {text} · {slot}
        {showPath && ` (${operation.path})`}
      </legend>
      <label>
        Scaled input
        <select
          value={from ?? ""}
          onChange={(event) => {
            edit({ from: event.target.value, assignments: [] });
          }}
        >
          <option value="">No input selected</option>
          {sources.map((source) => (
            <option key={source.from} value={source.from}>
              {source.name} · {source.amount ?? "amount unknown"}
              {sources.some(
                (other) => other !== source && other.name === source.name && other.amount === source.amount,
              ) && ` (${source.from})`}
            </option>
          ))}
        </select>
      </label>
      {needsItems && !items.length && (
        <p>This Cook’s confirmed kitchen has no matching items. Update the kitchen before starting a new Cook.</p>
      )}
      {needsItems && items.length > 0 && from && (
        <>
          {/* Keep the add selector in place so Tab moves to the new fill limit. */}
          {[...rows, undefined].map((assignment, index) => (
            <div key={index} className="batch-item">
              {picker(index, assignment)}
              {assignment && (
                <>
                  <label>
                    Usable fill limit for batch {assignment.batch}
                    <input
                      maxLength={256}
                      aria-invalid={!validLimit(assignment)}
                      value={assignment.usableCapacity ?? ""}
                      onChange={(event) => {
                        change(rows.with(index, { ...assignment, usableCapacity: event.target.value }));
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      change(rows.filter((row) => row !== assignment).map((row, i) => ({ ...row, batch: i + 1 })));
                    }}
                  >
                    Remove batch {assignment.batch}
                  </button>
                </>
              )}
            </div>
          ))}
        </>
      )}
      {!draft && <Results {...operation} />}
    </fieldset>
  );
}

const unavailable = "This Cook is unavailable or your account changed. Reload to check.";
const failed = "Couldn't confirm the save. Reopen batches to check.";

function BatchForm({ id, initial, close }: Close & { id: string; initial: Batches }) {
  const api = useApi();
  const [saved, setSaved] = useState(initial);
  const [edits, setEdits] = useState(new Map<string, Draft>());
  const [stale, setStale] = useState(false);
  const { saving, message, write } = useWrite();
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), []);

  const valid = [...edits.values()].every((draft) => draft.assignments.every(validLimit));
  const changed = edits.size > 0;

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!valid || !changed || stale || pending.current) return;
    const operations = saved.operations.flatMap((operation) => {
      const { from, assignments } = edits.get(keyOf(operation)) ?? operation;
      if (!from) return [];
      return [
        {
          path: operation.path,
          slot: operation.slot,
          from,
          assignments: assignments.map(({ batch, row, unit, usableCapacity }) => {
            const limit = usableCapacity?.trim();
            return { batch, row, unit, ...(limit ? { usableCapacity: limit } : {}) };
          }),
        },
      ];
    });
    const request = new AbortController();
    pending.current = request;
    void write(async () => {
      const { data, response } = await api.PUT("/api/v1/cooks/{id}/batches", {
        ...privateRequest,
        signal: request.signal,
        params: { path: { id } },
        body: { expected: saved.revision, operations },
      });
      if (request.signal.aborted) return;
      if (response.status === 409) {
        setStale(true);
        return "The batch assignments changed. Discard these edits and reopen batches to review.";
      }
      if (response.status === 422) return "Check the selected items and fill limits, then save again.";
      if (!data) return failed;
      setSaved(data);
      setEdits(new Map());
    }, failed).finally(() => {
      pending.current = null;
    });
  }

  return (
    <form className="cook-batches" autoComplete="off" onSubmit={submit}>
      <p>
        Choose the scaled input and one item for each full or partial batch. Enter each known usable fill limit with its
        unit. Leave unknown limits blank.
      </p>
      <p>
        The agenda uses saved quantities when you add groceries. Saving leaves existing groceries and the timeline
        unchanged.
      </p>
      <fieldset disabled={saving || stale}>
        {saved.operations.map((operation) => (
          <Assignments
            key={keyOf(operation)}
            operation={operation}
            draft={edits.get(keyOf(operation))}
            showPath={saved.operations.some(
              ({ path, slot, text }) => path !== operation.path && slot === operation.slot && text === operation.text,
            )}
            edit={(draft) => {
              setEdits(new Map(edits).set(keyOf(operation), draft));
            }}
          />
        ))}
        {!valid && <p role="alert">Use a number and unit separated by a space. Write fractions with a slash.</p>}
        <button type="submit" disabled={!changed || !valid}>
          Save batches
        </button>
      </fieldset>
      <button type="button" onClick={close} disabled={saving}>
        {changed ? "Discard changes" : "Close batches"}
      </button>
      {saving && <p role="status">Saving batches…</p>}
      {message && <p role="alert">{message}</p>}
      {!changed && saved !== initial && (
        <p role="status">
          Batch assignments saved.
          {saved.operations.some(({ issues }) => issues.length > 0) && " Some quantities are still unknown."}
        </p>
      )}
    </form>
  );
}

function BatchPanel({ id, close }: Close & { id: string }) {
  const api = useApi();
  const load = useLoad(
    useCallback(
      (signal: AbortSignal) =>
        api.GET("/api/v1/cooks/{id}/batches", {
          ...privateRequest,
          params: { path: { id } },
          signal,
        }),
      [api, id],
    ),
  );
  if (load.state === "ready" && load.data.confirmed && load.data.operations.length) {
    return <BatchForm initial={load.data} id={id} close={close} />;
  }
  return (
    <>
      <Loaded load={load} failure={() => "Couldn't load batches. Close and try again."}>
        {({ operations }) =>
          operations.length ? (
            <>
              <p>This Cook started without a confirmed kitchen. Confirm equipment before starting a new Cook.</p>
              {operations.map((operation) => (
                <div key={keyOf(operation)}>
                  <strong>
                    {operation.text} · {operation.slot}
                  </strong>
                  <Results {...operation} />
                </div>
              ))}
            </>
          ) : (
            <p>This Cook has no per-batch supplies.</p>
          )
        }
      </Loaded>
      <button type="button" onClick={close}>
        Close batches
      </button>
    </>
  );
}

const BatchAccess = createContext({ visit: 0, blocked: true });

/** All the editors on this page share access. Unmounting their readers and forms
 * aborts pending requests and removes private markup before a new visit. */
export function BatchVisit({ children }: { children: ReactNode }) {
  const api = useApi();
  const [visit, setVisit] = useState(0);
  const [blocked, setBlocked] = useState(false);

  useLayoutEffect(() => {
    // Observe this visit's requests before body parsing, including Cook refreshes,
    // events, replans, serving time changes and grocery additions.
    let active = true;
    const guard: Middleware = {
      onResponse({ schemaPath, response }) {
        if (!active) return;
        const cook = schemaPath.startsWith("/api/v1/cooks/") || schemaPath === "/api/v1/grocery/from-cook";
        if (response.status === 401 || response.status === 403 || (cook && response.status === 404)) {
          flushSync(() => {
            setBlocked(true);
          });
        }
      },
    };
    api.use(guard);
    return () => {
      // An in-flight request retains its own copy of the middleware list.
      active = false;
      api.eject(guard);
    };
  }, [api, visit]);

  const endVisit = useCallback(() => {
    flushSync(() => {
      setVisit((number) => number + 1);
    });
  }, []);
  // Two router transitions can leave and return before React commits either.
  useBlocker(({ currentLocation, nextLocation }) => {
    if (currentLocation.pathname !== nextLocation.pathname || currentLocation.search !== nextLocation.search)
      endVisit();
    return false;
  });
  useLayoutEffect(() => {
    function restore(event: PageTransitionEvent) {
      if (event.persisted) endVisit();
    }
    window.addEventListener("pagehide", endVisit);
    window.addEventListener("pageshow", restore);
    return () => {
      window.removeEventListener("pagehide", endVisit);
      window.removeEventListener("pageshow", restore);
    };
  }, [endVisit]);

  return <BatchAccess value={{ visit, blocked }}>{children}</BatchAccess>;
}

/** Load only the selected Cook. In the agenda the grocery action waits for the editor to close. */
export function CookBatches({
  id,
  title,
  disabled,
  children,
}: {
  id: string;
  title: string;
  disabled?: boolean;
  children?: ReactNode;
}) {
  const { visit, blocked } = useContext(BatchAccess);
  const [opened, setOpened] = useState<number>();
  return opened === visit ? (
    <section aria-label={`Batch assignments for ${title}`}>
      <h2>Batch assignments</h2>
      {blocked ? (
        <p role="alert">{unavailable}</p>
      ) : (
        <BatchPanel
          id={id}
          close={() => {
            setOpened(undefined);
          }}
        />
      )}
    </section>
  ) : (
    <>
      <button
        type="button"
        disabled={disabled || blocked}
        aria-label={`Plan batches for ${title}`}
        onClick={() => {
          setOpened(visit);
        }}
      >
        Plan batches
      </button>
      {children}
    </>
  );
}
