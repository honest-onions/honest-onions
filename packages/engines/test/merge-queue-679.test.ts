import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

it("rejects the combined queue canaries for #679", () => {
  const marker = join(import.meta.dirname, "../../../QUEUE-CANARY-679.md");
  expect(existsSync(marker), "Queue canary #679 found the incompatible marker").toBe(false);
});
