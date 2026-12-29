// Paprika and URL jobs, progress, optional local capture and review of cookbook pages.
// Household membership determines the namespace for every operation.
import { createHash } from "node:crypto";
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { enqueueJob, schema, withNamespace } from "@honestonions/db";
import { and, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AppEnv } from "../context.ts";
import { PageScope, ReviewedLines } from "../page-draft.ts";
import {
  createPageImports,
  localPageProvider,
  MAX_CAPTURE_BYTES,
  MAX_PDF_PAGES,
  PageReviewError,
  type LocalPageExtractor,
} from "../page-import.ts";
import { problem, problemResponses, toValidationErrors } from "../problems.ts";
import { householdOf, jsonOf, type RouteResult } from "../request.ts";

export const ImportStatusSchema = z.enum(["queued", "running", "done", "failed"]).openapi("ImportStatus", {
  description: "What an import is doing.",
});

export const ImportFailureSchema = z
  .object({
    index: z.number().int().openapi({ description: "The recipe's place among the archive's entries." }),
    name: z.string().optional().openapi({ description: "The recipe's name, when the archive gave one." }),
    reason: z.string().openapi({ description: "Why the recipe couldn't be converted." }),
  })
  .openapi("ImportFailure", { description: "One recipe an import couldn't convert." });

export const ImportRecipeSchema = z
  .object({
    ref: z.string().openapi({ description: "The ref that now names the imported recipe." }),
    title: z.string().openapi({ description: "The recipe's title." }),
  })
  .openapi("ImportRecipe", { description: "One recipe an import added." });

export const ImportSchema = z
  .object({
    id: z.string(),
    status: ImportStatusSchema,
    total: z.number().int().nullable().openapi({ description: "How many recipes the archive held." }),
    imported: z.number().int(),
    duplicates: z.number().int().openapi({ description: "Recipes already held, and so not imported again." }),
    failures: z.array(ImportFailureSchema),
    recipes: z.array(ImportRecipeSchema).openapi({ description: "The recipes the import added." }),
    error: z.string().nullable().openapi({ description: "Why the whole import failed, when it did." }),
  })
  .openapi("Import", { description: "One upload and what the job did with it." });

export const CreatedImportSchema = z
  .object({ id: z.string() })
  .openapi("CreatedImport", { description: "A queued import's id." });

/** The upload's one field: the household's `.paprikarecipes` archive. */
export const ImportUploadSchema = z
  .object({
    file: z.string().openapi({ type: "string", format: "binary", description: "A Paprika `.paprikarecipes` archive." }),
  })
  .openapi("ImportUpload");

/** A URL import's one field: the public page the household wants read. */
export const UrlImportSchema = z
  .object({
    url: z
      .string()
      .openapi({ format: "uri", description: "A public web page with a schema.org Recipe in JSON-LD or microdata." }),
  })
  .openapi("UrlImport");

export const createImport = createRoute({
  method: "post",
  path: "/api/v1/imports",
  operationId: "createImport",
  tags: ["imports"],
  summary: "Import a Paprika archive",
  description: "Queues a Paprika export for import, one L0 recipe per entry, and returns the import's id.",
  request: {
    body: { required: true, content: { "multipart/form-data": { schema: ImportUploadSchema } } },
  },
  responses: {
    202: {
      description: "The queued import.",
      content: { "application/json": { schema: CreatedImportSchema } },
    },
    ...problemResponses,
  },
});

export const createUrlImport = createRoute({
  method: "post",
  path: "/api/v1/imports/url",
  operationId: "createUrlImport",
  tags: ["imports"],
  summary: "Import a recipe from a web page",
  description:
    "Queues a public web page for L0 import and returns the import's id. The first JSON-LD Recipe takes precedence over inline microdata.",
  request: {
    body: { required: true, content: { "application/json": { schema: UrlImportSchema } } },
  },
  responses: {
    202: {
      description: "The queued import.",
      content: { "application/json": { schema: CreatedImportSchema } },
    },
    ...problemResponses,
  },
});

const ImportIdParams = z.object({ id: z.string() });

export const getImport = createRoute({
  method: "get",
  path: "/api/v1/imports/{id}",
  operationId: "getImport",
  tags: ["imports"],
  summary: "An import's progress",
  description: "What an import has done so far: its status, totals, and each recipe it couldn't convert.",
  request: { params: ImportIdParams },
  responses: {
    200: { description: "The import.", content: { "application/json": { schema: ImportSchema } } },
    ...problemResponses,
  },
});

const CAPTURE_HEADER = "X-Local-Page-Capture";
const REVIEW_HEADER = "X-Page-Review-Scope";

// A precondition only. The authenticated membership still supplies the namespace on every request.
function pageScope(userId: string | undefined, householdId: string) {
  if (userId === undefined) return undefined;
  return createHash("sha256")
    .update(JSON.stringify([userId, householdId]))
    .digest("hex");
}

const CaptureParams = z.object({ id: PageScope.shape.importId });
const PageFile = z.string().openapi({ type: "string", format: "binary" });

const capturePage = createRoute({
  method: "post",
  path: "/api/v1/imports/{id}/capture",
  operationId: "capturePage",
  tags: ["imports"],
  summary: "Stage a private cookbook transcription for review",
  description:
    `Send one photo or a PDF of up to ${MAX_PDF_PAGES} pages as raw bytes (maximum ${MAX_CAPTURE_BYTES} bytes). ` +
    "Choose a fresh UUID per import and reuse it on retries. Requires a local extractor (409 when disabled). " +
    "Review, acceptance and conversion are separate actions.",
  request: {
    params: CaptureParams,
    headers: z.object({
      [CAPTURE_HEADER]: z.string().optional().openapi({
        description: "Echo the offer from listPageReviews. A changed user or household returns 409 before extraction.",
      }),
    }),
    body: {
      required: true,
      content: {
        "image/jpeg": { schema: PageFile },
        "image/png": { schema: PageFile },
        "application/pdf": { schema: PageFile },
      },
    },
  },
  responses: {
    200: {
      description: "The import id of the new or previously captured recipe.",
      content: { "application/json": { schema: z.object({ id: z.uuid() }) } },
    },
    ...problemResponses,
  },
});

const PendingPage = z.object({
  id: z.string(),
  title: z.string(),
  kind: z.enum(["photo", "pdf"]),
  retrieved: z.string(),
});

const ReviewPage = z
  .object({
    id: z.string(),
    lines: z.array(
      z.object({
        source: z.string(),
        text: z.string().nullable(),
        amount: z.string().nullable().optional(),
      }),
    ),
  })
  .openapi("ReviewPage");

const listPageReviews = createRoute({
  method: "get",
  path: "/api/v1/imports/reviews",
  operationId: "listPageReviews",
  tags: ["imports"],
  summary: "List cookbook pages awaiting household review",
  responses: {
    200: {
      description: "Pending imports, newest first.",
      headers: {
        [CAPTURE_HEADER]: {
          description: "Only present when local extraction is available. Echo this value on capturePage.",
          schema: { type: "string", pattern: "^[a-f0-9]{64}$" },
        },
      },
      content: { "application/json": { schema: z.array(PendingPage) } },
    },
    ...problemResponses,
  },
});

const getPageReview = createRoute({
  method: "get",
  path: "/api/v1/imports/{id}/review",
  operationId: "getPageReview",
  tags: ["imports"],
  summary: "Read the pending transcription of a cookbook recipe",
  request: { params: ImportIdParams },
  responses: {
    200: {
      description: "Pages in source order. A null amount needs an explicit quantity and ingredient.",
      headers: {
        [REVIEW_HEADER]: {
          description: "Identifies the reviewing user and household. Echo on acceptPageReview.",
          schema: { type: "string", pattern: "^[a-f0-9]{64}$" },
        },
      },
      content: { "application/json": { schema: z.array(ReviewPage) } },
    },
    ...problemResponses,
  },
});

const acceptPageReview = createRoute({
  method: "post",
  path: "/api/v1/imports/{id}/review",
  operationId: "acceptPageReview",
  tags: ["imports"],
  summary: "Accept all reviewed lines as a private L0 recipe",
  description:
    "Submit every line in page order. Repeating the same review returns the original recipe. Conversion is a separate request.",
  request: {
    params: ImportIdParams,
    headers: z.object({
      [REVIEW_HEADER]: z.string().optional().openapi({
        description: "Echo the scope from getPageReview. A changed user or household returns 409 before acceptance.",
      }),
    }),
    body: { required: true, content: { "application/json": { schema: ReviewedLines } } },
  },
  responses: {
    200: { description: "The imported recipe.", content: { "application/json": { schema: ImportRecipeSchema } } },
    ...problemResponses,
  },
});

/** The upload's bytes as base64 text, so the queued row is all the job needs. */
function archiveOf(file: File): Promise<string> {
  return file.arrayBuffer().then((bytes) => Buffer.from(bytes).toString("base64"));
}

/** The page's normalized URL when a household may have it read, else `undefined`. */
function pageUrlOf(body: unknown): string | undefined {
  const parsed = UrlImportSchema.safeParse(body);
  if (!parsed.success) return undefined;
  let url: URL;
  try {
    url = new URL(parsed.data.url);
  } catch {
    return undefined;
  }
  const page = (url.protocol === "http:" || url.protocol === "https:") && url.username === "" && url.password === "";
  return page ? url.href : undefined;
}

/** Register the imports routes. */
export function registerImports(app: OpenAPIHono<AppEnv>, db: NodePgDatabase, extract?: LocalPageExtractor): void {
  app.openAPIRegistry.registerPath(createImport);
  app.openAPIRegistry.registerPath(createUrlImport);
  app.openAPIRegistry.registerPath(getImport);
  app.openAPIRegistry.registerPath(capturePage);
  app.openAPIRegistry.registerPath(listPageReviews);
  app.openAPIRegistry.registerPath(getPageReview);
  app.openAPIRegistry.registerPath(acceptPageReview);

  const pages = createPageImports(db);

  app.post(capturePage.getRoutingPath(), async (c): RouteResult<typeof capturePage> => {
    c.header("Cache-Control", "private, no-store");
    const namespaceId = await householdOf(c, db);
    if (typeof namespaceId !== "string") return namespaceId;
    if (!extract) return problem(c, "conflict", { detail: "no local page extractor is configured" });

    const expected = c.req.header(CAPTURE_HEADER);
    if (expected !== undefined && expected !== pageScope(c.var.ctx.user?.id, namespaceId)) {
      return problem(c, "conflict");
    }

    const params = CaptureParams.safeParse(c.req.param());
    if (!params.success) return problem(c, "validation-failed", { errors: toValidationErrors("param", params.error) });
    const bytes = await c.req.raw.bytes().catch(() => undefined);
    if (!bytes?.length) return problem(c, "malformed-request");
    // The global middleware can short-circuit on Content-Length. Check the actual bytes too.
    if (bytes.length > MAX_CAPTURE_BYTES) return problem(c, "payload-too-large");
    const type = c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase();
    const file = localPageProvider(type, bytes, extract);
    if (!file) return problem(c, "unsupported-media-type");

    const importId = params.data.id;
    const retrieved = new Date().toISOString().slice(0, 10);
    const result = await pages.capture({ namespaceId, importId, retrieved, kind: file.kind }, file.provider);
    if (result === "done") return c.json({ id: importId }, 200);
    if (result === "invalid-response") {
      return problem(c, "validation-failed", { errors: [{ pointer: "/body", code: "custom" }] });
    }
    return problem(c, "internal-error");
  });

  app.get(listPageReviews.getRoutingPath(), async (c): RouteResult<typeof listPageReviews> => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;
    c.header("Cache-Control", "private, no-store");
    const pending = await pages.pending(householdId);
    if (extract) c.header(CAPTURE_HEADER, pageScope(c.var.ctx.user?.id, householdId));
    return c.json(pending, 200);
  });

  app.get(getPageReview.getRoutingPath(), async (c): RouteResult<typeof getPageReview> => {
    const namespaceId = await householdOf(c, db);
    if (typeof namespaceId !== "string") return namespaceId;
    c.header("Cache-Control", "private, no-store");
    const review = await pages.review({ namespaceId, importId: c.req.param("id") });
    if (!review) return problem(c, "not-found");
    c.header(REVIEW_HEADER, pageScope(c.var.ctx.user?.id, namespaceId));
    return c.json(review, 200);
  });

  app.post(acceptPageReview.getRoutingPath(), async (c): RouteResult<typeof acceptPageReview> => {
    const namespaceId = await householdOf(c, db);
    if (typeof namespaceId !== "string") return namespaceId;
    c.header("Cache-Control", "private, no-store");
    const expected = c.req.header(REVIEW_HEADER);
    if (expected !== undefined && expected !== pageScope(c.var.ctx.user?.id, namespaceId)) {
      return problem(c, "conflict");
    }
    const json = await jsonOf(c);
    if (json instanceof Response) return json;
    try {
      return c.json(await pages.accept({ namespaceId, importId: c.req.param("id") }, json.body), 200);
    } catch (error) {
      if (!(error instanceof PageReviewError)) throw error;
      if (error.reason === "missing") return problem(c, "not-found");
      if (error.reason === "conflict") return problem(c, "conflict");
      return problem(c, "validation-failed", { errors: [{ pointer: "/body", code: "custom" }] });
    }
  });

  app.post(createImport.getRoutingPath(), async (c): RouteResult<typeof createImport> => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;

    const type = c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (type !== "multipart/form-data") return problem(c, "unsupported-media-type");

    let form: FormData;
    try {
      form = await c.req.formData();
    } catch {
      return problem(c, "malformed-request");
    }
    const file = form.get("file");
    if (!(file instanceof File)) {
      return problem(c, "validation-failed", { errors: [{ pointer: "/body/file", code: "custom" }] });
    }

    const archive = await archiveOf(file);
    const id = await withNamespace(db, householdId, async (tx) => {
      const [row] = await tx
        .insert(schema.imports)
        .values({ namespaceId: householdId, status: "queued", archive })
        .returning({ id: schema.imports.id });
      if (row === undefined) throw new Error("import was not stored");
      await enqueueJob(tx, "import.paprika", { namespaceId: householdId, importId: row.id });
      return row.id;
    });
    return c.json({ id }, 202);
  });

  app.post(createUrlImport.getRoutingPath(), async (c): RouteResult<typeof createUrlImport> => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;

    const json = await jsonOf(c);
    if (json instanceof Response) return json;
    const { body } = json;
    const url = pageUrlOf(body);
    if (url === undefined) {
      return problem(c, "validation-failed", { errors: [{ pointer: "/body/url", code: "custom" }] });
    }

    const id = await withNamespace(db, householdId, async (tx) => {
      const [row] = await tx
        .insert(schema.imports)
        .values({ namespaceId: householdId, status: "queued" })
        .returning({ id: schema.imports.id });
      if (row === undefined) throw new Error("import was not stored");
      await enqueueJob(tx, "import.url", { namespaceId: householdId, importId: row.id, url });
      return row.id;
    });
    return c.json({ id }, 202);
  });

  app.get(getImport.getRoutingPath(), async (c): RouteResult<typeof getImport> => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;
    const id = c.req.param("id");
    // A non-uuid id never reaches Postgres, where it would be a type error rather than a missing row.
    if (!z.uuid().safeParse(id).success) return problem(c, "not-found");
    const [row] = await withNamespace(db, householdId, (tx) =>
      tx
        .select({
          id: schema.imports.id,
          status: schema.imports.status,
          total: schema.imports.total,
          imported: schema.imports.imported,
          duplicates: schema.imports.duplicates,
          failures: schema.imports.failures,
          recipes: schema.imports.recipes,
          error: schema.imports.error,
        })
        .from(schema.imports)
        .where(and(eq(schema.imports.namespaceId, householdId), eq(schema.imports.id, id)))
        .limit(1),
    );
    if (row === undefined) return problem(c, "not-found");
    return c.json(row, 200);
  });
}
