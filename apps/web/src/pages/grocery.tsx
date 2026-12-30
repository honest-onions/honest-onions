import type { Middleware } from "openapi-fetch";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type SubmitEvent,
} from "react";
import { flushSync } from "react-dom";
import type { Schemas } from "../api/client.ts";
import { SessionBlocked, useApi } from "../api/context.ts";
import { useLoad } from "../api/useLoad.ts";
import { GroceryAccess, useGroceryAccess } from "../ui/household-packages.ts";
import { Loaded } from "../ui/loaded.tsx";
import { Page } from "../ui/page.tsx";
import { PantryPreview, PantryPurchase } from "../ui/pantry-preview.tsx";
import { usePageVisit } from "../ui/usePageVisit.ts";
import { useWrite } from "../ui/useWrite.ts";

type Item = Schemas["GroceryItem"];

/** How often the list looks for what the rest of the household added while shopping. */
const REFRESH_MS = 30_000;

/** What a write that didn't save says; it is the same for every one. */
const FAILED_WRITE = "That didn't save. Try again.";
const accessChanged = "Reload to check your sign-in and household.";

/** The words for a list that can't be shown; anything else keeps `Loaded`'s default. */
function failureOf(status: number): string | undefined {
  if (status === 404) return "You're not in a household yet.";
  return undefined;
}

/** One line: the item's own words, then the amounts its recipes call for, in the API's strings. */
function lineOf(item: Item): string {
  const amounts = [...item.totals, ...item.unquantified];
  return amounts.length === 0 ? item.text : `${item.text}: ${amounts.join(", ")}`;
}

/** Only this button's request controls its pending state. Any fresh list dismisses the whole warning. */
function RefreshWarning({ earlier, refresh }: { earlier: boolean; refresh: () => Promise<void> }) {
  const [pending, setPending] = useState(false);
  const retry = async () => {
    setPending(true);
    await refresh();
    setPending(false);
  };
  return (
    <>
      <p role="alert">
        {earlier ? "An earlier change was saved" : "Your change was saved"}, but the grocery list may be out of date.
      </p>
      <button
        type="button"
        disabled={pending}
        onClick={() => {
          void retry();
        }}
      >
        {pending ? "Refreshing…" : "Refresh list"}
      </button>
    </>
  );
}

/** The list itself: every item, the box for a new one, and the button that clears what's bought. */
function Items({
  household,
  items,
  onSaved,
  retry,
}: {
  household: string;
  items: readonly Item[];
  onSaved: () => Promise<void>;
  retry: (() => Promise<void>) | undefined;
}) {
  const api = useApi();
  const [typed, setTyped] = useState("");
  // Retyping the same words can start another item.
  const edits = useRef(0);
  const { saving, message, write } = useWrite();
  const { block } = useGroceryAccess();

  // Even a background refresh can revoke access while a package review or
  // balance edit is open. Discard this list before reading any error body.
  useLayoutEffect(() => {
    let active = true;
    const guard: Middleware = {
      onResponse({ schemaPath, response, request }) {
        // Package requests check their own cancellation signals before
        // reporting access loss. A superseded lookup cannot revoke this visit.
        if (!active || request.signal.aborted || schemaPath.startsWith("/api/v1/household/skus")) return;
        const member =
          schemaPath === "/api/v1/grocery" ||
          schemaPath === "/api/v1/grocery/clear-checked" ||
          (request.method === "GET" && schemaPath === "/api/v1/household/pantry");
        if (response.status === 401 || response.status === 403 || (member && response.status === 404)) block();
      },
    };
    api.use(guard);
    return () => {
      active = false;
      api.eject(guard);
    };
  }, [api, block]);

  // Aisle-like categories come from Products, which have none yet, so the list is alphabetical.
  const sorted = useMemo(() => [...items].sort((a, b) => a.text.localeCompare(b.text)), [items]);
  const clearable = items.some((item) => item.checked);

  /**
   * Runs one write and then rereads the list. A refused write says so and leaves the page as it was, which
   * is why nothing is drawn from the write itself.
   */
  const save = (send: () => Promise<Response>, saved?: () => void) =>
    write(async () => {
      const response = await send();
      if (!response.ok) return FAILED_WRITE;
      saved?.();
      await onSaved();
      return undefined;
    }, FAILED_WRITE);

  const tick = (item: Item, checked: boolean) =>
    save(
      async () =>
        (await api.PATCH("/api/v1/grocery/{id}", { params: { path: { id: item.id } }, body: { checked } })).response,
    );

  const add = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = typed.trim();
    // A direct form submission can bypass the disabled Add button.
    if (saving || text === "") return;
    const submittedEdit = edits.current;
    await save(
      async () => (await api.POST("/api/v1/grocery", { body: { text } })).response,
      () => {
        if (edits.current === submittedEdit) setTyped("");
      },
    );
  };

  const clear = () => save(async () => (await api.POST("/api/v1/grocery/clear-checked")).response);

  return (
    <>
      {retry && <RefreshWarning earlier={saving || message !== undefined} refresh={retry} />}
      <PantryPreview household={household} items={sorted}>
        {(purchases) => (
          <section aria-label="Items">
            {sorted.length === 0 ? (
              <p>Your list is empty.</p>
            ) : (
              <ul className="grocery">
                {sorted.map((item) => {
                  const purchase = purchases?.get(item.id);
                  return (
                    <li key={item.id}>
                      <label className={item.checked ? "grocery-item checked" : "grocery-item"}>
                        <input
                          type="checkbox"
                          checked={item.checked}
                          disabled={saving || purchase === null}
                          onChange={(event) => {
                            void tick(item, event.target.checked);
                          }}
                        />
                        {purchase === undefined ? (
                          lineOf(item)
                        ) : (
                          <PantryPurchase text={item.text} purchase={purchase} />
                        )}
                      </label>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}
      </PantryPreview>
      <form
        onSubmit={(event) => {
          void add(event);
        }}
      >
        <label>
          Add an item
          <input
            value={typed}
            onChange={(event) => {
              edits.current += 1;
              setTyped(event.target.value);
            }}
          />
        </label>
        <button type="submit" disabled={saving}>
          Add
        </button>
      </form>
      {clearable ? (
        <button
          type="button"
          disabled={saving}
          onClick={() => {
            void clear();
          }}
        >
          Clear checked
        </button>
      ) : null}
      {message === undefined ? null : <p role="alert">{message}</p>}
    </>
  );
}

/**
 * The household's grocery list. It rereads itself on a timer, on focus, and when the page comes back into
 * view, so two people shopping from two phones see one list; a refetch never blanks what's shown.
 */
export function GroceryPage() {
  const visit = usePageVisit(true);
  return visit === null ? null : <GroceryVisit key={visit} />;
}

function GroceryVisit() {
  const blocked = useContext(SessionBlocked);
  const [lost, setLost] = useState(false);
  const binding = useRef<string>(undefined);
  const block = useCallback(() => {
    flushSync(() => {
      setLost(true);
    });
  }, []);
  if (blocked || lost)
    return (
      <Page title="Grocery list">
        <p role="alert">{accessChanged}</p>
      </Page>
    );
  return (
    <GroceryAccess value={{ binding, block }}>
      <GroceryList />
    </GroceryAccess>
  );
}

function GroceryList() {
  const api = useApi();
  const first = useLoad(useCallback((signal: AbortSignal) => api.GET("/api/v1/grocery", { signal }), [api]));
  // Keep the initial loading or error message until a refresh succeeds.
  const [refreshed, setRefreshed] = useState<typeof first>();
  const [stale, setStale] = useState(false);
  // The first read after a save can confirm it, but only once that read succeeds.
  const sent = useRef(0);
  const afterSave = useRef(0);
  const shown = useRef(0);

  const refresh = useCallback(
    async (reason: "saved" | "read" = "read") => {
      const request = ++sent.current;
      if (reason === "saved") afterSave.current = request;
      try {
        const { data, response } = await api.GET("/api/v1/grocery");
        if (response.ok && data !== undefined) {
          if (request < afterSave.current || request < shown.current) return;
          shown.current = request;
          setRefreshed({ state: "ready", data });
          setStale(false);
          return;
        }
      } catch {
        // A failed read leaves the last list on screen.
      }
      // Only warn for a saved change that no concurrent read has confirmed.
      if (reason === "saved" && request === afterSave.current && shown.current < request) setStale(true);
    },
    [api],
  );

  useEffect(() => {
    const look = () => {
      void refresh();
    };
    // A page that comes back into view was away while the rest of the household shopped.
    const visible = () => {
      if (document.visibilityState === "visible") look();
    };
    const interval = setInterval(look, REFRESH_MS);
    window.addEventListener("focus", look);
    document.addEventListener("visibilitychange", visible);
    return () => {
      clearInterval(interval);
      window.removeEventListener("focus", look);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [refresh]);

  return (
    <Page title="Grocery list">
      <Loaded load={refreshed ?? first} failure={failureOf}>
        {(loaded) => (
          <Items
            key={loaded.household}
            household={loaded.household}
            items={loaded.items}
            onSaved={() => refresh("saved")}
            retry={stale ? refresh : undefined}
          />
        )}
      </Loaded>
    </Page>
  );
}
