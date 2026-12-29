// @vitest-environment jsdom
import { FORMAT, localReferenceId, Version } from "@honestonions/recipe-schema";
import { screen, waitFor, within } from "@testing-library/react";
import { expect, test } from "vitest";
import { json, renderAt } from "./render.tsx";

const garlic = localReferenceId("p", "garlic");
const shallot = localReferenceId("p", "shallot");
const target = `sha-256:${"a".repeat(64)}`;
const step = "Step 1 (mince)";
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const box = (name: string) => screen.getByRole<HTMLTextAreaElement | HTMLInputElement>("textbox", { name });
const graph = () => within(screen.getByRole("region", { name: "Recipe graph" }));

async function open(
  text = "Mince {garlic}.",
  inputs: "single" | "duplicate" | "rate" = "single",
  check = () => json({ issues: [], findings: [], productNames: { [garlic]: "garlic" } }),
) {
  const version = Version.parse({
    format: FORMAT,
    implementation: {
      id: "toast",
      maturity: "L2",
      params: inputs === "rate" ? { guests: { kind: "scale", default: "3 {guest}" } } : {},
      produces: [{ port: "out", product: localReferenceId("p", "toast") }],
      nodes: [
        { id: "garlic", kind: "input", product: garlic, qty: "1 {clove}" },
        ...(inputs === "duplicate" ? [{ id: "extra", kind: "input", product: garlic, qty: "1 {clove}" }] : []),
        {
          id: "mince",
          kind: "op",
          technique: localReferenceId("t", "mince"),
          in:
            inputs === "duplicate"
              ? ["garlic", "extra"]
              : inputs === "rate"
                ? [{ from: "garlic", qty: "1 g per {guest}" }]
                : ["garlic"],
          text,
        },
        { id: "spread", kind: "op", technique: localReferenceId("t", "spread"), in: ["mince"], text: "Spread it." },
      ],
      outputs: { out: { from: "spread" } },
    },
    parents: [],
    lock: {},
  });
  const saved: Version[] = [];
  const { user } = renderAt("/recipes/toast/edit", {
    "GET /api/v1/recipes/toast": () =>
      json({ ref: "toast", target, seq: 1, updatedAt: "2026-12-20T00:00:00.000Z", version }),
    "POST /api/v1/recipes/toast/check": check,
    "GET /api/v1/products": () => json({ products: [{ id: shallot, slug: "shallot", name: "shallot" }] }),
    "POST /api/v1/recipes/toast/versions": async (request) => {
      saved.push(Version.parse(await request.json()));
      return json({ id: `sha-256:${"b".repeat(64)}`, seq: 2 }, 201);
    },
  });
  const part = within(await screen.findByRole("region", { name: step }));
  async function save() {
    await user.click(button("Save"));
    await waitFor(() => {
      expect(saved).toHaveLength(1);
    });
    return saved[0]?.implementation.nodes.find((node) => node.id === "mince");
  }
  const reference = (index: number) =>
    part.getByRole<HTMLSelectElement>("combobox", { name: `Reference ${index} of ${step}` });
  const insert = () => part.getByRole<HTMLSelectElement>("combobox", { name: `Insert reference into ${step}` });
  return { user, part, save, reference, insert };
}

test("the editable step and draft graph show the card's quantity and name, keeping the reference through edits", async () => {
  const { user, part, save, reference } = await open();
  expect(graph().getByRole("button", { name: "Mince 1 clove garlic." })).toBeDefined();
  expect(part.getByText("Mince 1 clove garlic.")).toBeDefined();
  expect(part.queryByDisplayValue("Mince {garlic}.")).toBeNull();
  expect(button("Undo").disabled).toBe(true);
  const before = box(`Text 1 of ${step}`);
  await user.clear(before);
  await user.type(before, "Finely mince ");
  await user.tab();
  expect(document.activeElement).toBe(reference(1));
  const qty = box("Amount of garlic");
  await user.clear(qty);
  await user.type(qty, "2");
  await user.tab();
  expect(part.getByText("Finely mince 2 cloves garlic.")).toBeDefined();
  await user.type(box("Search products for garlic"), "shallot");
  await user.click(await screen.findByRole("button", { name: "shallot" }));
  expect(graph().getByRole("button", { name: "Finely mince 2 cloves shallot." })).toBeDefined();
  await user.click(button("Undo"));
  expect(part.getByText("Finely mince 2 cloves garlic.")).toBeDefined();
  expect(await save()).toMatchObject({ text: "Finely mince {garlic}.", in: ["garlic"] });
});

test("insert at the caret, remove and undo a reference without changing the step's inputs", async () => {
  const { user, part, save, reference } = await open("Mince .");
  await user.click(box(step));
  await user.keyboard("{End}{ArrowLeft}");
  await user.selectOptions(part.getByRole("combobox", { name: `Insert reference into ${step}` }), "garlic");
  expect(part.getByText("Mince 1 clove garlic.")).toBeDefined();
  expect(document.activeElement).toBe(box(`Text 2 of ${step}`));
  await user.keyboard(" finely");
  await user.tab();
  await user.selectOptions(reference(1), "");
  expect(box(step).value).toBe("Mince  finely.");
  expect(document.activeElement).toBe(box(step));
  await user.click(button("Undo"));
  expect(part.getByText("Mince 1 clove garlic finely.")).toBeDefined();
  expect(await save()).toMatchObject({ text: "Mince {garlic} finely.", in: ["garlic"] });
});

test("repeated and adjacent references stay distinct even when two inputs read alike", async () => {
  const { user, part, save, reference } = await open("Mince {extra}{garlic} with {extra}.", "duplicate");
  await waitFor(() => {
    expect(reference(1).selectedOptions[0]?.textContent).toBe("1 clove garlic (extra)");
  });
  expect(reference(2).selectedOptions[0]?.textContent).toBe("1 clove garlic (garlic)");
  await user.type(box(`Text 2 of ${step}`), " and ");
  await user.tab();
  await user.selectOptions(reference(3), "garlic");
  expect(await part.findByText("Mince 1 clove garlic and 1 clove garlic with 1 clove garlic.")).toBeDefined();
  expect(await save()).toMatchObject({ text: "Mince {extra} and {garlic} with {garlic}." });
});

test("an unresolved reference survives surrounding edits and an Advanced round trip", async () => {
  const { user, save, reference } = await open("Mince {garlic} with {missing}.");
  expect(reference(2).selectedOptions[0]?.textContent).toBe("Unresolved reference (missing)");
  await user.click(button(`Advanced text for ${step}`));
  expect(document.activeElement).toBe(box(step));
  expect(box(step).value).toBe("Mince {garlic} with {missing}.");
  await user.click(button(`Simple text for ${step}`));
  expect(document.activeElement).toBe(box(`Text 1 of ${step}`));
  expect(button("Undo").disabled).toBe(true);
  await user.keyboard("Carefully ");
  await user.tab();
  expect(await save()).toMatchObject({ text: "Carefully Mince {garlic} with {missing}." });
});

test("keeps a checked Product name through a failed recheck and undo", async () => {
  let checked = false;
  const { part, user } = await open("Mince {garlic}.", "single", () => {
    if (checked) return json({ status: 500 }, 500);
    checked = true;
    return json({ issues: [], findings: [], productNames: { [garlic]: "fresh garlic" } });
  });
  expect(await part.findByText("Mince 1 clove fresh garlic.")).toBeDefined();
  const amount = box("Amount of garlic");
  await user.clear(amount);
  await user.type(amount, "3");
  await user.tab();
  expect(part.getByText("Mince 3 cloves fresh garlic.")).toBeDefined();
  await user.click(button("Undo"));
  expect(part.getByText("Mince 1 clove fresh garlic.")).toBeDefined();
});

test.each(["missing", "garlic"])(
  "pasting {%s} before an existing reference keeps the selector's target",
  async (id) => {
    const { user, save, reference } = await open("Mince {garlic}.", "duplicate");
    const original = reference(1);
    await user.click(box(`Text 1 of ${step}`));
    await user.paste(`{${id}} and `);
    await user.selectOptions(original, "extra");
    expect(await save()).toMatchObject({ text: `Mince {${id}} and {extra}.` });
  },
);

test.each([
  ["Mince\r\ncarefully.", step, "Mince\r\ncarefully{garlic}."],
  ["Mince {garlic}.\r\nNext: .", `Text 2 of ${step}`, "Mince {garlic}.\r\nNext: {garlic}."],
])("inserts at the displayed caret after a stored CRLF in %j", async (text, field, expected) => {
  const { user, save, insert } = await open(text);
  await user.click(box(field));
  await user.keyboard("{End}{ArrowLeft}");
  await user.selectOptions(insert(), "garlic");
  expect(await save()).toMatchObject({ text: expected });
});

test("continues typing where a reference was removed after a prose edit", async () => {
  const { user, reference, save } = await open();
  await user.type(box(`Text 1 of ${step}`), "all ");
  await user.selectOptions(reference(1), "");
  await user.keyboard("vegetables{Tab}");
  expect(await save()).toMatchObject({ text: "Mince all vegetables." });
});

test("a written amount at the insertion point suppresses a rate in both the menu and preview", async () => {
  const { user, insert, part, save } = await open("Mince 2 teaspoons of .", "rate");
  expect(within(insert()).getByRole("option", { name: "3 g of the garlic" })).toBeDefined();
  await user.click(box(step));
  await user.keyboard("{End}{ArrowLeft}");
  expect(within(insert()).getByRole("option", { name: "garlic" })).toBeDefined();
  await user.tab();
  expect(within(insert()).getByRole("option", { name: "garlic" })).toBeDefined();
  await user.selectOptions(insert(), "garlic");
  expect(part.getByText("Mince 2 teaspoons of garlic.")).toBeDefined();
  expect(await save()).toMatchObject({ text: "Mince 2 teaspoons of {garlic}." });
});

test("tabbing after typing a reference reaches the original selector", async () => {
  const { user, reference, save } = await open();
  const next = reference(1);
  await user.type(box(`Text 1 of ${step}`), "{{garlic} and ");
  await user.tab();
  expect(document.activeElement).toBe(next);
  expect(next).toBe(reference(2));
  expect(await save()).toMatchObject({ text: "Mince {garlic} and {garlic}." });
});

test("removing a later reference keeps the visible cursor after a line break", async () => {
  const { user, reference, save } = await open("Mince {garlic},\r\nthen chop {extra}.", "duplicate");
  await user.selectOptions(reference(2), "");
  await user.keyboard("vegetables{Tab}");
  expect(await save()).toMatchObject({ text: "Mince {garlic},\r\nthen chop vegetables." });
});

test("inserting a reference replaces a backward selection", async () => {
  const { user, insert, save, part } = await open("Mince garlic.");
  const field = box(step);
  await user.click(field);
  field.setSelectionRange(6, 12, "backward");
  await user.selectOptions(insert(), "garlic");
  expect(part.getByText("Mince 1 clove garlic.")).toBeDefined();
  expect(await save()).toMatchObject({ text: "Mince {garlic}." });
});

test("both ends of an edited selection use stored line endings in the active text box", async () => {
  const { user, insert, save } = await open("Mince {extra}\r\nand coarse\r\ngarlic now.", "duplicate");
  const field = box(`Text 2 of ${step}`);
  await user.type(field, " Ready.");
  field.setSelectionRange(field.value.indexOf("coarse"), field.value.indexOf(" now"), "forward");
  await user.selectOptions(insert(), "garlic");
  expect(document.activeElement).toBe(box(`Text 3 of ${step}`));
  await user.keyboard(" gently{Tab}");
  expect(await save()).toMatchObject({ text: "Mince {extra}\r\nand {garlic} gently now. Ready." });
});

test("the menu uses the amount before the start of selected prose", async () => {
  const { user, insert, save } = await open("Mince 2 teaspoons of garlic.", "rate");
  const field = box(step);
  await user.click(field);
  field.setSelectionRange(field.value.indexOf("garlic"), field.value.length - 1);
  await user.tab();
  expect(within(insert()).getByRole("option", { name: "garlic" })).toBeDefined();
  await user.selectOptions(insert(), "garlic");
  expect(await save()).toMatchObject({ text: "Mince 2 teaspoons of {garlic}." });
});

test("undo forgets a selection in the discarded text", async () => {
  const { user, insert, save } = await open("Mince garlic and ");
  const field = box(step);
  await user.type(field, "shallot");
  field.setSelectionRange(6, 12);
  await user.tab();
  await user.click(button("Undo"));
  expect(box(step).value).toBe("Mince garlic and ");
  await user.selectOptions(insert(), "garlic");
  expect(await save()).toMatchObject({ text: "Mince garlic and {garlic}" });
});

test.each([
  { text: "Mince {garlic}.", index: 1, suffix: "Mince ", saved: "{extra}Mince {garlic}." },
  { text: "Mince {garlic}{garlic}.", index: 2, suffix: "", saved: "Mince {garlic}{extra}{garlic}." },
  { text: "Mince {garlic} and ", index: 2, suffix: " and ", saved: "Mince {garlic}{extra} and " },
  { text: "Mince {garlic}.\r\nNext.", index: 2, suffix: ".\nNext.", saved: "Mince {garlic}{extra}.\r\nNext." },
])(
  "revisiting the suffix of pasted text in '$text' keeps a single reference",
  async ({ text, index, suffix, saved }) => {
    const { user, save } = await open(text, "duplicate");
    const field = box(`Text ${index} of ${step}`);
    await user.click(field);
    field.setSelectionRange(0, 0);
    await user.paste("{extra}");
    await user.tab();
    const after = box(`Text ${index + 1} of ${step}`);
    expect.soft(after.value).toBe(suffix);
    await user.click(after);
    await user.tab();
    expect(await save()).toMatchObject({ text: saved });
  },
);

test("a paste before one selector preserves edits to the next text box through undo", async () => {
  const { user, save } = await open("Mince {garlic}.", "duplicate");
  const later = box(`Text 2 of ${step}`);
  await user.click(box(`Text 1 of ${step}`));
  await user.keyboard("{Home}");
  await user.paste("{extra}");
  await user.type(later, " Serve.");
  await user.tab();
  expect(box(`Text 3 of ${step}`).value).toBe(". Serve.");
  await user.click(button("Undo"));
  expect(box(`Text 2 of ${step}`).value).toBe("Mince ");
  expect(box(`Text 3 of ${step}`).value).toBe(".");
  expect(await save()).toMatchObject({ text: "{extra}Mince {garlic}." });
});
