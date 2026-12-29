import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { FakeServer, fixture } from "../src/fakes.ts";
import { Library, scopeKey } from "../src/library.ts";
import { openDevice } from "./sqlite-driver.ts";

const home = { account: "alex", household: "home" };
const recipes = fixture("Home");

function databaseFile() {
  const dir = mkdtempSync(join(import.meta.dirname, "../node_modules/.sqlite-"));
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return join(dir, "library.sqlite");
}

function setup(file = databaseFile()) {
  let connection = openDevice(file);
  onTestFinished(() => {
    connection.db.close();
  });
  function restart() {
    connection.db.close();
    connection = openDevice(file);
    return connection.device;
  }
  const server = new FakeServer();
  server.publish(home, recipes.initial);
  return { ...connection, restart, server };
}

it("reopens the last complete library offline after a process stops between pages", async () => {
  const file = databaseFile();
  execFileSync(process.execPath, [join(import.meta.dirname, "interrupted-refresh.ts"), file], {
    timeout: 20_000,
    stdio: "pipe",
  });
  const { device, restart, server } = setup(file);
  server.online = false;
  const reader = new Library(device, home, server.fetch);
  expect(reader.refs).toEqual(recipes.initial.refs);
  expect(reader.open(recipes.revisedBroth.id)).toBeUndefined();
  expect(reader.open(recipes.soup.id)).toEqual(recipes.soup.body);

  server.online = true;
  server.publish(home, recipes.updated);
  expect(await reader.refresh()).toBe(true);
  server.online = false;
  const updated = new Library(restart(), home, server.fetch);
  expect(updated.refs).toEqual(recipes.updated.refs);
  expect(updated.open(recipes.revisedSoup.id)?.lock.broth).toBe(recipes.broth.id);
  expect(updated.open(recipes.broth.id)).toEqual(recipes.broth.body);
});

it("opens an older snapshot without exposing its pending draft and refreshes after discard", async () => {
  const { device, restart, server } = setup();
  const key = scopeKey(home);
  const draft = { name: "draft/soup", target: recipes.revisedSoup.id, seq: 2 };
  const saved = JSON.stringify({
    key,
    refs: [...recipes.initial.refs, draft],
    objects: [...recipes.initial.objects, recipes.revisedSoup],
  });
  device.cache.set(key, saved);
  server.online = false;
  const reopened = restart();
  const reader = new Library(reopened, home, server.fetch);
  expect(reader.refs).toEqual(recipes.initial.refs);
  expect(reader.open(recipes.revisedSoup.id)).toBeUndefined();
  expect(reader.open(recipes.broth.id)).toEqual(recipes.broth.body);
  expect(reopened.cache.get(key)).toBe(saved);

  server.online = true;
  expect(await reader.refresh()).toBe(true);
  expect(reopened.cache.get(key)).not.toContain(recipes.revisedSoup.id);
  expect(new Library(restart(), home, server.fetch).refs).toEqual(recipes.initial.refs);
});

it("isolates both identity components and erases only the signed-out scope", async () => {
  const { device, restart, server } = setup();
  const otherAccount = { ...home, account: "Sam's" };
  const otherHousehold = { ...home, household: "garden" };
  const garden = fixture("Garden");
  server.publish(otherAccount, { refs: [], objects: [] });
  server.publish(otherHousehold, garden.initial);
  for (const scope of [home, otherAccount, otherHousehold]) {
    const reader = new Library(device, scope, server.fetch);
    expect(reader.hasSnapshot).toBe(false);
    expect(await reader.refresh()).toBe(true);
  }

  const reader = new Library(restart(), home, server.fetch);
  expect(reader.refs).toEqual(recipes.initial.refs);
  const pending = reader.refresh();
  reader.logout();
  expect(await pending).toBe(false);
  const reopened = restart();
  expect(new Library(reopened, home, server.fetch).hasSnapshot).toBe(false);
  const empty = new Library(reopened, otherAccount, server.fetch);
  expect(empty.hasSnapshot).toBe(true);
  expect(empty.refs).toEqual([]);
  expect(new Library(reopened, otherHousehold, server.fetch).refs).toEqual(garden.initial.refs);
});

it("rechecks scope and integrity before opening a stored snapshot", async () => {
  const { device, restart, server } = setup();
  expect(await new Library(device, home, server.fetch).refresh()).toBe(true);
  const saved = device.cache.get(scopeKey(home));
  if (!saved) throw new Error("Missing snapshot");
  const other = { ...home, account: "sam" };
  device.cache.set(scopeKey(other), saved);
  device.cache.set(scopeKey(home), saved.replace("Light broth", "Changed"));
  const reopened = restart();
  for (const scope of [home, other]) {
    const reader = new Library(reopened, scope, server.fetch);
    expect(reader.status).toBe("unavailable");
    expect(reader.open(recipes.broth.id)).toBeUndefined();
    expect(reopened.cache.get(scopeKey(scope))).toBeUndefined();
  }
});

it("keeps the last snapshot in memory and on disk when SQLite cannot commit", async () => {
  const { device, db, restart, server } = setup();
  const reader = new Library(device, home, server.fetch);
  expect(await reader.refresh()).toBe(true);
  server.publish(home, recipes.updated);

  db.exec("BEGIN");
  expect(await reader.refresh()).toBe(false);
  db.exec("ROLLBACK");
  db.exec("PRAGMA query_only = ON");
  expect(await reader.refresh()).toBe(false);
  expect(reader.status).toBe("unavailable");
  expect(reader.refs).toEqual(recipes.initial.refs);
  expect(new Library(restart(), home, server.fetch).refs).toEqual(recipes.initial.refs);
});

it("revokes access even when erasure fails and allows a retry before the next sign-in", async () => {
  const { device, db, restart, server } = setup();
  const reader = new Library(device, home, server.fetch);
  expect(await reader.refresh()).toBe(true);
  const pending = reader.refresh();
  db.exec("PRAGMA query_only = ON");
  expect(() => {
    reader.logout();
  }).toThrow();
  expect(reader.status).toBe("signed-out");
  expect(reader.open(recipes.soup.id)).toBeUndefined();
  expect(await pending).toBe(false);
  db.exec("PRAGMA query_only = OFF");
  reader.logout();
  expect(new Library(restart(), home, server.fetch).hasSnapshot).toBe(false);
});

it("detects ignored writes and prevents a failed logout from erasing the next session", async () => {
  const { device, db, restart, server } = setup();
  const reader = new Library(device, home, server.fetch);
  expect(await reader.refresh()).toBe(true);
  db.exec(`
    CREATE TEMP TRIGGER ignore_update BEFORE UPDATE ON recipe_snapshots BEGIN SELECT RAISE(IGNORE); END;
    CREATE TEMP TRIGGER ignore_delete BEFORE DELETE ON recipe_snapshots BEGIN SELECT RAISE(IGNORE); END;
  `);
  server.publish(home, recipes.updated);
  expect(await reader.refresh()).toBe(false);
  expect(reader.refs).toEqual(recipes.initial.refs);
  expect(() => {
    reader.logout();
  }).toThrow("not erased");

  db.exec("DROP TRIGGER ignore_update; DROP TRIGGER ignore_delete");
  const current = new Library(device, home, server.fetch);
  expect(await current.refresh()).toBe(true);
  reader.logout();
  expect(new Library(restart(), home, server.fetch).refs).toEqual(recipes.updated.refs);
});

it("reopens decomposed Unicode identities without merging equivalent spellings", async () => {
  const { device, restart, server } = setup();
  const scope = { account: "Jose\u0301", household: "Cafe\u0301" };
  server.publish(scope, recipes.initial);
  expect(await new Library(device, scope, server.fetch).refresh()).toBe(true);

  server.online = false;
  const reopened = restart();
  const reader = new Library(reopened, scope, server.fetch);
  expect(reader.refs).toEqual(recipes.initial.refs);
  expect(reader.open(recipes.soup.id)).toEqual(recipes.soup.body);
  for (const other of [
    { ...scope, account: "José" },
    { ...scope, household: "Café" },
  ]) {
    expect(new Library(reopened, other, server.fetch).hasSnapshot).toBe(false);
  }
});
