import type { Bundle } from "@honestonions/recipe-schema";
import { analyzePrompt, buildPrompt, inferPrompt, repairMessage, type Message } from "./prompts.ts";
import type { ConversionSource } from "./source.ts";
import { jsonOf, validateDraft, type Validation } from "./validate.ts";

export interface Completion {
  readonly text: string;
  readonly costUsd: number;
}

/** The model, injected: the pipeline does no I/O of its own. */
export type Complete = (messages: readonly Message[]) => Promise<Completion>;

/** The model answered nothing, twice: it most likely spent its output tokens on reasoning. */
export class EmptyReplyError extends Error {}

export interface ConvertOptions {
  readonly complete: Complete;
  /** Product slugs to suggest in the first prompt. */
  readonly knownProducts?: readonly string[];
  /** Persisted Product bindings, kept out of the model prompt. */
  readonly knownProductIds?: ReadonlyMap<string, string>;
  /** Repairs allowed per stage after the first reply. */
  readonly maxRepairs?: number;
}

export interface Conversion {
  /** Absent when stage 2 never passed the checks. */
  readonly bundle?: Bundle;
  /** Lint warnings on the bundle, for the reviewer. */
  readonly warnings: readonly string[];
  /** What failed, by stage, including repaired attempts. */
  readonly failures: readonly { readonly stage: "build" | "infer"; readonly problems: readonly string[] }[];
  readonly calls: number;
  readonly costUsd: number;
}

/** Converts one recipe in three stages, repairing what fails the checks; a failed stage 3 keeps stage 2's draft. */
export async function convert(source: ConversionSource, options: ConvertOptions): Promise<Conversion> {
  return runPipeline(source, options);
}

export const DEFAULT_REPAIRS = 2;

/** Research hooks stay outside the public conversion API. No raw replies are passed to observers. */
interface Experiment {
  hints: string;
  infer: boolean;
  built: (bundle: Bundle) => void;
  attempt: (repair: boolean) => void;
  inferred: (bundle: Bundle) => void;
}

export async function runPipeline(
  source: ConversionSource,
  options: ConvertOptions,
  experiment?: Experiment,
): Promise<Conversion> {
  const maxRepairs = options.maxRepairs ?? DEFAULT_REPAIRS;
  const failures: Conversion["failures"][number][] = [];
  let calls = 0;
  let costUsd = 0;
  const ask = async (messages: readonly Message[]): Promise<string> => {
    // An empty reply is usually bad luck, so it gets one more try; both calls cost.
    for (let tries = 0; tries < 2; tries += 1) {
      const reply = await options.complete(messages);
      calls += 1;
      costUsd += reply.costUsd;
      if (reply.text.trim() !== "") return reply.text;
    }
    throw new EmptyReplyError(
      `the model gave no answer twice (likely out of output tokens): ${String(calls)} calls, $${costUsd.toFixed(4)}`,
    );
  };

  const checked = async (stage: "build" | "infer", prompt: Message[]) => {
    const messages = [...prompt];
    for (let repairs = 0; ; repairs += 1) {
      let text: string;
      try {
        experiment?.attempt(repairs > 0);
        text = await ask(messages);
      } catch (error) {
        // Stage 2's draft still stands without stage 3.
        if (stage !== "infer" || !(error instanceof EmptyReplyError)) throw error;
        failures.push({ stage, problems: [error.message] });
        return undefined;
      }
      const result: Validation = validateDraft(text, source, options.knownProductIds);
      if (result.ok) return { ...result, draft: jsonOf(text) };
      failures.push({ stage, problems: result.problems });
      if (repairs >= maxRepairs) return undefined;
      messages.push({ role: "assistant", content: text }, repairMessage(result.problems));
    }
  };

  const prompt = analyzePrompt(source, options.knownProducts ?? [], experiment?.hints);
  const analysis = jsonOf(await ask(prompt));
  const built = await checked("build", buildPrompt(source, analysis));
  if (built === undefined) return { warnings: [], failures, calls, costUsd };
  experiment?.built(built.bundle);
  const inferred = experiment?.infer === false ? undefined : await checked("infer", inferPrompt(source, built.draft));
  if (inferred) experiment?.inferred(inferred.bundle);
  const { bundle, warnings } = inferred ?? built;
  return { bundle, warnings, failures, calls, costUsd };
}
