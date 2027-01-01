// Shared checks for the converters' untrusted JSON input.
import { cleanText } from "./text.ts";

/** A plain JSON object (not an array, not null). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A field's text when the source wrote a non-blank string, else "". */
export function textField(value: unknown): string {
  return typeof value === "string" ? cleanText(value) : "";
}

/** A recipe the importer could not convert, and why. */
export interface SkippedRecipe {
  readonly index: number; // position in the import order
  readonly name?: string; // the cleaned name, when it has one
  readonly reason: string; // the converter's error message
}

export function skippedRecipe(index: number, name: string | undefined, error: unknown): SkippedRecipe {
  const reason = error instanceof Error ? error.message : String(error);
  return { index, ...(name === undefined ? {} : { name }), reason };
}
