import { basename } from "node:path";
import { parseArgs } from "node:util";
import { GoldInputError, prepareGold } from "./gold-run.ts";

try {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options: { gold: { type: "string" } },
  });
  if (!values.gold) throw new Error();
  const { directory, count } = prepareGold(values.gold);
  process.stdout.write(
    `Prepared ${count} sources in ${basename(directory)} beside --gold. No bundles or model calls.\n`,
  );
} catch (error) {
  const message = error instanceof GoldInputError ? error.message : "Check --gold and write access to its parent.";
  process.stderr.write(`prepare-gold --gold <absolute directory outside the checkout>\n${message}\n`);
  process.exitCode = 1;
}
