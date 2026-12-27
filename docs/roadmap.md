# Honest Onions — roadmap

For people planning releases. The [GitHub Project](https://github.com/users/richard-berg/projects/2) tracks work by phase and epic.

**Constraint (Settled; revised 2026-12-19, D7):**
- M0 runs now, in parallel with Tactus, as an autonomous agent loop limited by machines and credits, not by operator time. Tactus Phase 0 keeps its own sessions.
- No crawling, and no public hosted services, until v1.x. The M0 instance serves one household.

## Phases
| Phase | Milestone | Scope | Epics |
|---|---|---|---|
| **R** (now; alongside M0 since D7) | [Phase R: Research and design](https://github.com/richard-berg/honest-onions/milestone/1) | Format, fixtures, pure engines, research, outreach | [R4 close-out](https://github.com/richard-berg/honest-onions/issues/1), [format spec](https://github.com/richard-berg/honest-onions/issues/14), [engines](https://github.com/richard-berg/honest-onions/issues/22), [diff/merge](https://github.com/richard-berg/honest-onions/issues/43), [conversion spike](https://github.com/richard-berg/honest-onions/issues/49), [taxonomy](https://github.com/richard-berg/honest-onions/issues/57), [lexicon](https://github.com/richard-berg/honest-onions/issues/64), [converters](https://github.com/richard-berg/honest-onions/issues/68), [package publication](https://github.com/richard-berg/honest-onions/issues/75), [outreach](https://github.com/richard-berg/honest-onions/issues/80), [legal and market](https://github.com/richard-berg/honest-onions/issues/87) |
| **M0** dogfood (started 2026-12-19, D7) | [M0: Dogfood](https://github.com/richard-berg/honest-onions/milestone/2) | Online-only web client for one household, Paprika and URL import, LLM conversion with review, library, recipe view, scaling, focus mode with the scheduler, grocery list. Family use supplies ongoing feedback (D13). | [Scaffold](https://github.com/richard-berg/honest-onions/issues/95), [households](https://github.com/richard-berg/honest-onions/issues/96), [objects](https://github.com/richard-berg/honest-onions/issues/97), [import](https://github.com/richard-berg/honest-onions/issues/98), [conversion](https://github.com/richard-berg/honest-onions/issues/99), [editor](https://github.com/richard-berg/honest-onions/issues/100), [focus mode](https://github.com/richard-berg/honest-onions/issues/101), [grocery list](https://github.com/richard-berg/honest-onions/issues/102), [web client](https://github.com/richard-berg/honest-onions/issues/103) |
| **v1.0** store launch | [v1.0: Store launch](https://github.com/richard-berg/honest-onions/milestone/3) | Expo apps and offline, meal planner and pantry, OCR import, nutrition, forks and change requests, kitchen profiles, timing telemetry, donations | Placeholder epics |
| **v1.x** and later | [v1.x: Commons and beyond](https://github.com/richard-berg/honest-onions/milestone/4) | Public commons with SSR pages, canonical curation, index-only crawl, GitHub mirror, voice and video, multiple cooks | Placeholder epics; beyond that, the [v2+ backlog](product-requirements.md#v2-backlog-track-dont-build-in-v1) |

**Phase R priorities (operator, 2026-10-23):**
- **P0:** R4 close-out.
- **P1:** format spec and conformance (required for publishing packages); the R5 scheduler; the R3 conversion spike.
- **P2:** R8 diff/merge, R7 taxonomy, R10 lexicon, converters, package publication, and the legal brief.
- **P3:** competitor teardown, outreach, the essay, and trademarks.

## How the Project is used

See [project conventions](operator-guide.md#how-the-project-is-used).

## Decision log

See the [decision log](decision-log.md).

## Working mode

See the [operator guide](operator-guide.md#working-mode).

## Done so far
- **Concept interview, domain model v0, technical design v0, competitor landscape, academic prior-art review** (2026-10-11).
- **R4a schema adoption** (2026-10-11):
  - our own JSON format;
  - JCS plus canonicalization rules;
  - `sha-256:<hex>` ids;
  - a JSON-LD projection;
  - JSON-only authoring;
  - UCUM unit codes;
  - inline edges.

  See [schema-adoption](research/schema-adoption.md). The YAML probes are in `fixtures/probes-yaml/`.
- **R4b composition corpus and first engine pieces** (2026-10-11 to 2026-10-14, operator-reviewed). The operator confirmed or revised the notation and composition rules; answers are in each fixture's `expect.resolved` and the [domain model](domain-model.md).
  - **Fixtures:** whipped cream, staples, buttermilk, pie dough (H1), stock (H2), and the dinner menu (H3).
  - **Code:** the TS workspace with `@honestonions/recipe-schema` (MIT) and `@honestonions/engines` (MPL-2.0), and the `pnpm hon` CLI.
- **R4c fixtures drafted** (2026-10-15): pasta night (F1), marinades and braises (F2), baking pan geometry (F3), and an L0 raw import (F4). Their reviews are in the [R4 close-out epic](https://github.com/richard-berg/honest-onions/issues/1).
- **R9 naming** (2026-10-11):
  - the name is Honest Onions;
  - honestonions.org is registered;
  - the repo, packages and format id are renamed.

  Trademark and domain checks remain ([epic](https://github.com/richard-berg/honest-onions/issues/87)).
