// Server-side only. The caller supplies a trusted household scope, a stable import id and a local
// extraction adapter. No network provider or automatic conversion is configured here.
import { isDeepStrictEqual } from "node:util";
import { schema, withNamespace } from "@honestonions/db";
import { and, desc, eq, like, sql } from "drizzle-orm";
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
  type PageTranscription,
} from "./page-draft.ts";

export const MAX_CAPTURE_BYTES = 5 * 1_048_576;
export const MAX_PDF_PAGES = 8;

const MediaType = z.enum(["image/jpeg", "image/png", "application/pdf"]);
const signatures = {
  "image/jpeg": [0xff, 0xd8, 0xff],
  "image/png": [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  "application/pdf": [0x25, 0x50, 0x44, 0x46, 0x2d],
};

/**
 * Trusted, local only. Validate the full file, bound decoding and return every page in order.
 * Return undefined for malformed or over-limit files. Never truncate, log, retain or send the media.
 */
export type LocalPageExtractor = (file: {
  mediaType: z.infer<typeof MediaType>;
  bytes: Uint8Array;
  maxPages: number;
}) => Promise<PageTranscription | undefined>;

/** Check the declared type against the signature. Only the winner of the import claim runs extraction. */
export function localPageProvider(type: string | undefined, bytes: Uint8Array, extract: LocalPageExtractor) {
  const parsed = MediaType.safeParse(type);
  if (!parsed.success) return;
  const mediaType = parsed.data;
  const signature = signatures[mediaType];
  if (bytes.length <= signature.length || !signature.every((byte, i) => bytes[i] === byte)) return;
  const kind = mediaType === "application/pdf" ? "pdf" : "photo";
  const maxPages = kind === "pdf" ? MAX_PDF_PAGES : 1;
  return {
    kind,
    provider: async () => {
      const transcription = await extract({ mediaType, bytes, maxPages });
      if (Array.isArray(transcription?.pages) && transcription.pages.length <= maxPages) return transcription;
      return undefined;
    },
  };
}

// Private staging on the import row. The prefix cannot occur in a base64 Paprika archive.
const PREFIX = "page:1:";
const whereImport = ({ namespaceId, importId }: PageDraftScope) =>
  and(eq(schema.imports.namespaceId, namespaceId), eq(schema.imports.id, importId));

function staged(row: Pick<typeof schema.imports.$inferSelect, "status" | "archive"> | undefined) {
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

/** Expected refusals carry no source text or database diagnostics. */
export class PageReviewError extends Error {
  readonly reason: "missing" | "invalid" | "conflict";

  constructor(reason: PageReviewError["reason"]) {
    super("page review could not be saved");
    this.reason = reason;
  }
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

  // A running Paprika or URL import never needs page review. Return only enough to pick a capture.
  async function pending(namespaceId: string) {
    const { imports } = schema;
    return withNamespace(db, namespaceId, async (tx) => {
      const rows = await tx
        .select({ id: imports.id, status: imports.status, archive: imports.archive })
        .from(imports)
        .where(
          and(eq(imports.namespaceId, namespaceId), eq(imports.status, "running"), like(imports.archive, PREFIX + "%")),
        )
        .orderBy(desc(imports.createdAt), imports.id);
      return rows.flatMap((row) => {
        const capture = staged(row);
        const title = capture?.pages[0]?.header;
        return capture && title ? [{ id: row.id, title, kind: capture.kind, retrieved: capture.retrieved }] : [];
      });
    });
  }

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
    if (!parsed.success) throw new PageReviewError("missing");
    const lines = ReviewedLines.safeParse(input);
    if (!lines.success) throw new PageReviewError("invalid");
    const { namespaceId, importId } = parsed.data;
    return withNamespace(db, namespaceId, async (tx) => {
      const [row] = await tx.select().from(schema.imports).where(whereImport(parsed.data)).for("update");
      if (!row) throw new PageReviewError("missing");
      const capture = staged(row);
      if (!capture) {
        const previous = await receipt(tx, parsed.data, row);
        if (!previous) throw new PageReviewError("missing");
        if (!isDeepStrictEqual(previous.reviewed, lines.data)) throw new PageReviewError("conflict");
        return previous.added;
      }
      const recipe = reviewedRecipe(capture, lines.data);
      if (!recipe) throw new PageReviewError("invalid");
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
    // Discard database and converter diagnostics, which may contain private lines.
    const added = await save(scope, input).catch((error: unknown) => {
      if (error instanceof PageReviewError) throw error;
      return undefined;
    });
    if (!added) throw new Error("page review could not be saved");
    return added;
  }

  return { capture, pending, review, accept };
}
