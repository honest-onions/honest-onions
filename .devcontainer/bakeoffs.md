# Compare models

For operators using the [agent sandbox](README.md).

## Bakeoffs (roadmap D10)
`pnpm bakeoff <model A> <model B>` has two models build the same 8 issues and says which did better. A model is `claude:<model>` or `pi:<provider/model>` (names: `pi --list-models <search>`), in any pairing:
```bash
pnpm bakeoff claude:sonnet pi:openrouter/deepseek/deepseek-v4.1-flash-1214
pnpm bakeoff claude:sonnet claude:opus
pnpm bakeoff pi:openrouter/deepseek/deepseek-v4.1-flash-1214 pi:openrouter/z-ai/glm-5.3
```

| Option | Default | |
|---|---|---|
| `--count <n>` | 8 | How many issues to build. |
| `--issues <a,b,…>` | | Your own choice of issues instead. Each needs a brief with provided tests. |
| `--reviewer <model>` | `claude:opus` | Who compares two passing builds. Best a model that isn't competing. |
| `--timeout-min <n>` | 45 | Stops an attempt, or a review, after this many minutes. |
| `--keep` | | Keeps the builds' folders in `~/runs/` to look at; otherwise only logs and patches stay. |
| `--dry-run` | | Lists the issues and builds nothing. |
| `--harden` | | Compares the two models at briefing instead (below). |
| `--builder <model>` | Pi's build model | With `--harden`: who builds both sides' briefs. |
| `--resume <results dir>` | | Carries on a bakeoff that stopped. Give no models: it has them. |

- **The issues** already landed, half of them built by Pi and half by the driver, and are replayed from the commit before. An issue that's still open starts from `origin/main`.
- **Each side** gets the same brief and prompt, one attempt, and one retry, then fails that issue. When both pass, the reviewer looks for bugs in both without being told whose is whose.
- **Results** are in `~/.claude/bakeoffs/<time>/report.md`: issues won, first-try passes, bugs, cost, and time. Claude's cost is the list price, which a plan doesn't bill; Pi's is what OpenRouter charged. Eight issues show a big difference, not a small one, and the report says how likely chance is.
- **Nothing is pushed.** It takes hours and uses the same Claude plan and CPU as the driver, so stop the driver first. If a model doesn't answer at the start, or hits a usage limit, it stops with exit code 1 and prints the `--resume` command. A wrong command line exits 2.

### Harden bakeoffs
`pnpm bakeoff --harden <model A> <model B>` compares two models at writing the Agent brief and its tests (`.claude/skills/harden-spec`), and says which did better.
```bash
pnpm bakeoff --harden claude:sonnet claude:opus
```
- **The issues** are the same as above, without their briefs, from the commit before their tests were written. `--issues` also takes an issue that was never briefed.
- **Each side** writes a brief and tests, with one retry. They're rejected if the brief or a `// Target:` line is missing, if it changed anything else, or if every test already passes before a build.
- **The builder** is one cheap model for both (`--builder`; `PI_BUILD_MODEL`, else `PI_MODEL`, else `deepseek-flash-latest`). A side whose brief it gets through wins over one it doesn't.
- **The reviewer** compares the two briefs, tests, and builds without being told whose is whose, and settles an issue where the builder passed both or neither.
