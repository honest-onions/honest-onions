// The two structured page readers share a lexical scan. No DOM, requests or script execution.
const ATTRIBUTE = /([^\t\n\f\r =]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r ]+)))?/g;

/** First attribute wins. A quoted example of type="..." stays inside its attribute. */
export function attributesOf(raw: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const [, key, doubleQuoted, singleQuoted, unquoted] of raw.matchAll(ATTRIBUTE)) {
    const name = key?.toLowerCase();
    if (name && !attributes.has(name)) attributes.set(name, doubleQuoted ?? singleQuoted ?? unquoted ?? "");
  }
  return attributes;
}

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

interface Tag {
  name: string;
  attributes: string;
  start: number;
  end: number;
  inSvg: boolean;
  body?: string;
}

/** Tags in order, with a leading / on closing names. Comments have an empty name. */
export function* htmlTags(html: string): Generator<Tag> {
  const tags = /<!--.*?(?:-->|$)|<(\/?[a-z][^\t\n\f\r <>/]*)([\t\n\f\r ](?:[^"'<>]|"[^"]*"|'[^']*')*)?\/?>/gis;
  const endTags = /<\/([a-z]+)[\t\n\f\r ]*>/gi;
  let svgDepth = 0;
  for (let tag = tags.exec(html); tag !== null; tag = tags.exec(html)) {
    const name = tag[1]?.toLowerCase() ?? "";
    const attributes = tag[2] ?? "";
    const token = { name, attributes, start: tag.index, end: tags.lastIndex, inSvg: svgDepth > 0 };
    if (name === "/svg") svgDepth = Math.max(0, svgDepth - 1);
    if (name === "svg" && !selfClosing(tag[0], attributes)) svgDepth++;
    if (!TEXT_ELEMENTS.has(name) || (svgDepth > 0 && selfClosing(tag[0], attributes))) {
      yield token;
      continue;
    }

    const start = tags.lastIndex;
    endTags.lastIndex = start;
    let end = endTags.exec(html);
    while (end !== null && end[1]?.toLowerCase() !== name) end = endTags.exec(html);
    if (end === null) break;
    tags.lastIndex = endTags.lastIndex;
    yield { ...token, end: tags.lastIndex, body: html.slice(start, end.index) };
  }
}
