import { useCallback, useContext, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { accessLost, privateCall } from "../api/client.ts";
import { SessionBlocked, useApi } from "../api/context.ts";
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
function Invite({ onAccessLost }: { onAccessLost: () => void }) {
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
        // Unmount the timing panel even if its own read or save is in flight.
        flushSync(onAccessLost);
        return;
      }
      if (response.ok && data !== undefined) {
        setToken(data.token);
        return undefined;
      }
      return "Couldn't make an invite link. Try again.";
    }, "Couldn't make an invite link. Try again.");

  return (
    <>
      <button type="button" onClick={() => void create()} disabled={creating}>
        Create invite link
      </button>
      {token === undefined ? null : (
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
  if (blocked)
    return (
      <Page title="Members">
        <p role="status">Reload to check your sign-in and household.</p>
      </Page>
    );
  return visit === null ? null : <Members key={visit} />;
}

function Members() {
  const api = useApi();
  const [lost, setLost] = useState(false);
  const household = useLoad(
    useCallback((signal: AbortSignal) => api.GET("/api/v1/household", privateCall(signal).options), [api]),
  );
  if (lost)
    return (
      <Page title="Members">
        <p role="alert">Couldn't make an invite link. Reload to check your sign-in and household.</p>
      </Page>
    );
  return (
    <Page title="Members">
      <Loaded load={household} failure={(status) => FAILURES[status]}>
        {(home) => (
          <>
            <h2>{home.name}</h2>
            <ul>
              {home.members.map((member) => (
                <li key={member.userId}>
                  {member.name} ({member.email}), {member.role}
                </li>
              ))}
            </ul>
            {home.role === "owner" ? (
              <Invite
                onAccessLost={() => {
                  setLost(true);
                }}
              />
            ) : null}
            <TimingConsent home={home} />
          </>
        )}
      </Loaded>
    </Page>
  );
}
