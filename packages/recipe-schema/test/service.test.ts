import { describe, expect, it } from "vitest";
import { localReferenceId, Node } from "../src/index.ts";

const op = { id: "finish", kind: "op", technique: localReferenceId("t", "serve"), text: "Serve." };

describe("place and performer requirements", () => {
  it.each([
    {},
    { actor: "food" },
    { actor: "appliance" },
    { actor: "food", place: "cellar" },
    { actor: "appliance", place: "table" },
    { place: "table" },
    { role: "server" },
    { actor: "cook", role: "guest" },
    { place: "outdoor-grill", role: "cook" },
  ])("preserves %j without adding defaults", (fields) => {
    const node = { ...op, ...fields };
    expect(Node.parse(node)).toStrictEqual(node);
  });

  it.each([
    { place: "" },
    { place: "outdoor grill" },
    { place: { id: "table" } },
    { role: "Ada" },
    { actor: "guest" },
    { actor: "food", role: "guest" },
    { actor: "appliance", place: "table", role: "server" },
    { performer: "Ada" },
  ])("rejects invalid requirements %j", (fields) => {
    expect(Node.safeParse({ ...op, ...fields }).success).toBe(false);
  });
});
