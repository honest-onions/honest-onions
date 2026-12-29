// Optional integration cases for differences between exact and floating-point scores.
import { Implementation, localReferenceId } from "../../packages/recipe-schema/src/index.ts";
import { buildLibrary, expand } from "../../packages/engines/src/core/index.ts";
import { scheduleProblem } from "../../packages/engines/src/schedule/index.ts";
import { loadLexicon } from "../../packages/techniques/src/index.ts";
import { compare } from "./compare.mjs";

function singleTask(time, max, options) {
  const impl = Implementation.parse({
    id: "boil-water",
    produces: [{ port: "out", product: localReferenceId("p", "water") }],
    params: {},
    nodes: [
      { id: "boil", kind: "op", technique: localReferenceId("t", "boil"), text: "Boil.", time, storage: [{ max }] },
    ],
    outputs: { out: { from: "boil" } },
  });
  const lib = buildLibrary([{ format: "recipe-graph/1.0", implementations: [impl] }]);
  const exp = expand(lib, impl.id);
  const opts = { lexicon: loadLexicon(), ...options };
  const problem = scheduleProblem(exp, lib, opts);
  return (changes = {}) => compare({ ...problem, ...changes }, exp, lib, opts, process.argv[2]);
}

const overload = singleTask(
  {
    duration: "1275 s",
    attention: { class: "intermittent", poll_cost: "86 s", poll_every: "100 s" },
  },
  "0 s",
  { mode: "relaxed", serveBy: { out: -6 } },
);
const freshness = singleTask({ duration: "1 s", attention: "active" }, "7200 s", {
  mode: "jit",
  available: [[-3619, -3618]],
});
console.log(JSON.stringify([overload(), freshness(), freshness({ forcedWaitsAvailable: false })]));
