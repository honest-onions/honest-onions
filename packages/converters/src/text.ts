// Text handling for imported pages: HTML and entities to plain NFC text, and a name to an id.
// The rules are the converter's own (an import is not a recipe-graph format change), and every
// function here is pure so tests can pin them through the public export.
import { ReferenceSlug } from "@honestonions/recipe-schema";

/** The named entities pages use; anything else is left as written. */
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: "\u00a0",
  quot: '"',
};

/** Consume whole comments and tags, including any angle brackets inside quoted attributes. */
const TAG = /<!--.*?(?:-->|$)|<\/?(?:[!?][^>]*|[a-zA-Z](?:[^<>"']|"[^"]*"|'[^']*')*)>/gs;

/** Only a br tag (bare, self-closing, or with attributes) or a closing p or li ends a step. */
const BREAK_TAG = /^<br(?:\s|\/?>)|^<\/(?:p|li)\s*>$/i;

const ENTITY = /&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|apos|gt|lt|nbsp|quot));/g;

/** The character a numeric entity names, or undefined when it names none (out of range, or a lone surrogate). */
function codePointOf(digits: string, radix: 10 | 16): string | undefined {
  const code = Number.parseInt(digits, radix);
  if (!Number.isSafeInteger(code) || code < 0 || code > 0x10ffff) return undefined;
  if (code >= 0xd800 && code <= 0xdfff) return undefined;
  return String.fromCodePoint(code);
}

/** Decodes the named and numeric entities we know; an entity that names no character stays as written. */
function decodeEntities(text: string): string {
  return text.replace(
    ENTITY,
    (entity, hex: string | undefined, decimal: string | undefined, name: string | undefined) => {
      if (hex !== undefined) return codePointOf(hex, 16) ?? entity;
      if (decimal !== undefined) return codePointOf(decimal, 10) ?? entity;
      return name === undefined ? entity : (NAMED_ENTITIES[name] ?? entity);
    },
  );
}

/** Decode entities only after handling the source markup, so escaped tags stay text. */
function normalizeText(text: string): string {
  return decodeEntities(text).replace(/\s+/gu, " ").trim().normalize("NFC");
}

/** One piece of text: tags removed, entities decoded, whitespace collapsed, NFC. */
export function cleanText(raw: string): string {
  return normalizeText(raw.replace(TAG, ""));
}

/** The steps one raw instruction string holds: split at line breaks, `</p>`, `</li>`, and `<br>`; empty pieces dropped. */
export function textPieces(raw: string): string[] {
  return raw
    .replace(TAG, (tag) => (BREAK_TAG.test(tag) ? "\n" : ""))
    .split(/[\r\n]+/)
    .map(normalizeText)
    .filter((piece) => piece !== "");
}

/** An id from a name: NFKD, accents dropped, lowercase, other runs become "-", and "recipe" if nothing is left. */
export function slugOf(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug === "") return "recipe";
  return ReferenceSlug.safeParse(slug).success ? slug : "recipe-" + slug;
}

/** The first stem no recipe has used yet: the one given, else `-2`, `-3`, … after it. */
export function nextFree(taken: Pick<ReadonlySet<string>, "has">, stem: string): string {
  let candidate = stem;
  for (let n = 2; taken.has(candidate); n += 1) candidate = `${stem}-${n}`;
  return candidate;
}
