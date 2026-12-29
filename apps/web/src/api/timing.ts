import { useContext, useLayoutEffect, useState } from "react";
import { useOutletContext } from "react-router";
import { privateCall, type ApiClient, type Schemas } from "./client.ts";
import { SessionBlocked } from "./context.ts";
import type { Load } from "./useLoad.ts";

type Household = Schemas["Household"];
type Consent = Schemas["TimingConsent"];
type Choice =
  | { state: "ready"; data: Consent }
  | { state: "failed"; status: number }
  | { state: "unavailable"; binding: string | undefined };

const failed = (status: number) => ({ state: "failed", status }) as const;

function validSetting(value: Schemas["TimingSetting"] | null) {
  return typeof value?.enabled === "boolean" && typeof value.revision === "string" && value.revision !== "";
}

/** The shell's first account, household and signed-in session stay fixed until it
 * unmounts. A fresh visit reads new choices, never a replacement identity. */
export function timingSession(api: ApiClient, session: Load<Schemas["Me"]>) {
  const account = session.state === "ready" ? session.data : undefined;
  // A client without the identity endpoint can only record unlinked progress.
  // Never use this path for a failed sign-in or a lost membership.
  const legacy = session.state === "failed" && session.status === 404;
  let householdId: string | undefined;
  let binding: string | undefined;

  async function read(signal: AbortSignal, home?: Household): Promise<Choice> {
    if (!account?.id) return failed(session.state === "failed" ? session.status : 0);
    if (!home) {
      const { data, response } = await api.GET("/api/v1/household", privateCall(signal).options);
      signal.throwIfAborted();
      if (!data) return failed(response.status);
      home = data;
    }
    const member = home.members.find(({ userId }) => userId === account.id);
    if (!home.id || !member || member.role !== home.role || (householdId && householdId !== home.id))
      return failed(409);
    householdId = home.id;

    const call = privateCall(signal);
    const result = await api.GET("/api/v1/household/timing-consent", call.options).catch(() => undefined);
    signal.throwIfAborted();
    // A transient outage can still leave this household's ordinary progress
    // available. Retain any known binding, but never reuse a previous opt-in.
    if (call.status === 0 || call.status >= 500) return { state: "unavailable", binding };
    if (!result?.data) return failed(call.status);
    const { data } = result;
    if (
      data.accountId !== account.id ||
      data.householdId !== householdId ||
      typeof data.binding !== "string" ||
      !/^[a-f0-9]{64}$/u.test(data.binding) ||
      (binding && data.binding !== binding) ||
      !validSetting(data.household) ||
      (data.household.enabled ? !validSetting(data.personal) : data.personal !== null)
    )
      return failed(409);
    binding = data.binding;
    return { state: "ready", data };
  }

  return { account, legacy, read };
}

/** A settings read for this visit only. The Cook keeps this snapshot across
 * refreshes and never fetches authorization in response to a step action. */
export function useTiming(home?: Household) {
  const session = useOutletContext<ReturnType<typeof timingSession>>();
  const blocked = useContext(SessionBlocked);
  const [choice, setChoice] = useState<Choice | { state: "loading" | "legacy" }>({
    state: session.legacy ? "legacy" : "loading",
  });
  useLayoutEffect(() => {
    if (blocked || session.legacy) return;
    const request = new AbortController();
    void session.read(request.signal, home).then(
      (next) => {
        if (!request.signal.aborted) setChoice(next);
      },
      () => {
        if (!request.signal.aborted) setChoice(failed(0));
      },
    );
    return () => {
      request.abort();
    };
  }, [session, home, blocked]);
  return { account: session.account, read: session.read, choice: blocked ? failed(401) : choice };
}
