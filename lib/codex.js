// Parser for Codex rollouts: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl and ~/.codex/archived_sessions/*.jsonl(.zst)
const fs = require('fs');
const path = require('path');
const os = require('os');
const { findRefs, addRefs, newSession, addTool, addSkill, addPlugin, addTokens, clip, finish, readLines } = require('./common');

const ROOT = path.join(os.homedir(), '.codex');

function listSessionFiles() {
  const out = [];
  const walk = (dir, archived) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, archived);
      else if (/\.jsonl(\.zst)?$/.test(e.name)) out.push({ file: p, archived });
    }
  };
  walk(path.join(ROOT, 'sessions'), false);
  walk(path.join(ROOT, 'archived_sessions'), true);
  return out;
}

function threadNames() {
  const names = {};
  try {
    readLines(path.join(ROOT, 'session_index.jsonl'), d => { if (d.id && d.thread_name) names[d.id] = d.thread_name; });
  } catch {}
  return names;
}

const SKILL_RE = /([^\s'"`;|&()<>]*\/([^/\s'"`;|&()<>]+)\/SKILL\.md)/g;

function skillFromPath(p) {
  const name = path.basename(path.dirname(p));
  let plugin = null, source = 'user';
  const m = /\/plugins\/cache\/([^/]+)\/([^/]+)\//.exec(p);
  if (m) { plugin = m[2]; source = `plugin (${m[1]})`; }
  else if (p.includes('/.codex/skills/.system/')) source = 'system';
  else if (p.includes('/.agents/skills/')) source = 'user (~/.agents)';
  else if (p.includes('/.codex/skills/')) source = 'user (~/.codex)';
  else if (!p.startsWith('/')) source = 'relative path';
  return { name, plugin, source };
}

function contentText(content) {
  if (!Array.isArray(content)) return typeof content === 'string' ? content : '';
  return content.map(c => c.text ?? (c.type === 'local_image' || c.type === 'image' ? `[image: ${c.path || ''}]` : '')).filter(Boolean).join('\n');
}

function parse(file, { trace = false, archived = false, names = {} } = {}) {
  const s = newSession('codex', null, file);
  s.archived = archived;
  let meta = null;
  let startOrdinal = null;
  let turn = 0;
  const seenResp = new Set();
  const callById = new Map();
  const skillsThisTurn = new Set();
  let model = null;
  let aborted = 0;

  const ev = (e) => { if (trace) s.trace.push(e); };
  const tool = (name, at, input, extra = {}) => {
    addTool(s, name);
    const e = { kind: 'tool', at, turn, name, input, ...extra };
    ev(e);
    return e;
  };

  readLines(file, (d) => {
    const p = d.payload || {};
    if (d.type === 'session_meta') {
      if (!meta) {
        meta = p;
        s.id = p.id;
        s.cwd = p.cwd;
        s.version = p.cli_version;
        s.entrypoint = p.originator;
        s.threadSource = p.thread_source;
        s.parentId = p.parent_thread_id || null;
        s.agentPath = p.agent_path || p.source?.subagent?.thread_spawn?.agent_path || null;
        s.agentNickname = p.agent_nickname || p.source?.subagent?.thread_spawn?.agent_nickname || null;
        if (p.thread_source === 'guardian_review' || p.source?.subagent?.other === 'guardian') s.kind = 'guardian';
        else if (p.thread_source === 'subagent' || p.source?.subagent) s.kind = 'subagent';
        if (p.subagent_history_start_ordinal != null) startOrdinal = p.subagent_history_start_ordinal;
        if (p.git?.branch) s.gitBranch = p.git.branch;
      }
      return;
    }
    // skip history inherited from a parent thread
    if (startOrdinal != null && d.ordinal != null && d.ordinal < startOrdinal) return;
    if (p.thread_id && meta && p.thread_id !== meta.id) return;

    if (d.timestamp) {
      if (!s.startedAt || d.timestamp < s.startedAt) s.startedAt = d.timestamp;
      if (!s.endedAt || d.timestamp > s.endedAt) s.endedAt = d.timestamp;
    }

    if (d.type === 'token_usage_record') {
      const key = p.response_id || d.ordinal;
      if (seenResp.has(key)) return;
      seenResp.add(key);
      const u = p.usage || {};
      const cached = u.cached_input_tokens || 0;
      if (p.model) s.models.add(p.model);
      addTokens(s, {
        input: Math.max((u.input_tokens || 0) - cached, 0),
        cacheRead: cached,
        cacheWrite: u.cache_write_input_tokens || 0,
        output: u.output_tokens || 0,
        reasoning: u.reasoning_output_tokens || 0,
      }, p.model || model, turn);
      s.apiCalls++;
      return;
    }

    if (d.type === 'event_msg') {
      if (p.type === 'thread_settings_applied') {
        model = p.thread_settings?.model || model;
        if (p.thread_settings?.reasoning_effort) s.modes.add('effort: ' + p.thread_settings.reasoning_effort);
        if (p.thread_settings?.approval_policy) s.modes.add('approval: ' + p.thread_settings.approval_policy);
      } else if (p.type === 'turn_aborted') {
        aborted++;
        ev({ kind: 'error', at: d.timestamp, turn, text: `Turn aborted (${p.reason || 'unknown'})` });
      } else if (p.type === 'error') {
        s.errors++;
        ev({ kind: 'error', at: d.timestamp, turn, text: p.message || 'Error' });
      } else if (p.type === 'item_completed') {
        handleItem(p.item || {}, d.timestamp, p);
      }
      return;
    }

    if (d.type === 'compacted') { s.compactions++; ev({ kind: 'compaction', at: d.timestamp, turn, text: 'Context compacted' }); return; }

    if (d.type === 'realtime_item' && p.type === 'transcript_segment') {
      const text = p.text || p.transcript || p.segment?.text;
      if (text) ev({ kind: p.role === 'assistant' ? 'assistant' : 'user', at: d.timestamp, turn, text: '🎙 ' + text });
      return;
    }

    if (d.type === 'response_item') {
      if (p.type === 'function_call' && !['js', 'sleep', 'untrusted_input', 'exec'].includes(p.name)) {
        let args = p.arguments;
        try { args = JSON.parse(args); } catch {}
        const e = tool(p.namespace ? `${p.namespace}.${p.name}` : p.name, d.timestamp, args);
        if (p.name === 'spawn_agent') { e.kind = 'subagent'; e.text = `spawn_agent: ${args?.agent_path || args?.name || args?.task_name || ''}`; }
        callById.set(p.call_id, e);
      } else if (p.type === 'function_call_output') {
        const e = callById.get(p.call_id);
        if (e && trace) e.output = clip(contentText(p.output) || (typeof p.output === 'string' ? p.output : JSON.stringify(p.output)), 6000);
      } else if (p.type === 'agent_message') {
        ev({ kind: 'system', at: d.timestamp, turn, text: 'Inter-agent message: ' + clip(contentText(p.content) || JSON.stringify(p).slice(0, 2000), 4000) });
      }
    }
  });

  function handleItem(it, at) {
    switch (it.type) {
      case 'UserMessage': {
        const text = contentText(it.content);
        turn++;
        s.turns++;
        skillsThisTurn.clear();
        const shown = (/## My request:\n([\s\S]*)$/.exec(text) || [])[1] || text;
        if (!s.firstPrompt) s.firstPrompt = clip(shown.trim(), 300);
        ev({ kind: 'user', at, turn, text: clip(text, 20000) });
        break;
      }
      case 'AgentMessage': {
        const text = contentText(it.content);
        if (text.trim()) ev({ kind: 'assistant', at, turn, text: clip(text, 20000), phase: it.phase });
        break;
      }
      case 'Reasoning': {
        const text = [...(it.summary_text || []), ...(it.raw_content || [])].map(x => typeof x === 'string' ? x : x.text).filter(Boolean).join('\n');
        if (text.trim()) ev({ kind: 'thinking', at, turn, text: clip(text, 20000) });
        break;
      }
      case 'CommandExecution': {
        const cmd = Array.isArray(it.command) ? it.command[it.command.length - 1] : String(it.command || '');
        const isErr = it.exit_code != null && it.exit_code !== 0;
        if (isErr) s.toolErrors++;
        const shellEv = tool('shell', at, { command: clip(cmd, 8000), cwd: it.cwd }, { output: trace ? clip(it.aggregated_output, 6000) : undefined, isError: isErr, exitCode: it.exit_code });
        const refs = findRefs([cmd, ...(it.parsed_cmd || []).map(pc => pc.path).filter(Boolean)]);
        if (refs.length) {
          addRefs(s, refs, { via: 'shell', at, turn });
          shellEv.kind = 'reference';
          shellEv.refs = refs;
        }
        for (const m of cmd.matchAll(SKILL_RE)) {
          const info = skillFromPath(m[1]);
          if (skillsThisTurn.has(info.name)) continue;
          skillsThisTurn.add(info.name);
          addSkill(s, { name: info.name, via: `read SKILL.md · ${info.source}`, at, turn, path: m[1], plugin: info.plugin });
          ev({ kind: 'skill', at, turn, name: info.name, text: `Skill loaded: ${info.name}${info.plugin ? ` (plugin: ${info.plugin})` : ''}`, detail: m[1] });
        }
        break;
      }
      case 'McpToolCall': {
        const server = it.server === 'codex_apps' ? `${String(it.tool).split('.')[0]} (app)` : it.server;
        s.mcpServers[server] = (s.mcpServers[server] || 0) + 1;
        const name = `${it.server}.${it.tool}`;
        if (it.pluginId) addPlugin(s, it.pluginId.split('@')[0], 'tool', name);
        const isErr = !!it.result?.isError || it.status === 'failed';
        if (isErr) s.toolErrors++;
        let args = it.arguments;
        tool(name, at, args, { output: trace ? clip(contentText(it.result?.content) || JSON.stringify(it.result ?? it.error ?? ''), 6000) : undefined, isError: isErr });
        break;
      }
      case 'DynamicToolCall': {
        const name = `${it.namespace}.${it.tool}`;
        tool(name, at, it.arguments, { output: trace ? clip(contentText(it.content_items), 6000) : undefined });
        break;
      }
      case 'Extension': {
        const name = it.kind || 'extension';
        const { type, id, kind, results, ...input } = it;
        tool(name, at, input, { output: trace && results ? clip(results.map(r => [r.domain, r.title, r.snippet].filter(Boolean).join(' — ')).join('\n'), 6000) : undefined });
        break;
      }
      case 'FileChange': {
        const files = Object.entries(it.changes || {}).map(([f, c]) => `${c.type} ${f}`);
        tool('apply_patch', at, { files }, { output: trace ? clip(Object.entries(it.changes || {}).map(([f, c]) => `--- ${c.type} ${f}\n${c.unified_diff || c.content || ''}`).join('\n\n'), 6000) : undefined });
        break;
      }
      case 'ImageView':
        tool('view_image', at, { path: it.path });
        break;
      case 'SubAgentActivity':
        if (it.kind === 'started') ev({ kind: 'subagent', at, turn, name: 'subagent', text: `Subagent started: ${it.agent_path || it.agent_thread_id}`, childId: it.agent_thread_id });
        break;
      case 'ContextCompaction':
        s.compactions++;
        ev({ kind: 'compaction', at, turn, text: 'Context compacted' });
        break;
    }
  }

  s.aborted = aborted;
  if (!s.id) s.id = path.basename(file).replace(/\.jsonl(\.zst)?$/, '');
  s.title = names[s.id] || (s.kind === 'guardian' ? 'Auto-review (guardian)' : s.agentPath ? `Subagent ${s.agentPath}${s.agentNickname ? ' · ' + s.agentNickname : ''}` : null);
  s.project = s.cwd;
  delete s._agentCalls;
  return finish(s);
}

module.exports = { listSessionFiles, parse, threadNames, ROOT };
