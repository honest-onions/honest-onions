import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  discoveryOptOutKey,
  simulateDiscovery,
  type DiscoveryCandidate,
  type HostPolicy,
} from "../../corpora/src/index.ts";
import { startTestServer, type TestServer } from "../src/testing.ts";

// Offline experiment. All sources, ingredient facts and fingerprints are synthetic.
interface IndexEntry {
  readonly scope: "public";
  readonly url: string;
  readonly title: string;
  readonly site: string;
  readonly ingredients: readonly { readonly name: string }[];
  readonly fingerprint: string;
  readonly robots: "allowed";
  readonly lastFetched: string;
  readonly optedOut: false;
}

interface SearchIndex {
  insert: (value: unknown) => Promise<void>;
  search: (query: string) => Promise<string[]>;
  optOut: (site: string) => Promise<void>;
  count: () => Promise<number>;
}

const sites = new Set(["orchard.example", "pantry.example"]);
const titles = new Set(["Lime tart", "Bean salad", "Rice bowl", "Onion soup"]);
const ingredientNames = new Set(["lime", "flour", "beans", "rice", "onion", "thyme"]);
const fetched = "2026-01-01T00:00:00Z";

function hasFields<K extends string>(value: unknown, ...keys: K[]): value is Record<K, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function parseEntry(value: unknown): IndexEntry {
  if (
    !hasFields(
      value,
      "scope",
      "url",
      "title",
      "site",
      "ingredients",
      "fingerprint",
      "robots",
      "lastFetched",
      "optedOut",
    ) ||
    value.scope !== "public" ||
    typeof value.site !== "string" ||
    !sites.has(value.site) ||
    typeof value.url !== "string" ||
    !value.url.startsWith(`https://${value.site}/`) ||
    !/^https:\/\/[a-z]+\.example\/[a-z-]+$/.test(value.url) ||
    typeof value.title !== "string" ||
    !titles.has(value.title) ||
    typeof value.fingerprint !== "string" ||
    !/^fp-[a-z]+$/.test(value.fingerprint) ||
    value.robots !== "allowed" ||
    value.lastFetched !== fetched ||
    value.optedOut !== false ||
    !Array.isArray(value.ingredients) ||
    value.ingredients.length === 0
  ) {
    throw new Error("Invalid public index entry");
  }

  const facts: readonly unknown[] = value.ingredients;
  const ingredients = [];
  for (const fact of facts) {
    if (!hasFields(fact, "name") || typeof fact.name !== "string" || !ingredientNames.has(fact.name)) {
      throw new Error("Invalid ingredient fact");
    }
    ingredients.push({ name: fact.name });
  }

  return {
    scope: "public",
    url: value.url,
    site: value.site,
    title: value.title,
    ingredients,
    fingerprint: value.fingerprint,
    robots: "allowed",
    lastFetched: fetched,
    optedOut: false,
  };
}

let server: TestServer;

beforeAll(async () => {
  server = await startTestServer();
}, 60_000);

afterAll(async () => {
  await server.stop();
});

async function withIndex(run: (index: SearchIndex) => Promise<void>): Promise<void> {
  const database = await server.freshDatabase();

  // A transaction keeps temporary relations on one PostgreSQL connection.
  await database.db.transaction(async (tx) => {
    await tx.execute(sql`
      create temporary table search_opt_out (
        site text primary key
      ) on commit drop
    `);

    await tx.execute(sql`
      create temporary table search_entry (
        canonical_url text primary key,
        site text not null,
        title text not null,
        ingredients jsonb not null,
        fingerprint text not null unique,
        robots text not null check (robots = 'allowed'),
        last_fetched timestamptz not null,
        document tsvector generated always as (
          setweight(to_tsvector('simple'::regconfig, title), 'A') ||
          setweight(to_tsvector('simple'::regconfig, ingredients), 'B') ||
          setweight(to_tsvector('simple'::regconfig, replace(site, '.', ' ')), 'C')
        ) stored
      ) on commit drop
    `);

    await tx.execute(sql`
      create index on pg_temp.search_entry using gin (document)
    `);

    async function insert(value: unknown): Promise<void> {
      const entry = parseEntry(value);
      // The first accepted canonical pointer wins for a repeated fingerprint.
      await tx.execute(sql`
        insert into pg_temp.search_entry
          (canonical_url, site, title, ingredients, fingerprint, robots, last_fetched)
        select
          ${entry.url}, ${entry.site}, ${entry.title},
          ${JSON.stringify(entry.ingredients)}::jsonb,
          ${entry.fingerprint}, ${entry.robots}, ${entry.lastFetched}::timestamptz
        where not exists (
          select 1 from pg_temp.search_opt_out where site = ${entry.site}
        )
        on conflict (fingerprint) do nothing
      `);
    }

    async function search(query: string): Promise<string[]> {
      const result = await tx.execute<{ url: string }>(sql`
        select canonical_url as url
        from pg_temp.search_entry
        cross join plainto_tsquery('simple'::regconfig, ${query}) as q
        where document @@ q
        order by ts_rank(document, q) desc, canonical_url collate "C" asc
      `);
      return result.rows.map((row) => row.url);
    }

    async function optOut(hostname: string): Promise<void> {
      const site = discoveryOptOutKey(hostname);
      await tx.execute(sql`
        insert into pg_temp.search_opt_out (site)
        values (${site}) on conflict do nothing
      `);
      await tx.execute(sql`
        delete from pg_temp.search_entry where site = ${site}
      `);
    }

    async function count(): Promise<number> {
      const result = await tx.execute<{ n: number }>(sql`
        select count(*)::int as n from pg_temp.search_entry
      `);
      const row = result.rows[0];
      if (row === undefined) throw new Error("Missing index count");
      return row.n;
    }

    await run({ insert, search, optOut, count });
  });
}

const tart: IndexEntry = {
  scope: "public",
  url: "https://orchard.example/tart",
  site: "orchard.example",
  title: "Lime tart",
  ingredients: [{ name: "flour" }],
  fingerprint: "fp-tart",
  robots: "allowed",
  lastFetched: fetched,
  optedOut: false,
};

const salad: IndexEntry = {
  ...tart,
  url: "https://pantry.example/salad",
  site: "pantry.example",
  title: "Bean salad",
  ingredients: [{ name: "beans" }, { name: "lime" }],
  fingerprint: "fp-salad",
};

const bowl: IndexEntry = {
  ...salad,
  url: "https://pantry.example/bowl",
  title: "Rice bowl",
  ingredients: [{ name: "rice" }, { name: "lime" }],
  fingerprint: "fp-bowl",
};

interface Observation extends Omit<DiscoveryCandidate, "url"> {
  readonly entry: IndexEntry;
}

// Each batch simulates one fixed policy snapshot with fresh host budgets. The registry
// also applies to earlier results, including hosts with no candidates in this batch.
async function simulateIndexing(
  index: SearchIndex,
  observations: readonly Observation[],
  hosts: ReadonlyMap<string, HostPolicy>,
): Promise<void> {
  for (const [site, policy] of hosts) {
    if (policy.optedOut) await index.optOut(site);
  }

  const candidates = observations.map(({ entry, ...observation }) => ({ ...observation, url: entry.url }));
  const decisions = simulateDiscovery(candidates, hosts);
  for (const [i, { entry }] of observations.entries()) {
    if (decisions[i]?.status === "eligible") await index.insert(entry);
  }
}

describe("offline discovery into the public index", () => {
  const policy = { optedOut: false, budget: { limit: 1, windowMs: 10 } };
  const hosts = new Map([
    [tart.site, policy],
    [salad.site, policy],
  ]);

  test("only eligible pointers can claim a fingerprint, including when a host budget resets", async () => {
    await withIndex(async (index) => {
      // Each earlier pointer shares the fingerprint of a later, eligible one.
      const invalid = { ...tart, url: "https://user@orchard.example/tart" };
      const blocked = { ...tart, url: "https://orchard.example/blocked" };
      const unknown = { ...salad, url: "https://pantry.example/unknown" };
      const deferred = { ...bowl, url: "https://pantry.example/deferred" };
      await simulateIndexing(
        index,
        [
          { entry: invalid, atMs: 0, robotsAllowed: true },
          { entry: blocked, atMs: 0, robotsAllowed: false },
          { entry: unknown, atMs: 0 },
          { entry: tart, atMs: 1, robotsAllowed: true },
          { entry: salad, atMs: 1, robotsAllowed: true },
          { entry: deferred, atMs: 10, robotsAllowed: true },
          { entry: bowl, atMs: 11, robotsAllowed: true },
        ],
        hosts,
      );

      expect(await index.count()).toBe(3);
      expect(await index.search("lime")).toEqual([tart.url, bowl.url, salad.url]);
    });
  });

  test.each([tart.site, "ORCHARD.EXAMPLE."])(
    "applies an opt-out for %s without a revisit and prevents stale reinsertion",
    async (site) => {
      await withIndex(async (index) => {
        const candidate = { entry: tart, atMs: 0, robotsAllowed: true };
        await simulateIndexing(index, [candidate, { ...candidate, entry: salad }], hosts);
        expect(await index.search("lime")).toEqual([tart.url, salad.url]);

        await simulateIndexing(index, [], new Map([[site, { optedOut: true }]]));
        expect(await index.search("lime")).toEqual([salad.url]);

        await simulateIndexing(index, [candidate], hosts);
        expect(await index.search("lime")).toEqual([salad.url]);
        expect(await index.count()).toBe(1);
      });
    },
  );

  test("keeps the public fact checks in force for eligible candidates", async () => {
    await withIndex(async (index) => {
      const entry = { ...tart, instructions: "Synthetic instruction" };
      await expect(simulateIndexing(index, [{ entry, atMs: 0, robotsAllowed: true }], hosts)).rejects.toThrow(
        "Invalid public index entry",
      );
      expect(await index.count()).toBe(0);
    });
  });
});

describe("offline public IndexEntry search", () => {
  test("returns canonical source pointers for titles, sites and parsed ingredient facts", async () => {
    await withIndex(async ({ insert, search }) => {
      await insert(tart);
      await insert(salad);

      expect(await search("TART")).toEqual([tart.url]);
      expect(await search("orchard")).toEqual([tart.url]);
      expect(await search("flour")).toEqual([tart.url]);
      expect(await search("beans")).toEqual([salad.url]);
      expect(await search("salad lime")).toEqual([salad.url]);
      expect(await search("thyme")).toEqual([]);
    });
  });

  test("rejects prose, images and unknown fields before storing anything", async () => {
    await withIndex(async ({ insert, count }) => {
      const rejected = [
        { ...tart, instructions: "Synthetic instruction" },
        { ...tart, image: "data:image/png;base64,AA==" },
        { ...tart, description: "Synthetic description" },
        { ...tart, title: "Synthetic instruction" },
        { ...tart, ingredients: [{ name: "flour", instructions: "Synthetic step" }] },
        { ...tart, ingredients: [{ name: "flour", image: "image.png" }] },
        { ...tart, ingredients: [{ name: "Synthetic instruction" }] },
        { ...tart, ingredients: ["flour"] },
        { ...tart, url: "https://pantry.example/tart" },
        { ...tart, url: `${tart.url}?tracking=synthetic` },
        { ...tart, robots: "disallowed" },
        { ...tart, optedOut: true },
      ];

      for (const entry of rejected) {
        await expect(insert(entry)).rejects.toThrow(/Invalid/);
      }
      expect(await count()).toBe(0);
    });
  });

  test("deduplicates repeated fingerprints across source pointers", async () => {
    await withIndex(async ({ insert, search, count }) => {
      await insert(tart);
      await insert(tart);
      await insert({ ...tart, url: "https://orchard.example/duplicate" });

      expect(await count()).toBe(1);
      expect(await search("tart")).toEqual([tart.url]);
    });
  });

  test("removes opted-out sites and prevents their reinsertion", async () => {
    await withIndex(async ({ insert, search, optOut, count }) => {
      await insert(tart);
      await insert(salad);
      await insert(bowl);
      expect(await count()).toBe(3);

      await optOut(salad.site);
      expect(await count()).toBe(1);
      expect(await search("pantry")).toEqual([]);
      expect(await search("lime")).toEqual([tart.url]);

      await insert(salad);
      expect(await count()).toBe(1);
      expect(await search("beans")).toEqual([]);
      await optOut(salad.site);
      expect(await count()).toBe(1);
      expect(await search("beans")).toEqual([]);

      await optOut("ORCHARD.EXAMPLE.");
      expect(await count()).toBe(0);
      await insert(tart);
      expect(await count()).toBe(0);
    });
  });

  test("ranks title matches first and breaks equal ranks by canonical URL", async () => {
    for (const entries of [
      [salad, bowl, tart],
      [tart, bowl, salad],
    ]) {
      await withIndex(async ({ insert, search }) => {
        for (const entry of entries) await insert(entry);

        const expected = [tart.url, bowl.url, salad.url];
        expect(await search("lime")).toEqual(expected);
        expect(await search("lime")).toEqual(expected);
        expect(await search("pantry")).toEqual([bowl.url, salad.url]);
      });
    }
  });

  test("excludes household recipes even when their facts match a public query", async () => {
    await withIndex(async ({ insert, search, count }) => {
      const household = {
        ...tart,
        scope: "household",
        title: "Onion soup",
        ingredients: [{ name: "lime" }, { name: "thyme" }],
        url: "https://orchard.example/private",
        fingerprint: "fp-private",
      };

      await expect(insert(household)).rejects.toThrow("Invalid public index entry");
      await expect(insert({ ...tart, namespaceId: "synthetic" })).rejects.toThrow("Invalid public index entry");

      await insert(tart);
      expect(await count()).toBe(1);
      expect(await search("lime")).toEqual([tart.url]);
      expect(await search("thyme")).toEqual([]);
      expect(await search("onion")).toEqual([]);
    });
  });

  test("treats search input as plain text rather than SQL or query operators", async () => {
    await withIndex(async ({ insert, search, count }) => {
      await insert(tart);
      expect(await search("missing' OR 1=1 --")).toEqual([]);
      expect(await search("lime | missing")).toEqual([]);
      expect(await count()).toBe(1);
    });
  });
});
