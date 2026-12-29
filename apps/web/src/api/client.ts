import createClient, { type Client, type ClientOptions, type Middleware } from "openapi-fetch";
import type { AuthPaths } from "./auth-paths.ts";
import type { components, paths } from "./schema.ts";

export type ApiClient = Client<paths & AuthPaths>;
export type Schemas = components["schemas"];

/** Keep private reads and writes on this origin and out of the browser cache. */
export const privateRequest = { mode: "same-origin", redirect: "error", cache: "no-store" } as const;

/** For endpoints that use only the status on failure. Stop downloading the
 * unused body before openapi-fetch tries to read it. Preserve the real status
 * for other response guards, even when the body stalls or the stream breaks. */
export function privateCall(signal: AbortSignal, read: "success" | "status" = "success") {
  const transport = new AbortController();
  let status = 0;
  const headers: Middleware = {
    onResponse({ response }) {
      status = response.status;
      if (response.ok && read === "success") return;
      transport.abort();
      return new Response(null, { status });
    },
  };
  return {
    options: { ...privateRequest, signal: AbortSignal.any([signal, transport.signal]), middleware: [headers] },
    get status() {
      return status;
    },
  };
}

export function accessLost(status: number) {
  return [401, 403, 404, 409].includes(status);
}

/** A typed client for this origin's API. Tests pass their own `fetch`. */
export function createApiClient(fetch?: ClientOptions["fetch"]): ApiClient {
  return createClient<paths & AuthPaths>({
    baseUrl: globalThis.location.origin,
    ...(fetch === undefined ? {} : { fetch }),
  });
}
