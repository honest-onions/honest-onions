// The JSON-LD a web page embeds, read without a DOM: the input `findRecipes` and `fromSchemaOrg` take.

// Read each attribute with its value so a quoted example of type="..." stays part of that value.
const ATTRIBUTE = /([^\t\n\f\r =]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r ]+)))?/g;

// Only HTML ASCII whitespace may surround the media type before any parameters.
const JSON_LD = /^[\t\n\f\r ]*application\/ld\+json[\t\n\f\r ]*(?:;|$)/i;

function isJsonLd(attributes: string): boolean {
  for (const [, name, doubleQuoted, singleQuoted, unquoted] of attributes.matchAll(ATTRIBUTE)) {
    if (name?.toLowerCase() === "type") return JSON_LD.test(doubleQuoted ?? singleQuoted ?? unquoted ?? "");
  }
  return false;
}

/** Every JSON-LD block of a page that parses, in document order. */
export function jsonLdBlocks(html: string): unknown[] {
  const blocks: unknown[] = [];
  // Consume comments and whole opening tags so a literal <script> inside either cannot start a block.
  const tags = /<!--[\s\S]*?(?:-->|$)|<([a-z][^\t\n\f\r <>]*)([\t\n\f\r ](?:[^"'<>]|"[^"]*"|'[^']*')*)?>/gi;
  const endScript = /<\/script[\t\n\f\r ]*>/gi;
  for (let tag = tags.exec(html); tag !== null; tag = tags.exec(html)) {
    if (tag[1]?.toLowerCase() !== "script") continue;
    // Script bodies are raw text, including any apparent tags or comments.
    const start = tags.lastIndex;
    endScript.lastIndex = start;
    const end = endScript.exec(html);
    if (end === null) break;
    tags.lastIndex = endScript.lastIndex;
    if (!isJsonLd(tag[2] ?? "")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(html.slice(start, end.index));
    } catch {
      continue;
    }
    blocks.push(parsed);
  }
  return blocks;
}
