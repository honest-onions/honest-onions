// A scan can suggest an amount. Only a separate, explicit pantry edit can change a balance.
import { createHash, randomUUID } from "node:crypto";
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { Ref } from "@honestonions/recipe-schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AppDeps, AppEnv } from "../context.ts";
import { problem, problemResponses, type ProblemContext } from "../problems.ts";
import { invalidField, requireHousehold } from "../request.ts";
import { BarcodeAttribution, BarcodeScan, HouseholdSkus, PackageConfirmation, SkuCandidate } from "../sku-registry.ts";
import { HouseholdSkuChange, loadHouseholdSkus, lookupHouseholdSku, saveHouseholdSkus } from "../sku-store.ts";

export const SKU_PATH = "/api/v1/household/skus";
export const SkuBinding = z.string().regex(/^[a-f0-9]{64}$/);

// The binding prevents a stale tab from sending its work under another login.
// Authentication and the locked membership and session rows supply all authority.
export function skuActor(c: ProblemContext, householdId: string) {
  const { user, sessionId } = c.var.ctx;
  if (!user || !sessionId) return undefined;
  const bind = (...review: (string | null)[]) =>
    createHash("sha256")
      .update(JSON.stringify(["skus", sessionId, user.id, householdId, ...review]))
      .digest("hex");
  return { userId: user.id, householdId, sessionId, bind };
}

// Reject excess rows before Zod walks every element and allocates per-row errors.
function bounded<T extends z.ZodType>(items: z.ZodArray<T>, maximum: number) {
  return z.preprocess((value, ctx) => {
    if (Array.isArray(value) && value.length > maximum) {
      ctx.addIssue({ code: "too_big", origin: "array", maximum });
      return z.NEVER;
    }
    return value;
  }, items.max(maximum));
}

const revision = z.uuid().nullable();
const snapshot = HouseholdSkus.openapi("HouseholdSkuSnapshot");
const edit = HouseholdSkuChange.shape.snapshot;
const override = edit.shape.overrides.element;
const Change = HouseholdSkuChange.extend({
  binding: SkuBinding,
  snapshot: edit.extend({
    links: bounded(edit.shape.links, 256),
    overrides: bounded(z.array(override.extend({ barcodes: bounded(override.shape.barcodes, 16) })), 256),
  }),
}).openapi("ChangeHouseholdSkus");

// A later PUT must include every assigned private SKU and a non-null revision.
// Both are UUIDs, so we can measure the complete edit before allocating any IDs.
function nextEditBytes(body: z.infer<typeof Change>) {
  const uuid = "00000000-0000-4000-8000-000000000000";
  const overrides = body.snapshot.overrides.map((row) => ({ ...row, sku: row.sku ?? uuid }));
  const next = { ...body, expected: uuid, snapshot: { ...body.snapshot, overrides } };
  return Buffer.byteLength(JSON.stringify(next), "utf8");
}

const load = createRoute({
  method: "get",
  path: SKU_PATH,
  operationId: "loadHouseholdSkus",
  tags: ["household"],
  summary: "Review private Product links and package overrides",
  description: "Check the returned account and household against the open view before using the session binding.",
  responses: {
    200: {
      description: "The private snapshot. A null revision means no snapshot has been saved.",
      content: {
        "application/json": {
          schema: z.object({ accountId: z.string(), householdId: z.uuid(), binding: SkuBinding, revision, snapshot }),
        },
      },
    },
    ...problemResponses,
  },
});

const save = createRoute({
  method: "put",
  path: SKU_PATH,
  operationId: "saveHouseholdSkus",
  tags: ["household"],
  summary: "Replace the reviewed household snapshot",
  description:
    "Send the loaded binding and revision (expected). Omit sku for a new package. Omitted rows are removed. A stale binding or revision returns 409. Both this request and the next compact JSON edit with assigned IDs and revision must fit in 1 MiB (413).",
  request: { body: { required: true, content: { "application/json": { schema: Change } } } },
  responses: {
    200: {
      description: "The saved snapshot with assigned private IDs and a new revision.",
      content: { "application/json": { schema: z.object({ revision: z.uuid(), snapshot }) } },
    },
    ...problemResponses,
  },
});

const scan = BarcodeScan.extend({ scanId: z.uuid() }).openapi("BarcodeScan");
const candidate = SkuCandidate.openapi("SkuCandidate");
const attribution = BarcodeAttribution.optional();
const lookup = createRoute({
  method: "post",
  path: `${SKU_PATH}/lookup`,
  operationId: "lookupHouseholdSku",
  tags: ["household"],
  summary: "Look up an exact barcode for a requested household Product",
  description:
    "Send the binding from loadHouseholdSkus. Show the barcode, packages and any attribution. Every match requires explicit confirmation.",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: BarcodeScan.omit({ scanId: true }).extend({ binding: SkuBinding }) } },
    },
  },
  responses: {
    200: {
      description: "The current snapshot revision and either a package review or a reason no package is offered.",
      content: {
        "application/json": {
          schema: z
            .object({
              revision,
              result: z.union([
                z.object({ status: z.enum(["unknown", "wrong-product", "needs-mapping", "stale"]), attribution }),
                z.object({
                  status: z.enum(["review", "ambiguous"]),
                  scan,
                  scanBinding: SkuBinding,
                  revision: Ref.shape.target,
                  candidates: z.array(candidate),
                  attribution,
                }),
              ]),
            })
            .openapi("HouseholdSkuLookup"),
        },
      },
    },
    ...problemResponses,
  },
});

const Confirm = z.strictObject({
  scan,
  scanBinding: SkuBinding,
  expected: revision,
  choice: PackageConfirmation.extend({ revision: Ref.shape.target }),
});
const confirm = createRoute({
  method: "post",
  path: `${SKU_PATH}/confirm`,
  operationId: "confirmHouseholdSku",
  tags: ["household"],
  summary: "Check the selected package again without changing pantry stock",
  description:
    "Return the scan and scanBinding with the outer revision as expected and the displayed package revision in choice. A changed review or session returns 409.",
  request: { body: { required: true, content: { "application/json": { schema: Confirm } } } },
  responses: {
    200: {
      description: "The confirmed package suggests an amount for its own Product only.",
      content: {
        "application/json": {
          schema: z.object({
            status: z.literal("confirmed"),
            householdId: z.uuid(),
            scan,
            pack: candidate,
            attribution,
          }),
        },
      },
    },
    ...problemResponses,
  },
});

export function registerSkus(
  app: OpenAPIHono<AppEnv>,
  db: NodePgDatabase,
  registry: NonNullable<AppDeps["skuRegistry"]>,
  maxBodyBytes: number,
): void {
  const middleware = requireHousehold(db);
  app.openapi({ ...load, middleware }, async (c) => {
    const actor = skuActor(c, c.var.householdId);
    if (!actor) return problem(c, "unauthorized");
    const current = await loadHouseholdSkus(db, actor);
    if (!current) return problem(c, "not-found");
    return c.json({ accountId: actor.userId, householdId: actor.householdId, binding: actor.bind(), ...current }, 200);
  });

  app.openapi({ ...save, middleware }, async (c) => {
    const actor = skuActor(c, c.var.householdId);
    if (!actor) return problem(c, "unauthorized");
    const body = c.req.valid("json");
    const { binding, ...change } = body;
    if (binding !== actor.bind()) return problem(c, "conflict");
    if (nextEditBytes(body) > maxBodyBytes) return problem(c, "payload-too-large");
    const saved = await saveHouseholdSkus(db, actor, registry, change);
    if (!saved) return problem(c, "not-found");
    if (!saved.ok) return saved.reason === "conflict" ? problem(c, "conflict") : invalidField(c, "snapshot");
    return c.json({ revision: saved.revision, snapshot: saved.snapshot }, 200);
  });

  app.openapi({ ...lookup, middleware }, async (c) => {
    const actor = skuActor(c, c.var.householdId);
    if (!actor) return problem(c, "unauthorized");
    const { binding, ...input } = c.req.valid("json");
    if (binding !== actor.bind()) return problem(c, "conflict");
    const found = await lookupHouseholdSku(db, actor, registry, { ...input, scanId: randomUUID() });
    if (!found) return problem(c, "not-found");
    const { revision, result } = found;
    if ("revision" in result) {
      // The package revision already covers the exact scan, all candidates and attribution.
      const scanBinding = actor.bind(revision, result.revision);
      return c.json({ revision, result: { ...result, scanBinding } }, 200);
    }
    if (result.status === "invalid-scan" || result.status === "unconfirmed" || result.status === "confirmed")
      return invalidField(c, "barcode");
    return c.json({ revision, result }, 200);
  });

  app.openapi({ ...confirm, middleware }, async (c) => {
    const actor = skuActor(c, c.var.householdId);
    if (!actor) return problem(c, "unauthorized");
    const { scan, scanBinding, expected, choice } = c.req.valid("json");
    if (scanBinding !== actor.bind(expected, choice.revision)) return problem(c, "conflict");
    const checked = await lookupHouseholdSku(db, actor, registry, scan, { expected, choice });
    if (!checked) return problem(c, "not-found");
    if (checked.result.status !== "confirmed") return problem(c, "conflict");
    return c.json(checked.result, 200);
  });
}
