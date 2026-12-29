import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Navigate, NavLink, Outlet, useLocation, useNavigate } from "react-router";
import { accessLost, privateCall } from "../api/client.ts";
import { SessionBlocked, useApi } from "../api/context.ts";
import { timingSession } from "../api/timing.ts";
import { useLoad } from "../api/useLoad.ts";
import { useWrite } from "./useWrite.ts";

const NAV = [
  { to: "/library", label: "Library" },
  { to: "/agenda", label: "Meal agenda" },
  { to: "/grocery", label: "Grocery" },
  { to: "/import", label: "Import" },
  { to: "/members", label: "Members" },
] as const;

/** The frame around every screen: a skip link, the navigation, the sign-out button, and the main landmark. */
export function Layout() {
  const api = useApi();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const session = useLoad(
    useCallback((signal: AbortSignal) => api.GET("/api/v1/me", privateCall(signal).options), [api]),
  );
  const timing = useMemo(() => timingSession(api, session), [api, session]);
  const [blocked, setBlocked] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), []);
  const { saving: signingOut, message, write } = useWrite();
  const main = useRef<HTMLElement>(null);
  const shown = useRef(pathname);
  // After a navigation (not the first load), move focus to the new screen, as a page load would.
  useEffect(() => {
    if (shown.current === pathname) return;
    shown.current = pathname;
    main.current?.focus();
  }, [pathname]);
  // Only a 401 means signed out: the server may fail for reasons that aren't the session's.
  if (session.state === "failed" && session.status === 401) return <Navigate to="/sign-in" replace />;

  const signOut = () =>
    write(async () => {
      const request = new AbortController();
      pending.current = request;
      const { response } = await api.POST("/api/auth/sign-out", {
        ...privateCall(request.signal, "status").options,
        body: {},
      });
      if (request.signal.aborted) return;
      // The screen may have changed since sign-out started. Clear the current
      // visit's private controls and prevent reuse in later visits in this shell.
      if (response.ok || accessLost(response.status)) {
        flushSync(() => {
          setBlocked(true);
        });
      }
      if (response.ok) {
        void navigate("/sign-in");
        return undefined;
      }
      return "Couldn't sign out. Try again.";
    }, "Couldn't sign out. Try again.");

  return (
    <div className="shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header>
        <p className="brand">Honest Onions</p>
        <button type="button" onClick={() => void signOut()} disabled={signingOut}>
          Sign out
        </button>
        {message === undefined ? null : <p role="alert">{message}</p>}
      </header>
      <nav aria-label="Main">
        <ul>
          {NAV.map(({ to, label }) => (
            <li key={to}>
              <NavLink to={to}>{label}</NavLink>
            </li>
          ))}
        </ul>
      </nav>
      <main id="main" ref={main} tabIndex={-1}>
        <SessionBlocked value={blocked}>
          {session.state === "loading" ? <p role="status">Loading…</p> : <Outlet context={timing} />}
        </SessionBlocked>
      </main>
    </div>
  );
}
