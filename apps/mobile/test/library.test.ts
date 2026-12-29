import { describe, expect, it } from "vitest";
import { versionId } from "@honestonions/recipe-schema";
import { Library, scopeKey } from "../src/library.ts";
import type { Scope, Transport } from "../src/library.ts";
import { disposableDevice, FakeServer, fixture, fixtureVersion } from "../src/fakes.ts";

const mine = { account: "alex", household: "home" };
const other = { account: "sam", household: "garden" };
const data = fixture("Home");

function setup() {
  const device = disposableDevice();
  const server = new FakeServer();
  server.publish(mine, data.initial);
  server.publish(other, fixture("Garden").initial);
  const library = new Library(device, mine, server.fetch);
  return { device, server, library };
}

function response(value: unknown): Transport {
  return () => Promise.resolve(JSON.stringify(value));
}

function deferred() {
  let finish: (text: string) => void = () => {
    throw new Error("Uninitialized request");
  };
  const promise = new Promise<string>((resolve) => {
    finish = resolve;
  });
  const fetch: Transport = () => promise;
  return { fetch, finish };
}

describe("offline library", () => {
  it("drops obsolete history at capacity and retains a lock-only child", async () => {
    const device = { ...disposableDevice(), capacity: 2 };
    const { server } = setup();
    const requests: number[] = [];
    const reader = new Library(device, mine, (scope, request) => {
      requests.push(request.have.length);
      return server.fetch(scope, request);
    });
    server.publish(mine, { refs: [{ name: "soup", target: data.soup.id, seq: 1 }], objects: data.initial.objects });
    expect(await reader.refresh()).toBe(true);
    const restarted = new Library(device, mine, server.fetch);
    expect(restarted.open(data.broth.id)).toEqual(data.broth.body);
    const replacement = fixture("New");
    server.batchSize = 1;
    server.publish(mine, {
      refs: [{ name: "soup", target: replacement.soup.id, seq: 2 }],
      objects: replacement.initial.objects,
    });
    const resumed = new Library(device, mine, (scope, request) => {
      requests.push(request.have.length);
      return server.fetch(scope, request);
    });
    expect(await resumed.refresh()).toBe(true);
    // The first incremental fetch needs only the soup tip. Its Lock already covers the broth.
    expect(requests).toEqual([0, 1, 0, 1]);
    expect(resumed.open(data.soup.id)).toBeUndefined();
    expect(resumed.open(replacement.broth.id)).toEqual(replacement.broth.body);
    server.publish(mine, { refs: [{ name: "soup", target: data.broth.id, seq: 3 }], objects: [data.broth] });
    expect(await resumed.refresh()).toBe(true);
    expect(resumed.open(data.broth.id)).toEqual(data.broth.body);
    expect(resumed.open(replacement.broth.id)).toBeUndefined();
  });
  it("fetches dependency-first pages and reopens both recipes offline", async () => {
    const { device, server } = setup();
    server.batchSize = 1;
    const requests: string[][] = [];
    const library = new Library(device, mine, (scope, request) => {
      requests.push(request.have);
      return server.fetch(scope, request);
    });

    expect(await library.refresh()).toBe(true);
    expect(requests).toEqual([[], [data.broth.id]]);

    server.online = false;
    const restarted = new Library(device, mine, server.fetch);
    expect(restarted.refs).toEqual(data.initial.refs);
    expect(await restarted.refresh()).toBe(false);
    expect(restarted.hasSnapshot).toBe(true);

    const soup = restarted.open(data.soup.id);
    expect(soup).toEqual(data.soup.body);
    const pin = soup?.lock.broth;
    if (pin === undefined) throw new Error("Missing broth pin");
    const child = restarted.open(pin);
    if (child === undefined) throw new Error("Missing pinned Version");
    expect(versionId(child)).toBe(data.broth.id);
  });

  it("opens an old pin independently of the current broth head", async () => {
    const { device, server, library } = setup();
    expect(await library.refresh()).toBe(true);
    server.publish(mine, data.updated);
    expect(await library.refresh()).toBe(true);

    server.online = false;
    const restarted = new Library(device, mine, server.fetch);
    expect(restarted.refs).toEqual(data.updated.refs);
    expect(restarted.open(data.revisedSoup.id)?.lock.broth).toBe(data.broth.id);
    expect(restarted.open(data.broth.id)).toEqual(data.broth.body);
    expect(restarted.open(data.revisedBroth.id)).toEqual(data.revisedBroth.body);
    expect(restarted.open(data.soup.id)).toEqual(data.soup.body);
  });

  it("keeps the complete snapshot across an interrupted refresh", async () => {
    const { device, server, library } = setup();
    await library.refresh();
    const before = device.cache.get(scopeKey(mine));
    server.publish(mine, data.updated);
    server.batchSize = 1;
    let calls = 0;

    const interrupted = new Library(device, mine, (scope, request) => {
      if (++calls === 2) return Promise.reject(new Error("Interrupted"));
      return server.fetch(scope, request);
    });

    expect(await interrupted.refresh()).toBe(false);
    expect(calls).toBe(2);
    expect(interrupted.refs).toEqual(data.initial.refs);
    expect(interrupted.open(data.revisedBroth.id)).toBeUndefined();
    expect(device.cache.get(scopeKey(mine))).toBe(before);
    expect(new Library(device, mine, server.fetch).refs).toEqual(data.initial.refs);
  });

  it("rejects refs that move between pages and accepts a subsequent stable fetch", async () => {
    const { device, server, library } = setup();
    await library.refresh();
    server.publish(mine, data.updated);
    server.batchSize = 1;
    let calls = 0;

    const moving = new Library(device, mine, (scope, request) => {
      if (++calls === 2) {
        server.publish(mine, {
          ...data.updated,
          refs: data.updated.refs.map((ref) => ({ ...ref, seq: ref.seq + 1 })),
        });
      }
      return server.fetch(scope, request);
    });

    expect(await moving.refresh()).toBe(false);
    expect(moving.refs).toEqual(data.initial.refs);
    server.publish(mine, data.updated);
    expect(await moving.refresh()).toBe(true);
    expect(moving.refs).toEqual(data.updated.refs);
  });

  it("distinguishes an offline first launch from a saved empty library", async () => {
    const { device, server, library } = setup();
    server.online = false;
    expect(await library.refresh()).toBe(false);
    expect(library.hasSnapshot).toBe(false);
    expect(library.refs).toEqual([]);
    expect(device.cache.size).toBe(0);

    server.online = true;
    server.publish(mine, { refs: [], objects: [] });
    expect(await library.refresh()).toBe(true);
    expect(new Library(device, mine, server.fetch).hasSnapshot).toBe(true);
  });
});

describe("pending conversion drafts", () => {
  const draft = fixtureVersion("soup", "Pending review", "soup", "water", [data.soup.id]);
  const head = { name: "draft/soup", target: draft.id, seq: 1 };
  const pending = { refs: [...data.initial.refs, head], objects: [...data.initial.objects, draft] };

  it("refreshes saved recipes after a draft is discarded", async () => {
    const { device, server, library } = setup();
    server.publish(mine, pending);
    expect(await library.refresh()).toBe(true);

    server.publish(mine, data.updated);
    expect(await library.refresh()).toBe(true);
    server.online = false;
    const restarted = new Library(device, mine, server.fetch);
    expect(restarted.refs).toEqual(data.updated.refs);
    expect(restarted.open(draft.id)).toBeUndefined();
    expect(restarted.open(data.revisedSoup.id)?.lock.broth).toBe(data.broth.id);
  });

  it.each([1, 2])("accepts a recreated draft at sequence 1 after sequence %i", async (seq) => {
    const { server, library } = setup();
    server.publish(mine, { ...pending, refs: [...data.initial.refs, { ...head, seq }] });
    expect(await library.refresh()).toBe(true);

    server.publish(mine, {
      refs: [...data.initial.refs, { ...head, target: data.revisedSoup.id }],
      objects: [...data.initial.objects, data.revisedSoup],
    });
    expect(await library.refresh()).toBe(true);
    expect(library.refs).toEqual(data.initial.refs);
    expect(library.open(data.revisedSoup.id)).toBeUndefined();
  });

  it("keeps a draft tip only while paging and saves the exact child shared with a recipe Lock", async () => {
    const { server, device } = setup();
    const saved = { name: "drafts/soup", target: data.soup.id, seq: 1 };
    const draftChild = { name: "draft/broth", target: data.broth.id, seq: 1 };
    const draftStock = { name: "draft/stock", target: data.revisedBroth.id, seq: 1 };
    server.publish(mine, {
      refs: [draftStock, draftChild, saved],
      objects: [data.broth, data.revisedBroth, data.soup],
    });
    server.batchSize = 1;
    const requests: string[][] = [];
    const fetch: Transport = (scope, request) => {
      requests.push(request.have);
      return server.fetch(scope, request);
    };
    const reader = new Library(device, mine, fetch);
    expect(await reader.refresh()).toBe(true);
    expect(reader.refs).toEqual([saved]);
    expect(reader.open(data.revisedBroth.id)).toBeUndefined();
    expect(reader.open(data.broth.id)).toEqual(data.broth.body);
    const cached = device.cache.get(scopeKey(mine));
    expect(cached).not.toContain("draft/");
    expect(cached).not.toContain(data.revisedBroth.id);

    expect(await new Library(device, mine, fetch).refresh()).toBe(true);
    expect(requests).toEqual([[], [data.broth.id], [data.revisedBroth.id], [data.soup.id]]);
  });

  it("rejects a missing recipe even when a draft still reaches its Version", async () => {
    const { server, library } = setup();
    server.publish(mine, pending);
    expect(await library.refresh()).toBe(true);
    server.publish(mine, { ...pending, refs: pending.refs.filter((ref) => ref.name !== "soup") });
    expect(await library.refresh()).toBe(false);
    expect(library.refs).toEqual(data.initial.refs);
  });

  it("requires the same draft heads on every page", async () => {
    for (const secondPage of [
      data.initial,
      { ...pending, refs: [...data.initial.refs, { ...head, seq: 2 }] },
      {
        refs: [...data.initial.refs, { ...head, target: data.revisedSoup.id }],
        objects: [...data.initial.objects, data.revisedSoup],
      },
    ]) {
      const { device, server } = setup();
      server.publish(mine, pending);
      server.batchSize = 1;
      const reader = new Library(device, mine, (scope, request) => {
        if (request.have.length) server.publish(mine, secondPage);
        return server.fetch(scope, request);
      });
      expect(await reader.refresh()).toBe(false);
      expect(device.cache.size).toBe(0);
    }
  });

  it("validates draft targets, hashes, dependencies and unrelated objects before filtering", async () => {
    const { device, library } = setup();
    expect(await library.refresh()).toBe(true);
    const before = device.cache.get(scopeKey(mine));
    for (const objects of [[], [{ ...draft, body: data.revisedSoup.body }], [draft, data.revisedBroth]]) {
      const reader = new Library(device, mine, response({ refs: pending.refs, objects, more: false }));
      expect(await reader.refresh()).toBe(false);
      expect(device.cache.get(scopeKey(mine))).toBe(before);
    }
    const incomplete = { refs: [{ ...head, target: data.soup.id }], objects: [data.soup], more: false };
    expect(await new Library(disposableDevice(), mine, response(incomplete)).refresh()).toBe(false);
  });
});

describe("strict sync validation", () => {
  it("rejects malformed, incomplete, unordered and unrelated objects", async () => {
    const { broth, soup } = data;
    const orphan = fixtureVersion("old", "Orphan", "p", "water", [soup.id]);
    const unrelated = fixtureVersion("extra", "Extra", "p", "water");
    const valid = { ...data.initial, more: false };
    const head = { name: "soup", target: soup.id, seq: 1 };

    const invalid: unknown[] = [
      null,
      {},
      { ...valid, extra: true },
      { ...valid, more: "false" },
      { ...valid, refs: [head, head] },
      { ...valid, refs: [{ ...head, seq: 0 }] },
      { ...valid, refs: [{ ...head, seq: 1.5 }] },
      { ...valid, refs: [{ ...head, target: "invalid" }] },
      { ...valid, refs: [{ ...head, extra: true }] },
      { ...valid, objects: [{ id: broth.id, body: {} }] },
      { ...valid, objects: [{ id: broth.id, body: soup.body }] },
      { ...valid, objects: [broth, broth, soup] },
      { ...valid, objects: [soup, broth] },
      { ...valid, objects: [soup] },
      { ...valid, objects: [broth] },
      { ...valid, objects: [orphan] },
      { ...valid, objects: [broth, soup, unrelated] },
      { ...valid, objects: [], more: true },
      { ...valid, more: true },
      { ...valid, objects: Array.from({ length: 101 }, () => broth) },
    ];

    for (const value of invalid) {
      const device = disposableDevice();
      const library = new Library(device, mine, response(value));
      expect(await library.refresh()).toBe(false);
      expect(library.hasSnapshot).toBe(false);
      expect(device.cache.size).toBe(0);
    }
  });

  it("rejects duplicate JSON keys and corrupt cached snapshots", async () => {
    const { device, library } = setup();
    await library.refresh();
    const key = scopeKey(mine);
    const before = device.cache.get(key);

    const malformed = new Library(device, mine, () =>
      Promise.resolve('{"refs":[],"refs":[],"objects":[],"more":false}'),
    );
    expect(await malformed.refresh()).toBe(false);
    expect(device.cache.get(key)).toBe(before);

    device.cache.set(key, "{");
    const restarted = new Library(device, mine, malformedTransport);
    expect(restarted.hasSnapshot).toBe(false);
    expect(restarted.refs).toEqual([]);
    expect(device.cache.has(key)).toBe(false);
  });

  it("rejects rollback, missing refs and changed targets at the same sequence", async () => {
    const { device, server, library } = setup();
    server.publish(mine, data.updated);
    await library.refresh();

    for (const refs of [data.initial.refs, [], data.initial.refs.map((ref) => ({ ...ref, seq: 2 }))]) {
      const reader = new Library(device, mine, response({ refs, objects: [], more: false }));
      expect(await reader.refresh()).toBe(false);
      expect(reader.refs).toEqual(data.updated.refs);
    }
  });
});

const malformedTransport: Transport = () => Promise.resolve("{}");

describe("identity and in-flight requests", () => {
  it("isolates both account and household and rejects misplaced cache records", async () => {
    const { device, server, library } = setup();
    await library.refresh();
    const saved = device.cache.get(scopeKey(mine));
    if (saved === undefined) throw new Error("Expected a snapshot");

    const scopes: Scope[] = [
      other,
      { account: mine.account, household: other.household },
      { account: other.account, household: mine.household },
    ];

    for (const scope of scopes) {
      device.cache.set(scopeKey(scope), saved);
      const reader = new Library(device, scope, server.fetch);
      expect(reader.refs).toEqual([]);
      expect(reader.open(data.soup.id)).toBeUndefined();
    }

    expect(library.refs).toEqual([]);
    expect(library.open(data.soup.id)).toBeUndefined();
    const garden = new Library(device, other, server.fetch);
    expect(await garden.refresh()).toBe(true);
    expect(garden.open(data.soup.id)).toBeUndefined();

    garden.logout();
    expect(device.cache.has(scopeKey(other))).toBe(false);
    expect(new Library(device, mine, server.fetch).refs).toEqual(data.initial.refs);
  });

  it("prevents a late refresh from restoring signed-out data", async () => {
    const { device, library } = setup();
    await library.refresh();
    const pending = deferred();
    const reader = new Library(device, mine, pending.fetch);
    const refresh = reader.refresh();

    reader.logout();
    pending.finish(
      JSON.stringify({
        refs: data.updated.refs,
        objects: [data.revisedBroth, data.revisedSoup],
        more: false,
      }),
    );

    expect(await refresh).toBe(false);
    expect(reader.status).toBe("signed-out");
    expect(reader.refs).toEqual([]);
    expect(device.cache.size).toBe(0);
    expect(await reader.refresh()).toBe(false);
  });

  it("invalidates old requests even after switching away and back", async () => {
    const { device, server } = setup();
    const pending = deferred();
    const old = new Library(device, mine, pending.fetch);
    const refresh = old.refresh();

    const garden = new Library(device, other, server.fetch);
    await garden.refresh();
    const current = new Library(device, mine, server.fetch);
    server.publish(mine, data.updated);
    await current.refresh();

    pending.finish(JSON.stringify({ ...data.initial, more: false }));
    expect(await refresh).toBe(false);
    old.logout();
    expect(current.refs).toEqual(data.updated.refs);
    expect(new Library(device, mine, server.fetch).refs).toEqual(data.updated.refs);
  });

  it("publishes only the newest concurrent refresh", async () => {
    const device = disposableDevice();
    const pending = deferred();
    const latest = response({ ...data.updated, more: false });
    let calls = 0;
    const reader = new Library(device, mine, (scope, request) =>
      ++calls === 1 ? pending.fetch(scope, request) : latest(scope, request),
    );

    const first = reader.refresh();
    expect(await reader.refresh()).toBe(true);
    pending.finish(JSON.stringify({ ...data.initial, more: false }));
    expect(await first).toBe(false);
    expect(reader.refs).toEqual(data.updated.refs);
    expect(reader.status).toBe("ready");
  });
});

it("sends history tips across pages and restarts, retaining both unrelated heads", async () => {
  const { device, server } = setup();
  server.publish(mine, data.updated);
  server.batchSize = 1;
  const requests: string[][] = [];
  const fetch: Transport = (scope, request) => {
    requests.push(request.have);
    return server.fetch(scope, request);
  };
  expect(await new Library(device, mine, fetch).refresh()).toBe(true);
  expect(await new Library(device, mine, fetch).refresh()).toBe(true);
  expect(requests).toEqual([
    [],
    [data.broth.id],
    [data.soup.id],
    [data.soup.id, data.revisedBroth.id],
    [data.revisedBroth.id, data.revisedSoup.id],
  ]);
});

it("reuses cached ancestors when a ref rewinds to the previous tip’s locked child", async () => {
  const { server, library } = setup();
  server.publish(mine, { refs: [{ name: "soup", target: data.soup.id, seq: 1 }], objects: data.initial.objects });
  expect(await library.refresh()).toBe(true);
  server.publish(mine, { refs: [{ name: "soup", target: data.broth.id, seq: 2 }], objects: [data.broth] });
  expect(await library.refresh()).toBe(true);
  expect(library.open(data.broth.id)).toEqual(data.broth.body);
  expect(library.open(data.soup.id)).toBeUndefined();
});
