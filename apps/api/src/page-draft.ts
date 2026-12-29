import { fromSchemaOrg, idStemOf, nameOf, nextFree } from "@honestonions/converters";
import { isCanonicalQuantity, type Bundle } from "@honestonions/recipe-schema";
import { z } from "zod";

export const PageScope = z.strictObject({
  namespaceId: z.uuid().toLowerCase(),
  importId: z.uuid().toLowerCase(),
});

const Request = PageScope.extend({
  retrieved: z.iso.date(),
  kind: z.enum(["photo", "pdf"]),
});

const Line = z
  .string()
  .refine((text) => !/[\r\n]/u.test(text) && !text.includes("\u0000") && text.isWellFormed())
  .trim()
  .min(1);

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

/** Only the validated transcription is staged. Provisional recipe identities never reserve a library ref. */
export const PageCapture = ProviderResponse.extend(Request.pick({ kind: true, retrieved: true }).shape);
type PageCapture = z.infer<typeof PageCapture>;

type PageRequest = z.infer<typeof Request>;
type QuantityState = z.infer<typeof Ingredient>["quantity"];

export type PageDraftScope = Readonly<z.infer<typeof PageScope>>;

export type PrivatePageDraft = Readonly<{
  visibility: "private";
  maturity: "L0";
  review: "pending";
  capture: PageCapture;
  bundle: Bundle;
  provenance: {
    kind: PageRequest["kind"];
    pages: number[];
    headerPages: number[];
    ingredients: { page: number; quantity: QuantityState }[];
    steps: { page: number }[];
  };
}>;

export type PageTranscription = z.infer<typeof ProviderResponse>;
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
      ingredients.push(ingredient.text);
      provenance.ingredients.push({
        page: page.page,
        quantity: ingredient.quantity,
      });
    }

    for (const step of page.steps) {
      steps.push(step);
      provenance.steps.push({ page: page.page });
    }
  }

  if (ingredients.length === 0 || steps.length === 0) {
    throw new PreparationError("invalid-response");
  }

  const capture = { kind: request.kind, retrieved: request.retrieved, pages };
  const slug = nextFree(new Set(takenStems), idStemOf(nameOf(literalText(title))));
  const bundle = pageBundle(capture, { title, ingredients, steps }, slug);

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
    capture,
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

type RecipeLines = { title: string; ingredients: string[]; steps: string[] };

/** Both the provisional and the accepted L0 use the same converter. A capture has no public URL. */
export function pageBundle(capture: PageCapture, lines: RecipeLines, slug: string): Bundle {
  return fromSchemaOrg(
    {
      "@type": "Recipe",
      name: literalText(lines.title),
      recipeIngredient: lines.ingredients.map(literalText),
      recipeInstructions: lines.steps.map(literalText),
    },
    {
      retrieved: capture.retrieved,
      via: `cookbook ${capture.kind}`,
      note: "Imported from a cookbook page. Ingredient lines and steps are unparsed.",
      slug,
    },
  );
}

/** Order is local to each page and follows the review form's one-based numbering. */
function rowsOf(capture: PageCapture) {
  return capture.pages
    .map(({ page, header, ingredients, steps }, index) => ({
      id: String(page),
      rows: [
        ...(index === 0 && header !== undefined ? [{ role: "title" as const, text: header, uncertain: false }] : []),
        ...ingredients.map(({ text, quantity }) => ({
          role: "ingredient" as const,
          text,
          uncertain: quantity === "unreadable",
        })),
        ...steps.map((text) => ({ role: "step" as const, text, uncertain: false })),
      ],
    }))
    .filter(({ rows }) => rows.length > 0);
}

/** Data for PageReview. An uncertain line has no trustworthy boundary between amount and ingredient.
 * Show the entire transcription as a reference and require both fields to be entered afresh. */
export function reviewPages(capture: PageCapture) {
  return rowsOf(capture).map(({ id, rows }) => ({
    id,
    lines: rows.map(({ text, uncertain }) =>
      uncertain ? { source: text, text: null, amount: null } : { source: text, text },
    ),
  }));
}

export const ReviewedLines = z.array(
  z
    .strictObject({
      pageId: z.string(),
      line: z.int().positive(),
      text: Line,
      amount: z.string().refine(isCanonicalQuantity).optional(),
    })
    // JSONB omits undefined. Normalize before storing or comparing a retried review.
    .transform(({ amount, ...line }) => ({ ...line, ...(amount === undefined ? {} : { amount }) })),
);

/** Bind edits to the saved roles. Missing, moved, repeated or extra lines cannot pass review. */
export function reviewedRecipe(capture: PageCapture, lines: z.infer<typeof ReviewedLines>): RecipeLines | undefined {
  const recipe: RecipeLines = { title: "", ingredients: [], steps: [] };
  let position = 0;
  for (const { id, rows } of rowsOf(capture)) {
    for (const [index, row] of rows.entries()) {
      const edit = lines[position++];
      if (edit?.pageId !== id || edit.line !== index + 1 || row.uncertain !== (edit.amount !== undefined)) return;
      if (row.role === "title") recipe.title = edit.text;
      else if (row.role === "step") recipe.steps.push(edit.text);
      else recipe.ingredients.push(edit.amount === undefined ? edit.text : `${edit.amount} ${edit.text}`);
    }
  }
  if (position !== lines.length || !recipe.title) return;
  return recipe;
}
