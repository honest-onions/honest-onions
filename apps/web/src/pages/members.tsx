import { useCallback, useContext, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { accessLost, privateCall, type Schemas } from "../api/client.ts";
import { SessionBlocked, useApi } from "../api/context.ts";
import { useTiming } from "../api/timing.ts";
import { useLoad } from "../api/useLoad.ts";
import { Loaded } from "../ui/loaded.tsx";
import { Page } from "../ui/page.tsx";
import { TimingConsent } from "../ui/timing-consent.tsx";
import { usePageVisit } from "../ui/usePageVisit.ts";
import { useWrite } from "../ui/useWrite.ts";

const FAILURES: Readonly<Record<number, string>> = {
  401: "Sign in to see your household.",
  404: "You're not in a household yet.",
};

/** An owner's invite link, made on request; a cook is offered nothing here. */
function Invite({ checking, onAccessLost }: { checking: boolean; onAccessLost: (message: string) => void }) {
  const api = useApi();
  const [token, setToken] = useState<string>();
  const { saving: creating, message, write } = useWrite();
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), []);

  const create = () =>
    write(async () => {
      const request = new AbortController();
      pending.current = request;
      const { data, response } = await api.POST("/api/v1/household/invites", privateCall(request.signal).options);
      if (request.signal.aborted) return;
      if (accessLost(response.status)) {
        onAccessLost("Couldn't make an invite link. Reload to check your sign-in and household.");
        return;
      }
      if (response.ok && data !== undefined) {
        setToken(data.token);
        return undefined;
      }
      return "Couldn't make an invite link. Try again.";
    }, "Couldn't make an invite link. Try again.");

  // An owner may request a link as the session check starts. If the link
  // arrives first, wait for the check before showing it or offering another.
  return (
    <>
      <button type="button" onClick={() => void create()} disabled={creating || (checking && token !== undefined)}>
        Create invite link
      </button>
      {checking || token === undefined ? null : (
        <div>
          {/* The token follows `#`, so it stays out of a server's logs. */}
          <label>
            Invite link
            <input readOnly value={`${globalThis.location.origin}/invite#${token}`} />
          </label>
          <p>It works once, for 7 days.</p>
        </div>
      )}
      {message === undefined ? null : <p role="alert">{message}</p>}
    </>
  );
}

/** The household and who is in it. The pattern for a screen that reads from the API. */
export function MembersPage() {
  const visit = usePageVisit(true);
  const blocked = useContext(SessionBlocked);
  // Another tab can change the session. Drop the link and pending writes
  // immediately, then read the household and check the original identity again.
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
  if (blocked)
    return (
      <Page title="Members">
        <p role="status">Reload to check your sign-in and household.</p>
      </Page>
    );
  return visit === null || !visible ? null : <Members key={visit} />;
}

function Members() {
  const api = useApi();
  const [lost, setLost] = useState<string>();
  const household = useLoad(
    useCallback((signal: AbortSignal) => api.GET("/api/v1/household", privateCall(signal).options), [api]),
  );
  // Either form can discover a lost session. Close both forms and cancel
  // their pending work before any later response can update the page.
  function loseAccess(message: string) {
    flushSync(() => {
      setLost(message);
    });
  }
  return (
    <Page title="Members">
      {lost ? (
        <p role="alert">{lost}</p>
      ) : (
        <Loaded load={household} failure={(status) => FAILURES[status]}>
          {(home) => <Details home={home} onAccessLost={loseAccess} />}
        </Loaded>
      )}
    </Page>
  );
}

function Details({ home, onAccessLost }: { home: Schemas["Household"]; onAccessLost: (message: string) => void }) {
  const timing = useTiming(home);
  const { choice } = timing;
  const consent = <TimingConsent home={home} timing={timing} onAccessLost={onAccessLost} />;
  if (choice.state === "failed" && accessLost(choice.status)) return consent;
  return (
    <>
      <h2>{home.name}</h2>
      <ul>
        {home.members.map((member) => (
          <li key={member.userId}>
            {member.name} ({member.email}), {member.role}
          </li>
        ))}
      </ul>
      {home.role === "owner" && <Invite checking={choice.state === "loading"} onAccessLost={onAccessLost} />}
      {consent}
    </>
  );
}
