// @vitest-environment jsdom
import { setImmediate } from "node:timers/promises";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { json, renderAt } from "./render.tsx";

const header = "X-Local-Page-Capture";
const scope = "a".repeat(64);
const first = "23a77f5d-53cf-49b7-af9d-92021b2f2918";
const second = "35a4bb0e-a75d-4282-ba8a-b234228b0730";
const post = (id: string) => `POST /api/v1/imports/${id}/capture`;
const pending = [{ id: "prior", title: "Earlier recipe", kind: "pdf", retrieved: "2026-12-22" }];
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0, 0xe0, 0xff, 0xd9]);
const photo = () => new File([jpeg], "PRIVATE.jpg", { type: "image/jpeg" });
const picker = () => screen.findByLabelText<HTMLInputElement>("Cookbook photo or PDF");
const send = () => screen.getByRole<HTMLButtonElement>("button", { name: "Send for review" });
const cancel = () => screen.getByRole("button", { name: "Cancel" });

function offer(body: unknown = [], value = scope) {
  const response = json(body);
  response.headers.set(header, value);
  return response;
}

afterEach(() => {
  vi.restoreAllMocks();
});

test.each([null, "", "false"])("existing reviews stay accessible without a local offer (%s)", async (value) => {
  renderAt("/import", {
    "GET /api/v1/imports/reviews": () => (value === null ? json(pending) : offer(pending, value)),
  });
  expect(await screen.findByRole("link", { name: "Earlier recipe" })).toBeTruthy();
  expect(screen.queryByLabelText("Cookbook photo or PDF")).toBeNull();
});

test("only an explicit upload sends the chosen bytes and opens the matching private review", async () => {
  vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(first);
  const sent: Request[] = [];
  const { user, requests } = renderAt("/import", {
    "GET /api/v1/imports/reviews": () => offer(),
    [post(first)]: (request) => {
      sent.push(request);
      return json({ id: first });
    },
    [`GET /api/v1/imports/${first}/review`]: () =>
      json([{ id: "1", lines: [{ source: "? SCAN", text: null, amount: null }] }]),
  });
  const input = await picker();
  expect(send().disabled).toBe(true);
  await user.upload(input, photo());
  fireEvent.submit(screen.getByRole("form", { name: "Capture a cookbook page" }));
  expect(send().disabled).toBe(false);
  expect(requests.filter((line) => line.startsWith("POST"))).toEqual([]);
  await user.click(send());
  expect(await screen.findByRole("textbox", { name: "Amount on page 1, line 1" })).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Accept" }).disabled).toBe(true);
  expect(requests.filter((line) => line.startsWith("POST"))).toEqual([post(first)]);
  const request = sent[0]!;
  expect(request.signal.aborted).toBe(false);
  expect(request.redirect).toBe("error");
  expect(request.mode).toBe("same-origin");
  expect(request.headers.get(header)).toBe(scope);
  expect(request.headers.get("content-type")).toBe("image/jpeg");
  expect(request.url + JSON.stringify(Array.from(request.headers))).not.toContain("PRIVATE");
  expect(new Uint8Array(await request.arrayBuffer())).toEqual(jpeg);
});

test("rejects empty, oversized and unsupported files before reading them, and accepts a PNG at the limit", async () => {
  vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(first);
  const sent: Request[] = [];
  const { user, requests } = renderAt("/import", {
    "GET /api/v1/imports/reviews": () => offer(),
    [post(first)]: (request) => {
      sent.push(request);
      return json({ detail: "PRIVATE" }, 422);
    },
  });
  const input = await picker();
  expect(input.accept).toBe("image/jpeg,image/png,application/pdf");
  const bytes = new Uint8Array(5 * 1_048_576);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (const [file, message] of [
    [new File([], "empty.pdf", { type: "application/pdf" }), "empty"],
    [new File([bytes, "x"], "large.png", { type: "image/png" }), "5 MiB"],
    [new File(["x"], "image.png", { type: "image/svg+xml" }), "JPEG or PNG"],
  ] as const) {
    const read = vi.spyOn(file, "arrayBuffer");
    fireEvent.change(input, { target: { files: [file] } });
    expect(screen.getByRole("alert").textContent).toContain(message);
    expect(send().disabled).toBe(true);
    expect(read).not.toHaveBeenCalled();
  }
  expect(requests.filter((line) => line.startsWith("POST"))).toEqual([]);
  fireEvent.change(input, { target: { files: [new File([bytes], "page.png", { type: "image/png" })] } });
  await user.click(send());
  expect((await screen.findByRole("alert")).textContent).toContain("8 pages");
  expect(screen.queryByText(/PRIVATE/)).toBeNull();
  expect(sent[0]?.headers.get("content-type")).toBe("image/png");
  expect((await sent[0]!.arrayBuffer()).byteLength).toBe(bytes.length);
});

test("manual retries reuse the PDF import id, never trust a different receipt, and start fresh on replacement", async () => {
  vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(first).mockReturnValueOnce(second);
  const sent: Request[] = [];
  const { user, requests, router } = renderAt("/import", {
    "GET /api/v1/imports/reviews": () => offer(),
    [post(first)]: (request) => {
      sent.push(request);
      if (sent.length === 1) throw new Error("PRIVATE");
      return json({ id: second });
    },
    [post(second)]: () => json({ detail: "PRIVATE" }, 415),
  });
  const input = await picker();
  const pdf = "%PDF-1.7\nSYNTHETIC\n%%EOF";
  await user.upload(input, new File([pdf], "PRIVATE.pdf", { type: "application/pdf" }));
  for (const attempts of [1, 2]) {
    await user.click(send());
    expect((await screen.findByRole("alert")).textContent).toContain("try sending it again");
    expect(sent).toHaveLength(attempts);
    expect(router.state.location.pathname).toBe("/import");
    expect(screen.queryByText(/PRIVATE/)).toBeNull();
  }
  for (const request of sent) {
    expect(request.headers.get(header)).toBe(scope);
    expect(request.headers.get("content-type")).toBe("application/pdf");
    expect(await request.text()).toBe(pdf);
  }
  await user.upload(input, photo());
  expect(screen.queryByRole("alert")).toBeNull();
  await user.click(send());
  expect((await screen.findByRole("alert")).textContent).toContain("JPEG or PNG");
  await user.click(cancel());
  expect(send().disabled).toBe(true);
  expect(input.value).toBe("");
  expect(requests.filter((line) => line.startsWith("POST"))).toEqual([post(first), post(first), post(second)]);
});

test.each([401, 404, 409])("a stale capture offer (%i) clears the file and household reviews", async (status) => {
  vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(first);
  const { user, requests } = renderAt("/import", {
    "GET /api/v1/imports/reviews": () => offer(pending),
    [post(first)]: () => json({ detail: "PRIVATE" }, status),
  });
  const input = await picker();
  await user.upload(input, photo());
  await user.click(send());
  expect((await screen.findByRole("alert")).textContent).toContain("Reload Import");
  expect(input.value).toBe("");
  expect(screen.queryByLabelText("Cookbook photo or PDF")).toBeNull();
  expect(screen.queryByRole("link", { name: "Earlier recipe" })).toBeNull();
  expect(requests.filter((line) => line.startsWith("POST"))).toEqual([post(first)]);
});

test("cancelling before a file finishes loading sends no bytes", async () => {
  const { user, requests } = renderAt("/import", { "GET /api/v1/imports/reviews": () => offer() });
  const input = await picker();
  const file = photo();
  const read = Promise.withResolvers<ArrayBuffer>();
  vi.spyOn(file, "arrayBuffer").mockReturnValue(read.promise);
  await user.upload(input, file);
  await user.click(send());
  expect(send().disabled).toBe(true);
  await user.click(cancel());
  await act(async () => {
    read.resolve(jpeg.buffer);
    await read.promise;
  });
  expect(requests.filter((line) => line.startsWith("POST"))).toEqual([]);
  expect(send().disabled).toBe(true);
  expect(input.value).toBe("");
});

test("cancel and leaving Import abort pending uploads and late replies never open a stale review", async () => {
  vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(first).mockReturnValueOnce(second);
  const replies = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()];
  const signals: AbortSignal[] = [];
  const wait = (request: Request) => {
    signals.push(request.signal);
    return replies[signals.length - 1]!.promise;
  };
  const { user, router, requests } = renderAt("/import", {
    "GET /api/v1/imports/reviews": () => offer(),
    [post(first)]: wait,
    [post(second)]: wait,
  });

  async function reply(index: number, id: string) {
    await act(async () => {
      const response = replies[index]!;
      response.resolve(json({ id }));
      await response.promise;
    });
  }

  const input = await picker();
  await user.upload(input, photo());
  await user.dblClick(send());
  await waitFor(() => {
    expect(signals).toHaveLength(1);
  });
  expect(input.disabled).toBe(true);
  await user.click(cancel());
  expect(signals[0]?.aborted).toBe(true);
  expect(screen.getByRole("status").textContent).toContain("may still appear");
  await user.upload(input, photo());
  await user.click(send());
  await waitFor(() => {
    expect(signals).toHaveLength(2);
  });
  await reply(0, first);
  expect(router.state.location.pathname).toBe("/import");
  expect(send().disabled).toBe(true);
  await user.click(screen.getByRole("link", { name: "Library" }));
  expect(signals[1]?.aborted).toBe(true);
  await reply(1, second);
  expect(router.state.location.pathname).toBe("/library");
  expect(requests.filter((line) => line.startsWith("POST"))).toEqual([post(first), post(second)]);
});

test.each(["read", "upload"])("leaving Import wins over a late %s before React commits Library", async (step) => {
  vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(first);
  const read = Promise.withResolvers<ArrayBuffer>();
  const reply = Promise.withResolvers<Response>();
  const { user, requests, router } = renderAt("/import", {
    "GET /api/v1/imports/reviews": () => offer(),
    [post(first)]: () => reply.promise,
  });
  const file = photo();
  if (step === "read") vi.spyOn(file, "arrayBuffer").mockReturnValueOnce(read.promise);
  await user.upload(await picker(), file);
  await user.click(send());
  const uploads = () => requests.filter((line) => line.startsWith("POST"));
  const expected = step === "read" ? [] : [post(first)];
  expect(uploads()).toEqual(expected);

  await act(async () => {
    fireEvent.click(screen.getByRole("link", { name: "Library" }));
    await setImmediate();
    expect(router.state.location.pathname).toBe("/library");
    read.resolve(jpeg.buffer);
    reply.resolve(json({ id: first }));
    await setImmediate();
  });

  expect(uploads()).toEqual(expected);
  expect(router.state.location.pathname).toBe("/library");
});

test.each(["selected", "sending"])("Library then Back in one render drops the %s file", async (step) => {
  vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(first);
  const reply = Promise.withResolvers<Response>();
  const { user, requests, router } = renderAt("/import", {
    "GET /api/v1/imports/reviews": () => offer(),
    [post(first)]: () => reply.promise,
  });
  await user.upload(await picker(), photo());
  const oldButton = send();
  if (step === "sending") await user.click(oldButton);
  await act(async () => {
    await router.navigate("/library");
    // A click delivered to the previous screen cannot start a new upload either.
    if (step === "selected") fireEvent.click(oldButton);
    await router.navigate(-1);
  });
  await act(async () => {
    reply.resolve(json({ id: first }));
    await reply.promise;
  });

  expect(router.state.location.pathname).toBe("/import");
  expect((await picker()).value).toBe("");
  expect((await picker()).disabled).toBe(false);
  expect(send().disabled).toBe(true);
  expect(requests.filter((line) => line.startsWith("POST"))).toEqual(step === "sending" ? [post(first)] : []);
});

test.each(["selected", "reading", "uploading"])(
  "browser history clears the file and ignores late results while %s",
  async (step) => {
    vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(first);
    const read = Promise.withResolvers<ArrayBuffer>();
    const reply = Promise.withResolvers<Response>();
    const uploads: Request[] = [];
    const { user, router } = renderAt("/import", {
      "GET /api/v1/imports/reviews": () => offer(),
      [post(first)]: (request) => {
        uploads.push(request);
        return reply.promise;
      },
    });
    const input = await picker();
    const file = photo();
    if (step === "reading") vi.spyOn(file, "arrayBuffer").mockReturnValueOnce(read.promise);
    await user.upload(input, file);
    if (step !== "selected") await user.click(send());
    const sent = step === "uploading" ? 1 : 0;
    expect(uploads).toHaveLength(sent);

    await act(async () => {
      // The browser freezes this document and later resumes the same React root.
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
      read.resolve(jpeg.buffer);
      reply.resolve(json({ id: first }));
      await setImmediate();
    });

    expect(uploads).toHaveLength(sent);
    expect(router.state.location.pathname).toBe("/import");
    if (step === "uploading") expect(uploads[0]?.signal.aborted).toBe(true);
    expect(input.value).toBe("");
    expect(input.isConnected).toBe(false);
    const restored = await picker();
    expect(restored.value).toBe("");
    expect(restored.disabled).toBe(false);
    expect(send().disabled).toBe(true);
  },
);

test("an ordinary page departure clears the native file picker immediately", async () => {
  const { user, requests } = renderAt("/import", { "GET /api/v1/imports/reviews": () => offer() });
  const input = await picker();
  await user.upload(input, photo());
  const button = send();
  act(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false }));
    expect(input.value).toBe("");
    fireEvent.click(button);
  });
  expect(button.isConnected).toBe(false);
  expect(screen.queryByRole("button", { name: "Send for review" })).toBeNull();
  expect(requests.some((line) => line.startsWith("POST"))).toBe(false);
});

test("a restored picker needs a fresh selection, while an initial page load keeps a deliberate choice", async () => {
  vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(first).mockReturnValueOnce(second);
  const nextScope = "b".repeat(64);
  const sent: Request[] = [];
  let reads = 0;
  const { user, requests } = renderAt("/import", {
    "GET /api/v1/imports/reviews": () => offer([], ++reads === 1 ? scope : nextScope),
    [post(second)]: (request) => {
      sent.push(request);
      return json({}, 422);
    },
  });
  const input = await picker();
  await user.upload(input, photo());
  fireEvent(window, new PageTransitionEvent("pageshow", { persisted: false }));
  expect(send().disabled).toBe(false);
  expect(reads).toBe(1);

  // A browser may restore form controls before showing the cached document.
  fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
  expect(input.value).toBe("");
  expect(input.isConnected).toBe(false);
  const restored = await picker();
  expect(restored.value).toBe("");
  expect(send().disabled).toBe(true);
  await user.upload(restored, photo());
  await user.click(send());
  expect(reads).toBe(2);
  expect(sent[0]?.headers.get(header)).toBe(nextScope);
  expect(requests.filter((line) => line.startsWith("POST"))).toEqual([post(second)]);
});

test("browser history hides pending titles and the capture offer until the household has been checked again", async () => {
  const refresh = Promise.withResolvers<Response>();
  const reads: Request[] = [];
  const { user, requests } = renderAt("/import", {
    "GET /api/v1/imports/reviews": (request) => {
      reads.push(request);
      return reads.length === 1 ? offer(pending) : refresh.promise;
    },
  });
  const input = await picker();
  await user.upload(input, photo());
  expect(screen.getByRole("link", { name: "Earlier recipe" })).toBeTruthy();
  const address = screen.getByLabelText<HTMLInputElement>("Recipe page address");
  await user.type(address, "https://example.test/draft");

  act(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    // Even if React is immediately frozen, the cached document must not contain the old list or picker.
    expect(screen.queryByText("Earlier recipe")).toBeNull();
    expect(screen.queryByLabelText("Cookbook photo or PDF")).toBeNull();
    expect(input.value).toBe("");
  });
  expect(reads).toHaveLength(1);
  fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
  expect(screen.queryByText("Earlier recipe")).toBeNull();
  expect(screen.queryByLabelText("Cookbook photo or PDF")).toBeNull();
  expect(reads).toHaveLength(2);
  expect(reads[1]?.cache).toBe("no-store");
  expect(screen.getByLabelText("Recipe page address")).toBe(address);
  expect(address.value).toBe("https://example.test/draft");

  refresh.resolve(json([{ ...pending[0], id: "other", title: "New recipe" }]));
  expect(await screen.findByRole("link", { name: "New recipe" })).toBeTruthy();
  expect(screen.queryByText("Earlier recipe")).toBeNull();
  expect(screen.queryByLabelText("Cookbook photo or PDF")).toBeNull();
  expect(requests.some((line) => line.startsWith("POST"))).toBe(false);
});

test.each(["away", "restored"])("a pending list reply while %s cannot revive previous household data", async (when) => {
  const stale = Promise.withResolvers<Response>();
  const refresh = Promise.withResolvers<Response>();
  const reads: Request[] = [];
  const { requests } = renderAt("/import", {
    "GET /api/v1/imports/reviews": (request) => {
      reads.push(request);
      return reads.length === 1 ? stale.promise : refresh.promise;
    },
  });
  await waitFor(() => {
    expect(reads).toHaveLength(1);
  });
  fireEvent(window, new PageTransitionEvent("pagehide", { persisted: true }));
  if (when === "restored") fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
  await act(async () => {
    stale.resolve(offer(pending));
    await setImmediate();
  });
  expect(screen.queryByText("Earlier recipe")).toBeNull();
  expect(screen.queryByLabelText("Cookbook photo or PDF")).toBeNull();
  expect(reads[0]?.signal.aborted).toBe(true);
  if (when === "away") fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
  refresh.resolve(json({ status: 401 }, 401));
  expect((await screen.findByRole("alert")).textContent).toContain("Couldn't check for cookbook pages");
  expect(screen.queryByText("Earlier recipe")).toBeNull();
  expect(screen.queryByLabelText("Cookbook photo or PDF")).toBeNull();
  expect(reads).toHaveLength(2);
  expect(requests.some((line) => line.startsWith("POST"))).toBe(false);
});

test.each([true, false])("Library then Back checks the pending titles again (capture offered: %s)", async (enabled) => {
  const refresh = Promise.withResolvers<Response>();
  const reads: Request[] = [];
  const { router, requests } = renderAt("/import", {
    "GET /api/v1/imports/reviews": (request) => {
      reads.push(request);
      if (reads.length > 1) return refresh.promise;
      return enabled ? offer(pending) : json(pending);
    },
  });
  await screen.findByRole("link", { name: "Earlier recipe" });
  await act(async () => {
    await router.navigate("/library");
    expect(screen.queryByText("Earlier recipe")).toBeNull();
    await router.navigate(-1);
  });
  expect(router.state.location.pathname).toBe("/import");
  expect(reads).toHaveLength(2);
  expect(screen.queryByText("Earlier recipe")).toBeNull();
  expect(screen.queryByLabelText("Cookbook photo or PDF")).toBeNull();

  refresh.resolve(json({ status: 401 }, 401));
  expect((await screen.findByRole("alert")).textContent).toContain("Couldn't check for cookbook pages");
  expect(screen.queryByText("Earlier recipe")).toBeNull();
  expect(screen.queryByLabelText("Cookbook photo or PDF")).toBeNull();
  expect(requests.some((line) => line.startsWith("POST"))).toBe(false);
});
