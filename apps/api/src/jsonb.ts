const invalid = (text: string) => text.includes("\u0000") || !text.isWellFormed();

/** PostgreSQL jsonb rejects NUL and unpaired surrogates in both keys and values. */
export function containsInvalidJsonbText(value: unknown): boolean {
  const pending = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current === "string" && invalid(current)) return true;
    if (current === null || typeof current !== "object") continue;
    for (const [key, item] of Object.entries(current)) {
      if (invalid(key)) return true;
      pending.push(item);
    }
  }
  return false;
}

/**
 * Cooks store these maps as jsonb. Grocery sources first stringify them, which
 * can hide malformed text until the list is read. Check the request before
 * z.record can omit a literal "__proto__" entry.
 */
export function invalidRecipeMap(body: unknown): "params" | "choose" | undefined {
  if (body === null || typeof body !== "object") return undefined;
  if ("params" in body && containsInvalidJsonbText(body.params)) return "params";
  if ("choose" in body && containsInvalidJsonbText(body.choose)) return "choose";
  return undefined;
}
