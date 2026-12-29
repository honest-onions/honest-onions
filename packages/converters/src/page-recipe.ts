import { attributesOf, htmlTags } from "./html.ts";
import { jsonLdBlocks } from "./json-ld.ts";
import { findRecipes, type SchemaOrgSource } from "./schema-org.ts";

const VOID = new Set("area base br col embed hr img input link meta param source track wbr".split(" "));
const VALUE_ATTRIBUTES = new Map([
  ["meta", "content"],
  ["time", "datetime"],
  ["data", "value"],
  ["meter", "value"],
]);
const FIELDS = new Set([
  "name",
  "author",
  "publisher",
  "recipeIngredient",
  "recipeInstructions",
  "recipeYield",
  "prepTime",
  "cookTime",
  "totalTime",
  "itemListElement",
  "text",
]);
const REPEATED = new Set(["recipeIngredient", "recipeInstructions", "recipeYield", "itemListElement"]);

type Item = Record<string, unknown>;
interface Element {
  name: string;
  item: Item | undefined;
  fields: string[];
  text: string[] | undefined;
}

function tokens(value: string | undefined): string[] {
  return [...new Set(value?.split(/[\t\n\f\r ]+/))];
}

function add(item: Item, field: string, value: Item | string) {
  if (REPEATED.has(field)) {
    const values = (item[field] ??= []);
    if (Array.isArray(values)) values.push(value);
  } else {
    item[field] ??= value;
  }
}

function flushText(element: Element) {
  if (!element.item || !element.text || !element.text.length) return;
  const value = element.text.join("");
  element.text.length = 0;
  for (const field of element.fields) add(element.item, field, value);
}

function openElement(name: string, attributes: Map<string, string>, parent: Element | undefined): Element {
  const fields = tokens(attributes.get("itemprop")).filter((field) => FIELDS.has(field));
  if (attributes.has("itemscope")) {
    const types = tokens(attributes.get("itemtype")).flatMap((url) => {
      const type = /^https?:\/\/schema\.org\/(Recipe|Person|Organization|HowToSection|HowToStep)$/.exec(url)?.[1];
      return type ? [type] : [];
    });
    // A nested scope owns its descendants, including scopes we don't import.
    const item: Item = { "@type": types };
    if (!parent) {
      return { name, item: types.includes("Recipe") ? item : undefined, fields: [], text: undefined };
    }
    if (parent.item && !types.includes("Recipe")) {
      for (const field of fields) {
        if (
          ((field === "author" || field === "publisher") &&
            (types.includes("Person") || types.includes("Organization"))) ||
          ((field === "recipeInstructions" || field === "itemListElement") &&
            (types.includes("HowToStep") || types.includes("HowToSection")))
        ) {
          // Emit preceding directions before the nested step or section. Later text starts a new run.
          if (REPEATED.has(field) && parent.fields.includes(field)) flushText(parent);
          add(parent.item, field, item);
        }
      }
    }
    return { name, item, fields: [], text: undefined };
  }

  const item = parent?.item;
  // Within a text property, inline markup contributes to that same line.
  if (parent?.text) return { ...parent, name };
  if (fields.length === 0) return { name, item, fields, text: undefined };
  const attribute = VALUE_ATTRIBUTES.get(name);
  const value = attribute && attributes.get(attribute);
  if (value !== undefined && item) {
    for (const field of fields) add(item, field, value);
    return { name, item, fields: [], text: undefined };
  }
  return { name, item, fields, text: [] };
}

/** Read the first inline Recipe scope. Bound nesting and require explicit closing tags inside it. */
function microdataRecipe(html: string): Item | undefined {
  const stack: Element[] = [];
  let templates = 0;
  let previous = 0;
  for (const tag of htmlTags(html)) {
    const parent = stack.at(-1);
    if (!templates && !tag.inSvg) parent?.text?.push(html.slice(previous, tag.start).replace(/[\r\n]+/g, " "));
    previous = tag.end;
    const { name } = tag;
    if (tag.inSvg || name === "svg" || name === "/svg") continue;
    if (name === "template") templates++;
    if (name === "/template") templates = Math.max(0, templates - 1);
    if (templates || name === "/template" || !name || tag.body !== undefined) continue;

    if (name.startsWith("/")) {
      if (!parent) continue;
      if (name !== "/" + parent.name) return undefined;
      stack.pop();
      if (stack.length === 0) return parent.item;
      if (name === "/li" || name === "/p") parent.text?.push("\n");
      if (parent.text !== stack.at(-1)?.text) flushText(parent);
      continue;
    }

    if (name === "br") parent?.text?.push("\n");
    if (!parent && !/itemscope/i.test(tag.attributes)) continue;
    const element = openElement(name, attributesOf(tag.attributes), parent);
    if (!element.item || VOID.has(name)) continue;
    if (stack.length >= 128) return undefined;
    stack.push(element);
  }
  return undefined;
}

/** The first JSON-LD Recipe wins, even when incomplete. Otherwise try inline microdata. */
export function pageRecipe(html: string): { recipe: Item; source: Pick<SchemaOrgSource, "via" | "note"> } | undefined {
  const [recipe] = findRecipes(jsonLdBlocks(html));
  if (recipe) return { recipe, source: {} };
  const microdata = microdataRecipe(html);
  if (!microdata) return undefined;
  return {
    recipe: microdata,
    source: {
      via: "schema.org microdata",
      note: "Imported from schema.org microdata; ingredient lines and steps are unparsed.",
    },
  };
}
