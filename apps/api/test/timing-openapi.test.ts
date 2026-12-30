import { expect, test } from "vitest";
import { z } from "zod";
import { fullDocument } from "../src/document.ts";

test("OpenAPI accepts the same 64-digit lowercase hex binding for timing consent and Cook events", () => {
  const schemas = fullDocument().components?.schemas;
  const bindingSchema = z.object({ type: z.literal("string"), pattern: z.string() });
  const consent = z.object({ properties: z.object({ binding: bindingSchema }) });
  const { binding } = consent.parse(schemas?.TimingConsent).properties;
  expect(schemas).toMatchObject({
    ChangeTimingConsent: { properties: { binding } },
    NewCookEvent: { properties: { timing: { properties: { binding } } } },
  });

  const pattern = new RegExp(binding.pattern, "u");
  const valid = "0123456789abcdef".repeat(4);
  expect(valid).toMatch(pattern);
  for (const invalid of [valid.slice(1), valid + "0", valid.toUpperCase(), "g" + valid.slice(1)]) {
    expect(invalid).not.toMatch(pattern);
  }
});
