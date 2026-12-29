# Explicit vessel assignments for a Cook

Use `planCookBatches` to check assignments for the Cook's selected expansion
and `shoppingListForCooks` to include [per-batch inputs](../../docs/spec/recipe-graph-1.md#68-consumables-per-batch)
in shopping. Both APIs are experimental.

The [liner example](test/per-batch.test.ts) packs 2.1 L of stock in two
containers. Each has a known usable fill of 1 L. The first container is
used again for the last 0.1 L. All three batches need liners.

```ts
import { type CookBatchBindings, planCookBatches } from "@honestonions/engines/core";
import { shoppingListForCooks } from "@honestonions/engines/scale";
import { parseQuantity } from "@honestonions/recipe-schema";

// Use this Cook's saved inventory, confirmation status, expansion and recipe library.
const usableCapacity = parseQuantity("1 L");
const batchBindings: CookBatchBindings = {
  registry,
  kitchen,
  confirmed,
  operations: new Map([
    [
      "pack",
      {
        slot: "box",
        from: "stock",
        assignments: [
          { batch: 1, row: 0, unit: 0, usableCapacity },
          { batch: 2, row: 0, unit: 1, usableCapacity },
          { batch: 3, row: 0, unit: 0, usableCapacity },
        ],
      },
    ],
  ]),
};
const plan = planCookBatches(exp, lib, batchBindings);
const shopping = shoppingListForCooks([{ cook: "lunch", exp, batchBindings }], lib, pantry);
```

- Set `confirmed` from the provenance of the Cook's resolved equipment snapshot.
  Use `false` for a fallback template or unknown provenance. Keep the original
  row order. The zero-based `row` selects a snapshot entry and `unit` selects
  a physical item within its `count`, also starting at zero. The item's `holds`
  value does not increase the number of items.
- Key each operation by expanded path. Its local `slot` must match the recipe's
  batch slot. `from` identifies a single scaled draw by expanded input path.
  A measured partial draw takes precedence over the whole input. An explicit
  quantity from a preceding operation works in comparable units. For a pinned
  sub-recipe the parent draws its selected portion, excluding surplus and other
  shares. Cross-dimension conversion requires an explicit after-measure.
  The selected output's conversion takes priority over Product facts for the
  measured state.
- A named port must exist on the selected output. For example, buying a
  prepared ingredient leaves its recipe's byproducts unavailable. When the
  ingredient is made, a byproduct needs its own draw in comparable units.
  A named operation output's declared quantity scales with the operation.
  If an operation has just one output, both `serve` and `serve.out` draw
  from that same quantity when the port is named `out`. With multiple
  outputs, name the port on each draw. An ambiguous draw leaves the
  affected ports unresolved.
- A [skipped operation](test/batch-draws.test.ts) forwards the scaled draw on
  its first input. An open input receives the amount bound by the parent.
  Each draw may use less than its supply. If the parent allocated 1 L, a
  child can use 500 mL. A 2 L draw exceeds that allocation even if a later
  step uses only 500 mL. A recipe that returns the same input unchanged
  must have enough of it in comparable units. A plain choice must supply
  a Product or ingredients. A step can measure its own draw from an
  unquantified pool.
- An overdraw, a missing source or an unresolved quantity leaves the rate
  unquantified and preserves pantry stock. As-needed draws, remainders,
  ranges, bounds, compounds and percentages remain unresolved.
- A scaled draw needs a single demand, scale default and applicable step
  size. Each selected conversion and the denominator of a rate must also
  give a single value. For example, a request for 1–2 L cannot establish
  one batch just because 1 L fits. These checks follow nested and shared
  makes. A fixed input taken whole still has a known amount. An open input
  returned unchanged must fit its original allocation even if the recipe
  labels that input as measured before preparation.
- The planner checks the selected input or output measure for both
  `quantity` and `scale` parameters. A Product's applicable `round_to`,
  including one inherited from a parent Product, needs a single positive
  increment. An uncertain increment on the food leaves the batch count
  unresolved. On a liner it leaves the written liner rate unquantified
  while the batch count and other known requirements remain available.
- For a [split supply](test/batch-splits.test.ts), the planner checks all
  active draws together after scaling, including steps without vessel
  assignments. Two 500 mL draws fit a fixed 1 L supply. Doubling both
  draws leaves both liner totals unresolved. If the available total
  cannot be established for a split, all affected draws stay unresolved.
  A forwarded portion counts once against its source. The steps sharing
  it must then fit within that portion. Separate makes and distinct
  output ports each have their own supply.
- Number the batches from one, with one assignment per full or partial batch.
  Supply the applicable usable limit for every assignment. The current planner
  requires the same positive, exact limit across the operation. Equivalent units
  such as 1 L and 1000 mL work. Nominal volume alone leaves the total unknown.
  Distinct items can work concurrently. The most uses of any one item give the
  minimum rounds, two in this example.
- Use `perBatch` for additional Cook requirements only. Recipe inputs are
  already included. Omitted operations and zero demand consume nothing.
  Inspect `issues` for gaps. Missing or invalid assignments leave the written
  rate on the shopping list without using pantry stock, even when only one
  available item fits. Supplying `batchBindings` replaces the lower-level
  `capacity` option for that Cook. `planCapacityBatches` still accepts
  precomputed requirements without inventory checks.

## Integration work

The app still needs to collect assignments and limits, save them and the
confirmation status with the private Cook snapshot, and supply them to grocery
calculations. Current snapshots alone cannot distinguish fallback templates
from confirmed inventory. The scheduler still needs to reserve actual items
across rounds and check occupancy through storage and service.

The guava example has no scaled measurement for the liquid before charging.
The carbonated output's yield and conversion cannot establish that demand.
The planner leaves the consumable total unresolved.
