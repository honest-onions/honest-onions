# R2 — How recipe managers work in the kitchen

**Web findings · 2026-12-27 · [#92](https://github.com/richard-berg/honest-onions/issues/92)**

Companion to the [competitor landscape](competitor-landscape.md). [#93](https://github.com/richard-berg/honest-onions/issues/93) covers mobile separately.

**What to borrow first (*Proposed*).** Keep the chosen scale and progress when moving between recipe details and focus mode. Let the cook see what changed in the steps and the shopping list before committing to a plan. The clearest failure case came from RecipeSage. At 1.5×, a range in the ingredient list changed from 3.5–4 cups to 5.25–6 cups, while a step still called for 3.5 cups.

## Web test

✅ **Browser** records actions and visible results in fresh headless Edge sessions with Playwright at 1360 × 900. ✅ **Docs** records what the linked project pages said. Both are dated 2026-12-27 throughout. ⚠️ marks a limit or open question. Shared demos and their contents can change.

The original test made two servings from 4 g mint and 200 ml water in a jug, with a two-minute steep. Try three servings, follow the steps, start the wait, then plan dinner and check what to buy. That gives a useful cross-check of 6 g, 300 ml and the same two minutes.

Only the Cooklang playground ran the sample through scaling. I entered the same recipe as schema.org JSON in both shared demos and stopped before submitting it. I used existing public recipes for the remaining checks, aiming for the same 1.5× change. No shared records were edited, no personal accounts were used and screenshots stayed private. Write requests were blocked during shared-demo recipe tests. Results below describe what was visible before saving.

**For the mobile comparison (#93).** Reuse the two-to-three serving test where possible. Check whether the wait survives locking the phone, whether returning to the recipe preserves progress and whether the shopping list shows the three-serving amounts. These questions remain open on the web.

## Mealie

✅ **Browser** · [Public demo](https://demo.mealie.io/) · nightly

- **Import review.** From Create → Import, I followed the raw-data link and pasted the sample into the [HTML or JSON form](https://demo.mealie.io/g/home/r/create/html). The form offered a source URL, tag and category switches, staying in edit mode and parsing ingredients after import. The next action was Create. ⚠️ I couldn't inspect the parser's result before creating a record.
- **Scaling.** On a [four-serving recipe](https://demo.mealie.io/g/home/r/tarte-thon-tomate-et-moutarde-la-meilleure-recette), I clicked the serving count, entered six and pressed Enter. A quantity of 1 became 1½ and 20 cl became 30 cl. Cook Mode retained all three changes. On another four-serving recipe, the badge lacked the edit icon and clicking it didn't open the editor. ⚠️ The reason for the difference is unknown.
- **Focus and timers.** Cook Mode put ingredient checkboxes beside numbered cards and left the sidebar visible. On a [second recipe](https://demo.mealie.io/g/home/r/lemon-dill-baked-salmon-with-avocado-feta), clicking the instruction containing a 10–12 minute range collapsed the card to its heading. ⚠️ No countdown appeared there. Another demo entry opened with a missing-instructions warning where the first step should have been.
- **Shopping and planning.** Add to List offered existing lists, Show All and New List. Add to Plan opened a calendar with Dinner selected and an option for the whole week. The planner offered weeks and days. ⚠️ Whether either destination retains the six-serving override is untested.

✅ **Docs** · The [FAQ](https://mealie.io/documentation/getting-started/faq/) explains why import review matters. Raw text can remain in the note field. Parsing separates amounts, units and foods, with a chance to resolve missing matches before saving. Without that structure, scaling and combining shopping lines can give surprising results.

## Tandoor

✅ **Browser** · [Demo from the project docs](https://docs.tandoor.dev/) · 2.7.12

- **Import review.** Import → JSON/HTML → Next accepted the sample in a text area. The wizard showed Image, Keywords, Steps and Save ahead. ⚠️ Stopped before Load. The stage names don't establish what the parser extracts or what can be corrected.
- **Focus and timers.** On [demo recipe 126772](https://app.tandoor.dev/recipe/126772), Steps Overview switched from ingredients grouped by step to one summary. Below it, each step paired checkboxes with instructions. Checking off step one collapsed its contents and brought step two up. The header separated two minutes of work from twelve minutes of waiting. ⚠️ No dedicated focus view or startable timer surfaced in this recipe or its action menu.
- **Scaling and shopping.** The serving dialog offered ±, half, double and reset. In a disconnected browser I changed four to six. The count changed but a 100 g line still read 100 g. The offline shopping view then reported a fetch error. I repeated the change **in the online Add to Shopping preview** with two presses of +. The heading changed to six servings while the rows still showed 100 g and 70 g after four seconds. ⚠️ This leaves the eventual purchase amounts open. The preview alone didn't tell me whether to expect 150 g and 105 g.
- **Meal planning.** Add to Plan opened a form with date, time, meal type, servings, household and an option to add to shopping. The planner showed several weeks with multiple entries on a day. I stopped before Create.

✅ **Docs** · [Shopping](https://docs.tandoor.dev/features/shopping/) also describes adding recipes from the plan. [Templating](https://docs.tandoor.dev/features/templating/) lets authors insert a step ingredient's amount into instructions so it scales. The reference uses its position in that step.

## RecipeSage

✅ **Browser** · [Public Discover](https://recipesage.com/app/discover) · web menu showed v4.1.6

- **Access and scaling.** The main site offered signup and login. Discover worked signed out. On a [public recipe](https://recipesage.com/app/discover/ecd91f71-86fb-4302-8a63-8b5974e7b38f), I opened the scale link below the ingredients, entered 1.5 and applied it. The list updated, including the range above. A quantity in the instructions stayed literal. The dialog also offered presets, an ingredient picker and units.
- **Focus and timers.** Options → Enter Cook Mode hid the surrounding navigation and enlarged the two columns. The top bar kept the multiplier visible. Clicking the ten-minute duration struck through the entire instruction. Closing Cook Mode preserved both the strike and 1.5×. ⚠️ That click didn't start a timer. Background alerts and persistence across sessions are untested.

✅ **Docs** · The following workflows come from the user guide. ⚠️ I couldn't test them signed out.

- [Creating and editing](https://docs.recipesage.com/docs/tutorials/recipes/edit-recipe/) describes autofill into a new recipe's fields. The guide warns that multi-recipe pages can mix results and recommends checking extracted nutrition before saving.
- [Recipe details](https://docs.recipesage.com/docs/tutorials/recipes/recipe-details/) describes scaling by yield or by the amount of one ingredient. Only recognized, bold amounts scale. Shopping requires an existing list and lets the cook deselect items. Planning requires an existing plan, then a calendar day and meal.

### RecipeSage hosting and contributions

✅ **Browser** · I switched tabs on the [contribution form](https://recipesage.com/app/contribute). These were suggested amounts, with a custom field. I didn't proceed to payment.

| Monthly | Yearly | One-time |
|---|---|---|
| $1, $5, $10 | $12, $50, $100 | $15, $50, $100 |

✅ **Docs** · [Pricing](https://recipesage.com/pricing/) describes optional contributions toward servers and image hosting. The [contributor guide](https://docs.recipesage.com/docs/tutorials/contributing/) says recipes, plans and lists are unlimited. URL autofill rises from 7 to 70 per day and images from 1 to 10 per recipe. The form says benefits last while a recurring contribution is active or for one year after a one-time contribution.

⚠️ **Cost recovery is unknown.** The form, pricing page, guide and public searches yielded no hosting bill, donor count or contribution totals for a comparable period. Presets can't establish revenue or break-even. Use the limits as a product precedent and leave cost recovery out of our hosting assumptions.

## Cooklang

✅ **Browser** · [Playground](https://cooklang.github.io/cooklang-rs/) · a395487

I replaced the example with the mint test, using `servings: 2` and `~steep{2%minutes}`. Preview showed two steps, the jug and both ingredients. Clicking + once updated both the list and the inline amounts to 6 g and 300 ml. The timer stayed at two minutes. Full parse showed `scalable: false` on the timer.

I then removed the timer unit. The preview still rendered a clock and the number 2. Opening the warning pointed to the missing unit on line 7. **A credible preview can hide an incomplete parse.** Clicking the valid timer in Preview didn't show a countdown.

✅ **Docs** · These are [CookCLI commands](https://cooklang.org/cli/commands/) and conventions. ⚠️ No local CLI or server was run in this web-only pass.

- **Focus and timers.** The project's [timer guide](https://cooklang.org/blog/46-cooking-timers-in-recipes/) describes starting timers and hearing a chime in the CLI web server's cooking mode.
- **Import review.** [Import](https://cooklang.org/cli/commands/import/) supports inspecting raw output with `--skip-conversion`. The documented conversion to Cooklang needs an OpenAI API key. No conversion or review dialog was tested.
- **Scaling, planning and shopping.** [Recipe](https://cooklang.org/cli/commands/recipe/) accepts `--scale 1.5`. The [conventions](https://cooklang.org/docs/conventions/) distinguish a multiplier from a target serving count and experimental matching-unit yield scaling. A `.menu` uses sections for days and references for recipes. [Shopping List](https://cooklang.org/cli/commands/shopping-list/) expands references, combines like names and groups by aisle.

## Implications for Honest Onions (*Proposed*)

1. **Review what the importer couldn't recognize.** Show the original line next to parsed fields. Flag missing timer units and literal quantities that may disagree with the selected scale. Let the author fix one line without losing the preview.
2. **Keep one Cook across views.** Carry scale, choices, checked steps and running timers between overview and focus. Give starting a named wait and completing a step distinct controls. Keep active work free of automatic countdowns.
3. **Preview dinner and shopping together.** From a planned Cook, show servings, scaled needs and purchase quantities before adding to a shared list. Explain differences due to whole batches or purchase units. Let the cook exclude pantry items there.
