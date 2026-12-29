import { EquipmentTypeId, ProductId, TechniqueId } from "@honestonions/recipe-schema";
import { isRecord } from "../core/entities.ts";
import { type XNode, type Library, nodeOfRef, slotTypes, isA } from "../core/index.ts";
import type { ScheduleOptions } from "./model.ts";
import { span } from "./duration.ts";

/** @experimental */
export interface StationData {
  readonly stations: readonly { readonly id: string; readonly equipment: readonly string[] }[];
  /** Default move time, a quantity string ("~30 s"). */
  readonly move: string;
  /** Default hand-wash time. */
  readonly wash: string;
  /** Raw Product ids. */
  readonly rawProducts: readonly string[];
  /** Technique ids whose steps keep the cook at their station. */
  readonly tetheredTechniques: readonly string[];
}

function stringField(doc: Record<string, unknown>, field: string): string {
  const value = doc[field];
  if (typeof value !== "string") throw new Error(`stations: ${field} must be a string`);
  return value;
}

function referenceList(value: unknown, field: string, schema: typeof ProductId): readonly string[] {
  if (!Array.isArray(value)) throw new Error(`stations: ${field} must be a list of strings`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") throw new Error(`stations: ${field} must be a list of strings`);
    if (!schema.safeParse(item).success) throw new Error(`stations: invalid reference in ${field}`);
    out.push(item);
  }
  return out;
}

/**
 * The scheduler's station data from the reference file's JSON.
 * @experimental
 */
export function stationDataOf(doc: unknown): StationData {
  if (!isRecord(doc)) throw new Error("stations: document must be an object");
  const rawStations = doc["stations"];
  if (!Array.isArray(rawStations)) throw new Error("stations: stations must be a list");
  const stations = rawStations.map((entry) => {
    if (!isRecord(entry)) throw new Error("stations: each station must be an object");
    const id = stringField(entry, "id");
    const equipment = referenceList(entry["equipment"], "station equipment", EquipmentTypeId);
    return { id, equipment };
  });
  return {
    stations,
    move: stringField(doc, "move"),
    wash: stringField(doc, "wash"),
    rawProducts: referenceList(doc["raw_products"], "raw_products", ProductId),
    tetheredTechniques: referenceList(doc["tethered_techniques"], "tethered_techniques", TechniqueId),
  };
}

/**
 * The station of the first used slot that has one.
 * @experimental
 */
export function stationOf(slots: readonly (readonly string[])[], data: StationData): string | undefined {
  for (const names of slots) {
    for (const name of names) {
      const station = data.stations.find((s) => s.equipment.includes(name));
      if (station !== undefined) return station.id;
    }
  }
  return undefined;
}

function stationMessages(path: string, place: string) {
  const suffix = ` for place ${place}`;
  return { missing: `${path}: no station assigned${suffix}`, unknown: `${path}: unknown station `, suffix };
}

/** Recognize only the binding warnings stationFor regenerates for this step and place.
 * The previous invalid station name is absent from the saved assignment.
 * @experimental
 */
export function stationBindingIssue(issue: string, x: XNode | undefined): boolean {
  if (x?.node.kind !== "op" || !x.node.place) return false;
  const { missing, unknown, suffix } = stationMessages(x.path, x.node.place);
  return (
    issue === missing ||
    (issue.startsWith(unknown) && issue.endsWith(suffix) && issue.length > unknown.length + suffix.length)
  );
}

/**
 * An explicitly required place must resolve to a station in this Cook's kitchen.
 * Only steps with no place requirement infer a station from equipment.
 * @experimental
 */
export function stationFor(x: XNode, lib: Library, opts: ScheduleOptions, issues: string[]): string | undefined {
  if (x.node.kind !== "op") return undefined;
  const data = opts.stations;
  const place = x.node.place;
  if (place) {
    const station = opts.service?.places?.get(place);
    if (station && data?.stations.some((s) => s.id === station)) return station;
    const { missing, unknown, suffix } = stationMessages(x.path, place);
    issues.push(station ? `${unknown}${station}${suffix}` : missing);
    return undefined;
  }
  if (!data) return undefined;
  const impl = lib.implementations.get(x.impl);
  if (!impl) return undefined;
  const slots = (x.node.uses ?? []).flatMap((slot) => {
    const spec = impl.equipment?.[slot];
    return spec === undefined ? [] : [slotTypes(spec)];
  });
  return stationOf(slots, data);
}

/**
 * Whether an op's direct inputs reach a raw Product leaf through non-op nodes only.
 * @experimental
 */
export function takesRaw(x: XNode, byPath: ReadonlyMap<string, XNode>, lib: Library, stations: StationData): boolean {
  const stack = x.inputs.map((e) => nodeOfRef(e.from));
  const seen = new Set<string>();
  while (stack.length) {
    const path = stack.pop();
    if (path === undefined || seen.has(path)) continue;
    seen.add(path);
    const source = byPath.get(path);
    if (source === undefined || source.node.kind === "op") continue;
    if (source.inputs.length) {
      for (const e of source.inputs) stack.push(nodeOfRef(e.from));
      continue;
    }
    const product = source.product;
    if (product !== undefined && stations.rawProducts.some((raw) => isA(lib, product, raw))) return true;
  }
  return false;
}

/**
 * The time to walk between stations, in seconds; 0 when stations are absent or the move time isn't a time.
 * @experimental
 */
export const moveTime = (stations: StationData | undefined): number =>
  stations === undefined ? 0 : (span(stations.move)?.typ ?? 0);

/**
 * The time to wash hands, in seconds; 0 when stations are absent or the wash time isn't a time.
 * @experimental
 */
export const washTime = (stations: StationData | undefined): number =>
  stations === undefined ? 0 : (span(stations.wash)?.typ ?? 0);
