import { useState, type SubmitEvent } from "react";
import type { Schemas } from "../api/client.ts";
import { useApi } from "../api/context.ts";
import { useWrite } from "./useWrite.ts";

export function localDay(date: Date): string {
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function localMinute(date: Date) {
  // getTimezoneOffset() drops the seconds in some historical offsets.
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  return `${localDay(date)}T${hour}:${minute}`;
}

/** Read a local serving time or explain why the Cook can't use it. */
export function readServeTime(value: string): Date | string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999)
    return "Choose a valid local date and time.";
  // Date silently advances through a clock change that skips the requested minute.
  if (localMinute(date) !== value) return "That time doesn't exist in your time zone. Choose another time.";
  return date;
}

/** Move an unstarted meal without reloading the recipe at its current Ref. */
export function ServeTime(props: { cook: Schemas["AgendaCook"]; onSaved: (when: Date) => void }) {
  const [editing, setEditing] = useState(false);
  return editing ? (
    <ChangeTime
      {...props}
      cancel={() => {
        setEditing(false);
      }}
    />
  ) : (
    <button
      type="button"
      aria-label={`Reschedule ${props.cook.title}`}
      onClick={() => {
        setEditing(true);
      }}
    >
      Reschedule
    </button>
  );
}

function ChangeTime({
  cook,
  onSaved,
  cancel,
}: {
  cook: Schemas["AgendaCook"];
  onSaved: (when: Date) => void;
  cancel: () => void;
}) {
  const api = useApi();
  const { saving, message, write } = useWrite();
  const [value, setValue] = useState(() => localMinute(new Date(cook.serveBy)));
  const failed = "Couldn't change the serving time. Try again.";
  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    await write(async () => {
      const date = readServeTime(value);
      if (typeof date === "string") return date;
      const { response } = await api.PUT("/api/v1/cooks/{id}/serve-time", {
        params: { path: { id: cook.id } },
        body: { expected: cook.serveBy, serveBy: date.toISOString() },
      });
      if (response.status === 409)
        return "The serving time changed or this Cook already has events. Reload the agenda to check.";
      if (!response.ok) return failed;
      onSaved(date);
      return undefined;
    }, failed);
  }
  return (
    <form
      onSubmit={(event) => {
        void submit(event);
      }}
    >
      <label>
        Serve {cook.title} at{" "}
        <input
          type="datetime-local"
          required
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
          }}
          disabled={saving}
        />
      </label>
      <button type="submit" disabled={saving || value === localMinute(new Date(cook.serveBy))}>
        Save serving time
      </button>
      <button type="button" disabled={saving} onClick={cancel}>
        Cancel
      </button>
      {message && <p role="alert">{message}</p>}
    </form>
  );
}
