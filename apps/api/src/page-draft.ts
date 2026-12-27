import { findRecipes, fromSchemaOrg, idStemOf, jsonLdBlocks, nameOf, nextFree } from "@honestonions/converters";
import type { Bundle } from "@honestonions/recipe-schema";
import { z } from "zod";

const Request = z.strictObject({
  namespaceId: z.uuid().toLowerCase(),
  importId: z.uuid().toLowerCase(),
  retrieved: z.iso.date(),
  kind: z.enum(["photo", "pdf"]),
});

const Line = z
  .string()
  .trim()
  .min(1)
  .refine((text) => !/[\r\n]/u.test(text));

const Ingredient = z.strictObject({
  text: Line,
  quantity: z.enum(["readable", "unreadable", "absent"]),
});

const Page = z.strictObject({
  page: z.number().int().positive(),
  header: Line.optional(),
  ingredients: z.array(Ingredient),
  steps: z.array(Line),
});

const ProviderResponse = z.strictObject({
  pages: z.array(Page).min(1),
});

type PageRequest = z.infer<typeof Request>;
type QuantityState = z.infer<typeof Ingredient>["quantity"];

export type PageDraftScope = Readonly<{
  namespaceId: string;
  importId: string;
}>;

export type PrivatePageDraft = Readonly<{
  visibility: "private";
  maturity: "L0";
  review: "pending";
  bundle: Bundle;
  provenance: {
    kind: PageRequest["kind"];
    pages: number[];
    headerPages: number[];
    ingredients: { page: number; quantity: QuantityState }[];
    steps: { page: number }[];
  };
}>;

export type PageProvider = () => Promise<unknown>;

/**
 * Atomically save at most one private draft per namespace and import.
 * An existing draft succeeds without invoking prepare. Concurrent callers
 * must serialize the claim and allocate stems within the same namespace.
 * A failed preparation must leave the claim available for retry.
 */
export type SavePageDraftOnce = (
  scope: PageDraftScope,
  prepare: (takenStems: readonly string[]) => Promise<PrivatePageDraft>,
) => Promise<void>;

export type PageDraftResult = "done" | "invalid-request" | "invalid-response" | "provider-failed" | "save-failed";

class PreparationError extends Error {
  readonly reason: "invalid-response" | "provider-failed";

  constructor(reason: "invalid-response" | "provider-failed") {
    super(reason);
    this.reason = reason;
  }
}

/** Preserve literal page text through the converter's HTML decoding. */
function literalText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** Adapt ordered page lines through the existing schema.org import converter. */
function draftOf(request: PageRequest, response: unknown, takenStems: readonly string[]): PrivatePageDraft {
  const { pages } = ProviderResponse.parse(response);
  const first = pages[0];
  if (first?.header === undefined) throw new PreparationError("invalid-response");
  if (request.kind === "photo" && pages.length !== 1) {
    throw new PreparationError("invalid-response");
  }

  const title = first.header;
  const ingredients: string[] = [];
  const steps: string[] = [];
  const provenance: PrivatePageDraft["provenance"] = {
    kind: request.kind,
    pages: [],
    headerPages: [],
    ingredients: [],
    steps: [],
  };

  let previousPage = 0;
  for (const page of pages) {
    if (page.page <= previousPage) throw new PreparationError("invalid-response");
    previousPage = page.page;
    provenance.pages.push(page.page);

    // Only explicitly identified headers are repeated page furniture.
    // Identical ingredient and instruction lines remain distinct.
    if (page.header !== undefined) {
      if (page.header !== title) throw new PreparationError("invalid-response");
      provenance.headerPages.push(page.page);
    }

    for (const ingredient of page.ingredients) {
      ingredients.push(literalText(ingredient.text));
      provenance.ingredients.push({
        page: page.page,
        quantity: ingredient.quantity,
      });
    }

    for (const step of page.steps) {
      steps.push(literalText(step));
      provenance.steps.push({ page: page.page });
    }
  }

  if (ingredients.length === 0 || steps.length === 0) {
    throw new PreparationError("invalid-response");
  }

  const recipe = {
    "@context": "https://schema.org",
    "@type": "Recipe",
    name: literalText(title),
    recipeIngredient: ingredients,
    recipeInstructions: steps,
  };

  const json = JSON.stringify(recipe).replaceAll("<", "\\u003c");
  const blocks = jsonLdBlocks(`<script type="application/ld+json">${json}</script>`);
  const [found] = findRecipes(blocks);
  if (found === undefined) throw new PreparationError("invalid-response");

  const slug = nextFree(new Set(takenStems), idStemOf(nameOf(found.name)));

  // Inert synthetic source identity required by the URL import converter.
  // No page fetch or URL resolution takes place.
  const bundle = fromSchemaOrg(blocks, {
    retrieved: request.retrieved,
    url: `https://page-draft.invalid/${request.kind}/${request.importId}`,
    slug,
  });

  const [implementation] = bundle.implementations;
  if (
    bundle.implementations.length !== 1 ||
    implementation === undefined ||
    implementation.raw_ingredients?.length !== provenance.ingredients.length ||
    implementation.nodes.filter((node) => node.kind === "op").length !== provenance.steps.length
  ) {
    // Never attach provenance to a different set of converted lines.
    throw new PreparationError("invalid-response");
  }

  return {
    visibility: "private",
    maturity: "L0",
    review: "pending",
    bundle,
    provenance,
  };
}

/** Prepare a private draft without exposing provider or converter diagnostics. */
async function prepareDraft(
  request: PageRequest,
  provider: PageProvider,
  takenStems: readonly string[],
): Promise<PrivatePageDraft> {
  let response: unknown;
  try {
    response = await provider();
  } catch {
    throw new PreparationError("provider-failed");
  }

  try {
    return draftOf(request, response, takenStems);
  } catch {
    throw new PreparationError("invalid-response");
  }
}

/** Run a local page import, coalescing concurrent attempts within this importer. */
export function createPageDraftImporter(saveOnce: SavePageDraftOnce) {
  const pending = new Map<string, Promise<PageDraftResult>>();

  async function run(request: PageRequest, provider: PageProvider): Promise<PageDraftResult> {
    const { namespaceId, importId } = request;
    try {
      await saveOnce({ namespaceId, importId }, (takenStems) => prepareDraft(request, provider, takenStems));
      return "done";
    } catch (error) {
      return error instanceof PreparationError ? error.reason : "save-failed";
    }
  }

  return async (input: unknown, provider: PageProvider): Promise<PageDraftResult> => {
    const parsed = Request.safeParse(input);
    if (!parsed.success) return "invalid-request";

    const request = parsed.data;
    const key = `${request.namespaceId}/${request.importId}`;
    const existing = pending.get(key);
    if (existing !== undefined) return existing;

    const attempt = Promise.resolve()
      .then(() => run(request, provider))
      .finally(() => {
        pending.delete(key);
      });

    pending.set(key, attempt);
    return attempt;
  };
}
