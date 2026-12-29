import { referenceIndex } from "./library.ts";
import { compareCodeUnits } from "./order.ts";
import {
  type EquipmentSnapshot,
  type EquipmentType,
  type Implementation,
  measureKey,
  parseQuantity,
} from "@honestonions/recipe-schema";

/** @experimental */
export interface EquipmentRegistry {
  /** By canonical id. */
  readonly types: ReadonlyMap<string, EquipmentType>;
  /** By id, slug or identifier alias. */
  readonly byName: ReadonlyMap<string, EquipmentType>;
  readonly issues: readonly string[];
}

/**
 * The current slugs for showing Technique and EquipmentType references to cooks.
 * @experimental
 */
export function referenceLabels(
  lexicon: { readonly techniques: ReadonlyMap<string, { readonly slug: string }> },
  registry: EquipmentRegistry,
): ReadonlyMap<string, string> {
  return new Map([...lexicon.techniques, ...registry.types].map(([id, record]) => [id, record.slug]));
}

/**
 * The readable name of an equipment lane or inferred task, preserving item and task numbers.
 * @experimental
 */
export function equipmentLabel(name: string, labels?: ReadonlyMap<string, string>): string {
  return name.replace(
    /^((?:clean@|preheat@)?)([^# ]+)(?=[# ]|$)/,
    (_, prefix: string, id: string) => prefix + (labels?.get(id) ?? id),
  );
}

/** @experimental */
export function buildEquipmentRegistry(types: readonly EquipmentType[]): EquipmentRegistry {
  const byId = new Map<string, EquipmentType>();
  const issues: string[] = [];
  for (const t of types) {
    if (byId.has(t.id)) issues.push(`duplicate equipment type ${t.id}`);
    else byId.set(t.id, t);
  }
  const byName = referenceIndex(byId, "equipment", issues);
  for (const t of byId.values()) {
    for (const s of t.satisfies ?? [])
      if (!byId.has(s)) issues.push(`equipment type ${t.slug}: satisfies unknown type ${s}`);
    for (const k of ["preheat", "clean"] as const) {
      const q = t[k];
      if (q !== undefined && !parseQuantity(q).terms.every((x) => measureKey(x) === "time"))
        issues.push(`equipment type ${t.slug}: ${k} ${q} is not a duration`);
    }
    if (t.consumable && (t.holds !== undefined || t.preheat || t.clean))
      issues.push(`equipment type ${t.slug}: a consumable takes no holds, preheat, or clean`);
  }
  return { types: byId, byName, issues };
}

/**
 * Whether an item of type `have` can fill a slot that needs `need`: the same type (by id or alias), or one it satisfies, transitively.
 * @experimental
 */
export function canServe(reg: EquipmentRegistry, have: string, need: string): boolean {
  const target = reg.byName.get(need);
  const start = reg.byName.get(have);
  if (!target || !start) return false;
  const seen = new Set<string>();
  const queue = [start];
  while (queue.length) {
    const t = queue.shift()!;
    if (t === target) return true;
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    for (const s of t.satisfies ?? []) {
      if (reg.types.has(s)) queue.push(reg.types.get(s)!);
    }
  }
  return false;
}

/**
 * The types a recipe's equipment slot names: `type`, or each `choice` option's type.
 * @experimental
 */
export function slotTypes(slot: Record<string, unknown>): string[] {
  if (typeof slot["type"] === "string") return [slot["type"]];
  const choice = slot["choice"];
  if (!Array.isArray(choice)) return [];
  return choice.flatMap((c: unknown) => {
    const type = typeof c === "object" && c !== null && "type" in c ? c.type : undefined;
    return typeof type === "string" ? [type] : [];
  });
}

/**
 * Equipment slots whose types the registry doesn't know.
 * @experimental
 */
export function equipmentIssues(impl: Implementation, reg: EquipmentRegistry): string[] {
  return Object.entries(impl.equipment ?? {}).flatMap(([slot, spec]) => {
    const types = slotTypes(spec);
    if (!types.length) return [`${impl.id}: equipment ${slot} names no type`];
    return types.flatMap((t) => (reg.types.has(t) ? [] : [`${impl.id}: equipment ${slot}: unknown type ${t}`]));
  });
}

/** @experimental */
export interface ResolvedItem {
  /** Canonical type id. */
  readonly type: string;
  readonly count: number;
  readonly holds: number | "unlimited";
  readonly unattended: boolean;
  readonly attributes: Readonly<Record<string, string | boolean>>;
}

/** @experimental */
export interface ResolvedEquipment {
  readonly id: string;
  readonly name: string;
  readonly items: readonly ResolvedItem[];
  readonly issues: readonly string[];
}

/**
 * What a Cook binds: each item's count, holds, and `unattended` filled from the type unless the household overrides them.
 * @experimental
 */
export function resolveEquipment(snapshot: EquipmentSnapshot, reg: EquipmentRegistry): ResolvedEquipment {
  const issues: string[] = [];
  const items: ResolvedItem[] = [];
  for (const item of snapshot.items) {
    const t = reg.types.get(item.type);
    if (!t) {
      issues.push(`${snapshot.id}: unknown equipment type ${item.type}`);
      continue;
    }
    if (t.consumable) {
      issues.push(`${snapshot.id}: ${t.slug} is a consumable, not equipment`);
      continue;
    }
    items.push({
      type: t.id,
      count: item.count ?? 1,
      holds: item.holds ?? t.holds ?? 1,
      unattended: item.unattended ?? t.unattended,
      attributes: item.attributes ?? {},
    });
  }
  return { id: snapshot.id, name: snapshot.name, items, issues };
}

/**
 * A report about one equipment slot in a household Cook.
 * @experimental
 */
export interface CookEquipmentObservation {
  readonly cookId?: string;
  /** Full slot path within the Cook, including any subrecipe. */
  readonly slot?: string;
  readonly kind: "requirement" | "unconfirmed" | "confirmed-use";
  /** For confirmed use, the actual item's type id or alias. */
  readonly type?: string;
  readonly source?: "household" | "borrowed" | "unknown";
}

/**
 * A missing equipment type to review, without a proposed count or overrides.
 * @experimental
 */
export interface InventorySuggestion {
  readonly type: string;
  readonly evidence: readonly { readonly cookId: string; readonly slot: string }[];
}

/**
 * Suggest missing equipment from one household's Cooks, with each undisputed slot cited once.
 * @experimental
 */
export function suggestInventoryChanges(
  kitchen: ResolvedEquipment,
  reg: EquipmentRegistry,
  observations: readonly CookEquipmentObservation[],
): InventorySuggestion[] {
  // A slot has one binding. Null excludes it permanently if reports disagree or ownership is uncertain.
  const cooks = new Map<string, Map<string, string | null>>();
  for (const { cookId, slot, kind, source, type } of observations) {
    if (kind !== "confirmed-use" || !cookId?.trim() || !slot?.trim()) continue;
    const item = source === "household" && type ? reg.byName.get(type) : undefined;
    const id = item && !item.consumable ? item.id : null;
    const slots = cooks.get(cookId) ?? new Map<string, string | null>();
    const previous = slots.get(slot);
    slots.set(slot, previous === undefined || previous === id ? id : null);
    cooks.set(cookId, slots);
  }

  const byType = new Map<string, { cookId: string; slot: string }[]>();
  for (const [cookId, slots] of cooks) {
    for (const [slot, type] of slots) {
      if (type === null) continue;
      const evidence = byType.get(type) ?? [];
      evidence.push({ cookId, slot });
      byType.set(type, evidence);
    }
  }

  const suggestions: InventorySuggestion[] = [];
  for (const [type, evidence] of byType) {
    if (kitchen.items.some((item) => canServe(reg, item.type, type))) continue;
    evidence.sort((a, b) => compareCodeUnits(a.cookId, b.cookId) || compareCodeUnits(a.slot, b.slot));
    suggestions.push({ type, evidence });
  }
  return suggestions.sort((a, b) => compareCodeUnits(a.type, b.type));
}
