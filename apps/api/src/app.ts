import { OpenAPIHono } from "@hono/zod-openapi";
import type { Context, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import type { AppDeps, AppEnv } from "./context.ts";
import { MAX_IMPORT_BYTES } from "./imports.ts";
import { openApiDocument } from "./openapi.ts";
import { MAX_CAPTURE_BYTES } from "./page-import.ts";
import { problem, ProblemSchema, toValidationErrors, type ProblemSlug } from "./problems.ts";
import { registerConversions } from "./routes/conversions.ts";
import { registerCookBatches } from "./routes/cook-batches.ts";
import { registerCookEvents } from "./routes/cook-events.ts";
import { registerCooks } from "./routes/cooks.ts";
import { registerDrafts } from "./routes/drafts.ts";
import { registerForks } from "./routes/forks.ts";
import { registerGrocery } from "./routes/grocery.ts";
import { registerGrocerySync } from "./routes/grocery-sync.ts";
import { registerHealth } from "./routes/health.ts";
import { registerHousehold } from "./routes/household.ts";
import { registerImports } from "./routes/imports.ts";
import { registerLibrary } from "./routes/library.ts";
import { registerMe } from "./routes/me.ts";
import { registerMirror } from "./routes/mirror.ts";
import { registerPantry } from "./routes/pantry.ts";
import { registerSkus, SKU_PATH } from "./routes/skus.ts";
import { registerSync, syncScope } from "./routes/sync.ts";
import { registerTimingConsent } from "./routes/timing-consent.ts";
import { sharedSkuRegistry } from "./shared-sku-registry.ts";
import { serveWeb } from "./web.ts";

/** 1 MiB, applied before any parsing. */
export const MAX_BODY_BYTES = 1_048_576;

/** The `/api/v1` routes that answer without a session. */
const OPEN_PATHS: ReadonlySet<string> = new Set(["/api/v1/health", "/api/v1/openapi.json"]);

/** Problems that Hono's own middleware raises as HTTPExceptions. */
const FROM_HTTP_EXCEPTION: Readonly<Record<number, ProblemSlug>> = {
  400: "malformed-request",
  413: "payload-too-large",
  415: "unsupported-media-type",
};

/** Builds the API. It holds no module-level state, so tests build as many as they need. */
export function createApp(deps: AppDeps): OpenAPIHono<AppEnv> {
  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (result, c) => {
      // JSON operations accept only application/json; the library lets an untyped empty body through.
      const type = c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase();
      if (result.target === "json" && type !== "application/json") return problem(c, "unsupported-media-type");
      if (!result.success)
        return problem(c, "validation-failed", { errors: toValidationErrors(result.target, result.error) });
      return undefined;
    },
  });

  app.use(async (c, next) => {
    const requestId = crypto.randomUUID();
    c.set("ctx", { requestId });
    await next();
    c.res.headers.set("X-Request-Id", requestId);
  });
  // Include validation and authentication failures as well as private snapshots and scans.
  app.use(`${SKU_PATH}/*`, async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });
  app.use("/api/v1/mirror/*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });
  // The global limit runs before any route, so an upload's larger limit is a branch here, not a second
  // middleware inside the route: the first bodyLimit would already have refused the archive.
  const limit = (maxSize: number) =>
    bodyLimit({ maxSize, onError: (c: Context<AppEnv>) => problem(c, "payload-too-large") });
  const smallBody = limit(MAX_BODY_BYTES);
  const uploadBody = limit(MAX_IMPORT_BYTES);
  const captureBody = deps.auth && deps.db && deps.localPageExtractor ? limit(MAX_CAPTURE_BYTES) : undefined;
  app.use((c, next) => {
    if (c.req.method === "POST") {
      if (c.req.path === "/api/v1/imports") return uploadBody(c, next);
      if (captureBody && /^\/api\/v1\/imports\/[^/]+\/capture$/u.test(c.req.path)) {
        return captureBody(c, next);
      }
    }
    return smallBody(c, next);
  });

  if (deps.auth !== undefined) {
    const auth = deps.auth;
    // Better Auth owns its own routes, sign-up included, under the base path it defaults to.
    app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw));
    // Include session failures so a later sign-in always reaches the server.
    app.use(syncScope.getRoutingPath(), async (c, next) => {
      c.header("Cache-Control", "no-store");
      await next();
    });
    const requireSession: MiddlewareHandler<AppEnv> = async (c, next) => {
      if (OPEN_PATHS.has(c.req.path)) return next();
      const session = await auth.api.getSession({ headers: c.req.raw.headers });
      if (session === null) return problem(c, "unauthorized");
      const { id, email, name } = session.user;
      c.set("ctx", { ...c.var.ctx, user: { id, email, name }, sessionId: session.session.id });
      return next();
    };
    app.use("/api/v1/*", requireSession);
    registerMe(app);
    if (deps.db !== undefined) {
      registerHousehold(app, deps.db);
      registerLibrary(app, deps.db, deps.nutrition);
      registerForks(app, deps.db);
      registerMirror(app, deps.db, MAX_BODY_BYTES);
      registerCooks(app, deps.db);
      registerCookEvents(app, deps.db);
      registerTimingConsent(app, deps.db);
      registerCookBatches(app, deps.db);
      registerGrocery(app, deps.db);
      registerGrocerySync(app, deps.db);
      registerPantry(app, deps.db);
      registerSkus(app, deps.db, deps.skuRegistry ?? (() => sharedSkuRegistry), MAX_BODY_BYTES);
      registerImports(app, deps.db, deps.localPageExtractor);
      registerConversions(app, deps.db, deps.conversionModel);
      registerDrafts(app, deps.db);
      registerSync(app, deps.db);
    }
  }

  app.notFound((c) => problem(c, "not-found"));
  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      const slug = FROM_HTTP_EXCEPTION[err.status];
      if (slug !== undefined) return problem(c, slug);
    }
    // Fixed fields only: never the message, stack, headers, or body, which can hold private data.
    deps.logger.error({ requestId: c.var.ctx.requestId, method: c.req.method, errorName: err.name }, "unhandled error");
    return problem(c, "internal-error");
  });

  app.openAPIRegistry.register("Problem", ProblemSchema);
  registerHealth(app);
  app.get("/api/v1/openapi.json", (c) => c.json(openApiDocument(app)));
  if (deps.webRoot !== undefined) serveWeb(app, deps.webRoot);
  return app;
}
