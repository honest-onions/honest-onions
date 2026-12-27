# Configure models and clients

For operators using the [agent sandbox](README.md).

## Model setup (first run, inside the container)

Pi is a **managed install** (pi.dev's installer: the latest release, with its dependencies pinned), on the `honest-onions-pi-home` volume. The first create installs it; after that, upgrade with `pi update`, and the upgrade survives rebuilds. The guard extension's API was checked against 1.6.1 and 1.7.0. After an upgrade, check that the guard still refuses a harmless command, such as `cat fixtures/recipes/plated.json`. A one-shot run does it without saving a session:
```bash
pi -e ./.pi/extensions/guard/index.ts --no-session --model "openrouter/deepseek/deepseek-v4.1-flash-1017" \
  --thinking off --tools bash,read -p "Run: cat fixtures/recipes/plated.json"
```
It should report the guard's refusal. Never test the guard with a refused command that would do harm if it ran, such as a force-push.

Pi talks to OpenRouter. The scripts default to the `deepseek-flash-latest` alias (override with `PI_MODEL`, `PI_DRIVER_MODEL`, `PI_BUILD_MODEL`, or `PI_REVIEW_MODEL`); pin dated or versioned IDs in `~/.pi/agent/settings.json` when you want an ad-hoc session to stay fixed mid-epic. Put settings in `~/.pi/agent/settings.json`, which is on the persisted `honest-onions-pi-home` volume, not in the repo:

```json
{
  "defaultProvider": "openrouter",
  "defaultModel": "deepseek/deepseek-v4.1-flash-1017",
  "enabledModels": [
    "openrouter/deepseek/deepseek-v4.1-flash-1017",
    "openrouter/deepseek/deepseek-v4-pro-0813"
  ]
}
```

- Ctrl+P switches models. Start with Flash on small briefed issues (it built Tactus #58 end to end for about $0.21), and switch to Pro when it loops or plans badly.
- **Caching through OpenRouter.** Cheap input depends on DeepSeek's prompt cache, which you only get when OpenRouter routes to DeepSeek's own endpoint. If Pi's cache-miss notices fire on every turn, set DeepSeek as the preferred provider in your OpenRouter account settings.
- `pi --list-models deepseek` shows what's available after a Pi upgrade.

## Antigravity CLI (`agy`)

`agy` is installed into `/home/vscode/.gemini/bin/agy` on the `honest-onions-gemini-home` volume (`/home/vscode/.gemini`), which persists the binary, settings, conversations, and fallback credentials across rebuilds. `/home/vscode/.gemini/bin` is on `PATH` via `remoteEnv`.

- First create installs `agy` with the official Unix installer (`https://antigravity.google/cli/install.sh --dir /home/vscode/.gemini/bin`).
- Rebuilds run `/home/vscode/.gemini/bin/agy update` (keeping the existing binary with a warning if the update fails). `agy` also self-updates in the background during regular runs, and `agy update` works on demand.
- Sign in once inside the container with `agy login --no-browser` (there is no browser inside the container). Note that the container does not run a Secret Service / D-Bus keyring by default, so without one `agy` uses file-based credential fallback under `~/.gemini` (or `GEMINI_API_KEY` / `AGY_ADC_AUTH=true`).

## Codex CLI

The devcontainer installs or upgrades Codex from OpenAI's latest stable npm release on each creation or rebuild. The CLI, settings, and sessions live on the `honest-onions-codex-home` volume (`~/.codex`).

For an existing container, run **Dev Containers: Rebuild Container**, then run `codex` in a container terminal and sign in when prompted.
