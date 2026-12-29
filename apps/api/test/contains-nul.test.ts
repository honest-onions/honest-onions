import { expect, test } from "vitest";
import { containsInvalidJsonbText } from "../src/jsonb.ts";

test("checks deeply nested Version metadata for NUL without exhausting the call stack", () => {
  const leaf = { text: "notes" };
  let meta: unknown = leaf;
  for (let i = 0; i < 10_000; i++) meta = { nested: [meta] };

  expect(containsInvalidJsonbText(meta)).toBe(false);
  leaf.text = "notes\u0000";
  expect(containsInvalidJsonbText(meta)).toBe(true);
});
