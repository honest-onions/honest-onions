import { buildEquipmentRegistry, referenceIndex } from "@honestonions/engines/core";
import { EquipmentTypes, ReferenceSlug, privateProductId, type Product } from "@honestonions/recipe-schema";
import equipment from "@honestonions/reference-data/equipment-types.json" with { type: "json" };
import { loadLexicon, techniqueNames } from "@honestonions/techniques";

export const lexicon = loadLexicon();
const verbs = techniqueNames(lexicon);
export const registry = buildEquipmentRegistry(EquipmentTypes.parse(equipment).equipment_types);

/** Suggest current slugs only. An identifier alias still resolves to its original Product. */
export function productBindings(products: readonly Product[]) {
  const issues: string[] = [];
  const byName = referenceIndex(new Map(products.map((p) => [p.id, p])), "product", issues);
  if (issues.length) throw new Error(issues.join("\n"));
  return {
    knownProducts: products.map((p) => p.slug).sort(),
    knownProductIds: new Map([...byName].map(([name, p]) => [name, p.id])),
  };
}

type RecordValue = Record<string, unknown>;
const record = (v: unknown): v is RecordValue => typeof v === "object" && v !== null && !Array.isArray(v);
const entries = (v: unknown): RecordValue[] => (record(v) ? Object.values(v).filter(record) : []);
const rows = (v: unknown): RecordValue[] => (Array.isArray(v) ? v.filter(record) : []);

/**
 * Resolve the model's slug draft in place before schema validation. Only visit typed references.
 * Model text, provenance, local names and open attributes stay exactly as authored.
 */
export function assembleReferences(value: unknown, known: ReadonlyMap<string, string>): string[] {
  if (!record(value)) return [];
  const problems: string[] = [];
  const ids = new Map<string, string>();
  const reserved = new Set(known.values());
  const products = rows(value["products"]);
  for (const product of products) {
    if ("id" in product) problems.push("products: write a slug and name only, omit the id");
    if ("aliases" in product) problems.push("products: omit aliases, only the household can assign them");
    const slug = product["slug"];
    if (typeof slug !== "string" || !ReferenceSlug.safeParse(slug).success) continue;
    const existing = known.get(slug);
    const id = existing ?? privateProductId(slug);
    if (ids.has(slug) || (existing === undefined && reserved.has(id)))
      problems.push(`products: conflicting slug "${slug}"`);
    reserved.add(id);
    ids.set(slug, id);
    product["id"] = id;
  }

  const productId = (name: unknown) => {
    if (typeof name !== "string") return name;
    const id = ids.get(name);
    if (!id) problems.push(`products: "${name}" is used but not defined`);
    return id;
  };
  const productRef = (row: RecordValue) => {
    if ("product" in row) row["product"] = productId(row["product"]);
  };
  const techniqueRef = (row: RecordValue) => {
    const name = row["technique"];
    if (typeof name !== "string") return;
    const verb = verbs.get(name);
    if (verb) row["technique"] = verb.id;
    else
      problems.push(
        `Unknown technique "${name}". Use one of: ${[...lexicon.techniques.values()]
          .map((t) => t.slug)
          .sort()
          .join(", ")}`,
      );
  };
  const storage = (row: RecordValue) => {
    for (const entry of rows(row["storage"])) {
      for (const step of [entry["enter"], entry["exit"]]) if (record(step)) techniqueRef(step);
    }
  };

  for (const product of products) {
    if ("base" in product) product["base"] = productId(product["base"]);
    if (Array.isArray(product["is_a"])) product["is_a"] = product["is_a"].map(productId);
    storage(product);
  }
  for (const impl of rows(value["implementations"])) {
    for (const port of rows(impl["produces"])) productRef(port);
    for (const output of entries(impl["outputs"])) storage(output);
    for (const slot of entries(impl["equipment"])) {
      for (const choice of [slot, ...rows(slot["choice"])]) {
        const name = choice["type"];
        if (typeof name !== "string") continue;
        const equipmentType = registry.byName.get(name);
        if (equipmentType) choice["type"] = equipmentType.id;
        else
          problems.push(
            `Unknown equipment "${name}". Use one of: ${[...registry.types.values()]
              .map((t) => t.slug)
              .sort()
              .join(", ")}`,
          );
      }
    }
    for (const node of rows(impl["nodes"])) {
      for (const option of [node, ...entries(node["options"])]) {
        productRef(option);
        for (const input of rows(option["inputs"])) productRef(input);
        for (const bind of entries(option["bind"])) productRef(bind);
      }
      for (const port of entries(node["out"])) productRef(port);
      techniqueRef(node);
      storage(node);
    }
  }
  return [...new Set(problems)];
}
