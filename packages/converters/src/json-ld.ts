import { attributesOf, htmlTags } from "./html.ts";

// Only HTML whitespace may surround the media type before any parameters.
const JSON_LD = /^[\t\n\f\r ]*application\/ld\+json[\t\n\f\r ]*(?:;|$)/i;

/** Every JSON-LD block of a page that parses, in document order. */
export function jsonLdBlocks(html: string): unknown[] {
  const blocks: unknown[] = [];
  for (const tag of htmlTags(html)) {
    if (tag.name !== "script" || tag.body === undefined) continue;
    if (!JSON_LD.test(attributesOf(tag.attributes).get("type") ?? "")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(tag.body);
    } catch {
      continue;
    }
    blocks.push(parsed);
  }
  return blocks;
}
