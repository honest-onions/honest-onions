// The JSON-LD a web page embeds, read without a DOM: the input `findRecipes` and `fromSchemaOrg` take.

// Read attributes with their values so a quoted example of type="..." stays inside its attribute.
const ATTRIBUTE = /([^\t\n\f\r =]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r ]+)))?/g;

// Only HTML whitespace may surround the media type before any parameters.
const JSON_LD = /^[\t\n\f\r ]*application\/ld\+json[\t\n\f\r ]*(?:;|$)/i;

// Only the matching end tag has meaning inside script data, raw text and escapable raw text.
const TEXT_ELEMENTS = new Set(["script", "style", "title", "textarea", "iframe", "xmp", "noembed", "noframes"]);

function selfClosing(tag: string, attributes: string): boolean {
  if (!tag.endsWith("/>")) return false;
  // With no intervening space, the slash in data-base=/icons/ belongs to the value.
  for (const match of attributes.matchAll(ATTRIBUTE)) {
    if (match[4] !== undefined && match.index + match[0].length === attributes.length) return false;
  }
  return true;
}

function isJsonLd(attributes: string): boolean {
  for (const [, name, doubleQuoted, singleQuoted, unquoted] of attributes.matchAll(ATTRIBUTE)) {
    if (name?.toLowerCase() === "type") return JSON_LD.test(doubleQuoted ?? singleQuoted ?? unquoted ?? "");
  }
  return false;
}

/** Every JSON-LD block of a page that parses, in document order. */
export function jsonLdBlocks(html: string): unknown[] {
  const blocks: unknown[] = [];
  // Consume whole comments and opening tags, including any quoted <script> or > in an attribute.
  const tags = /<!--.*?(?:-->|$)|<(\/svg|[a-z][^\t\n\f\r <>/]*)([\t\n\f\r ](?:[^"'<>]|"[^"]*"|'[^']*')*)?\/?>/gis;
  const endTags = /<\/([a-z]+)[\t\n\f\r ]*>/gi;
  let svgDepth = 0;
  for (let tag = tags.exec(html); tag !== null; tag = tags.exec(html)) {
    const name = tag[1]?.toLowerCase();
    // SVG permits self-closing text elements. In HTML, a trailing slash on
    // a raw-text opener does not end the element.
    if (name === "/svg") {
      svgDepth = Math.max(0, svgDepth - 1);
      continue;
    }
    if (name === "svg" && !selfClosing(tag[0], tag[2] ?? "")) svgDepth++;
    if (name === undefined || !TEXT_ELEMENTS.has(name)) continue;
    if (svgDepth > 0 && selfClosing(tag[0], tag[2] ?? "")) continue;

    const start = tags.lastIndex;
    endTags.lastIndex = start;
    let end = endTags.exec(html);
    while (end !== null && end[1]?.toLowerCase() !== name) end = endTags.exec(html);
    if (end === null) break;
    tags.lastIndex = endTags.lastIndex;

    if (name !== "script" || !isJsonLd(tag[2] ?? "")) continue;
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
