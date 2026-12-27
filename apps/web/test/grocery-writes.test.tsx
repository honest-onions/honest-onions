// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { json, renderAt } from "./render.tsx";

const flour = { id: "f", text: "flour", product: null, checked: true, totals: [], unquantified: [], recipes: [] };
const eggs = { ...flour, id: "e", text: "eggs", checked: false };

const flourBox = () => screen.getByRole<HTMLInputElement>("checkbox", { name: "flour" });
const addButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "Add" });
const clearButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "Clear checked" });

function expectWritesDisabled(disabled: boolean) {
  expect(flourBox().disabled).toBe(disabled);
  expect(addButton().disabled).toBe(disabled);
  expect(clearButton().disabled).toBe(disabled);
}

test("toggling an item cannot let a slow addition be submitted twice", async () => {
  const pending = Promise.withResolvers<Response>();
  const items = [flour];
  const { requests, user } = renderAt("/grocery", {
    "GET /api/v1/grocery": () => json({ items }),
    "POST /api/v1/grocery": () => pending.promise,
    "PATCH /api/v1/grocery/f": () => new Response(null, { status: 204 }),
  });
  const input = await screen.findByLabelText<HTMLInputElement>("Add an item");
  await user.type(input, "eggs{Enter}");
  expect(addButton().disabled).toBe(true);

  await user.click(flourBox());
  await user.click(addButton());
  expect(requests.filter((request) => !request.startsWith("GET "))).toEqual(["POST /api/v1/grocery"]);
  expectWritesDisabled(true);

  await user.clear(input);
  await user.type(input, "milk");
  items.push(eggs);
  pending.resolve(json({ id: eggs.id }, 201));
  await screen.findByRole("checkbox", { name: "eggs" });
  expect(input.value).toBe("milk");
  expectWritesDisabled(false);
});

test("a failed addition can be retried and the controls wait for the retry's refresh", async () => {
  const failed = Promise.withResolvers<Response>();
  const refresh = Promise.withResolvers<(typeof flour)[]>();
  const readAfterRetry = vi.fn(async () => json({ items: await refresh.promise }));
  let added = false;
  const post = vi
    .fn(() => {
      added = true;
      return Promise.resolve(json({ id: eggs.id }, 201));
    })
    .mockReturnValueOnce(failed.promise);
  const { user } = renderAt("/grocery", {
    "GET /api/v1/grocery": () => (added ? readAfterRetry() : json({ items: [flour] })),
    "POST /api/v1/grocery": post,
  });
  const input = await screen.findByLabelText<HTMLInputElement>("Add an item");
  await user.type(input, "eggs{Enter}");
  fireEvent.submit(input.form!);
  expect(post).toHaveBeenCalledTimes(1);

  failed.resolve(json({ status: 500 }, 500));
  expect((await screen.findByRole("alert")).textContent).toBe("That didn't save. Try again.");
  expect(input.value).toBe("eggs");
  expectWritesDisabled(false);

  fireEvent(window, new Event("focus"));
  await user.click(addButton());
  await waitFor(() => {
    expect(readAfterRetry).toHaveBeenCalled();
  });
  expect(screen.queryByRole("alert")).toBeNull();
  expectWritesDisabled(true);
  refresh.resolve([flour, eggs]);
  await screen.findByRole("checkbox", { name: "eggs" });
  expect(input.value).toBe("");
  expect(post).toHaveBeenCalledTimes(2);
  expectWritesDisabled(false);
});
