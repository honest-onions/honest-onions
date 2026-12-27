# Run and merge agent builds

For operators using the [agent sandbox](README.md).

## Unattended runs

`pnpm pi:runs <issue> [<issue> …]` builds briefed issues with nobody at the keyboard, one issue after another: one attempt, and one retry if the build fails (`--attempts 2` by default), each `pi -p` with `.pi/prompts/build.md`, in its own git worktree (`~/runs/<issue>-<unique>-<k>`, branch `pi/<issue>-<id>`). Run it in a terminal in this container with VS Code attached (git and `gh` borrow its credentials). Attempts never push; the runner pushes the one that passes as `pi/<issue>-<id>` and opens its PR (`--no-push` to skip that).
- **The guard refuses instead of asking.** It lets a protected edit through only when the edit's text is exactly the brief's fenced text (`.pi/extensions/guard/brief.ts`), so a well-hardened brief needs no one, and anything else ends that attempt with a STOP.
- When an attempt has finished (or hit `--timeout-min 45`), it's checked with `pnpm verify --all`, twice if the first run fails, since tests time out on a busy machine. It passes with one commit, a passing verify, and no question. If it failed, the retry starts afresh from the same commit, told why; if it stopped with a question, there's no retry until someone answers it. The summary (`~/.pi/agent/runs/<issue>-<time>/summary.txt`, with each attempt's final message beside it as `<k>.out`) links the PR, or says what to do next. Merge green PRs in batches with `pnpm agent:merge` on the host; it checks each against its brief first (`scripts/review-check.ts`) and says when a strong-model batch review is due.
- Sessions are in `~/.pi/agent/sessions/runs/<issue>/`, for `review-build`.
- **Several issues:** `pnpm pi:runs 140 141 142`. Each branches from `origin/main` as it was when that issue started, so two issues that touch the same files conflict at merge: `agent:merge` holds the second; rebuild it once the first is on `main`.
- It exits 0 when every issue got a passing build, 1 when one didn't, and 2 for a wrong command line.

| Option | Default | |
|---|---|---|
| `--attempts <n>` | 2 | The most attempts per issue. `1` means no retry. |
| `--model <id>` | `deepseek-flash-latest` (`PI_BUILD_MODEL`, else `PI_MODEL`) | The model, as `<provider/model>`. |
| `--fresh-eyes` | | Publish the passing commit on a unique GitHub branch, then review that SHA in a separate detached worktree before opening the PR. Incompatible with `--no-push`. |
| `--timeout-min <n>` | 45 | Stops an attempt after this many minutes. |
| `--no-push` | | Leaves the passing build on its local branch, with no PR. |
| `--dry-run` | | Prints the prompt without running Pi. |

- A SPEC QUESTION in an attempt's `<k>.out` goes to `/fix-spec <issue>` in Claude Code on the host; once the fixed spec is on `main`, run the retry with `--attempts 1`.
- Pi model defaults: builds use `PI_BUILD_MODEL`, else `PI_MODEL`, else `deepseek-flash-latest`; fresh-eyes reviews use `PI_REVIEW_MODEL`, else `PI_MODEL`, else `deepseek-flash-latest`. Commits use the harness-and-model identity (`pi-deepseek-flash@honestonions.org` with the default).


**Don't rebuild the container mid-build.** Pi resumes the session afterwards, but its environment (tools, credentials) can differ from what the session started with. If you must, start Pi again in a new terminal.

**To start fresh** (for example, the clone is in a bad state): close the container window, then remove the container and its workspace volume in PowerShell on the host, and reopen. Any unpushed work in the clone is lost. Docker won't delete a volume while any container uses it, even a stopped one.
```powershell
docker rm -f (docker ps -aq --filter "label=devcontainer.local_folder=c:\Code\honest-onions")
docker volume rm honest-onions-agent-workspace
```

**What VS Code forwards, and what that means:**
- **Your git credentials:** intended, as described in [setup](README.md).
- **Your `.gitconfig`:** harmless. The clone sets its own commit identity ("Honest Onions agent (Pi)"), so you can tell agent commits from yours. The copy includes the host's `gh auth setup-git` lines (setup step 3), which point git at `gh.exe` and made every pull and push print two `'C:\Program Files\GitHub CLI\gh.exe' auth git-credential …: not found` lines into agents' output. `postAttachCommand` removes those sections from the container's `~/.gitconfig` on every attach; VS Code's helper (in `/etc/gitconfig` and `~/.gitconfig`) stays. If the lines come back, check `git config --show-origin --get-regexp credential`.
- **Your SSH agent, with every key it has loaded.** The container hides it (`SSH_AUTH_SOCK` is empty; git uses HTTPS). Check once per rebuild: `ssh-add -l` inside the container should say it can't connect. If it lists keys, the override didn't take. Before opening the container, empty the host agent (`ssh-add -D`, and reload your keys afterward) or stop the Windows `ssh-agent` service.
- **VS Code's own integration with the container** (extensions running there, the `code` CLI). Treat VS Code as a convenience, not as a security boundary. What the container guarantees is that Pi only ever sees the clone.

Don't `/login` inside the container: a saved key (`~/.pi/agent/auth.json`) takes precedence over `OPENROUTER_API_KEY`, and usage would land on that key instead. Pi on the host keeps its own `/login` key for ad-hoc work.

## Merging
`pnpm agent:merge` merges every open `pi/<n>-<id>` PR, in order, whose CI is green, that has no conflict, and that matches its brief, as one squashed commit, and sets the issue Done. It prints a HOLD line, with the reasons, for each one it leaves. Then it says how many builds have landed since the last strong-model review.
- `--dry-run` prints what it would merge, and merges nothing.
- `--drive-prs` also merges the driver's own green PRs (`drive/<n>`), which have no brief to check. It leaves drafts, conflicts, and any PR that is labeled, or whose issue is labeled, `needs-operator`, `needs-review`, or `external`. `drive.sh` uses it while Claude's usage limit lasts.
- `--review-due` merges nothing and prints only the last review's commit (or `start`) when 10 builds have landed since, else nothing. `drive.sh` uses it.
