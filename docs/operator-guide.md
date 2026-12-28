# Operating Honest Onions

The [roadmap](roadmap.md) describes the phases. The [decision log](decision-log.md)
and [technical design](technical-design.md) explain product and architecture choices.

## How the Project is used

- Track work and its dependencies in the [Project](https://github.com/users/richard-berg/projects/2).
  Use GitHub's blocked-by relationships. Record format changes with `format-change`.
- Record decisions in the relevant design document. Keep unresolved proposals explicit.
- **Settled by use** (2026-10-31). Notation becomes settled when an engine or lint rule
  implements it or a reviewed fixture from a real source exercises it. Until then, mark it
  proposed and link the issue that will exercise it. Review [fixtures](fixture-authoring.md)
  with `pnpm hon check` and a source check.

## Working mode

Conductor assigns, isolates, verifies and reviews automated work. Use the
[development guide](../CONTRIBUTING.md) for local checks, [the devcontainer](../.devcontainer/README.md)
for interactive Linux work and [the repository rules](../AGENTS.md) for handoffs.
Integrate through independently reviewed PRs with required checks on the current revision.
Use engineering review for routine changes, including edits to tests, CI, docs,
guidance and dependencies. Evaluate what a change permits or exposes.

The operator decides unresolved product questions, changes to access or authority,
new external effects and material commitments. Publishing packages and operating the
[live service](runbook.md) require separate authorization. Keep the
[license map](../README.md#license) and local licenses aligned. Apply ADR-015 before distribution.
