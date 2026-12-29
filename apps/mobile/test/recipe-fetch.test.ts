import { expect, it } from "vitest";
import { disposableDevice, fixture } from "../src/fakes.ts";
import { Library, scopeKey } from "../src/library.ts";
import { recipeFetch, type RecipeTransport } from "../src/recipe-fetch.ts";

const scope = { account: "alex", household: "00000000-0000-4000-8000-000000000001" };
const recipes = fixture("Home");

it("keeps the previous snapshot on failure and retries only with the original scope and saved tips", async () => {
  const device = disposableDevice();
  const requests: Parameters<RecipeTransport>[] = [];
  const initial = JSON.stringify({ ...recipes.initial, more: false });
  const update = JSON.stringify({
    refs: recipes.updated.refs,
    objects: [recipes.revisedBroth, recipes.revisedSoup],
    more: false,
  });
  const reply =
    (status: number, body: string): RecipeTransport =>
    () =>
      Promise.resolve({ status, text: () => Promise.resolve(body) });
  let send = reply(200, initial);
  const reader = new Library(
    device,
    scope,
    recipeFetch((path, request) => {
      requests.push([path, request]);
      return send(path, request);
    }),
  );
  expect(await reader.refresh()).toBe(true);
  const saved = device.cache.get(scopeKey(scope));
  const offline: RecipeTransport = () => Promise.reject(new Error("offline"));
  for (const failure of [
    offline,
    reply(401, update),
    reply(404, update),
    reply(422, update),
    reply(500, update),
    reply(200, update.replace("{", '{"more":true,')),
    reply(200, update.replace("Rich broth", "Changed")),
  ]) {
    send = failure;
    const before = requests.length;
    expect(await reader.refresh()).toBe(false);
    expect(requests).toHaveLength(before + 1);
    expect(reader.status).toBe("unavailable");
    expect(reader.refs).toEqual(recipes.initial.refs);
    expect(device.cache.get(scopeKey(scope))).toBe(saved);
  }
  send = reply(200, update);
  expect(await reader.refresh()).toBe(true);
  expect(reader.refs).toEqual(recipes.updated.refs);
  for (const [i, [path, request]] of requests.entries()) {
    expect(path).toBe("/api/v1/sync/fetch");
    expect(request.method).toBe("POST");
    expect(request.headers).toEqual({ "Content-Type": "application/json" });
    expect(JSON.parse(request.body)).toEqual({ scope, have: i === 0 ? [] : [recipes.soup.id] });
  }
});
