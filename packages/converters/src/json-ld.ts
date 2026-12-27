// The JSON-LD a web page embeds, read without a DOM: the input `findRecipes` and `fromSchemaOrg` take.

// Keep quoted attributes intact, even when they contain ">". Consume an unclosed script to
// the end of the page so we don't search its body again for each apparent opening tag.
const BLOCK = /<script(?=[\t\n\f\r >])((?:[^"'<>]|"[^"]*"|'[^']*')*)>([\s\S]*?)(<\/script\s*>|$)/gi;

// HTML separates attributes with ASCII whitespace. Read each value with its name so that
// text like 'type="..."' inside a different attribute can't identify the script.
const ATTRIBUTE = /([^\t\n\f\r =]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r ]+)))?/g;

function isJsonLd(attributes: string): boolean {
  for (const [, name, doubleQuoted, singleQuoted, unquoted] of attributes.matchAll(ATTRIBUTE)) {
    if (name?.toLowerCase() !== "type") continue;
    const value = doubleQuoted ?? singleQuoted ?? unquoted ?? "";
    return value.split(";", 1)[0]?.trim().toLowerCase() === "application/ld+json";
  }
  return false;
}

/** Every JSON-LD block of a page that parses, in document order. */
export function jsonLdBlocks(html: string): unknown[] {
  const blocks: unknown[] = [];
  for (const [, attributes, text, end] of html.matchAll(BLOCK)) {
    if (!end) break;
    if (attributes === undefined || text === undefined || !isJsonLd(attributes)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    blocks.push(parsed);
  }
  return blocks;
}
