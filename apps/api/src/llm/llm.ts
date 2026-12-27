// The one interface the conversion pipeline calls (ADR-006): whichever provider a model id names answers, and every
// call is priced and logged against its namespace's monthly cap.
import { schema, withNamespace } from "@honestonions/db";
import { and, eq, gte, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { z } from "zod";

/** One turn of the conversation, in order. */
export interface LlmMessage {
  role: "user" | "assistant";
  content: string;
}

/** What a provider is asked for: a reply that should be JSON matching `schema`, or a free-form one when absent. */
export interface ProviderRequest {
  model: string;
  system: string;
  messages: readonly LlmMessage[];
  schema?: z.ZodType;
}

/** What a provider returns: the reply text, its tokens, and what it cost in millionths of a US dollar. */
export interface ProviderResponse {
  text: string;
  inputTokens: number;
  outputTokens: number;
  costMicroUsd: number;
}

/** A model provider: Anthropic, OpenRouter, or a fake in tests. */
export interface LlmProvider {
  complete(request: ProviderRequest): Promise<ProviderResponse>;
}

/** A namespace has spent its monthly cap, so no further provider call is made. */
export class LlmCapExceededError extends Error {}

/** The model id names a provider that is not configured. */
export class LlmUnknownModelError extends Error {}

/** The conversion pipeline owns parsing and repairs. The adapter returns each priced reply. */
export interface Llm {
  text(request: {
    namespace: string;
    model: string;
    system: string;
    messages: readonly LlmMessage[];
  }): Promise<{ text: string; costMicroUsd: number }>;
}

/** The first instant of the UTC month `at` falls in, the window a monthly cap counts from. */
function startOfMonthUtc(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
}

/** The provider and model a `provider:model` id names, or `undefined` when the provider is not configured. */
function route(
  providers: Readonly<Record<string, LlmProvider>>,
  id: string,
): { provider: LlmProvider; model: string } | undefined {
  const colon = id.indexOf(":");
  if (colon < 0) return undefined;
  const name = id.slice(0, colon);
  const provider = Object.hasOwn(providers, name) ? providers[name] : undefined;
  return provider === undefined ? undefined : { provider, model: id.slice(colon + 1) };
}

/** Builds the adapter: it holds the database, the providers by name, the cap, and the clock. */
export function createLlm(options: {
  db: NodePgDatabase;
  providers: Readonly<Record<string, LlmProvider>>;
  monthlyCapMicroUsd: number;
  now: () => Date;
}): Llm {
  /** What the namespace has spent since the first instant of the UTC month containing `at`. */
  async function spentMicroUsd(namespace: string, at: Date): Promise<number> {
    return withNamespace(options.db, namespace, async (tx) => {
      const [row] = await tx
        .select({ total: sql<string | null>`sum(${schema.llmCalls.costMicroUsd})` })
        .from(schema.llmCalls)
        .where(and(eq(schema.llmCalls.namespaceId, namespace), gte(schema.llmCalls.createdAt, startOfMonthUtc(at))));
      return Number(row?.total ?? 0);
    });
  }

  /** Price and log a single provider call after checking the monthly cap. */
  async function ask(
    target: { provider: LlmProvider; model: string },
    request: { namespace: string; model: string; system: string },
    messages: readonly LlmMessage[],
  ): Promise<ProviderResponse> {
    const at = options.now();
    if ((await spentMicroUsd(request.namespace, at)) >= options.monthlyCapMicroUsd) {
      throw new LlmCapExceededError(`namespace ${request.namespace} has spent its monthly cap`);
    }
    const response = await target.provider.complete({
      model: target.model,
      system: request.system,
      messages,
    });
    await withNamespace(options.db, request.namespace, async (tx) => {
      await tx.insert(schema.llmCalls).values({
        namespaceId: request.namespace,
        model: request.model,
        inputTokens: response.inputTokens,
        outputTokens: response.outputTokens,
        costMicroUsd: response.costMicroUsd,
        createdAt: at,
      });
    });
    return response;
  }

  return {
    async text(request: {
      namespace: string;
      model: string;
      system: string;
      messages: readonly LlmMessage[];
    }): Promise<{ text: string; costMicroUsd: number }> {
      const target = route(options.providers, request.model);
      if (target === undefined) throw new LlmUnknownModelError(`no provider is configured for model ${request.model}`);

      const response = await ask(target, request, request.messages);
      return { text: response.text, costMicroUsd: response.costMicroUsd };
    },
  };
}
