# Operating Honest Onions

For operators assigning, reviewing and integrating work. Start with [sandbox setup](../.devcontainer/README.md). The [roadmap](roadmap.md) lists the phases and the [decision log](decision-log.md) records earlier decisions.

## Commands

Read the [agent instructions](../AGENTS.md) first. Run these commands in the devcontainer. You can run `pnpm agent:merge` on the host or in the container.

| Command | Guide |
|---|---|
| `pnpm drive` | [guide](../.devcontainer/driver.md#driving-m0-roadmap-d7) · [watching it](../.devcontainer/driving.md) |
| `pnpm bakeoff <model A> <model B>` | [guide](../.devcontainer/bakeoffs.md#bakeoffs-roadmap-d10) |
| `pnpm pi:runs <issue> …` | [guide](../.devcontainer/builds.md#unattended-runs) |
| `pnpm agent:merge` | [guide](../.devcontainer/builds.md#merging) |
| `pnpm pi:usage` | [guide](../.devcontainer/usage.md#usage) |
| `pnpm claude:usage` | [guide](../.devcontainer/usage.md#usage) |

## How the Project is used
The Project is a copy of the Tactus project layout.
- **Labels:**
  - **Type:** `type:epic` (parent; its tasks are sub-issues), `type:task` (PR-sized, self-contained spec), `type:operator`, `type:decision`.
  - **Area:** `area:*` (mirrored in the *Workstream* field).
  - **Flags:** `format-change` (changes the schema, canonical form, or content hashes); `agent-brief` (a strong model hardened it, so a cheap builder may take it; [ADR-017](technical-design.md)).
- **Fields:**
  - **Status:** Backlog → Needs spec → Ready → In progress → In review → Done, plus Blocked.
  - **Executor:** Agent, Operator, or Pair.
  - **Also:** Priority, Size, and ADRs.
- **Dependencies:** native "blocked by" relationships, also listed in each issue body.
- **Agents:**
  - Cheap-model builders (Pi) take only what `pwsh scripts/agent-queue.ps1 -Briefed` lists, unattended through `pnpm pi:runs <n> …` or paired through `/issue <n>` ([ADR-017](technical-design.md)); strong-model sessions brief the next batch with `harden-spec`.
  - Builds land as PRs from branch `pi/<n>` (Status *In review*); the operator merges green ones in batches with `pnpm agent:merge`, which sets them *Done*.
  - Otherwise, take the top item in the *Agent queue* view (Ready, Executor Agent, sorted by priority).
  - Fixture work follows [fixture-authoring.md](fixture-authoring.md).
  - When done, comment a short outcome, and update the docs the issue names.
- **Decision issues:** record their outcome in the design doc they reference (marked *Settled*) before closing.
- **Settled by use** (operator, 2026-10-31): notation is *Settled* when an engine or lint rule implements it, or a reviewed fixture from a real source exercises it, not by reading the docs alone. Until then it stays *Proposed* and names the issue that will exercise it (control edges: #119 or #28). Fixture reviews start from `pnpm hon check` (lint) and a source check, not a read-through.

## Working mode
- A few hours per week of operator time; agents do most of the work.
- The app and reusable packages share one public repository. Keep the [license map](../README.md#license) and local license files aligned. Apply ADR-015 before distributing any package.

## ADR-017 Cheap-model builders and the agent harness (Settled 2026-11-27)
Adopts Tactus ADR-020's "Cheap-model builders" (2026-11-27), adapted. Routine engine and schema coding moves to inexpensive models (DeepSeek through OpenRouter, driven from Pi), whose builds land as PRs that the operator merges in batches (revised 2026-11-28; until then, the operator approved each push to `main`). Strong models (Claude) harden specs and review builds, and do the judgment work.
- **Scope** (operator, 2026-11-27; widened 2026-12-19, roadmap D8): cheap builders take any `type:task` or `type:bug` whose behavior an Agent brief's tests can pin down, in the engines, the schema, the converters, the API, the database, and the web client, and only with an Agent brief. Fixture authoring, decisions, research, writing, cloud and credentials, and copying from another repository stay with strong models and the operator; a brief carries any fixture it needs as exact text.
- **The Agent brief.** `.claude/skills/harden-spec` verifies every contract against `main`, makes every decision, writes the acceptance tests to `specs/<n>/` (outside every test glob and `hon check`), proves them red against a stub of the brief's contracts, and appends the brief to the issue with the `agent-brief` label. Briefs come in two tiers (2026-11-28): **Light**, the default (the goal, the files, the canonical functions to call, the signatures the tests import, and acceptance tests run once on `main`; no steps and no fix text), and **Full** (format changes, canonical form, hashing, the quantity grammar, fixtures, licensing), whose tests are also proven against a stub of its contracts. Builders take only what `scripts/agent-queue.ps1 -Briefed` lists. Unattended is the default: `pnpm pi:runs <n> <m> …` builds each issue in a worktree of its own, retries once if the build fails, and pushes a commit that passes `pnpm verify --all` as branch `pi/<n>` with a PR (`.pi/prompts/build.md`; best of three until roadmap D10). `/issue <n>` (`.pi/prompts/issue.md`) pairs on one: plan → build → self-review → push `pi/<n>` and open a PR, stopping only when the brief left something unclear. The operator merges green PRs with `pnpm agent:merge` (`scripts/agent-merge.ts`), which first checks each against its brief (`scripts/review-check.ts`) and holds any that don't match.
- **Who builds** (roadmap D10, D11). `pnpm drive --driver claude --agent claude` builds Agent issues with Claude Code subagents (`.claude/agents/builder.md`, `build-reviewer.md`) and no brief; `--agent pi`, the default, uses Pi as above. `--driver pi` runs the loop in Pi and queues reviews for Claude (`.pi/prompts/drive.md`, `scripts/drive-queue.ts`). `pnpm bakeoff` (`scripts/bakeoff.ts`) compares two models on either harness: both build the same issues, replayed from the commit before each landed, in repositories without the later history, and a third model reviews each pair without knowing which is which. `scripts/builder.ts` runs and judges a build the same way in both.
- **Velocity per dollar** (operator, 2026-11-28). The strong model doesn't build what the cheap one will build again: an Opus reference build plus a DeepSeek build costs more than Opus building alone (hardening #133, #134, #39, and #17 with reference builds cost about $3.60 an issue in Opus, against cents per DeepSeek build; `pnpm claude:usage` and `pnpm pi:usage`). So Opus spends its time on decisions, contracts, tests, and red-teaming, and cheaper models do the reading: a Sonnet agent gathers a brief's facts (`.claude/agents/spec-scout.md`), a Haiku agent lists a build log's stumbles (`.claude/agents/build-log-reader.md`), and scripts do the mechanical checks (`scripts/review-check.ts`). A test bug that reaches the builder comes back as a SPEC QUESTION block, answered by `/fix-spec` (Sonnet), which is cheaper than proving every brief by building it.
- **Golden files** (operator, 2026-11-27): fixtures, `packages/reference-data/`, and existing tests change only where the brief names each one and says why. The Pi guard asks the operator before every such edit, unless the edit's text is exactly a fenced block of the brief, which the operator already approved (`.pi/extensions/guard/brief.ts`; never for the harness, the gates, dependencies, or the format). `pnpm verify` lists every changed golden file first.
- **Harness.** `AGENTS.md` is short and dateless, so the cached prompt prefix stays identical; status lives in `README.md`. Recipes and the domain vocabulary live in `.agents/skills/`. Pi puts only each skill's *description* in the system prompt, and models don't always open the skill itself, so the `/issue` prompt and every brief name the exact skill files to read; never rely on discovery. `pnpm verify` is the single check; the repo is small, so it always runs every check (only formatting is scoped to the changed files). Sessions run in `.devcontainer/`, in the container's own clone.
- **Mechanical gates replace prose where they can:** CI (`.github/workflows/ci.yml`, actions pinned to commit SHAs); ESLint `strictTypeChecked`, with inline disables ignored; Prettier; `scripts/boundaries.test.ts` (ADR-004's folders, license tiers, purity, no switched-off tests); and `scripts/harness.test.ts`. A rule a cheap model keeps getting wrong should become one of these, not more prose.
- **Divergences from Tactus ADR-020:**
  - No CODEOWNERS or PR template: only agent builds go through PRs, and `pnpm agent:merge` checks them against their briefs. The guard's path list is checked against `AGENTS.md` instead (`scripts/harness.test.ts`).
  - ESLint runs from `tooling/eslint` with its own TypeScript 6, because typescript-eslint doesn't support TypeScript 7 yet; `tsc` stays on TypeScript 7. Older code's non-null assertions are grandfathered in `eslint-suppressions.json` (new ones fail); only the operator changes that file.
  - No Docker in the devcontainer; Node 24.
  - **Review cadence** (operator, 2026-11-28, replacing review after every build): the builder has earned more trust (#136–#138 built correctly with no questions), and the gates catch the rules that matter mechanically, so a strong model reviews a sample: a batch of about 10 builds (`agent:merge` counts them since the last review's `Reviewed-through:` trailer), any build that failed or was held, and a red-team of every control a milestone added before it closes (`.claude/skills/review-build`). Findings are filed only when they affect M0 (roadmap D1) or the format; the rest go to one post-M0 hardening issue. The harness is frozen: it changes only for a failed build or a stumble seen in 3 or more builds.

- **Standing exception to the harness freeze** (operator, 2026-12-26, #548). Factual corrections to descriptive text in harness documentation, including `AGENTS.md`, need no failed build or repeated stumble. Verify each correction against the current repository. Examples include descriptions of files, packages, paths, sizes and project status. Where a heading or path suffices, omit the file size.
  - The freeze still applies to executable behavior and to any change in what an agent may, must or should do. This includes permissions, instructions, guards, protected paths, review requirements, workflows, tests and gates. Split mixed edits and review the behavioral part separately under the existing rules.
  - All access controls, operator approvals, reviews and CI requirements still apply. The broader harness review (#500) remains deferred.
