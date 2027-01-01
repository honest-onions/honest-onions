import { useEffect, useState } from "react";
import type { Schemas } from "./client.ts";

/** What a GET has come to. `status` is 0 when no response arrived. */
export type Load<T> = { readonly state: "loading" } | Result<T>;

type Result<T> = { readonly state: "ready"; readonly data: T } | { readonly state: "failed"; readonly status: number };

/** The shape of an `openapi-fetch` result. */
export interface ApiResult<T> {
  readonly data?: T;
  readonly error?: Schemas["Problem"] | undefined;
  readonly response: Response;
}

/** Read immediately, then only when the receiver returns a delay in milliseconds.
 * The effect cleanup cancels both the next poll and any late response from this visit. */
export function watch<T>(
  read: (signal: AbortSignal) => Promise<ApiResult<T>>,
  receive: (result: Result<T>) => number | undefined,
) {
  const abort = new AbortController();
  const active = () => !abort.signal.aborted;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function poll() {
    let result: Result<T>;
    try {
      const { data, response } = await read(abort.signal);
      result =
        response.ok && data !== undefined && data !== null
          ? { state: "ready", data }
          : { state: "failed", status: response.status };
    } catch {
      result = { state: "failed", status: 0 };
    }
    if (!active()) return;
    const delay = receive(result);
    if (delay !== undefined && active()) timer = setTimeout(() => void poll(), delay);
  }

  void poll();
  return () => {
    abort.abort();
    if (timer !== undefined) clearTimeout(timer);
  };
}

/** Runs `load` on mount and whenever it changes (wrap it in `useCallback`), aborting the last run. */
export function useLoad<T>(load: (signal: AbortSignal) => Promise<ApiResult<T>>): Load<T> {
  const [result, setResult] = useState<{ load: typeof load; value: Load<T> }>();
  useEffect(
    () =>
      watch(load, (value) => {
        setResult({ load, value });
        return undefined;
      }),
    [load],
  );
  // A result for an earlier `load` is stale.
  return result?.load === load ? result.value : { state: "loading" };
}
