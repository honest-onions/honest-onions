// Forking creates a ref and records its origin. It creates no Version and changes no Lock.
import { schema, withNamespace } from "@honestonions/db";
import { Ref } from "@honestonions/recipe-schema";
import { and, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { alias } from "drizzle-orm/pg-core";
import { moveRefIn } from "./objects.ts";

/** The upstream head the caller observed and the new ref to create. */
export interface ForkRequest {
  upstream: string;
  expected: string;
  fork: string;
}

/** The original common base and both current heads in one household. */
export interface ForkLineage {
  base: string;
  upstream: Ref;
  fork: Ref;
}

/** A newly created fork, or the reason creation made no changes. */
export type ForkResult =
  { ok: true; lineage: ForkLineage } | { ok: false; reason: "not-found" | "conflict" | "missing-object" };

/**
 * Creates a fork only while its upstream still holds the expected Version.
 * The shared row lock prevents a concurrent upstream move until commit.
 */
export async function createFork(db: NodePgDatabase, namespaceId: string, request: ForkRequest): Promise<ForkResult> {
  const upstream = Ref.shape.name.parse(request.upstream);
  const fork = Ref.shape.name.parse(request.fork);
  const expected = Ref.shape.target.parse(request.expected);

  return withNamespace(db, namespaceId, async (tx): Promise<ForkResult> => {
    const rows = await tx
      .select({
        name: schema.refs.name,
        target: schema.refs.target,
        seq: schema.refs.seq,
      })
      .from(schema.refs)
      .where(and(eq(schema.refs.namespaceId, namespaceId), eq(schema.refs.name, upstream)))
      .for("share");

    const source = rows[0];
    if (source === undefined) return { ok: false, reason: "not-found" };
    if (source.target !== expected) return { ok: false, reason: "conflict" };

    const moved = await moveRefIn(tx, namespaceId, {
      name: fork,
      expected: null,
      target: source.target,
    });
    if (!moved.ok) return { ok: false, reason: moved.reason };

    // An insertion failure must throw so the ref creation rolls back with it.
    await tx.insert(schema.forkBases).values({
      namespaceId,
      fork,
      upstream,
      base: source.target,
    });

    return {
      ok: true,
      lineage: {
        base: source.target,
        upstream: Ref.parse(source),
        fork: Ref.parse({ name: fork, target: source.target, seq: moved.seq }),
      },
    };
  });
}

/** Reads the recorded base and both current heads in a single statement snapshot. */
export async function getForkLineage(
  db: NodePgDatabase,
  namespaceId: string,
  name: string,
): Promise<ForkLineage | undefined> {
  const fork = Ref.shape.name.parse(name);
  const upstream = alias(schema.refs, "upstream_ref");
  const bases = schema.forkBases;

  const rows = await withNamespace(db, namespaceId, (tx) =>
    tx
      .select({
        base: bases.base,
        fork: {
          name: schema.refs.name,
          target: schema.refs.target,
          seq: schema.refs.seq,
        },
        upstream: {
          name: upstream.name,
          target: upstream.target,
          seq: upstream.seq,
        },
      })
      .from(bases)
      .innerJoin(schema.refs, and(eq(schema.refs.namespaceId, bases.namespaceId), eq(schema.refs.name, bases.fork)))
      .innerJoin(upstream, and(eq(upstream.namespaceId, bases.namespaceId), eq(upstream.name, bases.upstream)))
      .where(and(eq(bases.namespaceId, namespaceId), eq(bases.fork, fork)))
      .limit(1),
  );

  const row = rows[0];
  if (row === undefined) return undefined;
  return {
    base: Ref.shape.target.parse(row.base),
    upstream: Ref.parse(row.upstream),
    fork: Ref.parse(row.fork),
  };
}
