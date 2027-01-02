// Keep the Node transform so the API can find migrations and fixtures
// by file URL. Install jsdom before Testing Library binds its screen.
import { setImmediate } from "node:timers/promises";
import { afterAll } from "vitest";
import { builtinEnvironments } from "vitest/runtime";

const dom = await builtinEnvironments.jsdom.setup(globalThis, { jsdom: { url: "http://localhost" } });
afterAll(async () => {
  // Let React drain work it posted during unmount before dropping the window.
  await setImmediate();
  await dom.teardown(globalThis);
});
