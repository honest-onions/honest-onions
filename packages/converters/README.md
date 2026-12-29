# @honestonions/converters

Converters between other recipe formats and the recipe graph format (MIT).

## URL import

`pageRecipe(html)` selects the first schema.org Recipe in JSON-LD. When there is none, it reads the first
inline microdata Recipe. Pass the returned recipe and source details to `fromSchemaOrg` for the same private
L0 conversion. An incomplete Recipe keeps its conversion error. Fields from different recipes never merge.

The microdata reader recognizes `itemscope` with an HTTP or HTTPS schema.org Recipe `itemtype`. It reads
`itemprop` text, `meta` content, `time` datetime and `data` or `meter` value. It keeps name, author and publisher
(including Person and Organization names), yield, durations, ingredient lines and instructions in document
order. HowToStep and HowToSection use the same fields as JSON-LD. Mark each ingredient separately.

This is a bounded inline reader. Use explicit closing tags for non-void elements inside the Recipe, with
at most 128 open elements including the Recipe. It skips scripts, styles, templates and unrelated scopes.
It does not resolve `itemref`, repair malformed HTML, run scripts or follow links.

## Cooklang

`toCooklang(implementation, { products, equipmentTypes })` writes [Cooklang](https://cooklang.org/docs/spec/) with the
[cooklang-rs](https://github.com/cooklang/cooklang-rs/blob/main/extensions.md) step references
(`@&(~1)dough{}`) for the edges between steps. `fromCooklang(text, { retrieved })` reads Cooklang into an L1
bundle. Both are written from the public syntax; nothing is borrowed from Cooklang's code.
Pass Products for human-readable ingredient names. Both directions use the shipped equipment types by default. Supply `equipmentTypes` to use a different catalog. Import resolves slugs and aliases to stored IDs and keeps unfamiliar cookware local.

### What doesn't survive export

| In the recipe graph | In Cooklang |
|---|---|
| Edges between steps | A step reference; which output port it took is only in the reference's name |
| Split and remainder amounts on edges | The ingredient's whole amount, at its first mention |
| `use` of a pinned recipe | A recipe reference by Implementation id (`@./pie-dough{}`); Version, binds, choices, hold, and `step` are lost |
| Choices | The default option only |
| Parameters and scaling rules | The default amounts; per-unit rates ("1 cup per guest") are left out |
| Compound amounts ("1 cup + 2 tbsp") | Words |
| A fixed `per_batch` amount | Words such as "1 per box batch", imported as a note |
| Endpoints, attention, duration tables, control edges | Lost; a fixed duration becomes timers |
| Storage, yields, losses, conversions, provenance | Lost |
| Equipment size, settings, and which step uses which slot | Each kind of cookware once, at first use |
| `@ # ~` and braces in prose | Rewritten as words |

### What import doesn't read

- Techniques are always `step`, and a timed step is `active`: Cooklang states neither.
- A step's food can be taken once; a second reference to it only orders the steps.
- A recipe reference becomes a plain ingredient with a note, not a `use`: the text doesn't say which Version.
- Amounts in words ("a pinch") become a note. Section references (`@&(=2)`), aliases' hidden names, the hidden
  and new modifiers, and timer names are dropped.
- Front matter is read as flat `key: value` lines; only `title` and `servings` are used.
