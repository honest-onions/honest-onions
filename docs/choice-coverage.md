# Choice and merge acceptance cases

Implementation handoff for [#961](https://github.com/honest-onions/honest-onions/issues/961) and [#43](https://github.com/honest-onions/honest-onions/issues/43). The [choice results](domain-model.md#choice-results) and [merge rules](domain-model.md#change-requests-prs) are settled. These are tests to add as support lands. Recipe Graph 1.0 and the checked-in Versions still exercise legacy behavior.

## Two test suites

1. Keep the existing graphs, canonical bytes, IDs, Locks, saved parent paths and recorded Cooks as regression inputs. Read and replay without rewriting. Include an optional choice with literal option names `include` and `omit`, both historical decisions at one path and a saved preference changed after cooking. A deliberate conversion creates a new Version. Report changes to paths, defaults and allowed options in interface diff.
2. Build equivalent new examples using only `choice`. Test authoring through the UI and the saved graph separately. For each option compare the expanded dependencies, quantities, decisions and their source, shopping, allergens, equipment and scheduled tasks. Check that shared work runs once, unused private work disappears and a shared ingredient needed elsewhere survives. Compare default allergens and the union over all alternatives separately. Check parent override, cook pick, preference and default in descending priority, nested prompts, shared batches and replay.

## Recipe cases

| Fixture | Assertions for new graphs |
|---|---|
| [Baking](../fixtures/recipes/baking.json) | One coat decision. Include draws cake and ground crumbs once. Omit routes `chill` to `temper`, with no crumbs, grinding, processor reservation or coating. Neither partial combination is selectable. |
| [Pie dough](../fixtures/recipes/pie-dough.json) | Run the [#74 method cases](domain-model.md#inline-choice-subgraphs). Skipping browning returns `unload.shell` with its port intact. Omit the pinned cream without sugar or sweetening work. Test cream alone and sweetened cream where offered. Omit the chocolate drizzle as a unit and retain the set pie. |
| [Whipped cream](../fixtures/recipes/whipped-cream.json) | Exercise bound and unbound open inputs, absent garnish and each named garnish. Skipping bowl chilling leaves whisking runnable without an unmet `after`, cold equipment effects or chill time. Including it enforces the dependency. Test the progressive state split separately. |
| [Buttermilk](../fixtures/recipes/buttermilk.json) and [jollof](../fixtures/recipes/jollof.json) | Toggle independent ingredients singly, together and all off. In particular check the allergen difference with crayfish. Preserve amounts for remaining draws. |
| [Stock](../fixtures/recipes/stock.json) and [plated food](../fixtures/recipes/plated.json) | Test herbs and chopping together. An absent lime draw leaves the shared finishing work intact. |
| [Complex](../fixtures/recipes/complex.json) | Omit greens independently. Cross the baby-roots state cases below with mushrooms, lemon and oil selected and omitted. |

Validate **all** alternatives before selection. Reject missing defaults, invalid output ports or state, ambiguous identity, absence at a required draw, cycles, private references across branches and missing child Locks even on inactive branches. Permit repeated local IDs scoped to different alternatives. Check exact Lock keys for pinned options and nested pins, no Lock for purchases, and lineage across extraction and inlining. Editing an inactive alternative or its child resolution changes the Version. Selecting one leaves the Version and Lock unchanged.

## Order conflicts to resolve before implementation

- **State guards.** In [expand.ts](../packages/engines/src/core/expand.ts) both skip paths follow the first input. For baby roots, `parcooked` skips `steam` and `season` and must yield `shock`. For `steamed` run both and yield `season`. Permute each input list, including steam water first and seasoning first. For cream, `pourable` skips `high` and returns `medium`. Soft and stiff run the guarded step. No state change adds a cook prompt. One possible design is a state-selected region with explicit results. Guard notation remains open.
- **Timing.** [amountIn and yieldOf](../packages/engines/src/core/timing.ts) can pick different quantities after a reorder. Test two comparable quantities, a draw with incompatible units, a prior step with multiple inputs, a measured port, a missing measure and a progressive split. Require stable linear and batched durations, including overhead. How the author identifies the quantity remains open.
- **Order versus identity.** Permute distinct draws and retain every occurrence of repeated draws. Compare execution separately from canonical bytes. When sequence matters, assert the dependency between distinct steps. Never sort saved arrays to implement this rule.

## Merge cases

Extend the [fork fixture](../fixtures/history/fork-with-upstream.json) in tests. Exercise both branch orders for merge and the actual receiving direction for compatibility.

- Insert milk and eggs independently before the same legacy optional or guarded step. Require an order conflict. Keep deterministic additions elsewhere, competing placement conflicts and deliberate repeated draws (#953). With explicit choices, merge independent branch edits and conflict on competing result edits. Verify topology after deletion and refactor.
- For the same pin changed on both sides, test a compatible descendant, a descendant changing yield or adding an allergen, unavailable comparison and divergent histories. Only the first auto-selects. Repeat for choice options. Never splice a pin to another resolution. Test a switch to purchase.
- Retain both F5 outcomes. Resolve the sugar conflict both ways. The yield change still requires acknowledgement. Test a draft different from both heads, a Lock-only change, affected parents, an unavailable resolution, and changing a trial choice after review. Recompute comparison and acknowledgement for the actual draft. Keep checks independent of write permission.
- With fridge storage retained, compare an absent maximum (three days imputed) to two, three and four days in both directions. Only shortening breaks. Show which side was imputed. Test adding or losing the whole condition separately.
