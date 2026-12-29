import { syncScopeSchema } from "@honestonions/household-sync/grocery";
import { parseStrictJson } from "@honestonions/recipe-schema";
import type { SessionTransport, VerifyOnline } from "./expo-store.native.ts";

const scopePath = "/api/v1/sync/scope";
const identity = syncScopeSchema();
type ScopeRequest = {
  method: "GET";
  cache: "no-store";
  redirect: "error";
  headers: { Accept: "application/json"; "Cache-Control": "no-cache, no-store" };
};

/** The caller fixes the server and supplies its authenticated HTTP session. */
export type SignedInTransport = (
  ...request: [path: typeof scopePath, request: ScopeRequest] | Parameters<SessionTransport>
) => Promise<Pick<Response, "status" | "redirected" | "headers" | "text">>;

/** Use the same authorized transport for verification and both scoped sync APIs. */
export function verifySession(serverKey: string, send: SignedInTransport): VerifyOnline {
  return async (requestedKey) => {
    if (requestedKey !== serverKey) throw new Error("Wrong server");
    try {
      const response = await send(scopePath, {
        method: "GET",
        cache: "no-store",
        redirect: "error",
        headers: { Accept: "application/json", "Cache-Control": "no-cache, no-store" },
      });
      const type = response.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase();
      const controls = response.headers.get("Cache-Control")?.trim().toLowerCase();
      // Require an explicit false from the native HTTP bridge.
      const redirected: unknown = response.redirected;
      if (response.status === 200 && redirected === false && type === "application/json" && controls === "no-store") {
        const scope = identity.parse(parseStrictJson(await response.text()));
        if (scope.account.trim() && !scope.account.includes("\0")) return { serverKey, scope, send };
      }
    } catch {
      // Don't expose transport errors or fields from a malformed identity response.
    }
    throw new Error("Could not verify session");
  };
}
