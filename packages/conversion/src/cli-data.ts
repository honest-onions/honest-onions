// Local files shared by the conversion and intermediate-naming commands.
import { existsSync, readdirSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Bundle, parseStrictJson } from "@honestonions/recipe-schema";
import * as z from "zod";
import { openRouter } from "./openrouter.ts";
import { meter } from "./spend.ts";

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

const ledgerLine = z.object({ costUsd: z.number() });

/** Both commands and all models count against the same research budget. */
export async function researchModel(options: Parameters<typeof openRouter>[0], ledger = `${DATA}spend.jsonl`) {
  const lines = existsSync(ledger) ? await readFile(ledger, "utf8") : "";
  let spentUsd = 0;
  for (const line of lines.split("\n")) {
    if (line !== "") spentUsd += ledgerLine.parse(JSON.parse(line)).costUsd;
  }
  return meter(openRouter(options), {
    spentUsd,
    record: (costUsd) =>
      appendFile(
        ledger,
        `${JSON.stringify({ at: new Date().toISOString(), model: options.model, costUsd })}\n`,
        "utf8",
      ),
    warn: (total) => process.stderr.write(`WARNING: conversion spend has reached $${total.toFixed(2)}\n`),
  });
}
