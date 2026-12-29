// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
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

const stale = "Your change was saved, but the grocery list may be out of date.";

test("after a saved addition, a failed read offers to refresh the list without adding again", async () => {
  const older = Promise.withResolvers<Response>();
  const get = vi
    .fn<() => Response | Promise<Response>>(() => json({ items: [flour, eggs] }))
    .mockReturnValueOnce(json({ items: [flour] }))
    .mockReturnValueOnce(older.promise)
    .mockRejectedValueOnce(new TypeError("offline"));
  const { user, requests } = renderAt("/grocery", {
    "GET /api/v1/grocery": get,
    "POST /api/v1/grocery": () => json({ id: eggs.id }, 201),
  });
  const input = await screen.findByLabelText<HTMLInputElement>("Add an item");
  fireEvent(window, new Event("focus"));
  await waitFor(() => {
    expect(get).toHaveBeenCalledTimes(2);
  });
  await user.type(input, "eggs{Enter}");
  expect((await screen.findByRole("alert")).textContent).toBe(stale);
  expect(input.value).toBe("");
  await user.type(input, "milk");

  // A read sent before the save cannot vouch for the contents of the updated list.
  await act(async () => {
    older.resolve(json({ items: [] }));
    await older.promise;
  });
  expect(flourBox().checked).toBe(true);
  expect(screen.getByRole("alert").textContent).toBe(stale);
  await user.click(screen.getByRole("button", { name: "Refresh list" }));
  await screen.findByRole("checkbox", { name: "eggs" });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(input.value).toBe("milk");
  expect(get).toHaveBeenCalledTimes(4);
  expect(requests.filter((key) => !key.startsWith("GET "))).toEqual(["POST /api/v1/grocery"]);
});

async function addFlourWithoutRefreshing() {
  const get = vi
    .fn<() => Response | Promise<Response>>()
    .mockReturnValueOnce(json({ items: [] }))
    .mockReturnValueOnce(json({ status: 500 }, 500));
  const post = vi.fn<() => Response | Promise<Response>>().mockReturnValueOnce(json({ id: flour.id }, 201));
  const { user } = renderAt("/grocery", {
    "GET /api/v1/grocery": get,
    "POST /api/v1/grocery": post,
  });
  const input = await screen.findByLabelText<HTMLInputElement>("Add an item");
  await user.type(input, "flour{Enter}");
  expect((await screen.findByRole("alert")).textContent).toBe(stale);
  return { input, user, get, post };
}

test.each(["HTTP error", "network error"])(
  "a later refusal (%s) distinguishes the earlier save and keeps the new draft",
  async (error) => {
    const { user, input, get, post } = await addFlourWithoutRefreshing();
    if (error === "HTTP error") post.mockReturnValueOnce(json({ status: 500 }, 500));
    else post.mockRejectedValueOnce(new TypeError("offline"));
    const savedFlour = { ...flour, checked: false };
    get.mockReturnValueOnce(json({ items: [savedFlour] })).mockReturnValueOnce(json({ items: [savedFlour, eggs] }));
    await user.type(input, "eggs{Enter}");
    const failed = "That didn't save. Try again.";
    await screen.findByText(failed);
    expect(screen.getAllByRole("alert").map((alert) => alert.textContent)).toEqual([
      "An earlier change was saved, but the grocery list may be out of date.",
      failed,
    ]);
    expect(input.value).toBe("eggs");

    await user.click(screen.getByRole("button", { name: "Refresh list" }));
    await screen.findByRole("checkbox", { name: "flour" });
    expect(screen.getByRole("alert").textContent).toBe(failed);
    expect(input.value).toBe("eggs");
    expect(post).toHaveBeenCalledTimes(2);
    post.mockReturnValueOnce(json({ id: eggs.id }, 201));
    await user.click(addButton());
    await screen.findByRole("checkbox", { name: "eggs" });
    expect(input.value).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(post).toHaveBeenCalledTimes(3);
  },
);

async function retryDuringSecondAddition() {
  const { user, input, get, post } = await addFlourWithoutRefreshing();
  const saved = Promise.withResolvers<Response>();
  const retry = Promise.withResolvers<Response>();
  get.mockReturnValueOnce(saved.promise).mockReturnValueOnce(retry.promise);
  post.mockReturnValueOnce(json({ id: eggs.id }, 201));
  await user.type(input, "eggs{Enter}");
  await waitFor(() => {
    expect(get).toHaveBeenCalledTimes(3);
  });
  await user.click(screen.getByRole("button", { name: "Refresh list" }));
  await waitFor(() => {
    expect(get).toHaveBeenCalledTimes(4);
  });
  return { user, saved, retry, get, post };
}

test("a failed read after a save cannot reenable a pending retry", async () => {
  const { user, saved, retry, get } = await retryDuringSecondAddition();
  const refresh = () => screen.getByRole<HTMLButtonElement>("button", { name: /^Refresh/ });
  expect(refresh().disabled).toBe(true);
  saved.resolve(json({ status: 500 }, 500));
  await waitFor(() => {
    expect(addButton().disabled).toBe(false);
  });
  expect(refresh().disabled).toBe(true);
  await user.click(refresh());
  expect(get).toHaveBeenCalledTimes(4);
  retry.resolve(json({ status: 500 }, 500));
  await waitFor(() => {
    expect(refresh().disabled).toBe(false);
  });
  expect(screen.getByRole("alert").textContent).toBe(stale);
});

test("a failed retry cannot bring back the warning after a second addition confirms both items", async () => {
  const { saved, retry, post } = await retryDuringSecondAddition();
  saved.resolve(json({ items: [{ ...flour, checked: false }, eggs] }));
  await screen.findByRole("checkbox", { name: "eggs" });
  expect(screen.queryByRole("alert")).toBeNull();
  await act(async () => {
    retry.resolve(json({ status: 500 }, 500));
    await retry.promise;
  });
  expect(post).toHaveBeenCalledTimes(2);
  expect(flourBox().checked).toBe(false);
  expect(screen.getByRole("checkbox", { name: "eggs" })).toBeDefined();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a saved tick warns until the next successful household refresh", async () => {
  const automatic = Promise.withResolvers<Response>();
  const retry = Promise.withResolvers<Response>();
  const get = vi
    .fn<() => Response | Promise<Response>>()
    .mockReturnValueOnce(json({ items: [flour] }))
    .mockReturnValueOnce(json({ status: 500 }, 500))
    .mockReturnValueOnce(json({ status: 500 }, 500))
    .mockReturnValueOnce(automatic.promise)
    .mockReturnValueOnce(retry.promise);
  const { user } = renderAt("/grocery", {
    "GET /api/v1/grocery": get,
    "PATCH /api/v1/grocery/f": () => new Response(null, { status: 204 }),
  });
  await user.click(await screen.findByRole("checkbox", { name: "flour" }));
  expect((await screen.findByRole("alert")).textContent).toBe(stale);
  fireEvent(window, new Event("focus"));
  await waitFor(() => {
    expect(get).toHaveBeenCalledTimes(3);
  });
  expect(screen.getByRole("alert").textContent).toBe(stale);
  // The user retries just as a background read starts. Either read can confirm the save.
  fireEvent(window, new Event("focus"));
  await waitFor(() => {
    expect(get).toHaveBeenCalledTimes(4);
  });
  await user.click(screen.getByRole("button", { name: "Refresh list" }));
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Refreshing…" }).disabled).toBe(true);
  automatic.resolve(json({ items: [{ ...flour, checked: false }] }));
  await waitFor(() => {
    expect(flourBox().checked).toBe(false);
  });
  expect(screen.queryByRole("alert")).toBeNull();
  await act(async () => {
    retry.resolve(json({ status: 500 }, 500));
    await retry.promise;
  });
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a later refresh after clearing checked items supersedes a delayed read failure", async () => {
  const delayed = Promise.withResolvers<Response>();
  const get = vi
    .fn<() => Response | Promise<Response>>(() => json({ items: [eggs] }))
    .mockReturnValueOnce(json({ items: [flour, eggs] }))
    .mockReturnValueOnce(delayed.promise);
  const { user } = renderAt("/grocery", {
    "GET /api/v1/grocery": get,
    "POST /api/v1/grocery/clear-checked": () => new Response(null, { status: 204 }),
  });
  await user.click(await screen.findByRole("button", { name: "Clear checked" }));
  await waitFor(() => {
    expect(get).toHaveBeenCalledTimes(2);
  });
  fireEvent(window, new Event("focus"));
  await waitFor(() => {
    expect(screen.queryByRole("checkbox", { name: "flour" })).toBeNull();
  });
  await act(async () => {
    delayed.reject(new TypeError("offline"));
    await delayed.promise.catch(() => undefined);
  });
  expect(addButton().disabled).toBe(false);
  expect(screen.queryByRole("alert")).toBeNull();
});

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
