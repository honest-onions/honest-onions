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
