# Check usage and costs

For operators using the [agent sandbox](README.md).

## Usage

`pnpm pi:usage` reports cost, tokens, and cache-hit rate per issue, model, and day, from Pi's session logs (`--since YYYY-MM-DD` for calls from that UTC date on, `--all` for every project on the machine). Container sessions live on the `honest-onions-pi-home` volume, so run it inside the container. It counts unattended builds by the issue they built. If the cache-hit rate drops sharply, something changed the prompt prefix (for example, an edit to `AGENTS.md`), or OpenRouter is routing away from DeepSeek.

The strong-model half of each issue's cost (hardening, review, spec fixes) is `pnpm claude:usage` (`--since YYYY-MM-DD` for sessions from that UTC date on): Claude Code's own cost per session, with the issues each session wrote to. On the host it reads your sessions, in the container the driver's. The dollars are list prices; on a plan they show relative use, not a bill.

**For a strong-model review of a build,** copy the session log out on the host: `docker cp <container>:/home/vscode/.pi/agent/sessions <scratch dir>` (`docker ps` names the container).
