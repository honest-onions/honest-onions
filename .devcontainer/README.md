# Agent sandbox

For operators setting up the development container. See the [operator guide](../docs/operator-guide.md) for project policy and the command index.

Start every interactive editing session in a private worktree. From the launcher clone run `dir=$(bash scripts/agent-worktree.sh pi/41) && cd "$dir" && pnpm install --frozen-lockfile && pi` for issue 41. Use `bash scripts/agent-worktree.sh` for a general task. Verify the directory and branch on resume. GitHub is the only handoff. Never deploy or clean another session’s worktree.

Pi runs with no permission prompts, so cheap-model sessions run in this container. The container works in **its own clone** of the repo, on a Docker volume (`honest-onions-agent-workspace`), never in your host checkout. So Pi can't touch `C:\Code\honest-onions` (which other sessions edit), your other files, or your cached credentials, and the Windows and Linux `node_modules` never collide. Work reaches the host through git: commit and push in the container, then pull on the host. `.pi/extensions/guard/` adds path and git guards on top. Unlike Tactus's container, it has no Docker engine inside: nothing here needs one.

## One-time setup (host)

1. Install Docker Desktop and VS Code's Dev Containers extension.
2. Create an OpenRouter key just for Honest Onions, with a credit limit, so usage is tracked per project and a runaway loop stops at the cap. Store it as the user environment variable `OPENROUTER_API_KEY_HONEST_ONIONS` (the operator names keys `<SERVICE>_<PROJECT>`, so each service's keys sort together). Restart VS Code completely so it sees the variable.
3. Make `gh` git's credential helper for github.com on the host: run `gh auth setup-git` once. (If you did this for Tactus, it's done: the setting is global.) Git for Windows ships Git Credential Manager as the system helper, and its token has only `repo`, `workflow`, `gist`, and `read:org`. Without this step the container gets that token, and `agent-queue.ps1` (which reads and sets the Project's Status) fails with `INSUFFICIENT_SCOPES`, as it did in Tactus #58's session. Your `gh` token also has `project`. To check, run `pwsh scripts/agent-queue.ps1 -Briefed` in the container: it should list issues, or say none are unblocked.

No GitHub token is configured. **The container uses the GitHub credentials VS Code forwards from the host**, through the host's git credential helper (your `gh` login, after step 3):
- git clones, pulls, and pushes through VS Code's forwarded helper;
- `gh` is a wrapper (`/usr/local/bin/gh`) that asks the same helper for `GH_TOKEN` on every call, so it works in Pi's non-interactive shells however the terminal was opened. Nothing is stored.

That's the operator's decision (2026-11-27, made for Tactus and kept here): reuse the general token. The work is safe in-repo, and rulesets protect `main`. The token also reaches your other private repos. If that ever matters, give the container a fine-grained token for this repo only, by setting `GH_TOKEN` in `remoteEnv`. It can't edit user-owned Projects, so you'd set Status by hand.

Because the credentials come from VS Code, **this container is VS Code-only**. With the `devcontainer` CLI, git and `gh` have no credentials (they fail fast; `GIT_TERMINAL_PROMPT=0`).

## Each session

1. In VS Code on the host checkout, run **"Dev Containers: Reopen in Container"**. The first time, it builds the image, clones the repo into the volume, and runs `pnpm install`; that takes a few minutes. Later attaches are quick.
2. Start Pi in a new worktree as shown above and run `/issue <n>` there.
3. `/issue` pushes branch `pi/<n>-<id>` and opens a PR without waiting; nothing reaches `main` until you merge.

## Unattended runs

[Run and merge agent builds](builds.md#unattended-runs)

Runner options include `--attempts`, `--dry-run`, `--fresh-eyes`, `--model`, `--no-push` and `--timeout-min`.

Verification uses `--all`. The troubleshooting examples also use `--filter`, `--get-regexp` and `--show-origin`.

## Merging

[Run and merge agent builds](builds.md#merging)

Option index — `--drive-prs`, `--dry-run`, `--review-due`

## Driving M0 (roadmap D7)

[Run the backlog driver](driver.md#driving-m0-roadmap-d7)

Option index — `--agent`, `--allow-pi-specs`, `--drive-prs`, `--driver`, `--label`, `--parallel`, `--review-due`, `--workflow`, `DRIVE_AGENT`, `DRIVE_ALLOW_PI_SPECS`, `DRIVE_DRIVER`, `DRIVE_MAX_USD`, `DRIVE_MODEL`, `DRIVE_PARALLEL`, `DRIVE_REVIEW_MODEL`

## Bakeoffs (roadmap D10)

[Compare models](bakeoffs.md#bakeoffs-roadmap-d10)

Option index — `--builder`, `--count`, `--dry-run`, `--harden`, `--issues`, `--keep`, `--list-models`, `--resume`, `--reviewer`, `--timeout-min`

### Harden bakeoffs

See [briefing comparisons](bakeoffs.md#harden-bakeoffs).

## Model setup (first run, inside the container)

[Configure models and clients](models.md#model-setup-first-run-inside-the-container)

Option index — `--list-models`, `--model`, `--no-session`, `--thinking`, `--tools`

## Antigravity CLI (`agy`)

[Configure models and clients](models.md#antigravity-cli-agy)

Option index — `--dir`, `--no-browser`

## Codex CLI

[Configure models and clients](models.md#codex-cli)

## Usage

[Check usage and costs](usage.md#usage)

Option index — `--all`, `--since`
