// Proposed standalone tests. Not executed in this read-only review.
import { localReferenceId } from "@honestonions/recipe-schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPageDraftImporter,
  type PageDraftScope,
  type PrivatePageDraft,
  type SavePageDraftOnce,
} from "../src/page-draft.ts";

const request = {
  namespaceId: "11111111-1111-4111-8111-111111111111",
  importId: "22222222-2222-4222-8222-222222222222",
  retrieved: "2026-12-20",
  kind: "photo",
};

const otherNamespace = "33333333-3333-4333-8333-333333333333";
const otherImport = "44444444-4444-4444-8444-444444444444";

const photoPage = {
  page: 1,
  header: "Copper Bowl Crunch",
  ingredients: [
    { text: "2 pears", quantity: "readable" },
    { text: "? g toasted oats", quantity: "unreadable" },
    { text: "Mint leaves", quantity: "absent" },
  ],
  steps: ["Cut the pears into small fans.", "Scatter the oats and mint over the fans."],
};

const photo = { pages: [photoPage] };

const pdf = {
  pages: [
    {
      page: 12,
      header: "Lantern Seed Salad",
      ingredients: [
        { text: "3 radishes", quantity: "readable" },
        { text: "1 lemon", quantity: "readable" },
      ],
      steps: ["Slice the radishes into coins.", "Turn the bowl."],
    },
    {
      page: 13,
      header: "Lantern Seed Salad",
      ingredients: [
        { text: "? spoonfuls sunflower seeds", quantity: "unreadable" },
        { text: "1 lemon", quantity: "readable" },
      ],
      steps: ["Turn the bowl.", "Finish with the sunflower seeds."],
    },
  ],
};

function keyOf(scope: PageDraftScope): string {
  return `${scope.namespaceId}/${scope.importId}`;
}

/** Test-only atomic save with private drafts and namespace-scoped stem allocation. */
function fakeSave() {
  const drafts = new Map<string, PrivatePageDraft>();
  const held = new Map<string, string[]>();
  let queue = Promise.resolve();

  const saveOnce: SavePageDraftOnce = (scope, prepare) => {
    const attempt = queue.then(async () => {
      const key = keyOf(scope);
      if (drafts.has(key)) return;

      const stems = held.get(scope.namespaceId) ?? [];
      const draft = await prepare([...stems]);
      const product = draft.bundle.products?.[0];
      if (product === undefined) throw new Error("missing Product");

      drafts.set(key, draft);
      held.set(scope.namespaceId, [...stems, product.slug]);
    });

    queue = attempt.catch(() => undefined);
    return attempt;
  };

  function read(scope: PageDraftScope): PrivatePageDraft {
    const draft = drafts.get(keyOf(scope));
    if (draft === undefined) throw new Error("missing private draft");
    return draft;
  }

  return { drafts, read, saveOnce };
}

function implementationOf(draft: PrivatePageDraft) {
  const [implementation] = draft.bundle.implementations;
  if (implementation === undefined) throw new Error("missing Implementation");
  return implementation;
}

function directionsOf(draft: PrivatePageDraft) {
  return implementationOf(draft).nodes.flatMap((node) => (node.kind === "op" ? [node.text] : []));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("local page drafts", () => {
  it("keeps a photo private at L0 with ordered raw ingredients and explicit uncertainty", async () => {
    const store = fakeSave();
    const importPage = createPageDraftImporter(store.saveOnce);
    const provider = vi.fn(() => Promise.resolve(photo));

    expect(await importPage(request, provider)).toBe("done");
    expect(provider).toHaveBeenCalledTimes(1);
    expect(store.drafts.size).toBe(1);

    const draft = store.read(request);
    expect(draft).toMatchObject({
      visibility: "private",
      maturity: "L0",
      review: "pending",
    });

    const implementation = implementationOf(draft);
    expect(implementation.name).toBe("Copper Bowl Crunch");
    expect(implementation.raw_ingredients).toEqual(["2 pears", "? g toasted oats", "Mint leaves"]);
    expect(directionsOf(draft)).toEqual(photoPage.steps);

    expect(draft.provenance).toEqual({
      kind: "photo",
      pages: [1],
      headerPages: [1],
      ingredients: [
        { page: 1, quantity: "readable" },
        { page: 1, quantity: "unreadable" },
        { page: 1, quantity: "absent" },
      ],
      steps: [{ page: 1 }, { page: 1 }],
    });
  });

  it("removes repeated PDF headers while preserving repeated recipe lines and page references", async () => {
    const store = fakeSave();
    const importPage = createPageDraftImporter(store.saveOnce);

    expect(await importPage({ ...request, kind: "pdf" }, () => Promise.resolve(pdf))).toBe("done");

    const draft = store.read(request);
    expect(implementationOf(draft).name).toBe("Lantern Seed Salad");
    expect(implementationOf(draft).raw_ingredients).toEqual([
      "3 radishes",
      "1 lemon",
      "? spoonfuls sunflower seeds",
      "1 lemon",
    ]);
    expect(directionsOf(draft)).toEqual([
      "Slice the radishes into coins.",
      "Turn the bowl.",
      "Turn the bowl.",
      "Finish with the sunflower seeds.",
    ]);

    expect(draft.provenance).toEqual({
      kind: "pdf",
      pages: [12, 13],
      headerPages: [12, 13],
      ingredients: [
        { page: 12, quantity: "readable" },
        { page: 12, quantity: "readable" },
        { page: 13, quantity: "unreadable" },
        { page: 13, quantity: "readable" },
      ],
      steps: [{ page: 12 }, { page: 12 }, { page: 13 }, { page: 13 }],
    });
  });

  it("keeps literal markup and entity-like text within their original lines", async () => {
    const store = fakeSave();
    const importPage = createPageDraftImporter(store.saveOnce);
    const steps = ["Keep <br> on the label.", "Write A &amp; B beside </script>."];

    const result = await importPage(request, () => Promise.resolve({ pages: [{ ...photoPage, steps }] }));

    expect(result).toBe("done");
    expect(directionsOf(store.read(request))).toEqual(steps);
  });

  it("rejects malformed responses without saving partial drafts or guessing quantities", async () => {
    const store = fakeSave();
    const importPage = createPageDraftImporter(store.saveOnce);

    const malformed: unknown[] = [
      null,
      "not a response",
      { pages: [] },
      { pages: [{ ...photoPage, header: " " }] },
      { pages: [{ ...photoPage, page: 0 }] },
      { pages: [{ ...photoPage, ingredients: [] }] },
      { pages: [{ ...photoPage, steps: [] }] },
      { pages: [{ ...photoPage, steps: ["First line\nSecond line"] }] },
      { pages: [{ ...photoPage, ingredients: [{ text: "Oats" }] }] },
      {
        pages: [
          {
            ...photoPage,
            ingredients: [{ text: "Oats", quantity: "guessed" }],
          },
        ],
      },
      { pages: [{ ...photoPage, image: "synthetic-image-data" }] },
      pdf,
    ];

    for (const response of malformed) {
      expect(await importPage(request, () => Promise.resolve(response))).toBe("invalid-response");
    }

    expect(store.drafts.size).toBe(0);
    expect(await importPage(request, () => Promise.resolve(photo))).toBe("done");
    expect(store.drafts.size).toBe(1);
  });

  it("rejects ambiguous page order and conflicting recipe headers", async () => {
    const store = fakeSave();
    const importPage = createPageDraftImporter(store.saveOnce);
    const pdfRequest = { ...request, kind: "pdf" };

    const malformed = [
      { pages: [photoPage, photoPage] },
      {
        pages: [
          { ...photoPage, page: 3 },
          { ...photoPage, page: 2 },
        ],
      },
      { pages: [photoPage, { ...photoPage, page: 2, header: "Another recipe" }] },
    ];

    for (const response of malformed) {
      expect(await importPage(pdfRequest, () => Promise.resolve(response))).toBe("invalid-response");
    }
    expect(store.drafts.size).toBe(0);
  });

  it("rejects invalid scope before invoking the provider or save", async () => {
    const store = fakeSave();
    const save = vi.fn(store.saveOnce);
    const importPage = createPageDraftImporter(save);
    const provider = vi.fn(() => Promise.resolve(photo));

    expect(await importPage({ ...request, namespaceId: "" }, provider)).toBe("invalid-request");
    expect(await importPage({ ...request, importId: "" }, provider)).toBe("invalid-request");
    expect(await importPage({ ...request, retrieved: "yesterday" }, provider)).toBe("invalid-request");

    expect(provider).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("allows retry after a failed provider request", async () => {
    const store = fakeSave();
    const importPage = createPageDraftImporter(store.saveOnce);
    const provider = vi
      .fn<() => Promise<unknown>>()
      .mockRejectedValueOnce(new Error("private provider diagnostics"))
      .mockResolvedValueOnce(photo);

    expect(await importPage(request, provider)).toBe("provider-failed");
    expect(store.drafts.size).toBe(0);

    expect(await importPage(request, provider)).toBe("done");
    expect(provider).toHaveBeenCalledTimes(2);
    expect(store.drafts.size).toBe(1);
  });

  it("coalesces concurrent attempts and recognizes completed retries across importers", async () => {
    const store = fakeSave();
    const save = vi.fn(store.saveOnce);
    const importPage = createPageDraftImporter(save);
    const provider = vi.fn(() => Promise.resolve(photo));

    const results = await Promise.all([
      importPage(request, provider),
      importPage(request, provider),
      importPage(request, provider),
    ]);

    expect(results).toEqual(["done", "done", "done"]);
    expect(save).toHaveBeenCalledTimes(1);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(store.drafts.size).toBe(1);

    const retry = createPageDraftImporter(store.saveOnce);
    expect(await retry(request, provider)).toBe("done");
    expect(provider).toHaveBeenCalledTimes(1);
    expect(store.drafts.size).toBe(1);
  });

  it("uses the atomic save claim when separate importers race", async () => {
    const store = fakeSave();
    const first = createPageDraftImporter(store.saveOnce);
    const second = createPageDraftImporter(store.saveOnce);
    const provider = vi.fn(() => Promise.resolve(photo));

    expect(await Promise.all([first(request, provider), second(request, provider)])).toEqual(["done", "done"]);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(store.drafts.size).toBe(1);
  });

  it("does not duplicate a draft when the save acknowledgement is lost", async () => {
    const store = fakeSave();
    const provider = vi.fn(() => Promise.resolve(photo));

    const interrupted: SavePageDraftOnce = async (scope, prepare) => {
      await store.saveOnce(scope, prepare);
      throw new Error("private acknowledgement failure");
    };

    expect(await createPageDraftImporter(interrupted)(request, provider)).toBe("save-failed");
    expect(store.drafts.size).toBe(1);

    const retry = createPageDraftImporter(store.saveOnce);
    expect(await retry(request, provider)).toBe("done");
    expect(provider).toHaveBeenCalledTimes(1);
    expect(store.drafts.size).toBe(1);
  });

  it("isolates import identities and allocates recipe stems within each household", async () => {
    const store = fakeSave();
    const importPage = createPageDraftImporter(store.saveOnce);
    const provider = vi.fn(() => Promise.resolve(photo));
    const elsewhere = { ...request, namespaceId: otherNamespace };
    const another = { ...request, importId: otherImport };

    expect(
      await Promise.all([
        importPage(request, provider),
        importPage(elsewhere, provider),
        importPage(another, provider),
      ]),
    ).toEqual(["done", "done", "done"]);

    expect(provider).toHaveBeenCalledTimes(3);
    expect(store.drafts.size).toBe(3);

    const original = store.read(request).bundle.products?.[0]?.id;
    const independent = store.read(elsewhere).bundle.products?.[0]?.id;
    const collision = store.read(another).bundle.products?.[0]?.id;

    expect(original).toBe(localReferenceId("p", "copper-bowl-crunch"));
    expect(independent).toBe(original);
    expect(collision).toBeDefined();
    expect(collision).not.toBe(original);
  });

  it("returns fixed statuses without logging, fetching or exposing private text and images", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const trace = vi.spyOn(console, "trace").mockImplementation(() => undefined);
    const fetchPage = vi.fn(() => Promise.reject(new Error("unexpected network access")));
    vi.stubGlobal("fetch", fetchPage);

    const privateText = "SYNTHETIC-PRIVATE-PAGE-TEXT";
    const privateImage = "data:image/png;base64,U1lOVEhFVElD";
    const diagnostics = `${privateText} ${privateImage}`;

    const store = fakeSave();
    const importPage = createPageDraftImporter(store.saveOnce);
    const failedSave = createPageDraftImporter(() => Promise.reject(new Error(diagnostics)));

    const results = [
      await importPage(request, () => Promise.reject(new Error(diagnostics))),
      await importPage(request, () => Promise.resolve({ pages: [{ ...photoPage, image: privateImage }] })),
      await failedSave(request, () => Promise.resolve(photo)),
      await importPage(request, () => Promise.resolve({ pages: [{ ...photoPage, steps: [privateText] }] })),
    ];

    expect(results).toEqual(["provider-failed", "invalid-response", "save-failed", "done"]);
    expect(JSON.stringify(results)).not.toContain(privateText);
    expect(JSON.stringify(results)).not.toContain(privateImage);

    const draft = store.read(request);
    expect(directionsOf(draft)).toEqual([privateText]);
    expect(JSON.stringify(draft)).not.toContain(privateImage);

    for (const spy of [log, info, warn, error, debug, trace, fetchPage]) {
      expect(spy).not.toHaveBeenCalled();
    }
  });
});
