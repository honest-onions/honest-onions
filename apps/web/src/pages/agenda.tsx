import { compareCodeUnits } from "@honestonions/engines/core";
import { useCallback, useState, type SubmitEvent } from "react";
import { Link, useSearchParams } from "react-router";
import type { Schemas } from "../api/client.ts";
import { useApi } from "../api/context.ts";
import { useLoad } from "../api/useLoad.ts";
import { Loaded } from "../ui/loaded.tsx";
import { Page } from "../ui/page.tsx";
import { ServeTime } from "../ui/serve-time.tsx";

type Interval = { from: string; until: string };

function localDay(date: Date): string {
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function midnight(value: string): Date | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return undefined;
  const date = new Date(`${value}T00:00:00`);
  return localDay(date) === value ? date : undefined;
}

/** Inclusive local dates become a half-open interval of instants. */
export function agendaInterval(from: string, to: string): Interval | undefined {
  const start = midnight(from);
  const end = midnight(to);
  if (start === undefined || end === undefined || start > end) return undefined;

  end.setDate(end.getDate() + 1);
  end.setHours(0, 0, 0, 0);
  if (start.getUTCFullYear() < 1 || end.getUTCFullYear() > 9999) return undefined;
  return { from: start.toISOString(), until: end.toISOString() };
}

function failureOf(status: number): string {
  if (status === 403) return "You don't have access to this household's agenda.";
  if (status === 422) return "Choose a valid date range.";
  return "Couldn't load the agenda. Try again.";
}

function MealGroceries({ id, title }: { id: string; title: string }) {
  const api = useApi();
  const [status, setStatus] = useState<"idle" | "adding" | "added" | "empty" | "failed" | "unavailable">("idle");
  async function add() {
    setStatus("adding");
    try {
      const { data, response } = await api.POST("/api/v1/grocery/from-cook", { body: { cook: id } });
      if (data) setStatus(data.ids.length ? "added" : "empty");
      else setStatus(response.status === 422 ? "unavailable" : "failed");
    } catch {
      setStatus("failed");
    }
  }
  return (
    <>
      <button
        type="button"
        aria-label={`Add to grocery list for ${title}`}
        disabled={status !== "idle" && status !== "failed"}
        onClick={() => {
          void add();
        }}
      >
        Add to grocery list
      </button>
      {status === "added" ? <p role="status">Added to your grocery list.</p> : null}
      {status === "empty" ? <p role="status">No groceries needed for this meal.</p> : null}
      {status === "failed" ? <p role="alert">Couldn't add to your grocery list. Try again.</p> : null}
      {status === "unavailable" ? <p role="alert">This meal has no usable shopping list.</p> : null}
    </>
  );
}

type AgendaProps = Interval & { onSaved: (date: Date) => void };

function AgendaResults({ from, until, onSaved }: AgendaProps) {
  const api = useApi();
  const load = useCallback(
    (signal: AbortSignal) =>
      api.GET("/api/v1/cooks", {
        params: { query: { from, until } },
        signal,
      }),
    [api, from, until],
  );
  const agenda = useLoad(load);

  return (
    <Loaded load={agenda} failure={failureOf}>
      {({ cooks }) => <Meals initial={cooks} from={from} until={until} onSaved={onSaved} />}
    </Loaded>
  );
}

function Meals({ initial, from, until, onSaved }: AgendaProps & { initial: Schemas["AgendaCook"][] }) {
  const [cooks, setCooks] = useState(initial);

  // Apply only the saved change so the other meals keep their drafts and grocery requests.
  function move(id: string, when: Date) {
    const serveBy = when.toISOString();
    setCooks((current) =>
      current
        .map((cook) => (cook.id === id ? { ...cook, serveBy } : cook))
        .filter((cook) => from <= cook.serveBy && cook.serveBy < until)
        .sort((a, b) => compareCodeUnits(a.serveBy, b.serveBy) || compareCodeUnits(a.id, b.id)),
    );
    onSaved(when);
  }
  return cooks.length === 0 ? (
    <p>No meals scheduled for these dates.</p>
  ) : (
    <ol aria-label="Scheduled meals">
      {cooks.map((cook) => (
        <li key={cook.id}>
          <time dateTime={cook.serveBy}>
            {new Date(cook.serveBy).toLocaleString(undefined, {
              dateStyle: "medium",
              timeStyle: "short",
            })}
          </time>{" "}
          <Link to={`/cooks/${cook.id}`}>{cook.title}</Link>
          <p>
            Version <code>{cook.version}</code>
          </p>
          {Object.entries(cook.amounts).map(([name, amount]) => (
            <p key={name}>{`${name}: ${amount}`}</p>
          ))}
          {Object.entries(cook.choose).map(([path, option]) => (
            <p key={path}>{`${path}: ${option}`}</p>
          ))}
          <MealGroceries id={cook.id} title={cook.title} />
          <ServeTime
            key={cook.serveBy}
            cook={cook}
            onSaved={(date) => {
              move(cook.id, date);
            }}
          />
        </li>
      ))}
    </ol>
  );
}

/** The household's scheduled meals, defaulting to seven local calendar days. */
export function AgendaPage() {
  const [saved, setSaved] = useState<Date>();
  const [search, setSearch] = useSearchParams();
  const [defaults] = useState(() => {
    const today = new Date();
    const last = new Date(today);
    last.setDate(last.getDate() + 6);
    return { from: localDay(today), to: localDay(last) };
  });

  const from = search.get("from") ?? defaults.from;
  const to = search.get("to") ?? defaults.to;
  const interval = agendaInterval(from, to);

  function apply(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const first = form.get("from");
    const last = form.get("to");
    if (typeof first === "string" && typeof last === "string") {
      setSaved(undefined);
      setSearch({ from: first, to: last });
    }
  }

  return (
    <Page title="Meal agenda">
      <p>Dates and serving times are in your local time zone.</p>
      <form key={`${from}/${to}`} onSubmit={apply}>
        <label>
          From
          <input type="date" name="from" required defaultValue={from} />
        </label>
        <label>
          Through
          <input type="date" name="to" required defaultValue={to} />
        </label>
        <button type="submit">Show meals</button>
      </form>
      {saved && <p role="status">Serving time changed to {saved.toLocaleString()}.</p>}
      {interval === undefined ? (
        <p role="alert">Choose valid dates with the end on or after the start.</p>
      ) : (
        <AgendaResults key={`${interval.from}/${interval.until}`} {...interval} onSaved={setSaved} />
      )}
    </Page>
  );
}
