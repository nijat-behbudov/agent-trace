# Agent Trace

A local web app for observing your **Claude Code** and **Codex** sessions as agent traces. Switch between the two agents, browse your conversations, and open any session to see what the agent actually did.

Everything runs on your machine: the server reads your local session files and binds to `127.0.0.1` only. Nothing is uploaded anywhere.

## Quick start

Requires **Node.js 22.15+** (for built-in zstd, used to read archived Codex sessions). No `npm install` needed: there are no dependencies.

```bash
git clone <this repo>
cd agent-trace
npm start            # or: node server.js --port 4321
```

Then open http://localhost:4321.

### Keep it running (macOS)

To start it at login and restart it if it crashes, install a launchd agent. It only listens on `127.0.0.1` and uses ~50 MB of RAM when idle.

```bash
cd agent-trace && mkdir -p logs
cat > ~/Library/LaunchAgents/com.$USER.agent-trace.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.$USER.agent-trace</string>
  <key>ProgramArguments</key><array><string>$(which node)</string><string>$PWD/server.js</string></array>
  <key>WorkingDirectory</key><string>$PWD</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>$PWD/logs/server.log</string>
  <key>StandardErrorPath</key><string>$PWD/logs/server.err.log</string>
</dict></plist>
EOF
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.$USER.agent-trace.plist
```

- Restart after `git pull`: `launchctl kickstart -k gui/$(id -u)/com.$USER.agent-trace`
- Stop and remove: `launchctl bootout gui/$(id -u)/com.$USER.agent-trace && rm ~/Library/LaunchAgents/com.$USER.agent-trace.plist`

## What you get

**Per session**
- Turns, model calls, total tokens (input, output, cache reads/writes, reasoning), cost (Claude Code only), duration
- **Skills called**: every skill invocation, how it was triggered, which plugin it came from, and the turn it happened in
- **References called**: which `references/` folders and files under a skill the agent read, grouped skill → folder → file. Useful for router-style skills such as `using-unity`, where the real guidance lives in `references/<topic>/`
- Tools called, plugins used, MCP servers and connectors, slash commands
- Tokens-per-turn chart (click a bar to jump to that turn)
- Subagents (Claude) and sub-threads such as auto-review and spawned agents (Codex), with their own traces
- **Full vs partial reads** of each reference file: `● full`, `◐ partial` (with the line range, % of the file, and a bar showing which part was read), `⌕ searched`, `▫ listed`
- A full **trace timeline**: user prompts, assistant messages, thinking, tool calls with input and output, skill loads, reference reads, compactions and errors. Toggle each event type on or off, click the target icon (◎) on a pill to show just that type (for example only Skills or only References), or search the trace

**Overview** (for each agent): totals, tokens per day, skill usage across sessions, reference folders read, plugins, top tools, MCP servers, tokens by model, and projects.

## Where the data comes from

| Agent | Files read |
|---|---|
| Claude Code | `~/.claude/projects/<project>/<session>.jsonl`, plus `<session>/subagents/*.jsonl` |
| Codex | `~/.codex/sessions/**/rollout-*.jsonl`, `~/.codex/archived_sessions/*.jsonl.zst`, `~/.codex/session_index.jsonl` (thread titles) |

Parsed summaries are cached in memory by file modification time. Hit **Refresh** to pick up new sessions.

## How skills and references are detected

The two agents log skills differently, so some of this is inferred:

- **Claude Code skills**: the model's `Skill` tool calls, plus skills you invoke with a slash command. The plugin comes from the `plugin:skill` name or from `mcp__plugin_<name>_…` tool names.
- **Codex skills**: Codex has no skill tool, so a skill counts as used when the agent reads its `SKILL.md`. The plugin comes from the path (`~/.codex/plugins/cache/<marketplace>/<plugin>/…`).
- **References**: any tool call (Read, Bash, Grep, Glob, or a Codex shell command) whose input mentions `…/skills/<skill>/references/…`. `..` segments are resolved and shell brace lists like `{a,b}.md` are expanded.

**Full vs partial reads**: each reference read is judged from the command that touched the file. `cat` (and Claude's `Read` with no `offset`/`limit`) counts as full. `head -N`, `tail`, `sed -n 'a,bp'`, `awk 'NR…'`, `cat … | head`, and `Read` with `offset`/`limit` count as partial. Claude Code's notice for a long file it cut off ("showing lines 1–1105 of 1393") also counts as partial. `grep`/`rg` counts as a search, `ls`/`find` as a listing. Line ranges are compared with the file's current line count on disk, so `head -200` on a 150-line file correctly shows as full. If the plugin has been updated since the session, the file on disk may differ from the one the agent read.

Limitations:
- If the agent `cd`s into a skill folder and then reads a relative path, the read isn't detected.
- Reading a file shows the agent looked at it, not that it followed it.
- Codex encrypts its reasoning, so its thinking is usually empty.
- Codex records no cost.

## Layout

```
server.js          HTTP server and JSON API (/api/sessions, /api/session, /api/overview)
lib/claude.js      Claude Code transcript parser
lib/codex.js       Codex rollout parser
lib/common.js      Shared session model, skill-reference detection, file reading
lib/store.js       Summary cache, Codex thread linking, overview aggregation
public/            Frontend (vanilla JS, no build step)
```

Both transcript formats are internal and change between versions. If something stops showing up after an agent update, the parsers in `lib/` are where to look.
