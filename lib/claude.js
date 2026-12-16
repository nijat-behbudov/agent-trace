// Parser for Claude Code session transcripts: ~/.claude/projects/<project>/<sessionId>.jsonl
// Subagents live in ~/.claude/projects/<project>/<sessionId>/subagents/agent-<id>.jsonl (+ .meta.json)
const fs = require('fs');
const path = require('path');
const os = require('os');
const { findRefs, addRefs, applyTruncation, newSession, addTool, addSkill, addPlugin, addTokens, clip, finish, readLines } = require('./common');

const ROOT = path.join(os.homedir(), '.claude', 'projects');

const BUILTIN_COMMANDS = new Set(['model', 'mcp', 'compact', 'autocompact', 'clear', 'context', 'login', 'logout', 'teleport',
  'skills', 'config', 'cost', 'help', 'init', 'memory', 'permissions', 'resume', 'status', 'doctor', 'agents', 'hooks',
  'ide', 'plugin', 'plugins', 'review', 'export', 'fast', 'vim', 'theme', 'exit', 'rewind', 'usage', 'add-dir', 'bashes',
  'statusline', 'terminal-setup', 'upgrade', 'privacy-settings', 'release-notes', 'feedback', 'bug', 'pr-comments', 'output-style']);

function listSessionFiles() {
  const out = [];
  if (!fs.existsSync(ROOT)) return out;
  for (const proj of fs.readdirSync(ROOT)) {
    const dir = path.join(ROOT, proj);
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.isFile() && e.name.endsWith('.jsonl')) out.push({ file: path.join(dir, e.name), project: proj });
    }
  }
  return out;
}

function listSubagentFiles(sessionFile) {
  const dir = path.join(sessionFile.replace(/\.jsonl$/, ''), 'subagents');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => {
    const file = path.join(dir, f);
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/, '.meta.json'), 'utf8')); } catch {}
    return { file, meta };
  });
}

// Plugin name from a tool name such as mcp__plugin_unity-live-view_unity-live-view__open_live_view
function pluginFromTool(name) {
  const m = /^mcp__plugin_([^_]+(?:-[^_]+)*)_/.exec(name);
  return m ? m[1] : null;
}
function mcpServerFromTool(name) {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  if (!m) return null;
  let server = m[1];
  const p = /^plugin_(.+)$/.exec(server);
  if (p) server = p[1];
  return server;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(c => c.type === 'text' ? c.text : c.type === 'image' ? '[image]' : '').filter(Boolean).join('\n');
}

function isRealUserPrompt(d, text) {
  if (d.isMeta || d.isCompactSummary || d.isVisibleInTranscriptOnly) return false;
  if (!text || !text.trim()) return false;
  if (/^<(local-command-stdout|local-command-caveat|command-name|task-notification|system-reminder|bash-input|bash-stdout)/.test(text.trim())) return false;
  if (text.startsWith('[Request interrupted')) return false;
  return true;
}

function parse(file, { trace = false } = {}) {
  const s = newSession('claude', path.basename(file, '.jsonl'), file);
  s.project = null;
  const seenMsg = new Map(); // message.id -> usage counted
  const toolById = new Map();
  const skillToolIds = new Set();
  let pendingCommand = null;
  let turn = 0;
  let lastCost = null;

  const ev = (e) => { if (trace) s.trace.push(e); };

  readLines(file, (d) => {
    const t = d.type;
    if (d.timestamp) {
      if (!s.startedAt || d.timestamp < s.startedAt) s.startedAt = d.timestamp;
      if (!s.endedAt || d.timestamp > s.endedAt) s.endedAt = d.timestamp;
    }
    if (d.cwd && !s.cwd) s.cwd = d.cwd;
    if (d.gitBranch && d.gitBranch !== 'HEAD') s.gitBranch = d.gitBranch;
    if (d.version) s.version = d.version;
    if (d.entrypoint) s.entrypoint = d.entrypoint;

    if (t === 'custom-title' && d.customTitle) s.title = d.customTitle;
    else if (t === 'ai-title' && d.aiTitle && !s._customTitle) s.aiTitle = d.aiTitle;
    else if (t === 'summary' && d.summary && !s.aiTitle) s.aiTitle = d.summary;
    else if (t === 'cost-state') lastCost = d;
    else if (t === 'mode' && d.mode) s.modes.add(d.mode);

    if (t === 'system') {
      if (d.subtype === 'compact_boundary') {
        s.compactions++;
        ev({ kind: 'compaction', at: d.timestamp, turn, text: `Conversation compacted (${d.compactMetadata?.trigger || 'manual'}; ${fmtK(d.compactMetadata?.preTokens)} → ${fmtK(d.compactMetadata?.postTokens)} tokens)` });
      } else if (d.subtype === 'api_error') {
        s.errors++;
        ev({ kind: 'error', at: d.timestamp, turn, text: d.error?.formatted || d.error?.message || 'API error' });
      } else if (d.subtype === 'model_refusal_no_fallback' || d.subtype === 'informational') {
        ev({ kind: 'system', at: d.timestamp, turn, text: d.content || d.apiRefusalExplanation || d.subtype });
      }
      return;
    }

    if (t === 'attachment') {
      const a = d.attachment || {};
      if (a.type === 'model' && a.identity?.modelId) s.models.add(a.identity.modelId);
      if (a.type === 'read_truncation_notice' && toolById.get(a.toolUseID)?.refs) applyTruncation(toolById.get(a.toolUseID).refs, a.banner);
      if (a.type === 'skill_mention' && a.skillName) ev({ kind: 'system', at: d.timestamp, turn, text: `User mentioned skill: ${a.skillName}` });
      return;
    }

    const m = d.message;
    if (!m || typeof m !== 'object') return;

    if (t === 'user') {
      const content = m.content;
      // tool results
      if (Array.isArray(content)) {
        for (const c of content) {
          if (c.type === 'tool_result') {
            const tool = toolById.get(c.tool_use_id);
            const out = typeof c.content === 'string' ? c.content : textOf(c.content);
            if (c.is_error) { s.toolErrors++; if (tool) tool.isError = true; }
            if (tool && trace) tool.output = clip(out, 6000);
          }
        }
      }
      const text = textOf(content);
      // slash commands
      const cmd = /<command-name>\/?([^<]+)<\/command-name>/.exec(text || '');
      if (cmd) {
        const name = cmd[1].trim();
        const args = (/<command-args>([\s\S]*?)<\/command-args>/.exec(text) || [])[1] || '';
        s.commands[name] = (s.commands[name] || 0) + 1;
        pendingCommand = name;
        ev({ kind: 'command', at: d.timestamp, turn, name: '/' + name, text: args.trim() });
        if (!BUILTIN_COMMANDS.has(name)) {
          turn++; s.turns++;
          if (!s.firstPrompt) s.firstPrompt = clip(`/${name} ${args}`.trim(), 300);
        }
        return;
      }
      // skill body loaded by a slash command (user-invoked skill)
      if (/^Base directory for this skill: (.+)/.test(text || '')) {
        const dir = /^Base directory for this skill: (.+)/.exec(text)[1].trim();
        const name = pendingCommand || path.basename(dir);
        if (pendingCommand && !BUILTIN_COMMANDS.has(pendingCommand)) {
          addSkill(s, { name, via: 'slash command', at: d.timestamp, turn, path: dir, plugin: name.includes(':') ? name.split(':')[0] : pluginFromPath(dir) });
          ev({ kind: 'skill', at: d.timestamp, turn, name, text: `Skill loaded via /${name}`, detail: dir });
        }
        pendingCommand = null;
        return;
      }
      if (isRealUserPrompt(d, text)) {
        turn++;
        s.turns++;
        if (!s.firstPrompt) s.firstPrompt = clip(text, 300);
        ev({ kind: 'user', at: d.timestamp, turn, text: clip(text, 20000) });
      }
      return;
    }

    if (t === 'assistant') {
      if (m.model && m.model !== '<synthetic>') s.models.add(m.model);
      const u = m.usage;
      if (u && m.id && !seenMsg.has(m.id)) {
        seenMsg.set(m.id, true);
        const tok = {
          input: u.input_tokens || 0,
          output: u.output_tokens || 0,
          cacheRead: u.cache_read_input_tokens || 0,
          cacheWrite: u.cache_creation_input_tokens || 0,
          reasoning: u.output_tokens_details?.thinking_tokens || 0,
        };
        addTokens(s, tok, m.model, turn);
        s.apiCalls++;
      }
      if (d.attributionSkill) s.skillAttributedMsgs[d.attributionSkill] = (s.skillAttributedMsgs[d.attributionSkill] || 0) + 1;
      for (const c of (Array.isArray(m.content) ? m.content : [])) {
        if (c.type === 'text' && c.text?.trim()) {
          ev({ kind: 'assistant', at: d.timestamp, turn, text: clip(c.text, 20000), model: m.model });
        } else if (c.type === 'thinking' && c.thinking?.trim()) {
          ev({ kind: 'thinking', at: d.timestamp, turn, text: clip(c.thinking, 20000) });
        } else if (c.type === 'tool_use') {
          const name = c.name;
          addTool(s, name);
          const server = mcpServerFromTool(name);
          if (server) s.mcpServers[server] = (s.mcpServers[server] || 0) + 1;
          const plugin = pluginFromTool(name);
          if (plugin) addPlugin(s, plugin, 'tool', name);
          const e = { kind: 'tool', at: d.timestamp, turn, name, input: clipInput(c.input), id: c.id };
          if (name === 'Skill') {
            const skill = c.input?.skill || c.input?.name || 'unknown';
            skillToolIds.add(c.id);
            addSkill(s, { name: skill, via: 'Skill tool', at: d.timestamp, turn, args: c.input?.args, plugin: skill.includes(':') ? skill.split(':')[0] : null });
            e.kind = 'skill';
            e.text = `Skill invoked by the model: ${skill}`;
          }
          if (name === 'Agent' || name === 'Task') {
            e.kind = 'subagent';
            e.text = `${c.input?.subagent_type || 'agent'}: ${c.input?.description || ''}`;
            s._agentCalls.set(c.id, { description: c.input?.description, type: c.input?.subagent_type });
          }
          const refs = name === 'Skill' ? [] : findRefs(c.input, { tool: name });
          if (refs.length) {
            addRefs(s, refs, { via: name, at: d.timestamp, turn });
            if (e.kind === 'tool') e.kind = 'reference';
            e.refs = refs;
          }
          toolById.set(c.id, e);
          ev(e);
        }
      }
    }
  });

  if (lastCost) {
    s.costUSD = lastCost.totalCostUSD;
    s.linesAdded = lastCost.totalLinesAdded;
    s.linesRemoved = lastCost.totalLinesRemoved;
  }
  if (!s.title) s.title = s.aiTitle || null;
  // custom-title.json alongside the session dir
  try {
    const ct = JSON.parse(fs.readFileSync(path.join(file.replace(/\.jsonl$/, ''), 'custom-title.json'), 'utf8'));
    if (ct.customTitle || ct.title) s.title = ct.customTitle || ct.title;
  } catch {}
  s.project = s.cwd;

  // subagents
  for (const { file: sf, meta } of listSubagentFiles(file)) {
    const sub = parse(sf, { trace });
    const link = s._agentCalls.get(meta.toolUseId) || {};
    s.subagents.push({
      id: path.basename(sf, '.jsonl'),
      type: meta.agentType || link.type || 'agent',
      description: meta.description || link.description || sub.firstPrompt,
      model: meta.model || [...sub.models][0],
      tokens: sub.tokens,
      toolCalls: sub.toolCalls,
      tools: sub.tools,
      skills: sub.skills,
      references: sub.references,
      durationMs: sub.durationMs,
      toolUseId: meta.toolUseId,
      trace: trace ? sub.trace : undefined,
    });
    // roll subagent usage into session totals
    for (const k of Object.keys(s.tokensInclSub)) s.tokensInclSub[k] += sub.tokens[k] || 0;
    for (const sk of sub.skills) addSkill(s, { ...sk, via: sk.via + ' (in subagent)' });
    for (const r of sub.references) s.references.push({ ...r, via: r.via + ' (in subagent)', inSubagent: true });
    for (const [p, v] of Object.entries(sub.plugins)) for (const it of v.items) addPlugin(s, p, v.kinds[0], it);
  }
  delete s._agentCalls;
  return finish(s);
}

function pluginFromPath(p) {
  const m = /plugins\/(?:cache|marketplaces)\/[^/]+\/([^/]+)\//.exec(p || '');
  return m ? m[1] : null;
}
function clipInput(input) {
  if (!input) return input;
  const s = JSON.stringify(input);
  if (s.length <= 8000) return input;
  return { _truncated: clip(s, 8000) };
}
function fmtK(n) { return n == null ? '?' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n); }

module.exports = { listSessionFiles, parse, ROOT };
