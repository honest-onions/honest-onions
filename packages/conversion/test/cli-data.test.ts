import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { researchModel } from "../src/cli-data.ts";
import { SpendLimitError } from "../src/index.ts";

test("a new model counts the previous command's spending before sending a request", async () => {
  const dir = await mkdtemp(join(tmpdir(), "conversion-ledger-"));
  try {
    const ledger = join(dir, "spend.jsonl");
    await writeFile(ledger, '{"costUsd":60}');
    const fetch = vi.fn(() =>
      Promise.resolve(Response.json({ choices: [{ message: { content: "ok" } }], usage: { cost: 20 } })),
    );
    const first = researchModel({ apiKey: "test", model: "first", fetch }, ledger);
    await first([]);
    expect(await readFile(ledger, "utf8")).toContain('"model":"first","costUsd":20');
    const second = researchModel({ apiKey: "test", model: "second", fetch }, ledger);
    await expect(second([])).rejects.toThrow(SpendLimitError);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("two commands opened together cannot spend the same remaining budget", async () => {
  const dir = await mkdtemp(join(tmpdir(), "conversion-ledger-"));
  const ledger = join(dir, "spend.jsonl");
  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const reply = () => Response.json({ choices: [{ message: { content: "ok" } }], usage: { cost: 20 } });
  const firstFetch = async () => {
    entered.resolve(undefined);
    await release.promise;
    return reply();
  };
  const secondFetch = vi.fn(() => Promise.resolve(reply()));
  try {
    await writeFile(ledger, '{"costUsd":60}\n');
    const first = researchModel({ apiKey: "test", model: "first", fetch: firstFetch }, ledger);
    const second = researchModel({ apiKey: "test", model: "second", fetch: secondFetch }, ledger);
    const pending = first([]);
    await entered.promise;
    try {
      await expect(second([])).rejects.toThrow(SpendLimitError);
      await expect(second([])).rejects.toThrow(SpendLimitError);
    } finally {
      release.resolve(undefined);
      await pending;
    }
    await expect(second([])).rejects.toThrow(SpendLimitError);
    expect(secondFetch).not.toHaveBeenCalled();
    expect((await readFile(ledger, "utf8")).trim().split("\n")).toHaveLength(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("concurrent requests from one command share the meter and release it after the last reply", async () => {
  const dir = await mkdtemp(join(tmpdir(), "conversion-ledger-"));
  const ledger = join(dir, "spend.jsonl");
  const reply = () => Response.json({ choices: [{ message: { content: "ok" } }], usage: { cost: 1 } });
  const release = Promise.withResolvers<Response>();
  const fetch = vi.fn(() => Promise.resolve(reply())).mockReturnValueOnce(release.promise);
  const command = researchModel({ apiKey: "test", model: "first", fetch }, ledger);
  const other = researchModel({ apiKey: "test", model: "other", fetch }, ledger);
  try {
    const pending = command([]);
    try {
      await command([]);
      await expect(other([])).rejects.toThrow(SpendLimitError);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      release.resolve(reply());
      await pending;
    }
    await other([]);
    expect((await readFile(ledger, "utf8")).trim().split("\n")).toHaveLength(3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an unreadable ledger or unrecorded charge stops requests until reconciled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "conversion-ledger-"));
  const ledger = join(dir, "spend.jsonl");
  const fetch = vi.fn(async () => {
    await mkdir(ledger);
    return Response.json({ choices: [{ message: { content: "ok" } }], usage: { cost: 2 } });
  });
  const command = researchModel({ apiKey: "test", model: "first", fetch }, ledger);
  try {
    await writeFile(ledger, '{"costUsd":-4}\n');
    await expect(command([])).rejects.toThrow(SpendLimitError);
    expect(fetch).not.toHaveBeenCalled();
    await rm(ledger);
    await expect(command([])).rejects.toThrow(/Recording research spend/);
    await rm(ledger, { recursive: true });
    await expect(command([])).rejects.toThrow(SpendLimitError);
    const other = researchModel({ apiKey: "test", model: "other", fetch }, ledger);
    await expect(other([])).rejects.toThrow(/lock/);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
