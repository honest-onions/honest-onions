import { useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { privateCall, type Schemas } from "../api/client.ts";
import { useApi } from "../api/context.ts";
import { useTiming } from "../api/timing.ts";
import { useWrite } from "./useWrite.ts";

const changed = "Your settings or sign-in changed. Reload to check your account and choices.";
const uncertain = "Couldn't confirm your timing choice. Reload to check before trying again.";

function failure(status: number) {
  if (status === 401) return "Sign in again to check your timing choices.";
  if (status === 403) return "Only a household owner can change household permission. Reload to check your role.";
  if (status === 404 || status === 409) return changed;
  return uncertain;
}

/** Another tab may sign in while this one is hidden. Remove the personal
 * choice immediately and recheck the original identity before displaying it. */
export function TimingConsent({ home }: { home: Schemas["Household"] }) {
  const [visible, setVisible] = useState(!document.hidden);
  useLayoutEffect(() => {
    function changed() {
      flushSync(() => {
        setVisible(!document.hidden);
      });
    }
    document.addEventListener("visibilitychange", changed);
    return () => {
      document.removeEventListener("visibilitychange", changed);
    };
  }, []);
  return visible ? <Choices home={home} /> : null;
}

/** Only this account's own choice is available, even to the household owner. */
function Choices({ home }: { home: Schemas["Household"] }) {
  const api = useApi();
  const { choice, read, account } = useTiming(home);
  const [saved, setSaved] = useState<Schemas["TimingConsent"]>();
  const { saving, message, write } = useWrite();
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), []);

  if (message) return <p role="alert">{message}</p>;
  if (choice.state === "loading") return <p role="status">Checking timing choices…</p>;
  if (choice.state === "failed" && choice.status === 401) return <p role="status">{failure(401)}</p>;
  if (choice.state !== "ready")
    return <p role="status">Private step timing is unavailable. Reload to check your account and choices.</p>;

  const { binding, household, personal } = saved ?? choice.data;
  function change(scope: "household" | "personal") {
    const setting = scope === "household" ? household : personal;
    if (pending.current || !setting || (scope === "household" && home.role !== "owner")) return;
    const request = new AbortController();
    pending.current = request;
    const enabled = !setting.enabled;
    void write(async () => {
      const { response, data } = await api.PUT("/api/v1/household/timing-consent", {
        ...privateCall(request.signal).options,
        body: { binding, scope, enabled, expected: setting.revision },
      });
      request.signal.throwIfAborted();
      if (!data) return failure(response.status);

      // Household permission can create or clear the separate personal choice.
      // Do not infer either setting, or show another session's reply.
      const refreshed = await read(request.signal, home);
      request.signal.throwIfAborted();
      if (refreshed.state !== "ready") return refreshed.state === "failed" ? failure(refreshed.status) : uncertain;
      const updated = refreshed.data[scope];
      if (updated?.revision !== data.revision || updated.enabled !== enabled) return changed;
      setSaved(refreshed.data);
    }, uncertain).finally(() => {
      pending.current = null;
    });
  }

  return (
    <section aria-labelledby="timing-heading">
      <h2 id="timing-heading">Private step timing</h2>
      <p>
        Timing is off by default. If you opt in, Honest Onions can link future step times to your account when you start
        a timer, start a step or mark it done. Timing stays in this household. Turning it off keeps your Cook history.
      </p>
      <h3>Household permission</h3>
      <p>
        Timing is {household.enabled ? "allowed" : "off"} for this household. Everyone, including the owner, must opt in
        separately. Turning off household timing removes everyone’s timing links and clears all personal choices.
      </p>
      {home.role === "owner" && (
        <button
          type="button"
          disabled={saving}
          onClick={() => {
            change("household");
          }}
        >
          {household.enabled ? "Turn off household timing" : "Allow household timing"}
        </button>
      )}
      <h3>My timing</h3>
      {personal ? (
        <>
          <p>
            {account?.email} · Timing is {personal.enabled ? "on" : "off"}. Opting out removes your timing links. Reopen
            a Cook after opting in to time new steps.
          </p>
          <button
            type="button"
            disabled={saving}
            onClick={() => {
              change("personal");
            }}
          >
            {personal.enabled ? "Stop timing my steps" : "Opt in to step timing"}
          </button>
        </>
      ) : (
        <p>Off. A household owner must allow timing before you can opt in.</p>
      )}
      {saving ? <p role="status">Saving timing choice…</p> : saved && <p role="status">Timing choice saved.</p>}
    </section>
  );
}
