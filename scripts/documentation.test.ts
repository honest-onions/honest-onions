import { existsSync, globSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";

test("each linked product guide exists", () => {
  const agents = readFileSync("AGENTS.md", "utf8");
  const links = [...agents.matchAll(/\((\.agents\/skills\/[\w-]+\/SKILL\.md)\)/g)].map((match) => match[1] ?? "");
  expect(links.length).toBeGreaterThan(0);
  for (const file of links) expect(existsSync(file), file).toBe(true);
});

function section(markdown: string, heading: string): string {
  const start = markdown.indexOf(`\n## ${heading}\n`);
  if (start < 0) return "";
  const end = markdown.indexOf("\n## ", start + 1);
  return markdown.slice(start, end < 0 ? undefined : end);
}

test("every pnpm script is in README.md's command list", () => {
  const readme = section(readFileSync("README.md", "utf8"), "Developing");
  const missing = globSync(["package.json", "{apps,packages,tooling}/*/package.json"]).flatMap((file) => {
    const { name, scripts = {} } = JSON.parse(readFileSync(file, "utf8")) as {
      name: string;
      scripts?: Record<string, string>;
    };
    const command = (script: string) => `\`pnpm ${file === "package.json" ? "" : `--filter ${name} `}${script}`;
    return Object.keys(scripts)
      .map(command)
      .filter((c) => !readme.includes(`${c}\``) && !readme.includes(`${c} `));
  });
  expect(missing).toEqual([]);
});
