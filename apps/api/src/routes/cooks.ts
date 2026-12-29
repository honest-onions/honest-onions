// The cook routes: starting a Cook of a recipe's current Version at chosen params and choices for a serve-by
// time, reading it back with `schedule()`'s timeline, and recording what happened as events. Every read and
// write runs inside `withNamespace`, so a household sees only its own cooks.
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { schema, withNamespace } from "@honestonions/db";
import {
  type Expansion,
  type Library,
  type XNode,
  equipmentLabel,
  expand,
  nodeOfRef,
  productName,
} from "@honestonions/engines/core";
import {
  displayDraw,
  displayEdgeAmount,
  displaySourceEquivalent,
  endpointWarnings,
  fillText,
  isWholeDraw,
  stepText,
} from "@honestonions/engines/render";
import { type Progress, type Timeline, replan, schedule, setting } from "@honestonions/engines/schedule";
import {
  EquipmentItem,
  EquipmentSnapshot,
  EquipmentTypeId,
  type Implementation,
  Ref,
  Version,
  displayQuantity,
  isCanonicalQuantity,
  parseQuantity,
} from "@honestonions/recipe-schema";
import { and, eq, gte, lt } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AppEnv } from "../context.ts";
import { loadKitchenProfile, withinKitchenLimit } from "../kitchen.ts";
import { getRef, getVersion } from "../objects.ts";
import { problem, problemResponses, toValidationErrors } from "../problems.ts";
import { type LoadedRecipe, loadRecipe } from "../recipes.ts";
import { householdOf, invalidField, jsonOf } from "../request.ts";
import { paramFits, unusableRecipeIssues } from "./library.ts";
import { registry, kitchen as templateKitchen, lexicon, stations, labels } from "../references.ts";

export const CookModeSchema = z
  .enum(["jit", "relaxed"])
  .openapi("CookMode", { description: "How a Cook works back from its serve-by time." });

export const CookEventTypeSchema = z
  .enum(["step-start", "step-done", "timer-start", "timer-stop", "note", "deviation"])
  .openapi("CookEventType", { description: "What a cook recorded." });

// Stateful lanes include the one-based item number in kitchens that own several of a type.
const equipmentResource = z
  .string()
  .refine((resource) => EquipmentTypeId.safeParse(resource.replace(/ [1-9][0-9]*$/u, "")).success);

export const CookTaskSchema = z
  .object({
    node: z.string().openapi({ description: "The expanded node path." }),
    start: z.number().int().openapi({ description: "Seconds relative to serving; before it is negative." }),
    end: z.number().int(),
    load: z.number().openapi({ description: "Share of the cook's attention, 0–100." }),
    resources: z
      .array(z.union([z.literal("cook"), equipmentResource]))
      .openapi({ description: "`cook`, and each equipment type the task uses." }),
    range: z.object({ min: z.number().int(), max: z.number().int().optional() }),
    settings: z.record(equipmentResource, z.string()).optional(),
    inferred: z
      .literal(true)
      .optional()
      .openapi({ description: "A preheat, temperature change, cleaning, move, or hand-wash the scheduler added." }),
    defaulted: z.literal(true).optional().openapi({
      description: "The step says nothing about time, and its attention is the Technique's default from the lexicon.",
    }),
    imputedKeep: z.number().int().optional(),
    stored: z.string().optional().openapi({
      description: "The listed storage condition the output waits in, when it waits longer than it keeps as made.",
    }),
    polls: z.array(z.number().int()).optional().openapi({
      description: "When the cook checks an intermittent step, in seconds relative to serving, ascending.",
    }),
    additions: z
      .array(z.object({ from: z.string(), at: z.number().int(), cost: z.number().int() }))
      .optional()
      .openapi({
        description:
          "When food is added while the step runs: from which node, when (seconds relative to serving), and the cook's seconds.",
      }),
  })
  .openapi("CookTask", { description: "One step of a Cook, when it starts and ends, and what it occupies." });

/** `schedule()`'s timeline as stored at creation: its mode, tasks, goals, and every issue the cook should know. */
export const CookTimelineSchema = z
  .object({
    mode: CookModeSchema,
    tasks: z.array(CookTaskSchema),
    goals: z.object({ F: z.number(), S: z.number().int(), O: z.number().int() }),
    issues: z.array(z.string()),
    lexicon: z
      .string()
      .optional()
      .openapi({ description: "The content id of the Technique lexicon the schedule took its defaults from." }),
    stations: z.literal(true).optional().openapi({ description: "Present when the schedule used the station data." }),
  })
  .openapi("CookTimeline", { description: "A Cook's timeline: its tasks in time order, its goals, and its issues." });

export const CookStepIngredientSchema = z
  .object({
    name: z.string(),
    amount: z.string().nullable().openapi({ description: "As the cook reads it, or null when the recipe gives none." }),
  })
  .openapi("CookStepIngredient", { description: "What a step takes from the pantry, and how much." });

export const CookStepAdditionSchema = z
  .object({
    from: z.string().openapi({ description: "The source node, as the task's additions name it." }),
    name: z.string(),
    amount: z.string().nullable().openapi({ description: "As the cook reads it, or null when the recipe gives none." }),
  })
  .openapi("CookStepAddition", { description: "What is added to a step while it runs, and how much." });

export const CookStepSchema = z
  .object({
    node: z.string().openapi({ description: "The expanded node path, as the timeline names it." }),
    text: z.string().openapi({ description: "What the cook reads for this step." }),
    ingredients: z.array(CookStepIngredientSchema),
    recipe: z.string().nullable().openapi({ description: "The sub-recipe the step belongs to, if any." }),
    additions: z
      .array(CookStepAdditionSchema)
      .optional()
      .openapi({ description: "What is added while the step runs; absent when nothing is." }),
    warnings: z
      .array(z.string())
      .optional()
      .openapi({ description: "What goes wrong short of or past the step's endpoint; absent when nothing is said." }),
  })
  .openapi("CookStep", { description: "One step of a Cook, as the cook reads it." });

export const CookEventSchema = z
  .object({
    id: z.string(),
    type: CookEventTypeSchema,
    node: z.string().nullable().openapi({ description: "The task, or an L0 recipe's op, the event names." }),
    text: z.string().nullable(),
    at: z.string().openapi({ description: "When it happened, as an ISO date-time." }),
  })
  .openapi("CookEvent", { description: "One thing that happened during a Cook." });

export const CookSchema = z
  .object({
    id: z.string(),
    ref: z.string(),
    version: z.string().openapi({ description: "The Version the Cook started from, whatever its ref names now." }),
    title: z.string().openapi({ description: "The stored Version's name, or its id without one." }),
    params: z.record(z.string(), z.string()),
    choose: z.record(z.string(), z.string()),
    serveBy: z.string().openapi({ description: "When the cook serves, as an ISO date-time." }),
    mode: CookModeSchema,
    kitchen: z.string(),
    timeline: CookTimelineSchema,
    steps: z.array(CookStepSchema).openapi({ description: "One per timeline task, in the timeline's order." }),
    events: z.array(CookEventSchema).openapi({ description: "In time order." }),
    now: z.string().openapi({ description: "The server's time when it answered, as an ISO date-time." }),
  })
  .openapi("Cook", { description: "One Cook: the recipe, its deadline, its timeline, and what happened." });

export const CookMoveSchema = z
  .object({
    node: z.string(),
    start: z.number().int(),
    end: z.number().int(),
    wasStart: z.number().int(),
    wasEnd: z.number().int(),
  })
  .openapi("CookMove", { description: "A step whose times the replan moved, and where it was." });

export const CookReplanSchema = z
  .object({
    serveBy: z
      .string()
      .openapi({ description: "The new serve-by time: the stored one plus how much later the last task ends." }),
    tasks: z.array(CookTaskSchema).openapi({ description: "The timeline replanned from what has happened." }),
    moved: z
      .array(CookMoveSchema)
      .openapi({ description: "The steps whose start or end differs from the stored timeline." }),
    issues: z.array(z.string()).openapi({ description: "The hard constraints the new times break." }),
  })
  .openapi("CookReplan", { description: "A Cook's timeline re-placed from what has happened, and what moved." });

export const CreatedCookSchema = z
  .object({ id: z.string() })
  .openapi("CreatedCook", { description: "A started Cook's id." });

export const CreatedCookEventSchema = z
  .object({
    id: z.string(),
    at: z.string().openapi({ description: "When the event was stored, as an ISO date-time." }),
  })
  .openapi("CreatedCookEvent", { description: "A recorded event's id and stored time." });

// PostgreSQL timestamps have no year zero.
const ServingInstant = z.iso.datetime().refine((value) => !value.startsWith("0000-"));

export const NewCookSchema = z
  .object({
    // The ref rule comes from the schema, so an invalid name is refused with a pointer to `/body/ref`.
    ref: Ref.shape.name,
    serveBy: ServingInstant.openapi({ description: "When the cook serves, as an ISO date-time." }),
    params: z
      .record(z.string(), z.string())
      .optional()
      .openapi({ description: "A root param's value as canonical text." }),
    choose: z
      .record(z.string(), z.string())
      .optional()
      .openapi({ description: "The cook's pick among a choice's options, by path." }),
    mode: CookModeSchema.optional(),
  })
  .openapi("NewCook", {
    description: "A Cook to start: which recipe, for when, and at what params, choices, and mode.",
  });

export const NewCookEventSchema = z
  .object({
    type: CookEventTypeSchema,
    node: z.string().optional().openapi({ description: "The task, or an L0 recipe's op, the event names." }),
    text: z.string().optional().openapi({ description: "A note's or a deviation's words." }),
    at: z.iso.datetime().optional().openapi({ description: "When it happened; now when absent." }),
  })
  .openapi("NewCookEvent", { description: "A Cook event to record." });

const IdParams = z.object({ id: z.string() });

const ReplanQuery = z.object({
  at: z.iso
    .datetime()
    .optional()
    .openapi({ description: "When to replan from, as an ISO date-time; now when absent." }),
});

/** A half-open interval of UTC instants, calculated from local calendar dates. */
export const AgendaQuery = z
  .object({
    from: ServingInstant,
    until: ServingInstant,
  })
  .refine(({ from, until }) => Date.parse(from) < Date.parse(until), {
    path: ["until"],
    message: "The end must be after the start.",
  });

export const AgendaCookSchema = z
  .object({
    id: CookSchema.shape.id,
    ref: CookSchema.shape.ref,
    version: CookSchema.shape.version,
    title: CookSchema.shape.title,
    params: CookSchema.shape.params,
    choose: CookSchema.shape.choose,
    serveBy: CookSchema.shape.serveBy,
    amounts: z.record(z.string(), z.string()),
  })
  .openapi("AgendaCook", {
    description: "A scheduled Cook with its original Version and selections.",
  });

export const AgendaSchema = z.object({ cooks: z.array(AgendaCookSchema) }).openapi("Agenda");

export const listCooks = createRoute({
  method: "get",
  path: "/api/v1/cooks",
  operationId: "listCooks",
  tags: ["cooks"],
  summary: "Household meal agenda",
  description: "Cooks serving at or after from and strictly before until, ordered by serve time and id.",
  request: { query: AgendaQuery },
  responses: {
    200: {
      description: "The household's scheduled Cooks.",
      content: { "application/json": { schema: AgendaSchema } },
    },
    ...problemResponses,
  },
});

/** Keep exact stored params alongside their kitchen display amounts. */
function agendaAmounts(params: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(params).map(([name, value]) => {
      return [name, isCanonicalQuantity(value) ? displayQuantity(parseQuantity(value)) : value];
    }),
  );
}

export const createCook = createRoute({
  method: "post",
  path: "/api/v1/cooks",
  operationId: "createCook",
  tags: ["cooks"],
  summary: "Start a Cook",
  description: "Starts cooking a recipe's current Version at the given params and choices, for a serve-by time.",
  request: { body: { required: true, content: { "application/json": { schema: NewCookSchema } } } },
  responses: {
    201: { description: "The started Cook.", content: { "application/json": { schema: CreatedCookSchema } } },
    ...problemResponses,
  },
});

export const getCook = createRoute({
  method: "get",
  path: "/api/v1/cooks/{id}",
  operationId: "getCook",
  tags: ["cooks"],
  summary: "One Cook",
  description: "A Cook's recipe, its deadline, its timeline as computed at creation, and the events recorded since.",
  request: { params: IdParams },
  responses: {
    200: { description: "The Cook.", content: { "application/json": { schema: CookSchema } } },
    ...problemResponses,
  },
});

const ServeTime = z.strictObject({
  expected: NewCookSchema.shape.serveBy,
  serveBy: NewCookSchema.shape.serveBy,
});

const rescheduleCook = createRoute({
  method: "put",
  path: "/api/v1/cooks/{id}/serve-time",
  operationId: "rescheduleCook",
  tags: ["cooks"],
  summary: "Move an unstarted meal to another serving time",
  description:
    "Keeps the saved Version, selections and relative timeline. Returns 409 if the serving time changed or the Cook has any recorded events.",
  request: {
    params: IdParams,
    body: { required: true, content: { "application/json": { schema: ServeTime } } },
  },
  responses: { 204: { description: "Serving time saved." }, ...problemResponses },
});

export const replanCook = createRoute({
  method: "get",
  path: "/api/v1/cooks/{id}/replan",
  operationId: "replanCook",
  tags: ["cooks"],
  summary: "Replan a Cook",
  description:
    "Re-places a Cook's stored timeline from what has happened by `at`, and says what moved and the new serve time.",
  request: { params: IdParams, query: ReplanQuery },
  responses: {
    200: { description: "The replanned timeline.", content: { "application/json": { schema: CookReplanSchema } } },
    ...problemResponses,
  },
});

export const addCookEvent = createRoute({
  method: "post",
  path: "/api/v1/cooks/{id}/events",
  operationId: "addCookEvent",
  tags: ["cooks"],
  summary: "Record a Cook event",
  description: "Records a step starting or finishing, a timer, a note, or a deviation, at a time or now.",
  request: {
    params: IdParams,
    body: { required: true, content: { "application/json": { schema: NewCookEventSchema } } },
  },
  responses: {
    201: { description: "The recorded event.", content: { "application/json": { schema: CreatedCookEventSchema } } },
    ...problemResponses,
  },
});

/** The event types that name the step or timer they are about. */
const ON_A_NODE: ReadonlySet<string> = new Set(["step-start", "step-done", "timer-start", "timer-stop"]);

/** The event types that are words rather than a step or a timer. */
const WITH_TEXT: ReadonlySet<string> = new Set(["note", "deviation"]);

/** The node ids an event may name: each timeline task's, and an L0 recipe's ops, whose steps have no tasks. */
function eventNodes(timeline: z.infer<typeof CookTimelineSchema>, impl: Implementation | undefined): Set<string> {
  const nodes = new Set(timeline.tasks.map((task) => task.node));
  if (impl?.maturity === "L0") for (const node of impl.nodes) if (node.kind === "op") nodes.add(node.id);
  return nodes;
}

/** What an inferred task the scheduler added says: a preheat's equipment type and state, a cleaning, a move, or a hand-wash. */
function inferredStep(task: z.infer<typeof CookTaskSchema>): z.infer<typeof CookStepSchema> {
  const resource = task.node.replace(/^(preheat|clean|move|wash)@/, "").replace(/#\d+$/, "");
  const name = equipmentLabel(resource, labels);
  if (task.node.startsWith("clean@"))
    return { node: task.node, text: `Clean the ${name.replace(/-/g, " ")}.`, ingredients: [], recipe: null };
  if (task.node.startsWith("move@"))
    return { node: task.node, text: `Go to the ${name.replace(/-/g, " ")}.`, ingredients: [], recipe: null };
  if (task.node.startsWith("wash@"))
    return {
      node: task.node,
      text: `Wash your hands at the ${name.replace(/-/g, " ")}.`,
      ingredients: [],
      recipe: null,
    };
  const settings = task.settings ?? {};
  const state = settings[resource] ?? Object.values(settings)[0];
  const to = state === undefined ? "" : ` to ${setting(state)}`;
  return { node: task.node, text: `Set the ${name.replace(/-/g, " ")}${to}.`, ingredients: [], recipe: null };
}

/** What the cook fetches for a step: an input or choice node, or a use pinned to a purchase; never another op's output. */
function isFetched(src: XNode): boolean {
  if (src.node.kind === "input") return src.boundFrom === undefined;
  if (src.node.kind === "choice") return true;
  return src.node.kind === "use" && src.bought === true;
}

/** Pantry ingredients in edge order, listing each component when a step takes a whole blend. */
function stepIngredients(n: XNode, exp: Expansion, lib: Library): z.infer<typeof CookStepIngredientSchema>[] {
  const out: z.infer<typeof CookStepIngredientSchema>[] = [];
  for (const edge of n.inputs) {
    const src = exp.nodes.find((x) => x.path === edge.from);
    if (src === undefined || !isFetched(src)) continue;
    if (src.blend && isWholeDraw(src, edge.qty)) {
      for (const input of src.blend)
        out.push({ name: productName(lib, input.product), amount: displayDraw(lib, input, input.qty, edge.asNeeded) });
      continue;
    }
    const product = src.product ?? (src.node.kind === "input" ? src.node.product : undefined);
    if (product === undefined) continue;
    out.push({ name: productName(lib, product), amount: displayEdgeAmount(lib, edge, src) });
  }
  return out;
}

/** What is added to a step while it runs: one entry per source its interjecting edges draw from, in their order. */
function stepAdditions(n: XNode, exp: Expansion, lib: Library): z.infer<typeof CookStepAdditionSchema>[] {
  const impl = lib.implementations.get(n.impl);
  if (impl === undefined) return [];
  const prefix = n.path.slice(0, n.path.lastIndexOf("/") + 1);
  const optionOf = (id: string) => exp.decisions.find((d) => d.path === prefix + id)?.option;
  const interjecting = n.inputs.filter((edge) => edge.interject !== undefined);
  const sources = new Set(interjecting.map((edge) => nodeOfRef(edge.from)));
  return [...sources].map((from) => {
    const [edge, ...more] = interjecting.filter((e) => nodeOfRef(e.from) === from);
    const src = exp.nodes.find((x) => x.path === from);
    const id = from.slice(prefix.length).split("/")[0] ?? from;
    return {
      from,
      name: fillText(`{${id}}`, impl, lib, {}, undefined, optionOf, () => src?.product),
      amount: edge === undefined || more.length > 0 ? null : displayEdgeAmount(lib, edge, src),
    };
  });
}

/** A step's `warnings` field, absent when its endpoint says neither. */
function warningsOf(node: XNode["node"]): { warnings?: string[] } {
  const warnings = endpointWarnings(node);
  return warnings.length === 0 ? {} : { warnings };
}

/**
 * What the cook reads for each timeline task, and an L0 recipe's ops in the order written when it has none.
 * The stored timeline is not recomputed; the words come from expanding the stored Version as it was stored.
 */
export function cookSteps(
  loaded: LoadedRecipe | undefined,
  timeline: z.infer<typeof CookTimelineSchema>,
  params: Record<string, string>,
  choose: Record<string, string>,
): z.infer<typeof CookStepSchema>[] {
  if (loaded === undefined) return [];
  const impl = loaded.version.implementation;
  if (impl.maturity === "L0")
    return impl.nodes
      .filter((node) => node.kind === "op")
      .map((node) => ({
        node: node.id,
        text: fillText(node.text, impl, loaded.library),
        ingredients: [],
        recipe: null,
        ...warningsOf(node),
      }));
  const expansion = expand(loaded.library, loaded.root, { params, choose });
  const at = new Map(expansion.nodes.map((node) => [node.path, node]));
  const visitedSources = new Set<string>();
  return timeline.tasks.map((task): z.infer<typeof CookStepSchema> => {
    if (task.inferred) return inferredStep(task);
    const node = at.get(task.node);
    if (node === undefined) return { node: task.node, text: "", ingredients: [], recipe: null };
    const recipe = node.path.includes("/") ? (loaded.library.implementations.get(node.impl)?.name ?? node.impl) : null;
    const additions = stepAdditions(node, expansion, loaded.library);
    const warnings = warningsOf(node.node);
    // Show shared totals and whole bound inputs once, outside the step's draw amounts.
    let text = stepText(node, expansion, loaded.library);
    for (const edge of node.inputs) {
      let src = at.get(nodeOfRef(edge.from));
      // Parent-fed inputs aren't fetched separately. Keep the child's own measure
      // visible when the instruction has no placeholder for it.
      let wholeDraw = src !== undefined && isWholeDraw(src, edge.qty);
      let shared = false;
      let showBinding =
        src?.boundFrom !== undefined && !(node.node.kind === "op" && node.node.text.includes(`{${src.node.id}}`));
      while (src && !visitedSources.has(src.path)) {
        visitedSources.add(src.path);
        shared ||= src.sharedPool === true;
        if (shared || (showBinding && wholeDraw)) {
          const total = displaySourceEquivalent(loaded.library, src);
          if (total) text += ` (${total}${shared && !src.sharedPool ? " total across steps" : ""})`;
        }
        // Each parent-fed open input has one binding edge, resolved by expansion.
        const binding = src.boundFrom === undefined ? undefined : src.inputs[0];
        if (!binding) break;
        src = at.get(nodeOfRef(binding.from));
        // A whole binding can still feed several partial draws inside the child.
        const wholeInput = src !== undefined && isWholeDraw(src, binding.qty);
        wholeDraw &&= wholeInput;
        // Sharing a partial allocation doesn't make its parent's entire stock shared.
        shared &&= wholeInput;
        showBinding = true;
      }
    }
    return {
      node: task.node,
      text,
      ingredients: stepIngredients(node, expansion, loaded.library),
      recipe,
      ...(additions.length === 0 ? {} : { additions }),
      ...warnings,
    };
  });
}

/** A stored timeline as the engines read it: a task's `range.max` and other optional fields are absent, not undefined. */
// Every stored Cook uses both resources. Keep the public response contract unchanged.
const StoredTimeline = CookTimelineSchema.required({ lexicon: true, stations: true });
// Only replay reads the private snapshot. Cooks created before snapshots use the original template.
const ReplanTimeline = StoredTimeline.extend({
  appendedStorage: z.literal(true).optional(),
  equipment: EquipmentSnapshot.pick({ id: true, name: true })
    .extend({
      items: z.array(EquipmentItem.required({ count: true, holds: true, unattended: true, attributes: true })),
      issues: z.array(z.string()),
    })
    .refine(withinKitchenLimit)
    .optional(),
});

function timelineOf(stored: z.infer<typeof ReplanTimeline>): Timeline {
  return {
    mode: stored.mode,
    ...(stored.appendedStorage ? { appendedStorage: true } : {}),
    goals: stored.goals,
    issues: stored.issues,
    tasks: stored.tasks.map((task) => ({
      node: task.node,
      start: task.start,
      end: task.end,
      load: task.load,
      resources: task.resources,
      range: task.range.max === undefined ? { min: task.range.min } : { min: task.range.min, max: task.range.max },
      ...(task.settings === undefined ? {} : { settings: task.settings }),
      ...(task.inferred === undefined ? {} : { inferred: task.inferred }),
      ...(task.defaulted === undefined ? {} : { defaulted: task.defaulted }),
      ...(task.imputedKeep === undefined ? {} : { imputedKeep: task.imputedKeep }),
      ...(task.stored === undefined ? {} : { stored: task.stored }),
      ...(task.polls === undefined ? {} : { polls: task.polls }),
      ...(task.additions === undefined ? {} : { additions: task.additions }),
    })),
    lexicon: stored.lexicon,
  };
}

/**
 * A task runs from its first step or timer start until its first `step-done`. If no start occurred by
 * then, use its planned length. Ignore events after the cutoff or outside the stored timeline.
 */
function progressOf(
  timeline: Timeline,
  serveBy: Date,
  at: Date,
  events: readonly { type: string; node: string | null; at: Date }[],
): Progress {
  const planned = new Map(timeline.tasks.map((task) => [task.node, task]));
  const secondsFrom = (when: Date) => Math.round((when.getTime() - serveBy.getTime()) / 1000);
  const starts = new Map<string, Date>();
  const ends = new Map<string, Date>();
  const earliest = (seen: Map<string, Date>, node: string, when: Date) => {
    const first = seen.get(node);
    if (first === undefined || when < first) seen.set(node, when);
  };
  for (const event of events) {
    // Compare instants before rounding. A late event can share a timeline second with the cutoff or completion.
    if (event.at > at) continue;
    const node = event.node;
    if (node === null || !planned.has(node)) continue;
    if (event.type === "step-start" || event.type === "timer-start") earliest(starts, node, event.at);
    if (event.type === "step-done") earliest(ends, node, event.at);
  }
  const done: { node: string; start: number; end: number }[] = [];
  const running: { node: string; start: number }[] = [];
  for (const task of timeline.tasks) {
    const startedAt = starts.get(task.node);
    const doneAt = ends.get(task.node);
    if (doneAt !== undefined) {
      const end = secondsFrom(doneAt);
      const start =
        startedAt !== undefined && startedAt <= doneAt ? secondsFrom(startedAt) : end - (task.end - task.start);
      done.push({ node: task.node, start, end });
    } else if (startedAt !== undefined) {
      running.push({ node: task.node, start: secondsFrom(startedAt) });
    }
  }
  return { now: secondsFrom(at), done, running };
}

/** Register the cooks routes. */
export function registerCooks(app: OpenAPIHono<AppEnv>, db: NodePgDatabase): void {
  app.openAPIRegistry.registerPath(listCooks);
  app.openAPIRegistry.registerPath(createCook);
  app.openAPIRegistry.registerPath(getCook);
  app.openAPIRegistry.registerPath(replanCook);
  app.openAPIRegistry.registerPath(rescheduleCook);
  app.openAPIRegistry.registerPath(addCookEvent);

  app.post("/api/v1/cooks", async (c) => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;

    const json = await jsonOf(c);
    if (json instanceof Response) return json;
    const { body } = json;
    const parsed = NewCookSchema.safeParse(body);
    if (!parsed.success) return problem(c, "validation-failed", { errors: toValidationErrors("json", parsed.error) });

    const params = parsed.data.params ?? {};
    const choose = parsed.data.choose ?? {};
    const mode = parsed.data.mode ?? "jit";
    const ref = await getRef(db, householdId, parsed.data.ref);
    if (ref === undefined) return problem(c, "not-found");
    const loaded = await loadRecipe(db, householdId, ref.target);
    if (loaded === undefined) return problem(c, "not-found");
    if (unusableRecipeIssues(loaded).length > 0) return invalidField(c, "ref");

    const impl = loaded.version.implementation;
    for (const [name, value] of Object.entries(params))
      if (!paramFits(impl, name, value)) return invalidField(c, "params");

    const expansion = expand(loaded.library, loaded.root, { params, choose });
    const kitchen = (await loadKitchenProfile(db, householdId))?.kitchen ?? templateKitchen;
    const timeline = schedule(expansion, loaded.library, { mode, equipment: { kitchen, registry }, lexicon, stations });
    const stored = {
      equipment: kitchen,
      mode: timeline.mode,
      ...(timeline.appendedStorage ? { appendedStorage: true } : {}),
      tasks: timeline.tasks,
      goals: timeline.goals,
      issues: [...loaded.issues, ...expansion.issues, ...kitchen.issues, ...timeline.issues],
      lexicon: lexicon.contentId,
      stations: true,
    };

    const id = await withNamespace(db, householdId, async (tx) => {
      const [row] = await tx
        .insert(schema.cooks)
        .values({
          namespaceId: householdId,
          ref: ref.name,
          version: ref.target,
          params,
          choose,
          serveBy: new Date(parsed.data.serveBy),
          mode,
          kitchen: kitchen.id,
          timeline: stored,
        })
        .returning({ id: schema.cooks.id });
      if (row === undefined) throw new Error("cook was not stored");
      return row.id;
    });
    return c.json({ id }, 201);
  });

  app.get("/api/v1/cooks", async (c) => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;

    const parsed = AgendaQuery.safeParse({
      from: c.req.query("from"),
      until: c.req.query("until"),
    });
    if (!parsed.success)
      return problem(c, "validation-failed", {
        errors: toValidationErrors("query", parsed.error),
      });

    const { from, until } = parsed.data;
    const cooks = await withNamespace(db, householdId, (tx) =>
      tx
        .select({
          id: schema.cooks.id,
          body: schema.objects.body,
          ref: schema.cooks.ref,
          version: schema.cooks.version,
          params: schema.cooks.params,
          choose: schema.cooks.choose,
          serveBy: schema.cooks.serveBy,
        })
        .from(schema.cooks)
        .leftJoin(
          schema.objects,
          and(eq(schema.objects.namespaceId, householdId), eq(schema.objects.id, schema.cooks.version)),
        )
        .where(
          and(
            eq(schema.cooks.namespaceId, householdId),
            gte(schema.cooks.serveBy, new Date(from)),
            lt(schema.cooks.serveBy, new Date(until)),
          ),
        )
        .orderBy(schema.cooks.serveBy, schema.cooks.id),
    );

    return c.json({
      cooks: cooks.map(({ body, ...cook }) => ({
        ...cook,
        title: body === null ? cook.version : (Version.parse(body).implementation.name ?? cook.version),
        amounts: agendaAmounts(cook.params),
        serveBy: cook.serveBy.toISOString(),
      })),
    });
  });

  app.put("/api/v1/cooks/:id/serve-time", async (c) => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;
    const id = c.req.param("id");
    if (!z.uuid().safeParse(id).success) return problem(c, "not-found");
    const json = await jsonOf(c);
    if (json instanceof Response) return json;
    const parsed = ServeTime.safeParse(json.body);
    if (!parsed.success) return problem(c, "validation-failed", { errors: toValidationErrors("json", parsed.error) });

    const { expected, serveBy } = parsed.data;
    const failure = await withNamespace(db, householdId, async (tx) => {
      const match = and(eq(schema.cooks.namespaceId, householdId), eq(schema.cooks.id, id));
      // Lock before checking events. Their foreign key also locks this row on insert.
      const [cook] = await tx.select({ serveBy: schema.cooks.serveBy }).from(schema.cooks).where(match).for("update");
      if (!cook) return "not-found" as const;
      if (cook.serveBy.getTime() !== Date.parse(expected)) return "conflict" as const;
      const [event] = await tx
        .select({ id: schema.cookEvents.id })
        .from(schema.cookEvents)
        .where(and(eq(schema.cookEvents.namespaceId, householdId), eq(schema.cookEvents.cookId, id)))
        .limit(1);
      if (event) return "conflict" as const;
      await tx
        .update(schema.cooks)
        .set({ serveBy: new Date(serveBy) })
        .where(match);
      return undefined;
    });
    return failure ? problem(c, failure) : c.body(null, 204);
  });

  app.get("/api/v1/cooks/:id", async (c) => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;
    const id = c.req.param("id");
    // A non-uuid id never reaches Postgres, where it would be a type error rather than a missing row.
    if (!z.uuid().safeParse(id).success) return problem(c, "not-found");

    const [cook] = await withNamespace(db, householdId, (tx) =>
      tx
        .select({
          id: schema.cooks.id,
          ref: schema.cooks.ref,
          version: schema.cooks.version,
          params: schema.cooks.params,
          choose: schema.cooks.choose,
          serveBy: schema.cooks.serveBy,
          mode: schema.cooks.mode,
          kitchen: schema.cooks.kitchen,
          timeline: schema.cooks.timeline,
        })
        .from(schema.cooks)
        .where(and(eq(schema.cooks.namespaceId, householdId), eq(schema.cooks.id, id)))
        .limit(1),
    );
    if (cook === undefined) return problem(c, "not-found");

    const version = await getVersion(db, householdId, cook.version);
    const loaded = await loadRecipe(db, householdId, cook.version);
    const timeline = StoredTimeline.parse(cook.timeline);
    const events = await withNamespace(db, householdId, (tx) =>
      tx
        .select({
          id: schema.cookEvents.id,
          type: schema.cookEvents.type,
          node: schema.cookEvents.node,
          text: schema.cookEvents.text,
          at: schema.cookEvents.at,
        })
        .from(schema.cookEvents)
        .where(and(eq(schema.cookEvents.namespaceId, householdId), eq(schema.cookEvents.cookId, id)))
        .orderBy(schema.cookEvents.at, schema.cookEvents.createdAt, schema.cookEvents.id),
    );
    return c.json({
      id: cook.id,
      ref: cook.ref,
      version: cook.version,
      title: version?.implementation.name ?? cook.version,
      params: cook.params,
      choose: cook.choose,
      serveBy: cook.serveBy.toISOString(),
      mode: cook.mode,
      kitchen: cook.kitchen,
      timeline,
      steps: cookSteps(loaded, timeline, cook.params, cook.choose),
      events: events.map((event) => ({
        id: event.id,
        type: event.type,
        node: event.node,
        text: event.text,
        at: event.at.toISOString(),
      })),
      now: new Date().toISOString(),
    });
  });

  app.get("/api/v1/cooks/:id/replan", async (c) => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;

    const queried = ReplanQuery.safeParse({ at: c.req.query("at") });
    if (!queried.success)
      return problem(c, "validation-failed", { errors: toValidationErrors("query", queried.error) });
    const at = queried.data.at === undefined ? new Date() : new Date(queried.data.at);

    const id = c.req.param("id");
    // A non-uuid id never reaches Postgres, where it would be a type error rather than a missing row.
    if (!z.uuid().safeParse(id).success) return problem(c, "not-found");
    const [cook] = await withNamespace(db, householdId, (tx) =>
      tx
        .select({
          version: schema.cooks.version,
          params: schema.cooks.params,
          choose: schema.cooks.choose,
          serveBy: schema.cooks.serveBy,
          mode: schema.cooks.mode,
          timeline: schema.cooks.timeline,
        })
        .from(schema.cooks)
        .where(and(eq(schema.cooks.namespaceId, householdId), eq(schema.cooks.id, id)))
        .limit(1),
    );
    if (cook === undefined) return problem(c, "not-found");

    const loaded = await loadRecipe(db, householdId, cook.version);
    if (loaded === undefined) return problem(c, "not-found");
    const stored = ReplanTimeline.parse(cook.timeline);
    const timeline = timelineOf(stored);
    const events = await withNamespace(db, householdId, (tx) =>
      tx
        .select({ type: schema.cookEvents.type, node: schema.cookEvents.node, at: schema.cookEvents.at })
        .from(schema.cookEvents)
        .where(and(eq(schema.cookEvents.namespaceId, householdId), eq(schema.cookEvents.cookId, id))),
    );

    const expansion = expand(loaded.library, loaded.root, { params: cook.params, choose: cook.choose });
    const next = replan(expansion, loaded.library, timeline, progressOf(timeline, cook.serveBy, at, events), {
      mode: cook.mode,
      equipment: { kitchen: stored.equipment ?? templateKitchen, registry },
      lexicon,
      stations,
    });
    const planned = new Map(timeline.tasks.map((task) => [task.node, task]));
    const moved = next.tasks.flatMap((task) => {
      const before = planned.get(task.node);
      if (before === undefined || (before.start === task.start && before.end === task.end)) return [];
      return [{ node: task.node, start: task.start, end: task.end, wasStart: before.start, wasEnd: before.end }];
    });
    // The new serve time is the stored one moved by how much later the timeline now ends.
    const late = Math.max(0, ...next.tasks.map((task) => task.end));
    return c.json({
      serveBy: new Date(cook.serveBy.getTime() + late * 1000).toISOString(),
      tasks: next.tasks,
      moved,
      issues: next.issues,
    });
  });

  app.post("/api/v1/cooks/:id/events", async (c) => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;

    const json = await jsonOf(c);
    if (json instanceof Response) return json;
    const { body } = json;
    const parsed = NewCookEventSchema.safeParse(body);
    if (!parsed.success) return problem(c, "validation-failed", { errors: toValidationErrors("json", parsed.error) });

    const id = c.req.param("id");
    if (!z.uuid().safeParse(id).success) return problem(c, "not-found");
    const [cook] = await withNamespace(db, householdId, (tx) =>
      tx
        .select({ version: schema.cooks.version, timeline: schema.cooks.timeline })
        .from(schema.cooks)
        .where(and(eq(schema.cooks.namespaceId, householdId), eq(schema.cooks.id, id)))
        .limit(1),
    );
    if (cook === undefined) return problem(c, "not-found");

    const event = parsed.data;
    const version = await getVersion(db, householdId, cook.version);
    const nodes = eventNodes(StoredTimeline.parse(cook.timeline), version?.implementation);
    if (ON_A_NODE.has(event.type) && event.node === undefined) return invalidField(c, "node");
    if (event.node !== undefined && !nodes.has(event.node)) return invalidField(c, "node");
    if (WITH_TEXT.has(event.type) && (event.text === undefined || event.text.trim() === ""))
      return invalidField(c, "text");

    const storedAt = event.at === undefined ? new Date() : new Date(event.at);
    const eventId = await withNamespace(db, householdId, async (tx) => {
      const [row] = await tx
        .insert(schema.cookEvents)
        .values({
          namespaceId: householdId,
          cookId: id,
          type: event.type,
          node: event.node ?? null,
          text: event.text ?? null,
          at: storedAt,
        })
        .returning({ id: schema.cookEvents.id });
      if (row === undefined) throw new Error("cook event was not stored");
      return row.id;
    });
    return c.json({ id: eventId, at: storedAt.toISOString() }, 201);
  });
}
