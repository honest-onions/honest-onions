import { Ref, Version, canonicalProblems, parseStrictJson, versionId } from "@honestonions/recipe-schema";
import { eraseGroceries, groceryList } from "./groceries.ts";

export type Scope = Readonly<{ account: string; household: string }>;
export type Head = Readonly<{ name: string; target: string; seq: number }>;
export type Entry = { id: string; body: Version };

export type Transport = (scope: Scope, request: { have: string[] }) => Promise<string>;

/** Writes must commit atomically before returning or throw. */
interface SnapshotCache {
  get(key: string): string | undefined;
  set(key: string, snapshot: string): void;
  delete(key: string): void;
}

/** Share one device across all sessions. Only the latest session can publish. */
export interface Device {
  readonly cache: SnapshotCache;
  readonly capacity?: number;
  active?: symbol;
  /** Invalidate any restart permission before erasing snapshots or checking for queued edits. */
  revokeOfflineAccess?(): void;
}

interface Snapshot {
  refs: Head[];
  versions: Map<string, Version>;
}

type Status = "empty" | "ready" | "refreshing" | "unavailable" | "signed-out";

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid library snapshot");
}

/** Encode both identity components without delimiter collisions. */
export function scopeKey(scope: Scope): string {
  check(scope.account.trim() && scope.household.trim());
  return JSON.stringify([scope.account, scope.household]);
}

function record(value: unknown, keys: string[]): Record<string, unknown> {
  check(typeof value === "object" && value !== null && !Array.isArray(value));
  check(Object.keys(value).length === keys.length);
  check(keys.every((key) => Object.hasOwn(value, key)));
  return Object.fromEntries(Object.entries(value));
}

function list(value: unknown): readonly unknown[] {
  check(Array.isArray(value));
  return value;
}

function decode(text: string): unknown {
  const value: unknown = parseStrictJson(text);
  check(canonicalProblems(value).length === 0);
  return value;
}

function readRefs(value: unknown): Head[] {
  const names = new Set<string>();
  return list(value).map((item) => {
    const row = record(item, ["name", "target", "seq"]);
    const name = Ref.shape.name.parse(row.name);
    const target = Ref.shape.target.parse(row.target);
    const seq = row.seq;
    check(typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0);
    check(!names.has(name));
    names.add(name);
    return { name, target, seq };
  });
}

function dependencies(body: Version): string[] {
  return [...body.parents, ...Object.values(body.lock)];
}

// The server walks a held Version's parents and Lock. A dependency-first stream
// lets us update the tips in one pass, keeping unrelated branches in the request.
function noteTip(tips: Set<string>, id: string, body: Version) {
  tips.add(id);
  for (const dependency of dependencies(body)) tips.delete(dependency);
}

function append(versions: Map<string, Version>, objects: readonly unknown[], tips?: Set<string>): void {
  for (const item of objects) {
    const row = record(item, ["id", "body"]);
    const id = Ref.shape.target.parse(row.id);
    const body = Version.parse(row.body);
    check(!versions.has(id) && versionId(body) === id);
    check(dependencies(body).every((dependency) => versions.has(dependency)));
    versions.set(id, body);
    if (tips) noteTip(tips, id, body);
  }
}

function checkRefs(previous: Head[], next: Head[], sameBatch: boolean): void {
  const indexed = new Map(next.map((ref) => [ref.name, ref]));
  if (sameBatch) check(previous.length === next.length);

  for (const old of previous) {
    const current = indexed.get(old.name);
    check(current && current.seq >= old.seq);
    if (sameBatch) check(current.seq === old.seq);
    if (current.seq === old.seq) check(current.target === old.target);
  }
}

function reachable(refs: Head[], versions: ReadonlyMap<string, Version>): Set<string> {
  const pending = refs.map((ref) => ref.target);
  const reached = new Set<string>();

  while (pending.length > 0) {
    const id = pending.pop();
    check(id !== undefined);
    if (reached.has(id)) continue;
    const body = versions.get(id);
    check(body);
    reached.add(id);
    pending.push(...dependencies(body));
  }

  return reached;
}

function complete(refs: Head[], versions: Map<string, Version>, previous: ReadonlyMap<string, Version>): Snapshot {
  // Every sync target must resolve, including pending conversions in older caches.
  const reached = reachable(refs, versions);
  // A reviewer can discard and recreate a draft between refreshes. Keep only
  // saved recipes and the exact history and Locks they need for the next sync.
  const saved = refs.filter((ref) => !ref.name.startsWith("draft/"));
  const keep = saved.length === refs.length ? reached : reachable(saved, versions);
  for (const id of versions.keys()) {
    check(reached.has(id) || previous.has(id));
    if (!keep.has(id)) versions.delete(id);
  }
  return { refs: saved, versions };
}

function serialize(key: string, snapshot: Snapshot): string {
  const objects = Array.from(snapshot.versions, ([id, body]) => ({ id, body }));
  return JSON.stringify({ key, refs: snapshot.refs, objects });
}

function restore(key: string, text: string, capacity: number): Snapshot {
  // The scope is an opaque local identity. Only the recipe data requires NFC.
  const saved = record(parseStrictJson(text), ["key", "refs", "objects"]);
  check(saved.key === key);
  check(canonicalProblems({ refs: saved.refs, objects: saved.objects }).length === 0);
  const versions = new Map<string, Version>();
  const objects = list(saved.objects);
  check(objects.length <= capacity);
  append(versions, objects);
  return complete(readRefs(saved.refs), versions, new Map());
}

/** A read-only library bound to one account, household and session. */
export class Library {
  readonly scope: Scope;
  readonly groceries: ReturnType<typeof groceryList>;
  readonly #device: Device;
  readonly #transport: Transport;
  readonly #key: string;
  readonly #session = Symbol();
  readonly #capacity: number;
  #attempt = 0;
  #snapshot: Snapshot | undefined;
  #status: Status = "empty";

  constructor(device: Device, scope: Scope, transport: Transport) {
    this.scope = Object.freeze({ ...scope });
    this.#key = scopeKey(this.scope);
    this.#capacity = device.capacity ?? 10_000;
    check(Number.isSafeInteger(this.#capacity) && this.#capacity > 0 && this.#capacity <= 10_000);
    this.#device = device;
    this.#transport = transport;
    device.active = this.#session;
    this.groceries = groceryList(this, device.cache, this.#key);

    const saved = device.cache.get(this.#key);
    if (saved !== undefined) {
      try {
        this.#snapshot = restore(this.#key, saved, this.#capacity);
        this.#status = "ready";
      } catch {
        device.cache.delete(this.#key);
        this.#status = "unavailable";
      }
    }
  }

  get active(): boolean {
    return this.#device.active === this.#session && this.#status !== "signed-out";
  }

  get status(): Status {
    return this.active ? this.#status : "signed-out";
  }

  get hasSnapshot(): boolean {
    return this.active && this.#snapshot !== undefined;
  }

  get refs(): readonly Head[] {
    if (!this.active) return [];
    return this.#snapshot?.refs.map((ref) => ({ ...ref })) ?? [];
  }

  /** Read an immutable Version by its exact id, including historical pins. */
  open(id: string): Version | undefined {
    if (!this.active) return undefined;
    const body = this.#snapshot?.versions.get(id);
    return body === undefined ? undefined : Version.parse(body);
  }

  /** Publish a complete validated replacement in one synchronous cache write. */
  async refresh(): Promise<boolean> {
    if (!this.active) return false;
    const attempt = ++this.#attempt;
    const current = () => this.active && this.#attempt === attempt;
    const previous = this.#snapshot?.versions ?? new Map<string, Version>();
    const staged = new Map(previous);
    const tips = new Set<string>();
    for (const [id, body] of previous) noteTip(tips, id, body);
    let incremental = previous.size > 0;
    let refs: Head[] | undefined;
    this.#status = "refreshing";

    try {
      for (;;) {
        const text = await this.#transport(this.scope, { have: [...tips] });
        if (!current()) return false;

        const page = record(decode(text), ["refs", "objects", "more"]);
        const incoming = readRefs(page.refs);
        const objects = list(page.objects);
        check(typeof page.more === "boolean" && objects.length <= 100);

        if (refs === undefined) {
          checkRefs(this.#snapshot?.refs ?? [], incoming, false);
          refs = incoming;
        } else {
          checkRefs(refs, incoming, true);
        }

        append(staged, objects, tips);
        if (page.more) {
          check(objects.length > 0);
          check(refs.some((ref) => !staged.has(ref.target)));
          // A full cache can contain obsolete history. Retry once from an
          // empty staging area before exceeding the device storage budget.
          if (staged.size >= this.#capacity) {
            check(incremental);
            staged.clear();
            tips.clear();
            incremental = false;
          }
          continue;
        }

        // Staging is bounded by one page over capacity. Only reachable
        // objects count towards the size of the committed replacement.
        const snapshot = complete(refs, staged, incremental ? previous : new Map());
        check(snapshot.versions.size <= this.#capacity);
        const saved = serialize(this.#key, snapshot);
        if (!current()) return false;

        this.#device.cache.set(this.#key, saved);
        this.#snapshot = snapshot;
        this.#status = "ready";
        return true;
      }
    } catch {
      if (current()) this.#status = "unavailable";
      return false;
    }
  }

  /** Revoke access before erasure. If deletion throws, the caller can retry
   * logout until another session takes ownership of the device. */
  logout(): void {
    if (this.#device.active !== this.#session) return;
    this.#status = "signed-out";
    this.#attempt++;
    this.#snapshot = undefined;
    this.#device.revokeOfflineAccess?.();
    this.#device.cache.delete(this.#key);
    eraseGroceries(this.#device.cache, this.#key);
    delete this.#device.active;
  }
}
