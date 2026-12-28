import { expect, it } from "vitest";

it("reports a failed merge group for the queue receipt canary", () => {
  const event = process.env["GITHUB_EVENT_NAME"];
  expect(event, "Queue receipt canary #679").not.toBe("merge_group");
});
