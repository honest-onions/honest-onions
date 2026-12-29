// Server-side only. The caller supplies a trusted household scope, a stable import id and a local
// extraction adapter. No media upload, network provider or automatic conversion is configured here.
import { isDeepStrictEqual } from "node:util";
import { schema, withNamespace } from "@honestonions/db";
import { and, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { importStemAllocator, storeBundle } from "./imports.ts";
import {
  createPageDraftImporter,
  pageBundle,
  PageCapture,
  PageScope,
  reviewedRecipe,
  ReviewedLines,
  reviewPages,
  type PageDraftScope,
} from "./page-draft.ts";

// Private staging on the import row. The prefix cannot occur in a base64 Paprika archive.
const PREFIX = "page:1:";
const whereImport = ({ namespaceId, importId }: PageDraftScope) =>
  and(eq(schema.imports.namespaceId, namespaceId), eq(schema.imports.id, importId));

function staged(row: typeof schema.imports.$inferSelect | undefined) {
  if (row?.status !== "running" || !row.archive?.startsWith(PREFIX)) return;
  return PageCapture.parse(JSON.parse(row.archive.slice(PREFIX.length)));
}

/** A completed page import is replayable only for the same review, even after edits to the recipe. */
async function receipt(
  db: NodePgDatabase,
  { namespaceId, importId }: PageDraftScope,
  row: typeof schema.imports.$inferSelect,
) {
  const added = row.recipes[0];
  if (row.status !== "done" || added === undefined) return;
  const [saved] = await db
    .select({ body: schema.sources.body })
    .from(schema.sources)
    .where(and(eq(schema.sources.namespaceId, namespaceId), eq(schema.sources.ref, added.ref)));
  const parsed = z
    .object({ source: z.object({ pageImport: z.literal(importId), reviewed: ReviewedLines }) })
    .safeParse(saved?.body);
  if (parsed.success) return { added, reviewed: parsed.data.source.reviewed };
}

/**
 * Capture stages one private transcription. A successful capture stays pending until the cook
 * accepts all lines returned by review. The resulting ref works with the existing conversion route.
 * Keep extraction local. A real provider needs separate access, quota and cost approval.
 */
export function createPageImports(db: NodePgDatabase) {
  const capture = createPageDraftImporter(async (scope, prepare) => {
    const { namespaceId, importId } = scope;
    await withNamespace(db, namespaceId, async (tx) => {
      // A conflicting insert waits for the first transaction. Preparation failure rolls the claim back.
      const [claim] = await tx
        .insert(schema.imports)
        .values({ namespaceId, id: importId, status: "running", total: 1 })
        .onConflictDoNothing()
        .returning({ id: schema.imports.id });
      if (!claim) {
        const [row] = await tx.select().from(schema.imports).where(whereImport(scope));
        if (staged(row) || (row && (await receipt(tx, scope, row)))) return;
        throw new Error("import id unavailable");
      }
      // Discard provisional identities. Only acceptance allocates a ref for the corrected title.
      const draft = await prepare([]);
      await tx
        .update(schema.imports)
        .set({ archive: PREFIX + JSON.stringify(draft.capture) })
        .where(whereImport(scope));
    });
  });

  async function review(scope: PageDraftScope) {
    const parsed = PageScope.safeParse(scope);
    if (!parsed.success) return;
    return withNamespace(db, parsed.data.namespaceId, async (tx) => {
      const [row] = await tx.select().from(schema.imports).where(whereImport(parsed.data));
      const capture = staged(row);
      return capture && reviewPages(capture);
    });
  }

  async function save(scope: PageDraftScope, input: unknown) {
    const parsed = PageScope.safeParse(scope);
    const lines = ReviewedLines.safeParse(input);
    if (!parsed.success || !lines.success) return;
    const { namespaceId, importId } = parsed.data;
    return withNamespace(db, namespaceId, async (tx) => {
      const [row] = await tx.select().from(schema.imports).where(whereImport(parsed.data)).for("update");
      if (!row) return;
      const capture = staged(row);
      if (!capture) {
        const previous = await receipt(tx, parsed.data, row);
        return previous && isDeepStrictEqual(previous.reviewed, lines.data) ? previous.added : undefined;
      }
      const recipe = reviewedRecipe(capture, lines.data);
      if (!recipe) return;
      // The row lock protects one acceptance. Different imports can still compete for the same title.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${namespaceId}), hashtext('page-import'))`);
      const allocate = await importStemAllocator(tx, namespaceId);
      const slug = allocate(recipe.title);
      const bundle = pageBundle(capture, recipe, slug);
      // Only the corrected ingredient and direction arrays feed conversion. Keep the original
      // transcription and page addresses in private source metadata, outside Version bodies.
      const [source] = bundle.sources ?? [];
      bundle.sources = [{ ...source, pageImport: importId, capture, reviewed: lines.data }];
      const added = await storeBundle(tx, namespaceId, bundle, null, { importId, imported: 0, recipes: [] });
      await tx
        .update(schema.imports)
        .set({ status: "done", archive: null, updatedAt: sql`now()` })
        .where(whereImport(parsed.data));
      return added;
    });
  }

  // PageReview treats a resolved save as acceptance. Reject stale and invalid submissions too.
  async function accept(scope: PageDraftScope, input: unknown) {
    const added = await save(scope, input).catch(() => undefined);
    if (!added) throw new Error("page review could not be saved");
    return added;
  }

  return { capture, review, accept };
}
