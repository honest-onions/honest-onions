// Interface diff (domain model › Versioning › Interface diff, #331): can every parent that used `a` use `b`?
import {
  type ChoiceNode,
  type Implementation,
  type Node,
  type StorageEntry,
  compareQuantities,
  measureKey,
  parseQuantity,
} from "@honestonions/recipe-schema";
import { durationSpan } from "./amounts.ts";
import { allergens } from "./allergens.ts";
import { BranchPicks, decisionPaths } from "./choice-branches.ts";
import { type Decision, type Expansion, expand } from "./expand.ts";
import { type Library, conversionsOf, isA, lineage, storageOf, productName } from "./library.ts";
import { imputedStorageMax } from "./storage.ts";
import { compareCodeUnits } from "./order.ts";

/**
 * A recipe as resolved by its Lock: a library built from the Versions the Lock names, and the recipe's id in it.
 * @experimental
 */
export interface Resolved {
  readonly lib: Library;
  readonly id: string;
}

/** @experimental */
export type InterfacePart =
  | "products"
  | "output-state"
  | "scale-param"
  | "state-param"
  | "applies"
  | "choice"
  | "open-input"
  | "storage"
  | "conversions"
  | "allergens"
  | "maturity";

/** @experimental */
export interface InterfaceFinding {
  readonly part: InterfacePart;
  /** The port, param, node path, or Product the finding is about. */
  readonly at: string;
  readonly reason: string;
}

/** @experimental */
export interface InterfaceDiff {
  readonly compatibility: "compatible" | "breaking";
  /** Breaking findings only, by part then `at`: empty exactly when compatible. */
  readonly reasons: readonly InterfaceFinding[];
}

/** Null is omission itself, distinct from any authored option name, including "omit". */
type Option = string | null;

interface Setting {
  readonly options: readonly string[];
  /** Explicit picks when they differ from the options a default or preference can reach. */
  readonly picks?: readonly string[];
  readonly dflt: string;
}

function setting(d: Decision): Setting {
  return { options: d.by === "parent" ? [d.option] : d.options, dflt: d.option };
}

/** Keep the inclusion switch separate from the option names that can be selected once included. */
interface Path {
  readonly path: string;
  /** The branch used to line up descendants across both recipes. */
  readonly dflt: Option;
  readonly inclusion: Setting | undefined;
  readonly choice: Setting | undefined;
  readonly onInclude: string | undefined;
  readonly product: string | undefined;
}

function pathOf(first: Decision, actual: Decision | undefined, node: Node | undefined, dflt: Option): Path {
  const inclusion = node?.optional ? setting(first) : undefined;
  const included = inclusion?.options.includes("include");
  let choice = inclusion ? undefined : setting(first);
  if (included && node?.kind === "choice") {
    const named = actual ? setting(actual) : { options: Object.keys(node.options), dflt: node.default };
    // An explicit "omit" always addresses inclusion. "include" does too unless it names an
    // authored option, which may conflict with a different option fixed by the parent.
    const picks = named.options.filter((name) => name !== "omit");
    if (!Object.hasOwn(node.options, "include")) picks.push("include");
    choice = { ...named, picks };
  }
  // A literal "include" takes precedence over the author's default for an explicit pick.
  const onInclude = included && choice ? (choice.options.includes("include") ? "include" : choice.dflt) : undefined;
  const product =
    node?.kind === "input" || node?.kind === "use"
      ? node.product
      : node?.kind === "choice" && onInclude !== undefined
        ? node.options[onInclude]?.product
        : undefined;
  return { path: first.path, dflt, inclusion, choice, onInclude, product };
}

/** What a recipe's decisions and allergens are across its default expansion and each option chosen. */
interface Choices {
  readonly unresolved: boolean;
  readonly paths: ReadonlyMap<string, Path>;
  readonly defaultNodes: ReadonlyMap<string, string | undefined>;
  readonly defaultAllergens: ReadonlySet<string>;
  readonly allAllergens: ReadonlySet<string>;
}

/** A branch can be reached by several names for an identical pinned use. */
interface Branch {
  readonly name: Option;
  readonly aliases: ReadonlySet<Option>;
  readonly byDefault: boolean;
}

interface Definition {
  readonly path: Path;
  readonly enclosing: ReadonlyMap<string, Branch>;
  readonly node: Pins | undefined;
  readonly options: readonly Option[];
}

type Definitions = Map<string, Definition[]>;

function matches(def: Definition, selected: ReadonlyMap<string, Branch>) {
  for (const [path, branch] of def.enclosing) {
    const pick = selected.get(path);
    if (pick ? !branch.aliases.has(pick.name) : !branch.byDefault) return false;
  }
  return true;
}

type Pins = ReadonlyMap<string, string>;

/** Distinct pin labels can lead to the same implementation body. Compare
 * resolved bodies within one Lock, retaining every use-level override. */
function pins(lib: Library, node: ChoiceNode): Pins {
  const result = new Map<string, string>();
  for (const [name, use] of Object.entries(node.options)) {
    if (!("select" in use) || !("implementation" in use.select)) continue;
    const child = lib.implementations.get(use.select.implementation);
    if (!child) continue;
    const select = { ...use.select, implementation: { ...child, id: undefined } };
    result.set(name, JSON.stringify({ ...use, select }));
  }
  return result;
}

function samePin(variants: ReadonlySet<Pins>, left: Option, right: Option) {
  if (left === null || right === null) return false;
  for (const node of variants) {
    const a = node.get(left);
    if (!a || a !== node.get(right)) return false;
  }
  return true;
}

/** Expands with no options, then with each option of each decision chosen, including decisions that only show under another. */
function explore(
  side: Resolved,
  impl: Implementation,
  definitions: Definitions,
  other?: Definitions,
  original?: ReadonlyMap<string, Path>,
): Choices {
  const signatures = new Map<ChoiceNode, Pins>();
  const paths = new Map<string, Path>();
  const defaultNodes = new Map<string, string | undefined>();
  const defaultAllergens = new Set<string>();
  const allAllergens = new Set<string>();
  let unresolved = false;
  if (impl.maturity === "L0") return { unresolved, paths, defaultNodes, defaultAllergens, allAllergens };
  const queue = [new BranchPicks()];
  for (const [i, branch] of queue.entries()) {
    const exp: Expansion = expand(side.lib, side.id, branch);
    // A failed recipe pin becomes a leaf, so that child's ingredients cannot be compared.
    unresolved ||= exp.nodes.some((node) => node.unresolved);
    const found = allergens(exp, side.lib);
    for (const a of found.keys()) allAllergens.add(a);
    if (i === 0) for (const a of found.keys()) defaultAllergens.add(a);

    // A shared batch replaces its members' paths. Compare the authored decisions after
    // separating the members, since the batch can contain different uses in each branch.
    if (exp.batches.length) {
      let separate = branch;
      for (const batch of exp.batches) separate = separate.pick(batch.path, "separate");
      queue.push(separate);
      continue;
    }

    // Only enclosing picks distinguish branches. Use the original defaults on both sides so
    // changing a default still compares each branch with the same option in the other recipe.
    const picks: [string, Option][] = [];
    const selected = new Map<string, Branch>();
    const absent: string[] = [];
    const unreachable = (path: string) => absent.some((p) => path.startsWith(p + "/"));
    const keyFor = (path: string) => {
      const enclosing = picks.filter(([parent]) => path.startsWith(`${parent}/`));
      return enclosing.length ? JSON.stringify([path, enclosing]) : path;
    };
    for (const { first, selected: actual, node: authored, decision } of decisionPaths(side.lib, exp.decisions)) {
      if (unreachable(first.path)) continue;
      const key = keyFor(first.path);
      const previous = original?.get(key);
      const counterpart = other?.get(first.path)?.find((def) => matches(def, selected));
      // When an optional use becomes a choice (or vice versa), compare what "include" reaches on
      // both sides. The independent passes still explore every named alternative for allergens.
      const gate =
        authored?.optional && (authored.kind !== "choice" || !counterpart?.path.choice)
          ? counterpart?.path.inclusion
          : undefined;
      const sharedOptions: readonly Option[] | undefined = gate?.options ?? counterpart?.options;
      const optional = !gate && authored?.kind === "choice" && authored.optional;
      const { by } = gate ? first : decision;
      const option = optional ? (actual?.option ?? null) : first.option;
      const available: readonly Option[] = optional
        ? [...(first.by === "parent" ? [] : [null]), ...Object.keys(authored.options)]
        : first.options;
      const d = { path: first.path, by, option, options: by === "parent" ? [option] : available };
      if (sharedOptions && !sharedOptions.includes(d.option)) absent.push(d.path);
      let node: Pins | undefined;
      // The inclusion switch is independent of any same-named pin aliases.
      if (!gate && authored?.kind === "choice") {
        node = signatures.get(authored) ?? pins(side.lib, authored);
        signatures.set(authored, node);
      }
      const local = node ? new Set([node]) : undefined;
      const variants = new Set(local);
      if (counterpart?.node) variants.add(counterpart.node);
      const enclosing = new Map([...selected].filter(([parent]) => d.path.startsWith(parent + "/")));
      const aliases = d.options.filter(
        (name) => name === d.option || (d.by !== "parent" && local && samePin(local, name, d.option)),
      );
      const name = gate && d.option === "include" ? (counterpart?.path.onInclude ?? d.option) : d.option;
      selected.set(d.path, { name, aliases: new Set(aliases), byDefault: d.by !== "cook" });
      if (previous ? d.option !== previous.dflt : d.by === "cook") picks.push([d.path, d.option]);
      if (d.by === "cook" || paths.has(key)) continue;
      const path = pathOf(first, actual, authored, d.option);
      paths.set(key, path);
      if (!other) {
        const entries = definitions.get(d.path) ?? [];
        entries.push({ path, enclosing, node, options: d.options });
        definitions.set(d.path, entries);
      }
      if (d.by === "parent") continue;
      // Use paired definitions from the matching enclosing branch. A pin split
      // in a different branch must not multiply the work for this one.
      const seen: Option[] = [];
      const baseline = previous ? previous.dflt : d.option;
      const options = [...d.options].sort((a, b) =>
        a === b ? 0 : a === null ? -1 : b === null ? 1 : compareCodeUnits(a, b),
      );
      for (const option of [baseline, ...options]) {
        if (!d.options.includes(option) || (sharedOptions && !sharedOptions.includes(option))) continue;
        if (seen.some((name) => name === option || (local && samePin(variants, name, option)))) continue;
        seen.push(option);
        if (option !== d.option) queue.push(branch.pick(d.path, option, optional));
      }
    }
    // Keep the Product reached before picking at the node itself, including in non-default branches.
    const remember = (path: string, product: string | undefined) => {
      if (!unreachable(path) && !Object.hasOwn(branch.choose, path)) defaultNodes.set(keyFor(path), product);
    };
    for (const n of exp.nodes) remember(n.path, n.product);
    // A made use expands directly into its child nodes. Its own Product is on the selection.
    for (const s of exp.selections) remember(s.at, s.product);
  }
  return { unresolved, paths, defaultNodes, defaultAllergens, allAllergens };
}

const sameQty = (a: string, b: string): boolean => {
  if (a === b) return true;
  try {
    return compareQuantities(parseQuantity(a), parseQuantity(b)) === 0;
  } catch {
    return false;
  }
};

/** The dimension (or named unit) a quantity is in. */
const dimensionOf = (q: string): string => {
  try {
    const term = parseQuantity(q).terms[0];
    return term ? measureKey(term) : q;
  } catch {
    return q;
  }
};

/** True when `b` is shorter than `a`; an incomparable pair counts as shorter unless equal. */
const shorter = (b: string, a: string): boolean => {
  try {
    const c = compareQuantities(parseQuantity(b), parseQuantity(a));
    return c === undefined ? b !== a : c < 0;
  } catch {
    return b !== a;
  }
};

/** Whether the first storage maximum is shorter, using the scheduler's typical duration for ranges and sums.
 * @experimental
 */
export function shorterStorageMax(b: string, a: string): boolean {
  const before = durationSpan(a);
  const after = durationSpan(b);
  return before && after ? after.typ < before.typ : shorter(b, a);
}

/** True when `b` is larger than `a`; an incomparable pair counts as larger unless equal. */
const larger = (b: string, a: string): boolean => {
  try {
    const c = compareQuantities(parseQuantity(b), parseQuantity(a));
    return c === undefined ? b !== a : c > 0;
  } catch {
    return b !== a;
  }
};

const unitOf = (q: string): string => {
  try {
    return parseQuantity(q).terms[0]?.unit ?? "";
  } catch {
    return q;
  }
};

const stateValues = (lib: Library, of: string | undefined): readonly string[] => {
  const [product, key] = (of ?? "").split(".");
  return (product && key && lib.products.get(product)?.state?.[key]?.values) || [];
};

const asList = (v: string | readonly string[]): readonly string[] => (typeof v === "string" ? [v] : v);

const storageFor = (side: Resolved, impl: Implementation, port: string, product: string): readonly StorageEntry[] =>
  impl.outputs[port]?.storage ?? storageOf(side.lib, product) ?? [];

/** The unordered unit pairs an output's conversion facts cover directly. */
const pairsFor = (side: Resolved, impl: Implementation, port: string, product: string): Set<string> =>
  new Set(
    [...conversionsOf(side.lib, product), ...(impl.outputs[port]?.conversions ?? [])].map((c) =>
      [unitOf(c.qty), unitOf(c.equals)].sort(compareCodeUnits).join(" = "),
    ),
  );

/**
 * Refuse a comparison when any explored choice or optional branch has a recipe pin that cannot expand.
 * @experimental
 */
export function interfaceDiff(a: Resolved, b: Resolved, options: { requireResolved: true }): InterfaceDiff | undefined;
/**
 * Whether every parent that used `a` can use `b` and get what it asked for, comparing the two recipes as their
 * Locks resolve them: `compatible`, or `breaking` with a reason per finding.
 * @experimental
 */
export function interfaceDiff(a: Resolved, b: Resolved): InterfaceDiff;
/**
 * Compare the resolved recipe interfaces, optionally requiring every branch to expand.
 * @experimental
 */
export function interfaceDiff(
  a: Resolved,
  b: Resolved,
  options?: { requireResolved: true },
): InterfaceDiff | undefined {
  const ia = a.lib.implementations.get(a.id);
  const ib = b.lib.implementations.get(b.id);
  if (!ia) throw new Error(`unknown implementation ${a.id}`);
  if (!ib) throw new Error(`unknown implementation ${b.id}`);
  const found: InterfaceFinding[] = [];
  const add = (part: InterfacePart, at: string, reason: string) => found.push({ part, at, reason });

  // Products and ports.
  const portsB = new Map(ib.produces.map((p) => [p.port, p]));
  const portsA = new Map(ia.produces.map((p) => [p.port, p]));
  const served = new Set(ia.produces.flatMap((p) => lineage(a.lib, p.product)));
  for (const pa of ia.produces) {
    const pb = portsB.get(pa.port);
    if (!pb) add("products", pa.port, `port ${pa.port} was removed or renamed`);
    else if (!isA(b.lib, pb.product, pa.product))
      add(
        "products",
        pa.port,
        `port ${pa.port} now makes ${productName(b.lib, pb.product)}, which is not a kind of ${productName(a.lib, pa.product)}`,
      );
  }
  for (const pb of ib.produces)
    if (!portsA.has(pb.port) && served.has(pb.product))
      add(
        "products",
        pb.port,
        `new port ${pb.port} makes ${productName(b.lib, pb.product)}, which another port already makes`,
      );

  // Per port: states, batch size, storage, conversions.
  for (const pa of ia.produces) {
    const pb = portsB.get(pa.port);
    if (!pb) continue;
    for (const [key, values] of Object.entries(pa.state ?? {})) {
      const now = pb.state?.[key];
      const missing = asList(values).filter((v) => !(now === undefined ? [] : asList(now)).includes(v));
      if (missing.length)
        add("output-state", `${pa.port}.${key}`, `state ${key} of ${pa.port} lost ${missing.join(", ")}`);
    }
    if (JSON.stringify(pa.qty) !== JSON.stringify(pb.qty))
      add(
        "scale-param",
        pa.port,
        `the batch size of ${pa.port} changed from ${pa.qty ?? "none"} to ${pb.qty ?? "none"}`,
      );
    const entriesB = storageFor(b, ib, pa.port, pb.product);
    for (const ea of storageFor(a, ia, pa.port, pa.product)) {
      const at = `${pa.port}/${ea.condition ?? "as made"}`;
      const eb = entriesB.find((e) => e.condition === ea.condition);
      if (!eb) add("storage", at, `storage ${ea.condition ?? "as made"} of ${pa.port} was removed`);
      else {
        const max = eb.max ?? imputedStorageMax(eb.condition);
        if (ea.max === undefined ? eb.max !== undefined : shorterStorageMax(max, ea.max)) {
          const limit = eb.max ?? `${max} (imputed)`;
          add("storage", at, `storage ${ea.condition ?? "as made"} of ${pa.port} now lasts only ${limit}`);
        }
      }
    }
    const pairsB = pairsFor(b, ib, pa.port, pb.product);
    for (const pair of pairsFor(a, ia, pa.port, pa.product))
      if (!pairsB.has(pair)) add("conversions", `${pa.port}/${pair}`, `${pa.port} no longer converts ${pair}`);
  }

  // Params.
  for (const [name, pa] of Object.entries(ia.params)) {
    const pb = ib.params[name];
    if (pa.kind === "state") {
      if (pb?.kind !== "state") {
        add("state-param", name, `state param ${name} was removed or renamed`);
        continue;
      }
      if (pa.default !== pb.default)
        add("state-param", name, `default of ${name} changed from ${pa.default} to ${pb.default}`);
      const now = stateValues(b.lib, pb.of);
      const lost = stateValues(a.lib, pa.of).filter((v) => !now.includes(v));
      if (lost.length) add("state-param", name, `${name} no longer accepts ${lost.join(", ")}`);
      continue;
    }
    if (!pb || pb.kind === "state") {
      add("scale-param", name, `scale param ${name} was removed or renamed`);
      continue;
    }
    if (dimensionOf(pa.default) !== dimensionOf(pb.default))
      add("scale-param", name, `unit of ${name} changed from ${pa.default} to ${pb.default}`);
    else if (!sameQty(pa.default, pb.default))
      add("scale-param", name, `default batch size of ${name} changed from ${pa.default} to ${pb.default}`);
    if (pa.measures !== pb.measures) add("scale-param", name, `what ${name} measures changed`);
    if (pa.step !== pb.step && !(pa.step !== undefined && pb.step !== undefined && sameQty(pa.step, pb.step)))
      add("scale-param", name, `step of ${name} changed from ${pa.step ?? "none"} to ${pb.step ?? "none"}`);
  }

  // applies.
  for (const [name, rb] of Object.entries(ib.applies ?? {})) {
    const ra = ia.applies?.[name];
    if (!ra) {
      add("applies", name, `${name} is now limited to a range`);
      continue;
    }
    if (rb.min !== undefined && (ra.min === undefined || larger(rb.min, ra.min)))
      add("applies", name, `minimum of ${name} rose to ${rb.min}`);
    if (rb.max !== undefined && (ra.max === undefined || shorter(rb.max, ra.max)))
      add("applies", name, `maximum of ${name} fell to ${rb.max}`);
  }

  // Choices and optional nodes, allergens.
  const defsA: Definitions = new Map();
  const defsB: Definitions = new Map();
  const allA = explore(a, ia, defsA);
  const allB = explore(b, ib, defsB);
  const ca = explore(a, ia, defsA, defsB);
  const cb = explore(b, ib, defsB, defsA, ca.paths);
  if (options?.requireResolved && [allA, allB, ca, cb].some((side) => side.unresolved)) return undefined;
  for (const [key, pa] of ca.paths) {
    const path = pa.path;
    const pb = cb.paths.get(key);
    if (!pb) {
      add("choice", path, `${path} is no longer a choice or optional`);
      continue;
    }
    const checkPick = (pick: string, after: Setting) => {
      if (!(after.picks ?? after.options).includes(pick))
        add("choice", path, `${path} no longer accepts ${pick} as an explicit pick`);
    };
    const compare = (before: Setting, after: Setting) => {
      const lost = before.options.filter((o) => !after.options.includes(o));
      if (lost.length) add("choice", path, `${path} no longer offers ${lost.join(", ")}`);
      for (const pick of before.picks ?? before.options) if (!lost.includes(pick)) checkPick(pick, after);
      if (before.dflt !== after.dflt)
        add("choice", path, `default of ${path} changed from ${before.dflt} to ${after.dflt}`);
    };
    if (pa.inclusion && pb.inclusion) compare(pa.inclusion, pb.inclusion);
    else if (pa.inclusion) add("choice", path, `${path} is no longer optional`);
    else if (pb.inclusion?.dflt === "omit") add("choice", path, `${path} was always there and is now optional`);

    // An authored parent can only fix a descendant through a use at the head of the path
    // (buildLibrary). The same path can still be reachable by a Cook through a choice.
    if (!path.includes("/") && pa.inclusion && !pa.choice && pb.inclusion && pb.choice) {
      const child = [...ca.paths.values()].find((entry) => entry.path.startsWith(path + "/"));
      if (child) add("choice", child.path, `a parent can no longer fix ${child.path} through the ${path} choice`);
    }

    if (pa.choice && pb.choice) {
      compare(pa.choice, pb.choice);
      if (
        pa.choice.dflt === pb.choice.dflt &&
        pa.onInclude !== undefined &&
        pb.onInclude !== undefined &&
        pa.onInclude !== pb.onInclude
      )
        add("choice", path, `include at ${path} changed from ${pa.onInclude} to ${pb.onInclude}`);
    } else if (pa.choice && pb.inclusion?.options.includes("include")) {
      add("choice", path, `${path} no longer offers ${pa.choice.options.join(", ")}`);
    } else if (pb.choice && pa.inclusion?.options.includes("include")) {
      // An old inclusion pick must also pass the new option decision, even if the fixed Product is unchanged.
      if (pb.inclusion) checkPick("include", pb.choice);
      if (pa.product !== pb.product) add("choice", path, `${path} now has another default when included`);
    }
  }
  for (const [key, { path }] of cb.paths) {
    if (ca.paths.has(key) || !ca.defaultNodes.has(key)) continue;
    if (!cb.defaultNodes.has(key) || cb.defaultNodes.get(key) !== ca.defaultNodes.get(key))
      add("choice", path, `${path} was always there and is now optional or a choice with another default`);
  }
  for (const al of [...allB.allAllergens]) {
    if (allA.allAllergens.has(al) && (allA.defaultAllergens.has(al) || !allB.defaultAllergens.has(al))) continue;
    add(
      "allergens",
      al,
      allB.defaultAllergens.has(al) ? `${al} is now in the default resolution` : `${al} is now in an option`,
    );
  }

  // Open inputs.
  const opens = (impl: Implementation) =>
    new Map(impl.nodes.flatMap((n) => (n.kind === "input" && n.open ? [[n.id, n] as const] : [])));
  const openB = opens(ib);
  const openA = opens(ia);
  for (const [id, na] of openA) {
    const nb = openB.get(id);
    if (!nb) add("open-input", id, `open input ${id} was removed or renamed`);
    else if (!isA(b.lib, na.product, nb.product))
      add(
        "open-input",
        id,
        `open input ${id} now takes ${productName(b.lib, nb.product)} instead of ${productName(a.lib, na.product)}`,
      );
  }
  for (const [id, nb] of openB)
    if (!openA.has(id) && !nb.optional) add("open-input", id, `new open input ${id} is required`);

  // Maturity.
  if (ia.maturity !== "L0" && ib.maturity === "L0")
    add("maturity", b.id, `${b.id} dropped to L0, which can't be expanded`);

  found.sort(
    (x, y) => compareCodeUnits(x.part, y.part) || compareCodeUnits(x.at, y.at) || compareCodeUnits(x.reason, y.reason),
  );
  return { compatibility: found.length ? "breaking" : "compatible", reasons: found };
}
