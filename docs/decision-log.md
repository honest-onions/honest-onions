# Decision log

For maintainers tracing the reasons behind the [project phases](roadmap.md).

- **D1 [settled 2026-10-11] Scope staging (G1):**
  - **M0 "dogfood":**
    - an **online-only** web client;
    - one household;
    - Paprika and URL import;
    - LLM conversion to L2 plus a review UI;
    - focus mode with the scheduler;
    - grocery list.
  - **v1.0 store launch** = the rest of the v1 list, including offline (with the Expo apps).
  - **v1.x:** voice and video per step.
- **D2 [settled 2026-10-11] Licensing mechanics (G3):**
  - a **CLA**: a lightweight, Apache-style individual agreement through CLA-assistant;
  - an **AGPL §7 additional permission** for app-store distribution.
  - Tactus should adopt the same (tracked in the Tactus repo).
- **D3 [settled 2026-10-11]:** a meal-planner entry *is* a planned Cook (G12).
- **D4 [settled 2026-10-11] Build, with hedges against abandonware** (option A; see [technical-design](technical-design.md) ADR-014 to ADR-016).
  - **Hedges:**
    - independently reusable recipe-graph packages in this public repository (revised 2026-12-24, [#501](https://github.com/richard-berg/honest-onions/issues/501));
    - a design essay after R4;
    - start M0 from a copy-and-paste Tactus scaffold;
    - one-way borrowing under license tiers;
    - a sunset protocol.
  - **Revisit before M0 starts**, or sooner if any of these happens:
    - Cooklang adopts explicit edges and typed intermediates;
    - RecipeSage's maintainer wants a graph-based recipe model *and* relaxes the no-AI-code policy;
    - an open-source app ships reusable shared sub-recipes.
  - **Revisited 2026-12-19 ([#144](https://github.com/richard-berg/honest-onions/issues/144)): confirmed.** No trigger has fired since 2026-10-11:
    - **Cooklang:** not adopted. [Proposal 0027](https://github.com/cooklang/spec/pull/165) (named intermediate products, so explicit edges, without types) has been an open, unmerged PR since 2026-11-14 ✅. Watch it.
    - **RecipeSage:** its [README](https://github.com/julianpoy/RecipeSage#contributions-with-ai-content) still refuses any AI-assisted code ✅, and we found no plan there for a graph model.
    - **Sub-recipes:** nothing new. Read literally, this one was already true when D4 was settled: Mealie has shipped "recipe as ingredient" since [v3.5.0](https://github.com/mealie-recipes/mealie/releases/tag/v3.5.0) (2025-11-14) ✅, Tandoor lets a step be another recipe ✅, and Cooklang references recipes by path. We read the trigger as meaning what none of them has: a dependency on an abstract Product that interchangeable, versioned recipes satisfy.
- **D5 [settled 2026-10-11, revised the same day] License for each public surface** (ADR-008 table):
  - CC BY 4.0 for the specification text and MIT for the schema, conformance cases and format converters;
  - **MPL-2.0 for engines**;
  - **CC0 for reference data and the recipe commons**;
  - CC BY for the Technique lexicon;
  - AGPL-3.0-only for the app.
  - Data from sources that require attribution or share-alike (Open Food Facts, CIQUAL) lives in separate linked datasets.
  - The data contributor terms include a relicense clause.
- **ADR review [2026-10-11]:**
  - Settled: ADR-004, ADR-006 (Python still open until R3), ADR-009, ADR-011, ADR-013, ADR-014.
  - Still Proposed: ADR-005 (R6), ADR-007 (G2), ADR-010 (later).
- **D6 [settled 2026-11-28] Trust the cheap builder more, and spend the strong model on reaching M0:**
  - Light briefs by default: the goal, files, canonical functions, and acceptance tests, with no steps or fix text. Full briefs only for the format, fixtures, and licensing.
  - Builds run unattended in batches and land as PRs the operator merges in batches.
  - Strong-model review by sample: about every 10 builds, any failed build, and a red-team at each milestone.
  - Red-team findings are filed only when they affect M0 or the format; the rest go to one post-M0 hardening issue.
  - The harness is frozen except for failed builds and stumbles seen in 3 or more builds. Tactus shares this process, so a speed-up in one helps both.
  - **Standing exception [settled 2026-12-26, #548].** The freeze exempts factual corrections to descriptive text in harness documentation when the current repository confirms the correction (ADR-017). Agent instructions and executable behavior remain subject to the freeze. Access controls, approvals, review and CI still apply. The broader harness review (#500) remains deferred.
- **D7 [settled 2026-12-19] Start M0 now, autonomously:**
  - M0 starts now instead of after the Tactus cutover, in parallel with Tactus. Every M0 epic stays in scope, including the editor (#100) and the sync protocol (#97).
  - A Claude Code session in the devcontainer drives the work (`.claude/skills/drive`): it briefs issues, runs the cheap builders, builds the strong-model ("Pair") tasks itself, and merges green PRs. It stops for the operator only for a real decision (product direction, spend, accounts and credentials, reversing a *Settled* doc) or an intractable problem.
  - Hosting: Cloud Run, as in Tactus (its ADR-014), in its own GCP project under the billing account Tactus will share; Postgres on Neon's free plan, as Tactus's testbed plans, until usage outgrows it. A home server is the fallback. The OpenTofu is written to be copied into Tactus.
  - The conversion model is chosen by an eval on a gold set from the operator's Paprika library (#99), not up front.
  - Format work that changes stored hashes (#15, #18) lands before the app stores Versions.
- **D8 [settled 2026-12-19] Pi builds app work too; Sonnet drives; Opus reviews in batches:**
  - Cheap builders take any task or bug a brief can pin down with tests, app code included (ADR-017's scope, widened). Pair is kept for copying from another repo, cloud and credentials, designs, docs, decisions, evals, research, fixtures, the harness, and the foundations later app issues copy (#145, #150).
  - The driver runs on Sonnet (`DRIVE_MODEL`). `scripts/drive.sh` runs `review-build` on Opus (`DRIVE_REVIEW_MODEL`) in its own session between iterations: when 10 builds by Pi or the driver have landed since the last review, and for any build that failed twice (label `needs-review`). The driver's own builds and briefs are reviewed too.
- **Backlog moved to GitHub [2026-10-23]:** the R/H task lists in the [roadmap](roadmap.md) became issues in the Project. Concrete todos no longer live in the docs.
- **D9 [settled 2026-12-22] `recipe-graph/1.0` and semantic versioning (#366, #404):**
  - the format is versioned by semantic versioning, starting at 1.0, and content ids hash only the major version;
  - 1.0 replaced the `0.x` drafts, breaking every earlier recipe and Version id once, before anyone depended on them;
  - the deployed app's stored data (all raw L0 imports) is wiped, not migrated.

- **D10 [settled 2026-12-22] Two driver workflows, one attempt and one retry, and bakeoffs:**
  - `pnpm drive` with `--agent pi` (the default, now `--driver claude --agent pi`) is D8: the driver briefs, Pi builds. With `--agent claude` (requires `--driver claude`) the driver builds Agent issues with Claude Code's own subagents instead: a `builder` in its own worktree, straight from the issue, then a `build-reviewer` with fresh context. It needs no briefs and no OpenRouter credit, but uses more of the Claude plan.
  - Every build is one attempt and one retry, then `needs-review`. This replaces best of three: in 45 of the first 60 funded runs all three attempts passed, and in 8 none did, mostly for one shared cause in the brief or the guard. Picking the smallest passing diff chose the wrong build in #168 (both rejected attempts handled the case that became #262) and the worst of three in #395.
  - `pnpm bakeoff <model A> <model B>` compares any two models, each on Pi or Claude Code, on the same 8 issues, with a blind review. Workflow and model choices rest on its results.
- **D11 [settled 2026-12-23] Pi driver mode; separate driver and agent choices:**
  - `pnpm drive --driver claude|pi --agent pi|claude` separates who runs the loop from who builds Agent issues (defaults: `claude`, `pi`; `--driver pi --agent claude` is refused). No automatic fallback between harnesses.
  - A Pi driver handles all driver duties except strong-model review: what is due stays in the existing signals (the cadence and `needs-review`), copied to `~/.honest-onions/drive/review-queue.json` with notes for any other oversight work, and a Claude driver runs it all when it is back: never skipped, never run by Pi. It stays clear that Pi fresh-eyes pre-PR reviews are cheap reviews, never full strong-model review.
  - A Pi driver keeps `specs/` and issue briefs read-only unless `--allow-pi-specs` is passed, builds only code-shaped Pair issues, leaves failed builds and SPEC QUESTIONs for Claude or the operator, always prefers Ready coding work over review or oversight work, and counts its own session as one of the `--parallel` ones. Both drivers share one guard; a Pi driver also can't change the harness, golden data, or the format, which the guard checks again on each push. A Pi outage exits and informs the operator.
  - Commits use harness-and-model identities on `@honestonions.org` (versions and `-latest` omitted), for both harnesses; the STOP file and logs are harness-neutral under `~/.honest-onions/drive/`.
- **D12 [settled 2026-12-23] A Claude usage limit doesn't stop the work that needs no Claude:** while it lasts, `scripts/drive.sh` merges green `pi/<n>` and `drive/<n>` PRs and starts briefed Pi builds, by the rules a session follows. What needs judgment (a retry, a held PR, a red `main`, specs, reviews) waits for Claude.

- **D13 [settled 2026-12-26] Continuous development** ([#177](https://github.com/richard-berg/honest-onions/issues/177)):
  - We retired the four-week family trial and the formal alpha sign-off requirement. File each problem as it arises during family use, with the affected workflow and steps to reproduce it.
  - Milestones group features we'd like to ship together. Independent work can start and land across milestones as soon as its prerequisites are met, without waiting for a usage target, a coordinated release or milestone completion.
  - Technical dependencies still apply. External actions such as publishing packages or deploying the app still require separate authorization.

## Technique lexicon

**Settled 2026-10-11.** The operator selected a controlled vocabulary for [Techniques](domain-model.md#technique-lexicon).
Seed sources include the flow-graph Ac verbs, the UQAC action vocabulary, and the planned lexicon from Kumbhakern and colleagues.
[Issue 64](https://github.com/richard-berg/honest-onions/issues/64) tracks the lexicon work.

**Settled 2026-11-01.** The operator specified the polling defaults for intermittent work in [issue 123](https://github.com/richard-berg/honest-onions/issues/123).
That issue also records which techniques require supervision even when the equipment permits unattended work.
