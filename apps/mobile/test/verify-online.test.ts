import { expect, it, vi } from "vitest";
import { verifySession, type SignedInTransport } from "../src/verify-online.ts";
import { expoStores } from "./expo-fixture.ts";

const home = { account: "Alex", household: "00000000-0000-4000-8000-00000000000a" };
const json = JSON.stringify(home);
const reply = (body = json, status = 200, cache = "no-store", type = "application/json") =>
  new Response(body, { status, headers: { "Cache-Control": cache, "Content-Type": type } });

it("binds a trusted transport to one server and preserves the account ID", async () => {
  const send = vi.fn<SignedInTransport>(() =>
    Promise.resolve(reply(JSON.stringify({ ...home, household: home.household.toUpperCase() }))),
  );
  const verify = verifySession("home", send);
  await expect(verify("other")).rejects.toThrow("Wrong server");
  expect(send).not.toHaveBeenCalled();
  expect(await verify("home")).toEqual({ serverKey: "home", scope: home, send });
  expect(send).toHaveBeenCalledTimes(1);
});

it("a missing, cacheable, redirected or malformed scope cannot reopen either cache", async () => {
  const { open, verify, reads } = expoStores();
  const store = open();
  const send = vi.fn<SignedInTransport>(() => Promise.resolve(reply()));
  verify.mockImplementation(verifySession("test", send));
  const redirected = reply();
  Object.defineProperty(redirected, "redirected", { value: true });
  const unknownRedirect = reply();
  Object.defineProperty(unknownRedirect, "redirected", { value: undefined });
  for (const response of [
    reply(json, 401),
    reply(json, 404),
    reply(json, 500),
    reply(json, 200, "private, max-age=60"),
    reply(json, 200, "no-store", "text/html"),
    redirected,
    unknownRedirect,
    reply("{"),
    reply(`{"account":"Sam",${json.slice(1)}`),
    reply(JSON.stringify({ account: home.account })),
    reply(JSON.stringify({ ...home, household: "Home" })),
    reply(JSON.stringify({ ...home, account: " " })),
    reply(JSON.stringify({ ...home, account: "A\0lex" })),
    reply(JSON.stringify({ ...home, account: "a".repeat(257) })),
    reply(JSON.stringify({ ...home, serverKey: "other" })),
  ]) {
    const previous = await store.signIn();
    reads.mockClear();
    send.mockClear().mockResolvedValueOnce(response);
    await expect(store.signIn()).rejects.toThrow("Could not verify session");
    expect(previous.library.active).toBe(false);
    await expect(store.unlock()).rejects.toThrow("Sign in online");
    expect(reads).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  }
  send.mockRejectedValueOnce(new Error("Private transport details"));
  await expect(store.signIn()).rejects.toThrow(/^Could not verify session$/);
  await expect(store.unlock()).rejects.toThrow("Sign in online");
});
