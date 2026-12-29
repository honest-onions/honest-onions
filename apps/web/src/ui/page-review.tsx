import { isCanonicalQuantity } from "@honestonions/recipe-schema";
import { useId, useLayoutEffect, useRef, useState } from "react";

/** A synthetic source line paired with its extraction. Null means unreadable. */
export interface PageReviewLine {
  readonly source: string | null;
  readonly text: string | null;
  readonly amount?: string | null;
}

/** A page has a stable identity independent of its position in the review. */
export interface PageReviewSource {
  readonly id: string;
  readonly lines: readonly PageReviewLine[];
}

/** A corrected extraction with its original page and one-based line number. */
export interface ReviewedLine {
  readonly pageId: string;
  readonly line: number;
  readonly text: string;
  readonly amount?: string;
}

export interface PageReviewProps {
  readonly pages: readonly PageReviewSource[];
  readonly draft?: PageReviewDraft | undefined;
  readonly onDraft?: (draft: PageReviewDraft | undefined) => void;
  readonly onSave: (lines: readonly ReviewedLine[], signal: AbortSignal) => Promise<void>;
  readonly onCancel: () => void;
}

interface Row {
  readonly source: string | null;
  readonly extracted: string | null;
  readonly originalAmount: string | null | undefined;
  readonly value: ReviewedLine;
}

/** In-memory edits and reading position, only for the same transcription. */
export interface PageReviewDraft {
  readonly original: string;
  readonly rows: readonly Row[];
  readonly pageId: string;
  readonly textOnly: boolean;
}

type Phase = "editing" | "saving" | "failed" | "saved" | "cancelled";

function readable(text: string | null): string {
  return text === null || text.trim() === "" ? "Unreadable text" : text;
}

/** Produce a local illustration exclusively from the supplied synthetic text. */
function pageImage(rows: readonly Row[]): string {
  const lines = rows.map((row) => `${row.value.line}. ${readable(row.source)}`);
  const width = lines.reduce((size, line) => Math.max(size, line.length * 11 + 32), 320);
  const text = lines.map((line, index) => {
    const escaped = line.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    return `<text x="16" y="${28 + index * 28}">${escaped}</text>`;
  });
  const height = lines.length * 28 + 16;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <rect width="100%" height="100%" fill="white"/>
    <g font-family="monospace" font-size="16" fill="#222">${text.join("")}</g>
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function valid(line: ReviewedLine): boolean {
  return line.text.trim() !== "" && (line.amount === undefined || isCanonicalQuantity(line.amount));
}

/** Compare synthetic pages with their extractions and explicitly accept the corrections. */
export function PageReview({ pages, ...props }: PageReviewProps) {
  const first = pages[0];
  const ids = pages.map((page) => page.id);
  if (
    first === undefined ||
    new Set(ids).size !== ids.length ||
    pages.some((page) => page.id.trim() === "" || page.lines.length === 0)
  ) {
    return <p role="alert">Review needs distinct, identified pages with extracted lines.</p>;
  }

  const rows: Row[] = pages.flatMap((page) =>
    page.lines.map((line, index) => ({
      source: line.source,
      extracted: line.text,
      originalAmount: line.amount,
      value: {
        pageId: page.id,
        line: index + 1,
        text: (line.text ?? "").replace(/[\r\n]+/g, " "),
        ...(line.amount === undefined ? {} : { amount: (line.amount ?? "").replace(/[\r\n]+/g, " ") }),
      },
    })),
  );

  // Equivalent props preserve edits. A different source or extraction starts a fresh review.
  const original = JSON.stringify(rows);
  return <ReviewForm key={original} original={original} initial={rows} ids={ids} firstId={first.id} {...props} />;
}

interface ReviewFormProps extends Omit<PageReviewProps, "pages"> {
  readonly original: string;
  readonly initial: readonly Row[];
  readonly ids: readonly string[];
  readonly firstId: string;
}

function ReviewForm({ original, initial, ids, firstId, draft, onDraft, onSave, onCancel }: ReviewFormProps) {
  const resume = draft?.original === original ? draft : undefined;
  const [rows, setRows] = useState(resume?.rows ?? initial);
  const [pageId, setPageId] = useState(resume?.pageId ?? firstId);
  const [selected, setSelected] = useState<number>();
  const [textOnly, setTextOnly] = useState(resume?.textOnly ?? false);
  const [phase, setPhase] = useState<Phase>("editing");
  const locked = useRef(false);
  const pending = useRef<AbortController | null>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const sourceId = useId();
  const picker = useRef<HTMLSelectElement>(null);

  useLayoutEffect(() => {
    onDraft?.(phase === "cancelled" || phase === "saved" ? undefined : { original, rows, pageId, textOnly });
  }, [onDraft, phase, original, rows, pageId, textOnly]);

  useLayoutEffect(() => {
    return () => {
      pending.current?.abort();
    };
  }, []);

  useLayoutEffect(() => {
    if (phase === "failed" || phase === "saved" || phase === "cancelled") {
      status.current?.focus();
    }
  }, [phase]);

  const visible = rows.filter((row) => row.value.pageId === pageId);
  const invalid = rows.find((row) => !valid(row.value));
  const editing = phase === "editing";

  function change(target: ReviewedLine, patch: { text: string } | { amount: string }) {
    if (locked.current) return;
    setRows((current) =>
      current.map((row) =>
        row.value.pageId === target.pageId && row.value.line === target.line
          ? { ...row, value: { ...row.value, ...patch } }
          : row,
      ),
    );
  }

  async function accept() {
    if (locked.current || !editing || invalid !== undefined) return;
    locked.current = true;
    const request = new AbortController();
    pending.current = request;
    setPhase("saving");

    try {
      await onSave(
        rows.map((row) => ({ ...row.value })),
        request.signal,
      );
      if (!request.signal.aborted) setPhase("saved");
    } catch {
      if (!request.signal.aborted) setPhase("failed");
    } finally {
      if (pending.current === request) pending.current = null;
    }
  }

  function cancel() {
    if (phase === "saving" || phase === "saved" || phase === "cancelled") return;
    if (locked.current && phase !== "failed") return;
    locked.current = true;
    setRows(initial);
    setPhase("cancelled");
    onCancel();
  }

  if (phase === "saved" || phase === "cancelled") {
    return (
      <p role="status" ref={status} tabIndex={-1}>
        {phase === "saved" ? "Page review accepted." : "Page review cancelled."}
      </p>
    );
  }

  return (
    <form
      aria-label="Review pages"
      autoComplete="off"
      onSubmit={(event) => {
        // Enter in an editing field must never implicitly accept the review.
        event.preventDefault();
      }}
    >
      <h2>Review pages</h2>
      <label>
        Page
        <select
          ref={picker}
          value={pageId}
          disabled={phase === "saving"}
          onChange={(event) => {
            setPageId(event.currentTarget.value);
            setSelected(undefined);
          }}
        >
          {ids.map((id, index) => (
            <option key={id} value={id}>
              Page {index + 1} ({id})
            </option>
          ))}
        </select>
      </label>{" "}
      <label>
        <input
          type="checkbox"
          checked={textOnly}
          onChange={(event) => {
            setTextOnly(event.currentTarget.checked);
          }}
        />
        Text only
      </label>
      <div className="review" aria-busy={phase === "saving"}>
        <section aria-label="Source">
          <h2>Source</h2>
          <p>Page {pageId}</p>
          {!textOnly && (
            <img
              src={pageImage(visible)}
              alt={`Synthetic page ${pageId}. Source text follows.`}
              style={{ maxWidth: "100%", height: "auto" }}
            />
          )}
          <ol aria-label="Source lines">
            {visible.map(({ source, value }) => (
              <li
                key={value.line}
                id={`${sourceId}-${value.line}`}
                aria-current={selected === value.line ? "true" : undefined}
              >
                {readable(source)}
              </li>
            ))}
          </ol>
        </section>

        <section aria-label="Extraction">
          <h2>Extracted lines</h2>
          <p>Correct unreadable text and enter exact amounts such as 20 g or 1/2 [cup_us].</p>
          {visible.map(({ extracted, originalAmount, value }) => {
            const location = `page ${value.pageId}, line ${value.line}`;
            return (
              <fieldset key={value.line} disabled={!editing}>
                <legend>
                  Page {value.pageId}, line {value.line}
                </legend>
                <p>
                  Extracted{" "}
                  {originalAmount === undefined
                    ? null
                    : `${originalAmount === null || originalAmount.trim() === "" ? "Unreadable amount" : originalAmount} `}
                  {readable(extracted)}
                </p>
                <label>
                  Text on {location}
                  <input
                    type="text"
                    value={value.text}
                    aria-describedby={`${sourceId}-${value.line}`}
                    aria-invalid={value.text.trim() === ""}
                    onFocus={() => {
                      setSelected(value.line);
                    }}
                    onChange={(event) => {
                      change(value, { text: event.currentTarget.value });
                    }}
                  />
                </label>
                {value.amount !== undefined && (
                  <label>
                    Amount on {location}
                    <input
                      type="text"
                      value={value.amount}
                      aria-describedby={`${sourceId}-${value.line}`}
                      aria-invalid={!isCanonicalQuantity(value.amount)}
                      onFocus={() => {
                        setSelected(value.line);
                      }}
                      onChange={(event) => {
                        change(value, { amount: event.currentTarget.value });
                      }}
                    />
                  </label>
                )}
              </fieldset>
            );
          })}
        </section>
      </div>
      {invalid !== undefined && (
        <p role="alert">
          Check the text and amount on page {invalid.value.pageId}, line {invalid.value.line}.
        </p>
      )}
      <p role="status" style={{ minHeight: "1lh" }}>
        {phase === "saving" ? "Saving review…" : ""}
      </p>
      <p
        role={phase === "failed" ? "alert" : undefined}
        ref={status}
        tabIndex={-1}
        style={{ visibility: phase === "failed" ? "visible" : "hidden" }}
      >
        Couldn't save the review. Your edits are still here. Retry to review them before accepting.
      </p>
      {/* Keep both hit targets in place through retries, including at the bottom of the page. */}
      <button
        type="button"
        disabled={phase !== "failed"}
        style={{ visibility: phase === "failed" ? "visible" : "hidden" }}
        onClick={(event) => {
          picker.current?.focus({ preventScroll: event.detail !== 0 });
          locked.current = false;
          setPhase("editing");
        }}
      >
        Retry
      </button>{" "}
      <button
        type="button"
        disabled={!editing || invalid !== undefined}
        onClick={() => {
          void accept();
        }}
      >
        Accept
      </button>{" "}
      <button type="button" disabled={phase === "saving"} onClick={cancel}>
        Cancel
      </button>
    </form>
  );
}
