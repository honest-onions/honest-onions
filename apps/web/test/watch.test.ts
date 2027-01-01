import { afterEach, expect, test, vi } from "vitest";
import { watch, type ApiResult } from "../src/api/useLoad.ts";

afterEach(() => {
  vi.useRealTimers();
});

test("an answer that arrives after cleanup cannot update the page or restart polling", async () => {
  vi.useFakeTimers();
  const reply = Promise.withResolvers<ApiResult<string>>();
  const read = vi.fn((_signal: AbortSignal) => reply.promise);
  const receive = vi.fn(() => 100);
  const stop = watch(read, receive);
  await vi.advanceTimersByTimeAsync(500);
  expect(read).toHaveBeenCalledTimes(1);
  stop();
  expect(read.mock.calls[0]?.[0].aborted).toBe(true);
  reply.resolve({ response: new Response(), data: "old" });
  await vi.advanceTimersByTimeAsync(500);
  expect(receive).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(1);
});

test("cleanup during delivery cancels the next read", async () => {
  vi.useFakeTimers();
  const read = vi.fn(() => Promise.resolve({ response: new Response(), data: "done" }));
  const stop = watch(read, () => {
    stop();
    return 100;
  });
  await vi.advanceTimersByTimeAsync(500);
  expect(read).toHaveBeenCalledTimes(1);
});
