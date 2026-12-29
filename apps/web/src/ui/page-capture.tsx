import { useId, useLayoutEffect, useRef, useState } from "react";
import { useBlocker, useNavigate } from "react-router";
import { useApi } from "../api/context.ts";

export const CAPTURE_HEADER = "X-Local-Page-Capture";
const TYPES = ["image/jpeg", "image/png", "application/pdf"];
const SIZE_ERROR = "Choose a file of 5 MiB or less.";
const FORMAT_ERROR = "Choose a JPEG or PNG photo or a PDF.";
const FAILED = "Couldn't prepare the page for review. You can try sending it again.";
const REFUSALS: Readonly<Record<number, string>> = {
  413: SIZE_ERROR,
  415: FORMAT_ERROR,
  422: "Couldn't read the recipe. Try a clearer photo or a PDF of up to 8 pages.",
};

function fileProblem(file: File) {
  if (!TYPES.includes(file.type)) return FORMAT_ERROR;
  if (!file.size) return "That file is empty.";
  if (file.size > 5 * 1_048_576) return SIZE_ERROR;
  return undefined;
}

type Phase = "idle" | "sending" | "stopped" | { error: string };

/** One in-memory selection, with the same import id for every explicit retry. */
export function PageCapture({ scope, onUnavailable }: { scope: string; onUnavailable: () => void }) {
  const api = useApi();
  const navigate = useNavigate();
  const hint = useId();
  const input = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | null>(null);
  // Drop the File synchronously even if the browser freezes React before the next render.
  const chosen = useRef<{ file: File; id: string } | null>(null);
  const [hasFile, setHasFile] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");

  useLayoutEffect(() => {
    if (phase === "stopped") input.current?.focus();
  }, [phase]);

  function clear() {
    chosen.current = null;
    if (input.current) input.current.value = "";
    setHasFile(false);
  }

  function discard(next: "idle" | "stopped") {
    pending.current?.abort();
    pending.current = null;
    clear();
    setPhase(next);
  }

  useLayoutEffect(() => {
    function hide() {
      discard("idle");
    }
    function show(event: PageTransitionEvent) {
      // Clear restored form values. An initial pageshow can follow a fresh selection.
      if (event.persisted || !chosen.current) discard("idle");
    }
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    return () => {
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
      pending.current?.abort();
    };
  }, []);

  // The router can leave and return before React unmounts this form. Never block navigation.
  useBlocker(({ currentLocation, nextLocation }) => {
    if (currentLocation.pathname !== nextLocation.pathname) discard("idle");
    return false;
  });

  function choose(file: File | undefined) {
    if (pending.current) return;
    const error = file && fileProblem(file);
    if (!file || error) {
      clear();
      setPhase(error ? { error } : "idle");
      return;
    }
    chosen.current = { file, id: crypto.randomUUID() };
    setHasFile(true);
    setPhase("idle");
  }

  function cancel() {
    if (!pending.current) input.current?.focus();
    discard(pending.current ? "stopped" : "idle");
  }

  async function send() {
    if (pending.current || !chosen.current || input.current?.files?.[0] !== chosen.current.file) return;
    const request = new AbortController();
    pending.current = request;
    setPhase("sending");
    const { file, id } = chosen.current;
    try {
      const bytes = await file.arrayBuffer();
      request.signal.throwIfAborted();
      const { data, response } = await api.POST("/api/v1/imports/{id}/capture", {
        params: { path: { id }, header: { [CAPTURE_HEADER]: scope } },
        headers: { "Content-Type": file.type },
        // The generated binary body type is string. Send just the bytes, without a filename.
        body: "",
        bodySerializer: () => bytes,
        signal: request.signal,
        mode: "same-origin",
        redirect: "error",
        cache: "no-store",
      });
      request.signal.throwIfAborted();
      if (response.status === 200 && data?.id === id) {
        pending.current = null;
        clear();
        void navigate(`/import/pages/${id}`);
      } else if ([401, 403, 404, 409].includes(response.status)) {
        clear();
        onUnavailable();
      } else {
        setPhase({ error: REFUSALS[response.status] ?? FAILED });
      }
    } catch {
      if (!request.signal.aborted) setPhase({ error: FAILED });
    } finally {
      if (pending.current === request) pending.current = null;
    }
  }

  return (
    <form
      aria-label="Capture a cookbook page"
      onSubmit={(event) => {
        event.preventDefault();
      }}
      autoComplete="off"
    >
      <h2>Import a cookbook page</h2>
      <p id={hint}>Choose one JPEG or PNG photo or a PDF of up to 8 pages. Maximum file size is 5 MiB.</p>
      <p>
        Your server reads the file locally, then discards it. Your household can review the private transcription before
        adding the recipe to the library.
      </p>
      <label>
        Cookbook photo or PDF
        <input
          ref={input}
          type="file"
          aria-describedby={hint}
          accept={TYPES.join(",")}
          disabled={phase === "sending"}
          onChange={(event) => {
            choose(event.currentTarget.files?.[0]);
          }}
        />
      </label>
      <button type="button" disabled={!hasFile || phase === "sending"} onClick={() => void send()}>
        Send for review
      </button>{" "}
      <button type="button" disabled={!hasFile} onClick={cancel}>
        Cancel
      </button>
      {phase === "sending" && <p role="status">Preparing your page for review…</p>}
      {phase === "stopped" && (
        <p role="status">Stopped waiting. A page already received may still appear for review. Reload to check.</p>
      )}
      {typeof phase === "object" && <p role="alert">{phase.error}</p>}
    </form>
  );
}
