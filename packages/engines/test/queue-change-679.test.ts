import { expect, it } from "vitest";

it("keeps the changed-head canary out of main", () => {
  const event = process.env["GITHUB_EVENT_NAME"];
  expect(event, "Changed-head canary #679").not.toBe("merge_group");
});
