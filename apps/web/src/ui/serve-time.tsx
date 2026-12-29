import { useState, type SubmitEvent } from "react";
import type { Schemas } from "../api/client.ts";
import { useApi } from "../api/context.ts";
import { useWrite } from "./useWrite.ts";

function localMinute(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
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
      const date = new Date(value);
      if (
        !Number.isFinite(date.getTime()) ||
        date.getUTCFullYear() < 1 ||
        date.getUTCFullYear() > 9999 ||
        localMinute(date) !== value
      )
        return "Choose a valid local date and time.";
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
