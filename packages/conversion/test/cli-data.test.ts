import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { researchModel } from "../src/cli-data.ts";
import { SpendLimitError } from "../src/index.ts";

test("a new model counts the previous command's spending before sending a request", async () => {
  const dir = await mkdtemp(join(tmpdir(), "conversion-ledger-"));
  try {
    const ledger = join(dir, "spend.jsonl");
    await writeFile(ledger, '{"costUsd":60}\n');
    const fetch = vi.fn(() =>
      Promise.resolve(Response.json({ choices: [{ message: { content: "ok" } }], usage: { cost: 20 } })),
    );
    const first = await researchModel({ apiKey: "test", model: "first", fetch }, ledger);
    await first([]);
    expect(await readFile(ledger, "utf8")).toContain('"model":"first","costUsd":20');
    const second = await researchModel({ apiKey: "test", model: "second", fetch }, ledger);
    await expect(second([])).rejects.toThrow(SpendLimitError);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
