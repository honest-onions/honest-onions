import { createContext, useContext, useId } from "react";
import type { Schemas } from "../api/client.ts";

type Step = Pick<Schemas["CookStep"], "node" | "text">;

/** Publication metadata supplied independently of the recipe and Cook API. */
export type StepMediaEntry = {
  readonly url?: string;
  readonly source?: string;
  readonly author?: string;
  readonly license?: string;
};

/** Media keyed first by Cook id, then by expanded step node. */
export type StepMediaView = ReadonlyMap<string, ReadonlyMap<string, StepMediaEntry>>;

/** Without an injected view, every step remains text-only. */
export const StepMediaContext = createContext<StepMediaView>(new Map());

const licenses = new Set(["CC0", "CC0-1.0", "CC BY", "CC BY-SA", "CC-BY-4.0", "CC-BY-SA-4.0"]);

function credit(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text.length === 0 ? undefined : text;
}

/** Accept direct HTTPS links without credentials or arbitrary tracking parameters. */
function destination(value: unknown): URL | undefined {
  if (typeof value !== "string" || !/^https:\/\/[^/\\?#@]/iu.test(value)) return undefined;
  if (/[\s\\\p{Cc}]/u.test(value) || /%(?![0-9a-f]{2})/iu.test(value)) return undefined;

  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return undefined;
    if (url.hash !== "") return undefined;

    if (url.search !== "") {
      const youtube = url.hostname === "www.youtube.com" || url.hostname === "youtube.com";
      if (!youtube || url.pathname !== "/watch" || !/^\?v=[a-zA-Z0-9_-]{11}$/u.test(url.search)) {
        return undefined;
      }
    }

    return url;
  } catch {
    return undefined;
  }
}

/** An optional, credited external video link beside the step's written instructions. */
export function StepMedia({ cookId, step }: { cookId: string; step: Step }) {
  const entry = useContext(StepMediaContext).get(cookId)?.get(step.node);
  const creditId = useId();
  const url = destination(entry?.url);
  const source = credit(entry?.source);
  const author = credit(entry?.author);
  const license = credit(entry?.license);

  if (
    url === undefined ||
    source === undefined ||
    author === undefined ||
    license === undefined ||
    !licenses.has(license) ||
    step.text.trim() === ""
  ) {
    return null;
  }

  return (
    <p>
      <a
        href={url.href}
        target="_blank"
        rel="noopener noreferrer"
        referrerPolicy="no-referrer"
        aria-label={`Video for this step on ${url.hostname} (opens in a new tab) — ${step.text}`}
        aria-describedby={creditId}
      >
        Video for this step on {url.hostname} (opens in a new tab)
      </a>{" "}
      <span id={creditId}>
        {source} · By {author} · {license}
      </span>
    </p>
  );
}
