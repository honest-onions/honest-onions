import type { Transport } from "./library.ts";

const fetchPath = "/api/v1/sync/fetch";

export type RecipeTransport = (
  path: typeof fetchPath,
  request: { method: "POST"; headers: { "Content-Type": "application/json" }; body: string },
) => Promise<{ status: number; text(): Promise<string> }>;

/** The caller supplies the server and session. Library validates the original JSON of every page. */
export function recipeFetch(send: RecipeTransport): Transport {
  return async ({ account, household }, { have }) => {
    const response = await send(fetchPath, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: { account, household }, have }),
    });
    // Never fall back to an unscoped request, even if the server predates scope.
    if (response.status !== 200) throw new Error("Recipe fetch failed");
    return response.text();
  };
}
