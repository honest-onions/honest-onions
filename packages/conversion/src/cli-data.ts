// Local files shared by the conversion and intermediate-naming commands.
import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Bundle, parseStrictJson } from "@honestonions/recipe-schema";
import * as z from "zod";
import { openRouter } from "./openrouter.ts";
import type { Complete } from "./pipeline.ts";
import { meter, SpendLimitError } from "./spend.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export const DATA = `${ROOT}research/data/`;
export const PRODUCTS = `${ROOT}research/products/`;

export async function fixtureProducts() {
  const directory = `${ROOT}fixtures/recipes`;
  const files = readdirSync(directory).filter((file) => file.endsWith(".json"));
  const bundles = await Promise.all(
    files.map(async (file) => Bundle.parse(parseStrictJson(await readFile(`${directory}/${file}`, "utf8")))),
  );
  return bundles.flatMap((bundle) => bundle.products ?? []);
}

const ledgerLine = z.object({ costUsd: z.number().nonnegative() });

function readLedger(ledger: string) {
  let lines: string;
  try {
    lines = readFileSync(ledger, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { spentUsd: 0, separator: "" };
    throw error;
  }
  let total = 0;
  for (const line of lines.split("\n")) {
    if (line !== "") total += ledgerLine.parse(JSON.parse(line)).costUsd;
  }
  return { spentUsd: total, separator: lines && !lines.endsWith("\n") ? "\n" : "" };
}

/** Keep one meter for overlapping calls from an explicitly concurrent command.
 * Other writers must acquire the directory and reread spending before calling a provider.
 */
export function researchModel(options: Parameters<typeof openRouter>[0], ledger = `${DATA}spend.jsonl`): Complete {
  const lock = ledger + ".lock";
  const complete = openRouter(options);
  let active = 0;
  let current: Complete | undefined;
  let failed = false;

  function acquire() {
    try {
      mkdirSync(lock, { mode: 0o700 });
    } catch {
      throw new SpendLimitError("Cannot lock the research ledger. Check for another writer or an interrupted run.");
    }
    try {
      const state = readLedger(ledger);
      return meter(complete, {
        spentUsd: state.spentUsd,
        record: (costUsd) => {
          const entry = { at: new Date().toISOString(), model: options.model, costUsd };
          try {
            appendFileSync(ledger, state.separator + JSON.stringify(entry) + "\n", { mode: 0o600, flush: true });
            state.separator = "";
          } catch {
            // There is an unrecorded charge. Leave the lock for operator reconciliation.
            failed = true;
            throw new SpendLimitError("Recording research spend failed. Reconcile charges before resuming.");
          }
          return Promise.resolve();
        },
        warn: (total) => process.stderr.write(`WARNING: conversion spend has reached $${total.toFixed(2)}\n`),
      });
    } catch {
      rmdirSync(lock);
      throw new SpendLimitError("Cannot read the research ledger. Check the file before resuming.");
    }
  }

  function release() {
    current = undefined;
    if (!failed) rmdirSync(lock);
  }

  return async (messages) => {
    if (failed) throw new SpendLimitError("Reconcile research charges before resuming.");
    current ??= acquire();
    active++;
    try {
      return await current(messages);
    } finally {
      if (--active === 0) release();
    }
  };
}
