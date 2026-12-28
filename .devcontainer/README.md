# Interactive Linux development

Open this checkout with **Dev Containers: Reopen in Container** in VS Code.
The container installs Node 24, pnpm, GitHub CLI and Codex. It uses a separate Linux
clone in a Docker volume for each devcontainer ID. Your host edits and dependencies
are outside that clone. Rebuilding keeps the clone, worktrees and Codex home for that ID.

On first attach the container clones the public repository into the empty workspace.
Keep this launcher clone clean. Open a terminal there and start a private worktree
for each new change.

```sh
git fetch --no-write-fetch-head origin main &&
branch="agent/$(cat /proc/sys/kernel/random/uuid)" &&
dir="/worktrees/${branch#agent/}" &&
git worktree add --no-track -b "$branch" "$dir" origin/main &&
cd "$dir" &&
git rev-parse --show-toplevel HEAD &&
git branch --show-current &&
pnpm install --frozen-lockfile
```

Run [workspace checks](../CONTRIBUTING.md) inside the worktree. On resume,
check the directory and branch again. Use GitHub for handoffs.

VS Code may forward your Git credential helper. Use this container only for trusted
interactive development. No project API keys or private recipe volumes are required.
Keep private imports and cloud credentials outside this workspace. For unattended
work use Conductor's isolated environment.
