import { localReferenceId, versionId, Version } from "@honestonions/recipe-schema";
import { Children, isValidElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { createDemo, renderDemo } from "../App.tsx";
import { FakeServer, fixture, type Feed } from "../src/fakes.ts";
import { Library } from "../src/library.ts";
import { renderGroceries, type GroceryPanelState } from "../src/grocery-panel.tsx";
import type { SessionTransport } from "../src/expo-store.native.ts";
import { renderRecipes, type ReaderState } from "../src/recipe-reader.tsx";
import { expoStores } from "./expo-fixture.ts";
import { refusePut } from "./grocery-refusal.ts";

// Inspect the props sent to native controls. No native renderer or network runs in Vitest.
vi.mock("react-native", () => ({
  Button: "Button",
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: (styles: unknown) => styles },
  Text: "Text",
  TextInput: "TextInput",
  View: "View",
}));

interface Props {
  children?: ReactNode;
  title?: string;
  accessibilityLiveRegion?: string;
  accessibilityRole?: string;
  accessibilityState?: { checked: boolean };
  accessibilityLabel?: string;
  onPress?: () => void;
  onChangeText?: (value: string) => void;
  value?: string;
  disabled?: boolean;
}

function controlsFor<T extends object>(
  state: T,
  render: (state: T, redraw: (changes?: Partial<T>) => void) => ReactNode,
) {
  const controls = new Map<string, Props>();
  const text: string[] = [];
  const announcements: string[] = [];

  function visit(node: ReactNode) {
    if (typeof node === "string") text.push(node);
    if (!isValidElement<Props>(node)) return;
    const props = node.props;
    if (props.accessibilityLiveRegion === "polite" && typeof props.children === "string") {
      announcements.push(props.children);
    }
    const label = props.accessibilityLabel ?? props.title;
    if (label && (props.onPress || props.onChangeText)) controls.set(label, props);
    Children.forEach(props.children, visit);
  }

  function redraw(changes?: Partial<T>) {
    state = { ...state, ...changes };
    controls.clear();
    text.length = 0;
    announcements.length = 0;
    visit(render(state, redraw));
  }
  redraw();
  return {
    controls,
    text,
    announcements,
    press: (label: string) => {
      const props = controls.get(label);
      if (!props?.onPress || props.disabled) throw new Error(`Missing or disabled control: ${label}`);
      props.onPress();
    },
  };
}

function screen(demo = createDemo()) {
  return { ...controlsFor(demo, renderDemo), server: demo.server };
}

const home = { account: "Alex", household: "00000000-0000-4000-8000-000000000001" };

function reader(session: Parameters<typeof renderRecipes>[0]) {
  return controlsFor<ReaderState>({ path: [] }, (state, redraw) => renderRecipes(session, state, redraw));
}

function recipeReply(feed: Feed) {
  return { status: 200, text: () => Promise.resolve(JSON.stringify({ ...feed, more: false })) };
}

it("follows a saved Lock through a device restart even when the child ref has advanced", async () => {
  const { open, signIn } = expoStores();
  const versions = fixture("Home");
  const send = vi.fn<SessionTransport>(() => Promise.resolve(recipeReply(versions.updated)));
  const initial = open();
  const online = reader(await signIn(initial, home, send));
  expect(send).not.toHaveBeenCalled();
  online.press("Refresh recipes");
  await expect.poll(() => online.text).toContain("Home · Rich broth");
  expect(send).toHaveBeenCalledExactlyOnceWith("/api/v1/sync/fetch", expect.objectContaining({ method: "POST" }));
  expect(JSON.parse(send.mock.calls[0]![1].body)).toEqual({ scope: home, have: [] });
  initial.close();

  const restarted = open();
  const session = await restarted.unlock();
  const offline = reader(session);
  const refresh = vi.spyOn(session.library, "refresh");
  const control = offline.controls.get("Refresh recipes")!;
  expect(control.disabled).toBe(true);
  control.onPress!();
  expect(refresh).not.toHaveBeenCalled();
  offline.press("Open soup");
  expect(offline.text).toContain(versions.revisedSoup.id);
  offline.press("Open pinned broth");
  expect(offline.text).toContain(versions.broth.id);
  expect(offline.text).not.toContain(versions.revisedBroth.id);
  offline.press("Back");
  expect(offline.text).toContain(versions.revisedSoup.id);
  offline.press("Back");
  offline.press("Open broth");
  expect(offline.text).toContain(versions.revisedBroth.id);
  expect(send).toHaveBeenCalledTimes(1);
});

it("keeps an imported recipe open when a refresh fails and returns to the library after a retry", async () => {
  const { open, signIn } = expoStores();
  const { body: sample } = fixture("Demo").broth;
  const body = Version.parse({
    ...sample,
    implementation: {
      ...sample.implementation,
      name: "Fresh broth",
      maturity: "L0",
      raw_ingredients: ["One onion"],
      nodes: [{ kind: "op", id: "cook", technique: localReferenceId("t", "simmer"), text: "Simmer the onion." }],
      outputs: { out: { from: "cook" } },
    },
  });
  const id = versionId(body);
  const refs = [{ name: "broth", target: id, seq: 1 }];
  const send = vi
    .fn<SessionTransport>()
    .mockResolvedValueOnce(recipeReply({ refs, objects: [{ id, body }] }))
    .mockRejectedValueOnce(new Error("Private response"))
    .mockResolvedValueOnce(recipeReply({ refs, objects: [] }));
  const { controls, text, press } = reader(await signIn(open(), home, send));
  press("Refresh recipes");
  await expect.poll(() => text).toContain("Fresh broth");
  press("Open broth");
  expect(text).toContain("One onion");
  press("Refresh recipes");
  await expect.poll(() => text).toContain("Refresh unavailable. Showing the last complete library.");
  expect(text).toContain("Simmer the onion.");
  expect(text.join(" ")).not.toContain("Private response");
  press("Refresh recipes");
  await expect.poll(() => controls.has("Open broth")).toBe(true);
  expect(controls.has("Back")).toBe(false);
  expect(text.join(" ")).not.toContain("Refresh unavailable");
});

it("ignores old refresh controls and a late reply after switching households and signing back in", async () => {
  const { open, signIn } = expoStores();
  const store = open();
  const versions = fixture("Home");
  const late = Promise.withResolvers<Awaited<ReturnType<SessionTransport>>>();
  const send = vi
    .fn<SessionTransport>(() => Promise.resolve(recipeReply(versions.initial)))
    .mockImplementationOnce(() => late.promise);
  const first = await signIn(store, home, send);
  const refresh = vi.spyOn(first.library, "refresh");
  const old = reader(first);
  const retry = old.controls.get("Refresh recipes")!.onPress!;
  old.press("Refresh recipes");
  expect(old.controls.get("Refresh recipes")?.disabled).toBe(true);

  const garden = { ...home, household: "00000000-0000-4000-8000-000000000003" };
  const otherSend = vi.fn<SessionTransport>(() => Promise.resolve(recipeReply(fixture("Garden").initial)));
  const current = reader(await signIn(store, garden, otherSend));
  current.press("Refresh recipes");
  await expect.poll(() => current.text).toContain("Garden · Soup");
  current.press("Open soup");
  retry();
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(renderRecipes(first, { path: [] }, vi.fn())).toBeNull();
  late.resolve(recipeReply(versions.updated));
  expect(await refresh.mock.results[0]!.value).toBe(false);
  expect(current.text).toContain("Garden · Soup");
  expect(current.controls.has("Back")).toBe(true);

  const back = reader(await signIn(store, home, send));
  expect(back.controls.has("Open soup")).toBe(false);
  back.press("Refresh recipes");
  await expect.poll(() => back.text).toContain("Home · Soup");
  expect(back.text.join(" ")).not.toMatch(/Garden|Supper soup/);
  expect(send).toHaveBeenCalledTimes(2);
});

it("edits a device-unlocked grocery list and sends those edits only after signing in and requesting sync", async () => {
  const { open, signIn } = expoStores();
  const rowId = "00000000-0000-4000-8000-000000000002";
  const row = { kind: "grocery", rowId, fields: { text: "Onions", checked: true }, deleted: false };
  const send = vi.fn<SessionTransport>(() =>
    Promise.resolve({ status: 200, text: () => Promise.resolve(JSON.stringify({ cursor: 2, rows: [row] })) }),
  );
  let id = 1;
  const nextId = () => `00000000-0000-4000-8000-${String(++id).padStart(12, "0")}`;
  const panel = (session: Awaited<ReturnType<typeof signIn>>) =>
    controlsFor<GroceryPanelState>({ syncing: false, notice: "", draft: "" }, (state, redraw) =>
      renderGroceries({ session, nextId }, state, redraw),
    );
  const initial = open();
  await signIn(initial, home, send);
  initial.close();
  const store = open();
  const offline = panel(await store.unlock());
  expect(offline.controls.get("Sync groceries")?.disabled).toBe(true);
  expect(offline.controls.has("Add Milk")).toBe(false);
  const type = offline.controls.get("Grocery item")!.onChangeText!;
  type("   ");
  expect(offline.controls.get("Add item")?.disabled).toBe(true);
  type("Onions");
  offline.press("Add item");
  expect(offline.controls.get("Grocery item")?.value).toBe("");
  type("Rice");
  offline.press("1. Onions");
  expect(offline.controls.get("Grocery item")?.value).toBe("Rice");
  expect(offline.text).toContain("2 pending edits");
  const oldDelete = offline.controls.get("Delete 1. Onions")!.onPress!;
  store.close();

  const online = panel(await signIn(open(), home, send));
  oldDelete();
  expect(online.controls.get("1. Onions")?.accessibilityState?.checked).toBe(true);
  expect(online.text).toContain("2 pending edits");
  expect(send).not.toHaveBeenCalled();
  online.press("Sync groceries");
  await expect.poll(() => online.text).toContain("0 pending edits");
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]![0]).toBe("/api/v1/grocery/sync");
  expect(JSON.parse(send.mock.calls[0]![1].body)).toEqual({
    ...home,
    cursor: 0,
    ops: [
      { type: "put", kind: "grocery", rowId, opId: expect.any(String), fields: { text: "Onions", checked: false } },
      { type: "put", kind: "grocery", rowId, opId: expect.any(String), fields: { checked: true } },
    ],
  });
});

it("keeps an unsaved item visible when the API would refuse it or the device cannot save", () => {
  const { device, server, nextId } = createDemo();
  const library = new Library(device, { account: "Alex", household: "Home" }, server.fetch);
  const session = { library, canSync: false, syncGroceries: () => library.groceries.sync(server.exchange) };
  const { controls, press, text } = controlsFor<GroceryPanelState>(
    { syncing: false, notice: "", draft: "" },
    (state, redraw) => renderGroceries({ session, nextId }, state, redraw),
  );
  const type = controls.get("Grocery item")!.onChangeText!;
  type("x".repeat(1025));
  press("Add item");
  expect(text).toContain("0 pending edits");
  expect(controls.get("Grocery item")?.value).toBe("x".repeat(1025));
  type("Onions");
  vi.spyOn(device.cache, "set").mockImplementationOnce(() => {
    throw new Error("Private storage message");
  });
  press("Add item");
  expect(text.join(" ")).not.toContain("Private");
  expect(text).toContain("0 pending edits");
  expect(controls.get("Grocery item")?.value).toBe("Onions");
  press("Add item");
  expect(text).toContain("1 pending edit");
  expect(controls.get("Grocery item")?.value).toBe("");
});

it("distinguishes an offline restart without saved recipes from a saved empty library", async () => {
  const { press, controls, text, server } = screen();
  const hint = "No saved library. Connect and refresh recipes to get started.";
  const empty = "This household has no recipes yet.";
  press("Go offline");
  press("Alex · Home");
  await expect.poll(() => text).toContain(hint);
  press("Restart offline");
  expect(text).toContain(hint);
  expect(text).not.toContain(empty);
  press("Add Milk");

  server.publish({ account: "Sam", household: "Garden" }, { refs: [], objects: [] });
  press("Go online");
  press("Sam · Garden");
  await expect.poll(() => text).toContain(empty);
  press("Restart offline");
  expect(text).toContain(empty);
  expect(text).not.toContain(hint);

  press("Alex · Home");
  await expect.poll(() => text).toContain(hint);
  expect(controls.has("1. Milk")).toBe(true);
  press("Go online");
  press("Refresh recipes");
  await expect.poll(() => text).toContain("Home · Soup");
  expect(text).not.toContain(hint);
  expect(text).toContain("1 pending edit");
});

it("adds, checks and deletes groceries offline, then explicitly syncs after a restart", async () => {
  const { press, controls, text, server } = screen();
  const exchange = vi.spyOn(server, "exchange");
  press("Alex · Home");
  press("Go offline");
  press("Add Milk");
  press("1. Milk");
  press("Add Rice");
  press("Delete 2. Rice");
  press("Restart offline");
  expect(controls.get("1. Milk")).toMatchObject({
    accessibilityRole: "checkbox",
    accessibilityState: { checked: true },
  });
  expect(controls.has("2. Rice")).toBe(false);
  expect(text).toContain("4 pending edits");
  expect(controls.get("Sync groceries")?.disabled).toBe(true);

  press("Go online");
  press("Refresh recipes");
  await expect.poll(() => text).toContain("Home · Soup");
  expect(text).toContain("4 pending edits");
  expect(exchange).not.toHaveBeenCalled();
  press("Sync groceries");
  expect(controls.get("Syncing…")?.disabled).toBe(true);
  await expect.poll(() => text).toContain("0 pending edits");
  expect(text.join(" ")).not.toMatch(/was deleted|differs from your edit|same text/);
  const ops = exchange.mock.calls[0]![1].ops;
  expect(ops[1]).toEqual({
    type: "put",
    kind: "grocery",
    rowId: ops[0]!.rowId,
    opId: expect.any(String),
    fields: { checked: true },
  });

  // Sign-out clears the device. Pulling again must recover the checked server row alone.
  press("Sign out");
  press("Alex · Home");
  expect(controls.has("1. Milk")).toBe(false);
  press("Sync groceries");
  await expect.poll(() => controls.get("1. Milk")?.accessibilityState?.checked).toBe(true);
  expect(controls.has("2. Rice")).toBe(false);
  press("1. Milk");
  expect(controls.get("1. Milk")?.accessibilityState?.checked).toBe(false);
  expect(text).toContain("1 pending edit");
});

it("hides pending edits on sign-out and ignores late sync results after a session change", async () => {
  const { press, controls, text } = screen();
  press("Alex · Home");
  press("Add Rice");
  press("Sync groceries");
  press("Sign out");
  expect(controls.has("1. Rice")).toBe(false);
  expect(controls.has("Add Milk")).toBe(false);
  expect(text.join(" ")).toContain("Reopen the same account and household");
  press("Sam · Garden");
  press("Sync groceries");
  await expect.poll(() => controls.has("Sync groceries")).toBe(true);
  expect(controls.has("1. Rice")).toBe(false);
  expect(text).toContain("0 pending edits");
  press("Add Milk");
  press("Alex · Home");
  expect(text).toContain("1 pending edit");
  expect(controls.has("1. Rice")).toBe(true);
  press("Sync groceries");
  await expect.poll(() => text).toContain("0 pending edits");
  press("Sam · Garden");
  expect(text).toContain("1 pending edit");
  expect(controls.has("1. Milk")).toBe(true);
});

it("keeps unsent edits offline and ignores old sync and sign-out controls after a switch", async () => {
  const { press, controls, text, server } = screen();
  const exchange = vi.spyOn(server, "exchange");
  press("Alex · Home");
  const oldSync = controls.get("Sync groceries")!.onPress!;
  const oldSignOut = controls.get("Sign out")!.onPress!;
  press("Go offline");
  press("Add Milk");
  press("Sign out");
  expect(text.join(" ")).toContain("pending grocery edits");
  expect(controls.has("1. Milk")).toBe(false);
  press("Sam · Garden");
  press("Go online");
  oldSync();
  expect(controls.has("Syncing…")).toBe(false);
  oldSignOut();
  expect(controls.has("Sync groceries")).toBe(true);
  expect(exchange).not.toHaveBeenCalled();
  press("Alex · Home");
  expect(controls.has("1. Milk")).toBe(true);
  expect(text).toContain("1 pending edit");
  press("Sync groceries");
  await expect.poll(() => text).toContain("0 pending edits");
});

it("keeps the same queue for retry when the demo server is unavailable", async () => {
  const { press, controls, text, server } = screen();
  press("Alex · Home");
  press("Add Rice");
  press("Add Rice");
  // The connection drops between rendering an enabled button and pressing it.
  server.online = false;
  press("Sync groceries");
  await expect.poll(() => text).toContain("Could not sync groceries. Try again.");
  expect(text).toContain("2 pending edits");
  press("Restart offline");
  press("Go online");
  press("Sync groceries");
  await expect.poll(() => text).toContain("0 pending edits");
  expect(controls.has("1. Rice")).toBe(true);
  expect(controls.has("2. Rice")).toBe(true);
});

it("offers a private, explicit discard and keeps the remaining edits local until the next sync", async () => {
  const demo = createDemo();
  const scope = { account: "Alex", household: demo.nextId() };
  const rowId = "00000000-0000-4000-8000-000000000100";
  demo.library = new Library(demo.device, scope, demo.server.fetch);
  const list = demo.library.groceries;
  const row = { kind: "grocery", rowId, fields: { text: "Milk" }, deleted: false };
  expect(await list.sync(() => Promise.resolve({ cursor: 1, rows: [row] }))).toBe(true);
  list.edit({ type: "put", kind: "grocery", rowId, opId: demo.nextId(), fields: { text: "Cream" } });
  const exchange = vi.spyOn(demo.server, "exchange").mockImplementationOnce(refusePut(0));
  const { press, controls, announcements, text } = screen(demo);
  press("Sync groceries");
  const discard = "Discard refused rename";
  await expect.poll(() => controls.has(discard)).toBe(true);
  expect(announcements).toContain("You can’t rename recipe item 1. Discarding pending edit 1 keeps all other edits.");
  expect(announcements.join(" ")).not.toMatch(/Private|00000000-|Milk|Cream|\/body/);
  press("Add Rice");
  expect(announcements).toContain("You can’t rename recipe item 2. Discarding pending edit 1 keeps all other edits.");
  press("Go offline");
  vi.spyOn(demo.device.cache, "set").mockImplementationOnce(() => {
    throw new Error("Private storage error");
  });
  press(discard);
  expect(announcements).toContain("Could not save the change. Your edits are still queued. Try again.");
  expect(controls.has("2. Cream")).toBe(true);
  expect(text).toContain("2 pending edits");
  expect(text.join(" ")).not.toContain("Private");
  press(discard);
  expect(controls.has(discard)).toBe(false);
  expect(controls.has("2. Milk")).toBe(true);
  expect(controls.has("1. Rice")).toBe(true);
  expect(announcements).toContain("Rename discarded. Tap Sync groceries to send the remaining edits.");
  expect(exchange).toHaveBeenCalledTimes(1);
});

it("points out possible duplicates by visible number while keeping unchecked items independent", () => {
  const { press, controls, announcements } = screen();
  const hint = "Items 1 and 3 have the same text. Check for duplicates before shopping.";
  press("Go offline");
  press("Alex · Home");
  press("Add Rice");
  press("Add Milk");
  press("Add Rice");
  expect(announcements).toContain(hint);
  press("1. Rice");
  expect(announcements).not.toContain(hint);
  expect(controls.get("3. Rice")?.accessibilityState?.checked).toBe(false);
  press("Restart offline");
  press("1. Rice");
  expect(announcements).toContain(hint);
  press("Delete 1. Rice");
  expect(announcements).not.toContain(hint);
  expect(controls.has("2. Rice")).toBe(true);
});

it("announces lost edits after a retry without displaying deleted items or unrelated household data", async () => {
  const { press, controls, text, announcements, server } = screen();
  const exchange = server.exchange;
  vi.spyOn(server, "exchange").mockImplementationOnce(async (scope, request) => {
    await exchange(scope, request);
    const [rice, milk] = request.ops;
    await exchange(scope, {
      cursor: 0,
      ops: [
        { type: "delete", kind: "grocery", rowId: rice!.rowId, opId: "00000000-0000-4000-8000-000000000100" },
        {
          type: "put",
          kind: "grocery",
          rowId: milk!.rowId,
          opId: "00000000-0000-4000-8000-000000000101",
          fields: { checked: true, "source:hidden": "hidden recipe" },
        },
        {
          type: "put",
          kind: "pantry",
          rowId: milk!.rowId,
          opId: "00000000-0000-4000-8000-000000000102",
          fields: { text: "hidden pantry item" },
        },
      ],
    });
    throw new Error("Lost reply");
  });
  const deleted = "An item you edited was deleted. Add it again if you still need it.";
  const replaced = "Item 1 differs from your edit. Review it and change it again if needed.";
  press("Alex · Home");
  press("Add Rice");
  press("Add Milk");
  press("Sync groceries");
  await expect.poll(() => text).toContain("Could not sync groceries. Try again.");
  expect(text).not.toContain(deleted);
  expect(text).not.toContain(replaced);
  press("Sync groceries");
  await expect.poll(() => text).toContain("0 pending edits");
  expect(announcements).toContain(deleted);
  expect(announcements).toContain(replaced);
  expect(controls.has("1. Rice")).toBe(false);
  expect(controls.get("1. Milk")?.accessibilityState?.checked).toBe(true);
  expect(text.join(" ")).not.toMatch(/hidden|Rice|00000000-/);
  press("1. Milk");
  expect(text).not.toContain(replaced);
  press("Sync groceries");
  await expect.poll(() => text).toContain("0 pending edits");
  expect(text).not.toContain(deleted);
});

it("isolates the demo server's rows, cursor and operation IDs by both account and household", async () => {
  const server = new FakeServer();
  const home = { account: "Alex", household: "Home" };
  const feed = fixture("Home").initial;
  server.publish(home, feed);
  const rowId = "00000000-0000-4000-8000-000000000001";
  const opId = "00000000-0000-4000-8000-000000000002";
  const put = { type: "put", kind: "grocery", rowId, fields: { text: "Rice" }, opId } as const;
  const request = { cursor: 0, ops: [put] };
  const first = await server.exchange(home, request);
  expect(first).toMatchObject({ cursor: 1, rows: [{ fields: { text: "Rice" } }] });
  expect(await server.exchange(home, request)).toEqual(first);
  server.publish(home, fixture("Home").updated);
  expect(await server.exchange(home, { ...request, cursor: 1 })).toEqual({ cursor: 1, rows: [] });

  for (const scope of [
    { ...home, account: "Sam" },
    { ...home, household: "Garden" },
  ]) {
    server.publish(scope, feed);
    expect(await server.exchange(scope, { cursor: 0, ops: [] })).toEqual({ cursor: 0, rows: [] });
    expect(await server.exchange(scope, request)).toEqual(first);
  }
});
