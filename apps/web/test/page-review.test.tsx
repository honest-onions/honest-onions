// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { PageCapture, ReviewedLines, reviewedRecipe, reviewPages } from "../../api/src/page-draft.ts";
import { PageReview, type PageReviewProps, type PageReviewSource } from "../src/ui/page-review.tsx";

afterEach(() => {
  cleanup();
});

const pages: readonly PageReviewSource[] = [
  {
    id: "blue",
    lines: [
      { source: "20 g blue flakes", text: "blue flakes", amount: "10 g" },
      { source: "Fold the flakes.", text: "Fold the flakes." },
    ],
  },
  {
    id: "green",
    lines: [{ source: "30 g green flakes", text: "green flakes", amount: "30 g" }],
  },
];

const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const box = (name: string) => screen.getByRole<HTMLInputElement>("textbox", { name });
const amount = (id: string) => box(`Amount on page ${id}, line 1`);
const picker = () => screen.getByRole<HTMLSelectElement>("combobox", { name: "Page" });
const textOnly = () => screen.getByRole<HTMLInputElement>("checkbox", { name: "Text only" });
const sourceLines = () => within(screen.getByRole("list", { name: "Source lines" }));

function setup(input: readonly PageReviewSource[] = pages) {
  const onSave = vi.fn<PageReviewProps["onSave"]>().mockResolvedValue(undefined);
  const onCancel = vi.fn<() => void>();
  const user = userEvent.setup();
  const view = render(<PageReview pages={input} onSave={onSave} onCancel={onCancel} />);

  async function edit(field: HTMLInputElement, value: string) {
    await user.clear(field);
    await user.type(field, value.replace(/[{[]/g, "$&$&"));
  }

  function replace(next: readonly PageReviewSource[]) {
    view.rerender(<PageReview pages={next} onSave={onSave} onCancel={onCancel} />);
  }

  return { ...view, user, onSave, onCancel, edit, replace };
}

/** A save whose outcome the test controls without timers or network access. */
function deferredSave() {
  let resolve: (() => void) | undefined;
  let reject: ((reason: Error) => void) | undefined;
  const promise = new Promise<void>((succeed, fail) => {
    resolve = succeed;
    reject = fail;
  });
  return {
    promise,
    succeed() {
      resolve?.();
    },
    fail() {
      reject?.(new Error("Synthetic save failure"));
    },
  };
}

describe("page review", () => {
  test("compares the local page with its extraction and marks the focused source line", async () => {
    const { user, onSave } = setup();
    expect(screen.getByRole("form", { name: "Review pages" })).toBeTruthy();
    const image = screen.getByRole("img", { name: /Synthetic page blue/ });
    expect(image.getAttribute("src")).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);
    expect(sourceLines().getByText("20 g blue flakes")).toBeTruthy();
    expect(screen.getByText("Extracted 10 g blue flakes")).toBeTruthy();
    expect(amount("blue").value).toBe("10 g");

    await user.click(amount("blue"));
    expect(sourceLines().getByText("20 g blue flakes").getAttribute("aria-current")).toBe("true");
    await user.click(box("Text on page blue, line 2"));
    expect(sourceLines().getByText("Fold the flakes.").getAttribute("aria-current")).toBe("true");
    expect(sourceLines().getByText("20 g blue flakes").getAttribute("aria-current")).toBeNull();
    expect(onSave).not.toHaveBeenCalled();
  });

  test("supports keyboard-only comparison, correction and explicit acceptance", async () => {
    const { user, onSave } = setup();
    await user.tab();
    expect(document.activeElement).toBe(picker());
    await user.tab();
    expect(document.activeElement).toBe(textOnly());
    await user.keyboard(" ");
    expect(screen.queryByRole("img")).toBeNull();
    expect(sourceLines().getByText("20 g blue flakes")).toBeTruthy();

    await user.tab();
    expect(document.activeElement).toBe(box("Text on page blue, line 1"));
    await user.tab();
    expect(document.activeElement).toBe(amount("blue"));
    await user.keyboard("{Control>}a{/Control}20 g{Enter}");
    expect(amount("blue").value).toBe("20 g");
    expect(onSave).not.toHaveBeenCalled();

    await user.tab();
    await user.tab();
    expect(document.activeElement).toBe(button("Accept"));
    await user.keyboard("{Enter}");

    expect(await screen.findByText("Page review accepted.")).toBeTruthy();
    expect(onSave).toHaveBeenCalledOnce();
    expect(onSave.mock.calls[0]?.[0]).toEqual([
      { pageId: "blue", line: 1, text: "blue flakes", amount: "20 g" },
      { pageId: "blue", line: 2, text: "Fold the flakes." },
      { pageId: "green", line: 1, text: "green flakes", amount: "30 g" },
    ]);
    expect(document.activeElement).toBe(screen.getByRole("status"));
  });

  test("switching pages preserves separate edits and their page identities", async () => {
    const { user, edit, onSave } = setup();
    await edit(amount("blue"), "20 g");
    await user.selectOptions(picker(), "green");
    expect(sourceLines().getByText("30 g green flakes")).toBeTruthy();
    expect(screen.queryByText("20 g blue flakes")).toBeNull();
    expect(amount("green").value).toBe("30 g");
    expect(sourceLines().getByRole("listitem").getAttribute("aria-current")).toBeNull();

    await edit(amount("green"), "40 g");
    await user.selectOptions(picker(), "blue");
    expect(amount("blue").value).toBe("20 g");
    expect(onSave).not.toHaveBeenCalled();

    await user.click(button("Accept"));
    expect(onSave).toHaveBeenCalledOnce();
    expect(onSave.mock.calls[0]?.[0]).toEqual([
      { pageId: "blue", line: 1, text: "blue flakes", amount: "20 g" },
      { pageId: "blue", line: 2, text: "Fold the flakes." },
      { pageId: "green", line: 1, text: "green flakes", amount: "40 g" },
    ]);
    expect(pages[0]?.lines[0]?.amount).toBe("10 g");
  });

  test("unreadable text and amounts require correction even on another page", async () => {
    const { user, edit, onSave } = setup([
      ...pages,
      { id: "faint", lines: [{ source: null, text: null, amount: null }] },
    ]);
    expect(button("Accept").disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("page faint, line 1");

    await user.selectOptions(picker(), "faint");
    await user.click(textOnly());
    expect(sourceLines().getByText("Unreadable text")).toBeTruthy();
    expect(screen.getByText(/Unreadable amount/)).toBeTruthy();

    const text = box("Text on page faint, line 1");
    expect(text.value).toBe("");
    expect(text.getAttribute("aria-invalid")).toBe("true");
    expect(amount("faint").getAttribute("aria-invalid")).toBe("true");

    await edit(text, "silver flakes");
    await edit(amount("faint"), "lots");
    expect(button("Accept").disabled).toBe(true);
    await edit(amount("faint"), "1/2 [cup_us]");
    expect(button("Accept").disabled).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onSave).not.toHaveBeenCalled();

    await user.click(button("Accept"));
    expect(onSave.mock.calls[0]?.[0].at(-1)).toEqual({
      pageId: "faint",
      line: 1,
      text: "silver flakes",
      amount: "1/2 [cup_us]",
    });
  });

  test("cancel discards edits without submitting them", async () => {
    const { user, edit, onSave, onCancel } = setup();
    await edit(amount("blue"), "20 g");
    await user.click(button("Cancel"));
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toBe("Page review cancelled.");
    expect(screen.queryByRole("form")).toBeNull();
  });

  test("a failed save retains every edit and retry itself submits nothing", async () => {
    const { user, edit, onSave, onCancel } = setup();
    onSave.mockRejectedValueOnce(new Error("Synthetic save failure"));

    await edit(amount("blue"), "20 g");
    await user.selectOptions(picker(), "green");
    await edit(amount("green"), "40 g");
    await user.click(button("Accept"));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Your edits are still here.");
    expect(document.activeElement).toBe(alert);
    expect(amount("green").value).toBe("40 g");
    expect(onSave).toHaveBeenCalledOnce();

    await user.tab();
    expect(document.activeElement).toBe(button("Retry"));
    await user.keyboard("{Enter}");
    expect(onSave).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.activeElement).toBe(picker());
    await user.keyboard("{Enter}");
    expect(onSave).toHaveBeenCalledOnce();

    await user.selectOptions(picker(), "blue");
    expect(amount("blue").value).toBe("20 g");
    await user.click(button("Accept"));
    expect(await screen.findByText("Page review accepted.")).toBeTruthy();
    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave.mock.calls[1]?.[0]).toEqual(onSave.mock.calls[0]?.[0]);
    expect(onCancel).not.toHaveBeenCalled();
  });

  test("cancel after a failed save makes no further save attempt", async () => {
    const { user, onSave, onCancel } = setup();
    onSave.mockRejectedValueOnce(new Error("Synthetic save failure"));
    await user.click(button("Accept"));
    await screen.findByRole("alert");
    await user.click(button("Cancel"));
    expect(onSave).toHaveBeenCalledOnce();
    expect(onCancel).toHaveBeenCalledOnce();
    expect(screen.getByRole("status").textContent).toBe("Page review cancelled.");
  });

  test("an implicit form submission never accepts the review", () => {
    const { onSave } = setup();
    fireEvent.submit(screen.getByRole("form", { name: "Review pages" }));
    expect(onSave).not.toHaveBeenCalled();
    expect(button("Accept").disabled).toBe(false);
  });

  test("double acceptance and repeated submission cannot duplicate a pending save", async () => {
    const { user, onSave, onCancel } = setup();
    const pending = deferredSave();
    onSave.mockReturnValueOnce(pending.promise);

    await user.dblClick(button("Accept"));
    expect(onSave).toHaveBeenCalledOnce();
    expect(button("Accept").disabled).toBe(true);
    expect(button("Cancel").disabled).toBe(true);
    expect(picker().disabled).toBe(true);
    expect(screen.getByRole("status").textContent).toContain("Saving");

    fireEvent.submit(screen.getByRole("form", { name: "Review pages" }));
    await user.click(button("Accept"));
    await user.click(button("Cancel"));
    expect(onSave).toHaveBeenCalledOnce();
    expect(onCancel).not.toHaveBeenCalled();

    await act(async () => {
      pending.succeed();
      await pending.promise;
    });
    expect(screen.getByRole("status").textContent).toBe("Page review accepted.");
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    expect(onSave).toHaveBeenCalledOnce();
  });

  test("equivalent props retain edits and use the latest save callback", async () => {
    const { user, edit, rerender, onSave, onCancel } = setup();
    await edit(amount("blue"), "20 g");

    const nextSave = vi.fn<PageReviewProps["onSave"]>().mockResolvedValue(undefined);
    const equivalent = pages.map((page) => ({
      id: page.id,
      lines: page.lines.map((line) => ({ ...line })),
    }));
    rerender(<PageReview pages={equivalent} onSave={nextSave} onCancel={onCancel} />);

    expect(amount("blue").value).toBe("20 g");
    await user.click(button("Accept"));
    expect(onSave).not.toHaveBeenCalled();
    expect(nextSave).toHaveBeenCalledOnce();
    expect(nextSave.mock.calls[0]?.[0][0]?.amount).toBe("20 g");
  });

  test("changed extraction data resets edits even when the page id is unchanged", async () => {
    const { edit, replace, onSave } = setup();
    await edit(amount("blue"), "20 g");
    replace([
      {
        id: "blue",
        lines: [{ source: "50 g blue flakes", text: "blue flakes", amount: "50 g" }],
      },
    ]);
    expect(amount("blue").value).toBe("50 g");
    expect(sourceLines().getByText("50 g blue flakes")).toBeTruthy();
    expect(onSave).not.toHaveBeenCalled();
  });

  test.each(["success", "failure"])("a stale save %s cannot replace the current page review", async (outcome) => {
    const { user, edit, replace, onSave } = setup();
    const pending = deferredSave();
    onSave.mockReturnValueOnce(pending.promise);
    await user.click(button("Accept"));

    const signal = onSave.mock.calls[0]?.[1];
    expect(signal?.aborted).toBe(false);
    replace([
      {
        id: "new",
        lines: [{ source: "60 g new flakes", text: "new flakes", amount: "60 g" }],
      },
    ]);
    expect(signal?.aborted).toBe(true);
    await edit(amount("new"), "70 g");

    await act(async () => {
      if (outcome === "success") pending.succeed();
      else pending.fail();
      await pending.promise.catch(() => undefined);
    });

    expect(amount("new").value).toBe("70 g");
    expect(button("Accept").disabled).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Page review accepted.")).toBeNull();

    await user.click(button("Accept"));
    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave.mock.calls[1]?.[0]).toEqual([{ pageId: "new", line: 1, text: "new flakes", amount: "70 g" }]);
  });

  test("rejects ambiguous page identities and empty reviews before editing", () => {
    const { replace, onSave } = setup([]);
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.queryByRole("form")).toBeNull();

    const lines = [{ source: "Synthetic line", text: "Synthetic line" }];
    replace([
      { id: "duplicate", lines },
      { id: "duplicate", lines },
    ]);
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();

    replace([{ id: "", lines }]);
    expect(screen.getByRole("alert")).toBeTruthy();
    replace([{ id: "empty", lines: [] }]);
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(onSave).not.toHaveBeenCalled();
  });
});

test("a repeated Retry cannot activate acceptance", async () => {
  const { user, onSave } = setup();
  onSave.mockRejectedValueOnce(new Error("Failure"));
  await user.click(button("Accept"));
  const retry = button("Retry");
  await user.dblClick(retry);
  expect(retry.isConnected).toBe(true);
  expect(retry.disabled).toBe(true);
  expect(retry.style.visibility).toBe("hidden");
  expect(document.activeElement).not.toBe(button("Accept"));
  expect(onSave).toHaveBeenCalledOnce();
  await user.click(button("Accept"));
  expect(onSave).toHaveBeenCalledTimes(2);
});

test("reviewed single-line values and submitted values agree", async () => {
  const { user, onSave } = setup([{ id: "blue", lines: [{ source: null, text: "blue\nflakes", amount: "20\r\ng" }] }]);
  const input = box("Text on page blue, line 1");
  expect(input.value).toBe("blue flakes");
  await user.click(button("Accept"));
  expect(onSave.mock.calls[0]?.[0]).toEqual([{ pageId: "blue", line: 1, text: "blue flakes", amount: "20 g" }]);
});

test("the private capture and review form agree on page addresses and the corrected ingredient", async () => {
  const capture = PageCapture.parse({
    kind: "pdf",
    retrieved: "2026-12-20",
    pages: [
      { page: 7, header: "Seed Mix", ingredients: [{ text: "Salt", quantity: "absent" }], steps: [] },
      { page: 9, header: "Seed Mix", ingredients: [{ text: "? g seeds", quantity: "unreadable" }], steps: ["Toss."] },
    ],
  });
  const { user, edit, onSave } = setup(reviewPages(capture));
  expect(button("Accept").disabled).toBe(true);
  await user.selectOptions(picker(), "9");
  expect(sourceLines().getByText("? g seeds")).toBeTruthy();
  await edit(box("Text on page 9, line 1"), "seeds");
  await edit(amount("9"), "1/2 [cup_us]");
  await user.click(button("Accept"));
  const lines = ReviewedLines.parse(onSave.mock.calls[0]?.[0]);
  expect(reviewedRecipe(capture, lines)).toEqual({
    title: "Seed Mix",
    ingredients: ["Salt", "1/2 [cup_us] seeds"],
    steps: ["Toss."],
  });
});
