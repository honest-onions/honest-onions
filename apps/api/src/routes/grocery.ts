// The household's grocery list: one line per Product a recipe's shopping list needs, plus free-text items
// anyone adds, ticked off as they are bought. An item's amounts are recomputed from the recipes that added
// it, never stored; every read and write runs inside `withNamespace`, so a household sees only its own list.
import { randomUUID } from "node:crypto";
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { schema, withNamespace } from "@honestonions/db";
import { type CookBatchBindings, type Expansion, type Library, expand, productName } from "@honestonions/engines/core";
import { type ShoppingCook, shoppingList, shoppingListForCooks } from "@honestonions/engines/scale";
import { ProductId, Ref, type Quantity, displayQuantity, parseQuantity } from "@honestonions/recipe-schema";
import { withHouseholdSync } from "@honestonions/household-sync";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Context } from "hono";
import type { AppEnv } from "../context.ts";
import { savedBatchSelections, storedBatchBindings } from "../cook-batches.ts";
import {
  appendSources,
  deleteGrocery,
  editGrocery,
  groceries,
  putGrocery,
  sourcesByProduct,
  type GrocerySource,
} from "../groceries.ts";
import { containsInvalidJsonbText, invalidRecipeMap } from "../jsonb.ts";
import { getRef } from "../objects.ts";
import { problem, problemResponses, toValidationErrors } from "../problems.ts";
import { loadRecipe } from "../recipes.ts";
import { householdOf, invalidField, jsonOf, type RouteResult } from "../request.ts";
import { paramFits, unusableRecipeIssues } from "./library.ts";
import { StockQuantity } from "./pantry.ts";

export const GroceryItemSchema = z
  .object({
    id: z.string(),
    product: ProductId.nullable().openapi({ description: "The Product the item buys; null for a manual item." }),
    text: z.string().openapi({ description: "What the list shows for it." }),
    checked: z.boolean(),
    totals: z.array(z.string()).openapi({ description: "One purchase amount per measure, as `shoppingList()` gives." }),
    unquantified: z
      .array(z.string())
      .openapi({ description: "The texts of amounts with no quantity, such as 'to taste'." }),
    recipes: z.array(z.string()).openapi({ description: "The ref of each recipe that added it, once." }),
  })
  .openapi("GroceryItem", { description: "One line of a household's grocery list, with its amounts as computed." });

export const GroceryListSchema = z
  .object({ household: z.uuid(), items: z.array(GroceryItemSchema) })
  .openapi("GroceryList", { description: "A household's grocery list, in the order items were added." });

export const NewGroceryItemSchema = z
  .object({ text: z.string().openapi({ description: "What to buy, in words." }) })
  .openapi("NewGroceryItem", { description: "A free-text item to add to the list." });

export const CreatedGroceryItemSchema = z
  .object({ id: z.string() })
  .openapi("CreatedGroceryItem", { description: "An added item's id." });

export const FromRecipeSchema = z
  .object({
    // The ref rule comes from the schema, so an invalid name is refused with a pointer to `/body/ref`.
    ref: Ref.shape.name,
    params: z
      .record(z.string(), z.string())
      .optional()
      .openapi({ description: "A root param's value as canonical text." }),
    choose: z
      .record(z.string(), z.string())
      .optional()
      .openapi({ description: "The cook's pick among a choice's options." }),
  })
  .openapi("GroceryFromRecipe", { description: "A recipe to add the shopping list of, at chosen params and choices." });

const FromCookSchema = z.strictObject({ cook: z.uuid() }).openapi("GroceryFromCook", {
  description: "The id of a Cook in this household.",
});

export const AddedGroceryItemsSchema = z
  .object({ ids: z.array(z.string()) })
  .openapi("AddedGroceryItems", { description: "The items inserted or added to." });

export const CheckGroceryItemSchema = z
  .object({ checked: z.boolean() })
  .openapi("CheckGroceryItem", { description: "Whether the item is ticked off." });

const IdParams = z.object({ id: z.string() });

export const getGroceryList = createRoute({
  method: "get",
  path: "/api/v1/grocery",
  operationId: "getGroceryList",
  tags: ["grocery"],
  summary: "The household's grocery list",
  description: "Every item on the list, in the order it was added, with the amounts its recipes call for.",
  responses: {
    200: {
      description: "The grocery list.",
      content: { "application/json": { schema: GroceryListSchema } },
    },
    ...problemResponses,
  },
});

export const addGroceryItem = createRoute({
  method: "post",
  path: "/api/v1/grocery",
  operationId: "addGroceryItem",
  tags: ["grocery"],
  summary: "Add a manual item",
  description: "Adds a free-text item to the list; it is never merged with anything.",
  request: { body: { required: true, content: { "application/json": { schema: NewGroceryItemSchema } } } },
  responses: {
    201: {
      description: "The added item.",
      content: { "application/json": { schema: CreatedGroceryItemSchema } },
    },
    ...problemResponses,
  },
});

export const addRecipeToGroceryList = createRoute({
  method: "post",
  path: "/api/v1/grocery/from-recipe",
  operationId: "addRecipeToGroceryList",
  tags: ["grocery"],
  summary: "Add a recipe's shopping list",
  description:
    "Adds a recipe's shopping-list lines, one unchecked item per Product, merging into an unchecked item for the same Product.",
  request: { body: { required: true, content: { "application/json": { schema: FromRecipeSchema } } } },
  responses: {
    201: {
      description: "The items inserted or added to.",
      content: { "application/json": { schema: AddedGroceryItemsSchema } },
    },
    ...problemResponses,
  },
});

export const addCookToGroceryList = createRoute({
  method: "post",
  path: "/api/v1/grocery/from-cook",
  operationId: "addCookToGroceryList",
  tags: ["grocery"],
  summary: "Add groceries for a scheduled Cook",
  description: "Use the Version, scale and choices saved with the Cook, even if the recipe has changed.",
  request: { body: { required: true, content: { "application/json": { schema: FromCookSchema } } } },
  responses: {
    201: {
      description: "The items inserted or added to.",
      content: { "application/json": { schema: AddedGroceryItemsSchema } },
    },
    ...problemResponses,
  },
});

const StockSchema = z.strictObject({
  household: z.uuid().optional().openapi({ description: "If present, must still be the caller's household." }),
  stock: z
    .array(
      z.strictObject({
        id: z.uuid().openapi({ description: "Unchecked grocery item for a Product, once per list." }),
        qty: StockQuantity,
      }),
    )
    .min(1)
    .max(256),
});
const PreviewSchema = z
  .object({
    items: z.array(
      GroceryItemSchema.pick({ id: true, totals: true, unquantified: true }).extend({
        used: z.array(z.string()).openapi({ description: "Stock applied, in the measures of the ingredients." }),
        surplus: z.array(z.string()).openapi({ description: "Extra amounts from rounding up to packages." }),
      }),
    ),
  })
  .openapi("GroceryPreview");

const previewGrocery = createRoute({
  method: "post",
  path: "/api/v1/grocery/preview",
  operationId: "previewGrocery",
  tags: ["grocery"],
  summary: "Check the shopping list against stock on hand",
  description:
    "Preview the selected items after applying the supplied balances once across all their recipes. Nothing is saved.",
  request: { body: { required: true, content: { "application/json": { schema: StockSchema } } } },
  responses: {
    200: {
      description: "Purchases after stock deductions.",
      content: { "application/json": { schema: PreviewSchema } },
    },
    ...problemResponses,
  },
});

export const checkGroceryItem = createRoute({
  method: "patch",
  path: "/api/v1/grocery/{id}",
  operationId: "checkGroceryItem",
  tags: ["grocery"],
  summary: "Tick an item off",
  description: "Marks an item as bought, or puts it back on the list.",
  request: {
    params: IdParams,
    body: { required: true, content: { "application/json": { schema: CheckGroceryItemSchema } } },
  },
  responses: { 204: { description: "The item was updated." }, ...problemResponses },
});

export const deleteGroceryItem = createRoute({
  method: "delete",
  path: "/api/v1/grocery/{id}",
  operationId: "deleteGroceryItem",
  tags: ["grocery"],
  summary: "Delete an item",
  description: "Removes one item from the list.",
  request: { params: IdParams },
  responses: { 204: { description: "The item was deleted." }, ...problemResponses },
});

export const clearCheckedGroceryItems = createRoute({
  method: "post",
  path: "/api/v1/grocery/clear-checked",
  operationId: "clearCheckedGroceryItems",
  tags: ["grocery"],
  summary: "Clear the checked items",
  description: "Deletes every item the household has ticked off.",
  responses: { 204: { description: "The checked items were deleted." }, ...problemResponses },
});

/** A source's params and choices as a key, so one Version at that source is expanded once per request. */
function sourceKey(source: GrocerySource): string {
  const pairs = (record: Readonly<Record<string, string>>) =>
    Object.entries(record)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, value]) => [name, value]);
  return JSON.stringify([source.version, pairs(source.params), pairs(source.choose)]);
}

/** One expanded source: the library it was expanded with, and the expansion itself. */
interface ExpandedSource {
  readonly library: Library;
  readonly expansion: Expansion;
}

/** Fetch only the immutable snapshots for saved additions. Later edits to a Cook's selections must not
 * affect purchases. Keep the expansion cache separate so equal recipes can have different bindings. */
async function shoppingRows(db: NodePgDatabase, householdId: string, ids?: string[]) {
  return withNamespace(db, householdId, async (tx) => {
    const rows = await groceries(tx, householdId, ids);
    const cookIds = new Set(rows.flatMap((row) => row.source.flatMap(({ batches }) => batches?.cook ?? [])));
    const { cooks } = schema;
    const snapshots = cookIds.size
      ? await tx
          .select({
            id: cooks.id,
            version: cooks.version,
            equipment: sql<unknown>`${cooks.timeline} -> 'equipment'`,
            kitchenRevision: sql<unknown>`${cooks.timeline} -> 'kitchenRevision'`,
          })
          .from(cooks)
          .where(and(eq(cooks.namespaceId, householdId), inArray(cooks.id, [...cookIds])))
      : [];
    const kitchens = new Map(
      snapshots.map(({ id, version, equipment, kitchenRevision }) => [
        id,
        { version, equipment: equipment ?? undefined, kitchenRevision },
      ]),
    );
    return { rows, kitchens, expanded: new Map<string, ExpandedSource>() };
  });
}

/**
 * An item's amounts: the shopping-list line for its Product over the recipes that added it, each expanded at
 * the params and choices it was added at. A recipe added twice contributes twice, and a manual item has none.
 */
async function amountsOf(
  db: NodePgDatabase,
  householdId: string,
  product: string | null,
  sources: readonly GrocerySource[],
  { expanded, kitchens }: Awaited<ReturnType<typeof shoppingRows>>,
  stock?: Quantity,
) {
  if (product === null) return undefined;

  const cooks: ShoppingCook[] = [];
  const bindings = new Map<NonNullable<GrocerySource["batches"]>, CookBatchBindings>();
  let first: ExpandedSource | undefined;
  for (const source of sources) {
    const key = sourceKey(source);
    let held = expanded.get(key);
    if (held === undefined) {
      const recipe = await loadRecipe(db, householdId, source.version);
      // A Version the household no longer holds contributes nothing; the item keeps the others.
      if (recipe === undefined) continue;
      held = {
        library: recipe.library,
        expansion: expand(recipe.library, recipe.root, { params: source.params, choose: source.choose }),
      };
      expanded.set(key, held);
    }
    first ??= held;
    const { batches } = source;
    const current = { cook: String(cooks.length), exp: held.expansion, library: held.library };
    if (!batches) {
      cooks.push(current);
      continue;
    }
    let batchBindings = bindings.get(batches);
    if (!batchBindings) {
      const kitchen = kitchens.get(batches.cook);
      batchBindings = storedBatchBindings(kitchen?.version === source.version ? kitchen : {}, batches);
      bindings.set(batches, batchBindings);
    }
    cooks.push({ ...current, batchBindings });
  }
  if (first === undefined) return undefined;
  // The unchecked row already combines all sources for this Product. Deduct once before rounding.
  const { list, balances } = shoppingListForCooks(
    cooks,
    first.library,
    stock === undefined ? [] : [{ product, qty: stock }],
  );
  const line = list.lines.find((found) => found.product === product);
  const balance = balances.find((found) => found.product === product);
  if (!line || !balance) return undefined;
  return {
    totals: [...line.totals],
    unquantified: line.unquantified.map((part) => part.text),
    used: balance.measures.flatMap(({ used }) => (used.lo.n > 0n ? [displayQuantity({ terms: [used] })] : [])),
    surplus: balance.purchases.flatMap(({ packageSurplus, surplus }) => {
      if (packageSurplus) return [packageSurplus];
      return (surplus.hi ?? surplus.lo).n > 0n ? [displayQuantity({ terms: [surplus] })] : [];
    }),
  };
}

/** Register the grocery routes. */
export function registerGrocery(app: OpenAPIHono<AppEnv>, db: NodePgDatabase): void {
  app.openapi(getGroceryList, async (c) => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;

    const shopping = await shoppingRows(db, householdId);
    const items = [];
    for (const row of shopping.rows) {
      const amounts = await amountsOf(db, householdId, row.product, row.source, shopping);
      items.push({
        id: row.id,
        product: row.product,
        text: row.text,
        checked: row.checked,
        totals: amounts?.totals ?? [],
        unquantified: amounts?.unquantified ?? [],
        recipes: [...new Set(row.source.map((source) => source.ref))],
      });
    }
    return c.json({ household: householdId, items }, 200);
  });

  app.openAPIRegistry.registerPath(previewGrocery);
  app.post(previewGrocery.getRoutingPath(), async (c): RouteResult<typeof previewGrocery> => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;
    const json = await jsonOf(c);
    if (json instanceof Response) return json;
    const parsed = StockSchema.safeParse(json.body);
    if (!parsed.success) return problem(c, "validation-failed", { errors: toValidationErrors("json", parsed.error) });
    if (parsed.data.household !== undefined && parsed.data.household !== householdId) return problem(c, "not-found");
    const stock = new Map<string, Quantity>();
    for (const [index, entry] of parsed.data.stock.entries()) {
      const id = entry.id.toLowerCase();
      if (stock.has(id)) return invalidField(c, `stock/${String(index)}/id`);
      stock.set(id, parseQuantity(entry.qty));
    }
    const shopping = await shoppingRows(db, householdId, [...stock.keys()]);
    const byId = new Map(shopping.rows.map((row) => [row.id, row]));
    const seen = new Set<string>();
    const items = [];
    for (const [id, qty] of stock) {
      const row = byId.get(id);
      if (!row?.product || row.checked) return problem(c, "not-found");
      if (seen.has(row.product)) return invalidField(c, "stock");
      seen.add(row.product);
      const amounts = await amountsOf(db, householdId, row.product, row.source, shopping, qty);
      if (!amounts) return problem(c, "not-found");
      items.push({ id, ...amounts });
    }
    return c.json({ items }, 200);
  });

  app.openAPIRegistry.registerPath(addGroceryItem);
  app.post(addGroceryItem.getRoutingPath(), async (c): RouteResult<typeof addGroceryItem> => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;

    const json = await jsonOf(c);
    if (json instanceof Response) return json;
    const { body } = json;
    const parsed = NewGroceryItemSchema.safeParse(body);
    if (!parsed.success) return problem(c, "validation-failed", { errors: toValidationErrors("json", parsed.error) });
    const text = parsed.data.text.trim();
    if (text === "" || containsInvalidJsonbText(text)) return invalidField(c, "text");

    const id = randomUUID();
    await withHouseholdSync(db, householdId, (_tx, locked) =>
      locked.apply(putGrocery(id, { text, product: null, checked: false })),
    );
    return c.json({ id }, 201);
  });

  app.openAPIRegistry.registerPath(addRecipeToGroceryList);
  app.post(addRecipeToGroceryList.getRoutingPath(), async (c): RouteResult<typeof addRecipeToGroceryList> => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;

    const json = await jsonOf(c);
    if (json instanceof Response) return json;
    const { body } = json;
    const invalidMap = invalidRecipeMap(body);
    if (invalidMap) return invalidField(c, invalidMap);
    const parsed = FromRecipeSchema.safeParse(body);
    if (!parsed.success) return problem(c, "validation-failed", { errors: toValidationErrors("json", parsed.error) });

    const ref = await getRef(db, householdId, parsed.data.ref);
    if (ref === undefined) return problem(c, "not-found");
    return addSource(
      c,
      householdId,
      {
        ref: ref.name,
        version: ref.target,
        params: parsed.data.params ?? {},
        choose: parsed.data.choose ?? {},
      },
      "ref",
    );
  });

  app.openAPIRegistry.registerPath(addCookToGroceryList);
  app.post(addCookToGroceryList.getRoutingPath(), async (c): RouteResult<typeof addCookToGroceryList> => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;
    const json = await jsonOf(c);
    if (json instanceof Response) return json;
    const parsed = FromCookSchema.safeParse(json.body);
    if (!parsed.success) return problem(c, "validation-failed", { errors: toValidationErrors("json", parsed.error) });

    const { cooks } = schema;
    const [cook] = await withNamespace(db, householdId, (tx) =>
      tx
        .select({
          id: cooks.id,
          ref: cooks.ref,
          version: cooks.version,
          params: cooks.params,
          choose: cooks.choose,
          timeline: cooks.timeline,
        })
        .from(cooks)
        .where(and(eq(cooks.namespaceId, householdId), eq(cooks.id, parsed.data.cook)))
        .limit(1),
    );
    if (cook === undefined) return problem(c, "not-found");
    const { id, timeline, ...source } = cook;
    const saved = savedBatchSelections(timeline);
    if (!saved?.operations.length) return addSource(c, householdId, source, "cook");
    return addSource(
      c,
      householdId,
      { ...source, batches: { cook: id, ...saved } },
      "cook",
      storedBatchBindings(timeline, saved),
    );
  });

  async function addSource(
    c: Context<AppEnv>,
    householdId: string,
    source: GrocerySource,
    field: "ref" | "cook",
    batchBindings?: CookBatchBindings,
  ) {
    const loaded = await loadRecipe(db, householdId, source.version);
    if (loaded === undefined) return problem(c, "not-found");
    if (unusableRecipeIssues(loaded).length > 0) return invalidField(c, field);

    const impl = loaded.version.implementation;
    // An L0 recipe has no shopping list to take: its ingredients are still raw lines.
    if (impl.maturity === "L0") return invalidField(c, field);

    const { params, choose } = source;
    for (const [name, value] of Object.entries(params))
      if (!paramFits(impl, name, value)) return invalidField(c, field === "cook" ? field : "params");

    const expansion = expand(loaded.library, loaded.root, { params, choose });
    const list = batchBindings
      ? shoppingListForCooks([{ cook: "", exp: expansion, batchBindings }], loaded.library).list
      : shoppingList(expansion, loaded.library);
    const forProduct = sourcesByProduct(source, expansion);

    const ids = await withHouseholdSync(db, householdId, async (tx, locked) => {
      // Check for open items only after taking the clock lock. A checked item
      // stays as it was and a later addition starts a new one.
      const items = await groceries(tx, householdId);
      const added: string[] = [];
      for (const { product } of list.lines) {
        const open = items.find((item) => item.product === product && !item.checked);
        const id = open?.id ?? randomUUID();
        const fields = open ? {} : { product, text: productName(loaded.library, product), checked: false };
        await locked.apply(putGrocery(id, { ...fields, ...appendSources(open?.source ?? [], [forProduct(product)]) }));
        added.push(id);
      }
      return added;
    });
    return c.json({ ids }, 201);
  }

  app.openAPIRegistry.registerPath(checkGroceryItem);
  app.patch(checkGroceryItem.getRoutingPath(), async (c): RouteResult<typeof checkGroceryItem> => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;
    const itemId = c.req.param("id").toLowerCase();
    // A non-uuid id never reaches Postgres, where it would be a type error rather than a missing row.
    if (!z.uuid().safeParse(itemId).success) return problem(c, "not-found");

    const json = await jsonOf(c);
    if (json instanceof Response) return json;
    const { body } = json;
    const parsed = CheckGroceryItemSchema.safeParse(body);
    if (!parsed.success) return problem(c, "validation-failed", { errors: toValidationErrors("json", parsed.error) });

    const updated = await withHouseholdSync(db, householdId, (tx, locked) =>
      editGrocery(tx, householdId, locked, putGrocery(itemId, parsed.data), "web"),
    );
    if (!updated) return problem(c, "not-found");
    return c.body(null, 204);
  });

  app.openAPIRegistry.registerPath(deleteGroceryItem);
  app.delete(deleteGroceryItem.getRoutingPath(), async (c): RouteResult<typeof deleteGroceryItem> => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;
    const itemId = c.req.param("id").toLowerCase();
    if (!z.uuid().safeParse(itemId).success) return problem(c, "not-found");

    const deleted = await withHouseholdSync(db, householdId, async (tx, locked) => {
      const [item] = await groceries(tx, householdId, [itemId]);
      if (!item) return false;
      await locked.apply(deleteGrocery(item.id));
      return true;
    });
    if (!deleted) return problem(c, "not-found");
    return c.body(null, 204);
  });

  app.openAPIRegistry.registerPath(clearCheckedGroceryItems);
  app.post(clearCheckedGroceryItems.getRoutingPath(), async (c): RouteResult<typeof clearCheckedGroceryItems> => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;
    await withHouseholdSync(db, householdId, async (tx, locked) => {
      for (const item of await groceries(tx, householdId)) {
        if (item.checked) await locked.apply(deleteGrocery(item.id));
      }
    });
    return c.body(null, 204);
  });
}
