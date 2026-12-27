# Run the backlog driver

For operators using the [agent sandbox](README.md).

## Driving M0 (roadmap D7)
An autonomous session, the **driver**, works through the M0 issues without you: it briefs Agent issues and runs Pi on them (`pnpm pi:runs`), builds the Pair issues itself, merges green PRs (`pnpm agent:merge` and its own), and files what needs you. Each iteration is a fresh session, so context never fills up. A Claude driver runs `claude -p "/drive ..."` on Sonnet (`.claude/skills/drive`); a Pi driver runs `pi -p` with `.pi/prompts/drive.md` (which reads the same shared skill) on `PI_DRIVER_MODEL`, else `PI_MODEL`, else `deepseek-flash-latest`. Reviews run on Claude Opus in sessions of their own (roadmap D8). To watch it and find what needs you: [driving.md](driving.md).

**Once:** rebuild the container (it installs Claude Code and adds the `honest-onions-claude-home` and `honest-onions-state` volumes), then run `claude` in a container terminal and `/login` with your Claude account. The login lives on the volume, so it survives rebuilds. Pi uses its own login or `OPENROUTER_API_KEY`.

**Run it** in a VS Code terminal attached to the container (git and gh borrow VS Code's forwarded credentials, so the window must stay open):
```
pnpm drive                         # driver claude, agent pi (the default / old hybrid)
pnpm drive --driver claude --agent claude   # Claude Code subagents build, no briefs and no Pi
pnpm drive --driver pi --agent pi            # all-Pi: Claude reviews are queued for later
pnpm drive --driver pi --allow-pi-specs      # Pi driver may also write specs and briefs
touch ~/.honest-onions/drive/STOP            # stop after the current session
```

| Option or variable | Default | |
|---|---|---|
| `--driver claude\|pi` | `claude` | Who runs the driver loop. A Pi driver queues reviews for Claude, keeps specs and briefs read-only unless `--allow-pi-specs`, builds only code-shaped Pair issues, leaves failed builds and SPEC QUESTIONs for Claude or the operator, prefers Ready coding work over review work, and counts as one of the `--parallel` sessions. `--driver pi --agent claude` is refused. |
| `--agent pi\|claude` | `pi` | Who builds Agent issues: Pi from a brief, or Claude Code subagents straight from the issue. `--workflow hybrid\|claude` is the old name. |
| `--parallel <n>` | 2 | How many Agent issues build at once, 1 to 9. Each build runs the full checks, so watch the CPU as you raise it: tests time out on an overloaded machine. With `--agent claude`, more builds also use up your plan's limit sooner. A Pi driver counts as one of them, so it starts one fewer (at least one). |
| `--allow-pi-specs` | off | Lets a Pi driver write `specs/` and issue briefs (the guard refuses them otherwise). |
| `DRIVE_DRIVER` | `claude` | The same as `--driver`, as a variable. The option wins. |
| `DRIVE_AGENT` | `pi` | The same as `--agent`, as a variable. The option wins. |
| `DRIVE_PARALLEL` | `2` | The same as `--parallel`, as a variable. The option wins. |
| `DRIVE_ALLOW_PI_SPECS` | `0` | `1` is the same as `--allow-pi-specs`. |
| `DRIVE_MODEL` | `sonnet` | The Claude driver's model, and its subagents'. |
| `DRIVE_REVIEW_MODEL` | `opus` | The Claude model for the reviews between iterations. |
| `DRIVE_MAX_USD` | none | A spending cap per Claude session. It only applies when Claude Code is billed by API key, not to a plan. |
| `PI_MODEL` | `deepseek-flash-latest` | The default Pi model for the driver, Agent builds, and fresh-eyes reviews. |
| `PI_DRIVER_MODEL` | `PI_MODEL` | The Pi driver session's model. |
| `PI_BUILD_MODEL` | `PI_MODEL` | The Pi Agent build model (`pnpm pi:runs`). |
| `PI_REVIEW_MODEL` | `PI_MODEL` | The fresh-eyes Pi reviewer model. |

- **One driver at a time:** a second `pnpm drive` in this container exits 1 and leaves the first alone. To go faster, raise `--parallel`.
- **One attempt, one retry (D10):** an Agent issue that fails both is labeled `needs-review` for the Opus review.
- **Reviews:** in Claude driver mode, between iterations `drive.sh` runs `review-build` on Opus when 10 builds by Pi or the driver have landed since the last review (`node scripts/agent-merge.ts --review-due`), or when an issue is labeled `needs-review` (a build that failed twice). A review lands through its own PR. One that fails twice on the same scope is skipped until the scope changes: `drive.log` says so. A Pi driver **never** runs them: `review-queue.json` shows what is due, plus notes for any other oversight work it came across (`node scripts/drive-queue.ts list ~/.honest-onions/drive/review-queue.json`). It exits when nothing but reviews is left, and the next `--driver claude` run does them first, notes included. It also exits on a Pi outage, instead of sleeping through it.
- **Attribution:** commits use harness-and-model identities on `@honestonions.org`, e.g. `pi-deepseek-flash@honestonions.org` and `claude-opus@honestonions.org` (versions and `-latest` omitted). Pi fresh-eyes pre-PR reviews are cheap reviews, never full strong-model reviews, and never write `Reviewed-through:`.
- Logs and state are harness-neutral: `~/.honest-onions/drive/drive.log` (one line per session), `review-queue.json`, and one `<time>.log` transcript per session (`<time>-review.log` for reviews; Pi transcripts also stay under `~/.pi/agent/sessions/drive/`). They are on the `honest-onions-state` volume, so they survive a rebuild.
- It runs with permissions bypassed: the container is the sandbox, and `scripts/driver-guard.ts` (also imported by the Pi guard in driver mode) refuses pushes to `main`, force-pushes, operator-only `gh` calls, lint suppressions, piping `pnpm verify`, and other repositories. A Pi driver also can't change the harness, the golden data, or the format, nor specs and briefs without `--allow-pi-specs`: the guard checks what a branch changes when Pi pushes it, so the change is caught however it was made. That stops mistakes, not an adversary with a shell. Your general `gh` token still reaches your other repos for reads.
- **What it asks you:** issues labeled `needs-operator` (`gh issue list --label needs-operator`), each with a question, options, and a recommendation, plus the Operator-executor issues (`pwsh scripts/agent-queue.ps1 -Executor Operator`). It never waits on them; it works on something else.
- In Claude driver mode, when your usage limit is reached it waits until the limit resets (an hour, if the message gives no time) and tries again. Meanwhile, every 5 minutes, it merges green PRs (`agent:merge --drive-prs`) and, with `--agent pi`, starts briefed builds up to `--parallel` (`scripts/drive-wait.ts`). It starts only first builds, of a brief whose files no running build or open PR changes, and none for 6 hours after an OpenRouter outage. It touches nothing while `main`'s CI or its last deploy is red. Retries, held PRs, and `specs/` and `review/` PRs wait for Claude. When nothing is workable it waits up to 30 minutes, less if a running Pi build finishes.
