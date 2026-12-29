import { localReferenceId, FORMAT, Version, versionId } from "@honestonions/recipe-schema";
import { scopeKey } from "./library.ts";
import type { Device, Entry, Head, Scope, Transport } from "./library.ts";

export interface Feed {
  refs: Head[];
  objects: Entry[];
}

/** Create isolated test storage that survives Library reconstruction. */
export function disposableDevice(): Device {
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

/** A household-scoped, dependency-first fake sync/fetch endpoint. */
export class FakeServer {
  readonly #feeds = new Map<string, Feed>();
  online = true;
  batchSize = 100;

  publish(scope: Scope, feed: Feed): void {
    this.#feeds.set(scopeKey(scope), feed);
  }

  readonly fetch: Transport = (scope, { have }) => {
    const feed = this.#feeds.get(scopeKey(scope));
    if (!this.online || !feed) return Promise.reject(new Error("Unavailable"));

    const held = new Set(have);
    // The feed is in dependency order. Walk backwards to include the entire held closure.
    for (let i = feed.objects.length - 1; i >= 0; i--) {
      const item = feed.objects[i];
      if (!item || !held.has(item.id)) continue;
      for (const need of [...item.body.parents, ...Object.values(item.body.lock)]) held.add(need);
    }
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
