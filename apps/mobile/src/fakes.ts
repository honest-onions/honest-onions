import { applyOp, rowKey, type Row } from "@honestonions/household-sync/client";
import { localReferenceId, FORMAT, Version, versionId } from "@honestonions/recipe-schema";
import type { Exchange } from "./groceries.ts";
import { scopeKey } from "./library.ts";
import type { Device, Entry, Head, Scope, Transport } from "./library.ts";

export interface Feed {
  refs: Head[];
  objects: Entry[];
}

/** Create isolated test storage that survives Library reconstruction. */
export function disposableDevice(): Device & { cache: Map<string, string> } {
  return { cache: new Map() };
}

/** Build a synthetic Version through the real schema and content hash. */
export function fixtureVersion(
  id: string,
  message: string,
  product: string,
  ingredient: string,
  parents: string[] = [],
  lock: Record<string, string> = {},
): Entry {
  const body = Version.parse({
    format: FORMAT,
    implementation: {
      id,
      params: {},
      produces: [{ port: "out", product: localReferenceId("p", product) }],
      nodes: [{ id: ingredient, kind: "input", product: localReferenceId("p", ingredient), qty: "100 g" }],
      outputs: { out: { from: ingredient } },
    },
    parents,
    lock,
    meta: { message },
  });
  return { id: versionId(body), body };
}

/** Two revisions whose soup continues to pin the original broth. */
export function fixture(label: string) {
  const broth = fixtureVersion("broth", `${label} · Light broth`, "broth", "water");
  const soup = fixtureVersion("soup", `${label} · Soup`, "soup", "broth", [], {
    broth: broth.id,
  });
  const revisedBroth = fixtureVersion("broth", `${label} · Rich broth`, "broth", "water", [broth.id]);
  const revisedSoup = fixtureVersion("soup", `${label} · Supper soup`, "soup", "broth", [soup.id], { broth: broth.id });

  const initial: Feed = {
    refs: [
      { name: "broth", target: broth.id, seq: 1 },
      { name: "soup", target: soup.id, seq: 1 },
    ],
    objects: [broth, soup],
  };

  const updated: Feed = {
    refs: [
      { name: "broth", target: revisedBroth.id, seq: 2 },
      { name: "soup", target: revisedSoup.id, seq: 2 },
    ],
    objects: [broth, soup, revisedBroth, revisedSoup],
  };

  return { initial, updated, broth, soup, revisedBroth, revisedSoup };
}

interface DemoGroceries {
  cursor: number;
  seen: Set<string>;
  rows: Map<string, { seq: number; row: Row }>;
}

/** Disposable recipe and grocery endpoints for the same demo accounts. */
export class FakeServer {
  readonly #feeds = new Map<string, { feed: Feed; dependencies: Map<string, string[]> }>();
  readonly #groceries = new Map<string, DemoGroceries>();
  online = true;
  batchSize = 100;

  publish(scope: Scope, feed: Feed): void {
    const key = scopeKey(scope);
    // The real server keeps immutable Versions even when no ref points to them.
    const dependencies = this.#feeds.get(key)?.dependencies ?? new Map<string, string[]>();
    for (const { id, body } of feed.objects) dependencies.set(id, [...body.parents, ...Object.values(body.lock)]);
    this.#feeds.set(key, { feed, dependencies });
    if (!this.#groceries.has(key)) this.#groceries.set(key, { cursor: 0, seen: new Set(), rows: new Map() });
  }

  /** Apply a demo queue once and return the latest version of each changed row, including deletes. */
  readonly exchange: Exchange = (scope, { cursor, ops }) => {
    const list = this.#groceries.get(scopeKey(scope));
    if (!this.online || !list) return Promise.reject(new Error("Unavailable"));

    for (const op of ops) {
      if (list.seen.has(op.opId)) continue;
      list.seen.add(op.opId);
      const id = rowKey(op.kind, op.rowId);
      const before = list.rows.get(id)?.row;
      const row = applyOp(before, op);
      if (row !== before) list.rows.set(id, { seq: ++list.cursor, row });
    }

    const rows = [...list.rows.values()]
      .filter(({ seq }) => seq > cursor)
      .sort((a, b) => a.seq - b.seq)
      .map(({ row }) => row);
    return Promise.resolve({ cursor: list.cursor, rows });
  };

  readonly fetch: Transport = (scope, { have }) => {
    const history = this.#feeds.get(scopeKey(scope));
    if (!this.online || !history) return Promise.reject(new Error("Unavailable"));

    const { feed, dependencies } = history;
    const held = new Set(have);
    // Iteration includes new entries. Walk the whole closure, including superseded tips.
    for (const id of held) for (const need of dependencies.get(id) ?? []) held.add(need);
    const missing = feed.objects.filter(({ id }) => !held.has(id));
    const objects = missing.slice(0, this.batchSize);

    return Promise.resolve(
      JSON.stringify({
        refs: feed.refs,
        objects,
        more: missing.length > objects.length,
      }),
    );
  };
}
