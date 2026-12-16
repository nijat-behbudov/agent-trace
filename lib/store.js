// Caches parsed session summaries keyed by file path + mtime + size so reloads are cheap.
const fs = require('fs');
const claude = require('./claude');
const codex = require('./codex');
const { summarize } = require('./common');

const cache = new Map(); // file -> { sig, summary }

function sig(file) {
  try {
    const st = fs.statSync(file);
    let extra = '';
    // Claude subagent dirs change without the main file changing
    if (file.endsWith('.jsonl') && !file.includes('/.codex/')) {
      try { extra = fs.statSync(file.replace(/\.jsonl$/, '') + '/subagents').mtimeMs; } catch {}
    }
    return `${st.mtimeMs}:${st.size}:${extra}`;
  } catch { return null; }
}

function summaries(provider) {
  const out = [];
  if (provider === 'claude') {
    for (const { file } of claude.listSessionFiles()) {
      const s = cached(file, () => claude.parse(file));
      if (s && (s.turns > 0 || s.apiCalls > 0)) out.push(s);
    }
  } else {
    const names = codex.threadNames();
    for (const { file, archived } of codex.listSessionFiles()) {
      const s = cached(file, () => codex.parse(file, { archived, names }));
      if (!s) continue;
      if (names[s.id] && s.title !== names[s.id]) s.title = names[s.id];
      out.push(s);
    }
    // link guardian/subagent threads to their parent
    const byId = new Map(out.map(s => [s.id, s]));
    for (const s of out) { s.children = []; s.tokensInclSub = { ...s.tokens }; }
    for (const s of out) {
      if (s.kind !== 'main' && s.parentId && byId.has(s.parentId)) {
        const p = byId.get(s.parentId);
        p.children.push(s);
        for (const k of Object.keys(p.tokensInclSub)) p.tokensInclSub[k] += s.tokens[k] || 0;
      }
    }
  }
  out.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  return out;
}

function cached(file, parseFn) {
  const g = sig(file);
  const hit = cache.get(file);
  if (hit && hit.sig === g) return hit.summary;
  let s;
  try { s = summarize(parseFn()); } catch (e) { console.error('parse failed', file, e.message); return null; }
  cache.set(file, { sig: g, summary: s });
  return s;
}

function listItem(s) {
  return {
    id: s.id, provider: s.provider, title: s.title, firstPrompt: s.firstPrompt, project: s.project,
    startedAt: s.startedAt, endedAt: s.endedAt, durationMs: s.durationMs,
    turns: s.turns, tokens: s.tokens.total, tokensInclSub: s.tokensInclSub.total, output: s.tokens.output,
    costUSD: s.costUSD, toolCalls: s.toolCalls, toolErrors: s.toolErrors,
    skills: [...new Set(s.skills.map(k => k.name))], plugins: Object.keys(s.plugins),
    refFolders: [...new Set((s.references || []).map(r => r.folder === '(root)' ? r.skill : `${r.skill}/${r.folder}`))],
    models: s.models, kind: s.kind, parentId: s.parentId, archived: s.archived,
    subagents: s.subagents.length + (s.children?.length || 0), compactions: s.compactions,
  };
}

function detail(provider, id) {
  const all = summaries(provider);
  const sum = all.find(s => s.id === id);
  if (!sum) return null;
  let full;
  if (provider === 'claude') full = claude.parse(sum.file, { trace: true });
  else full = codex.parse(sum.file, { trace: true, archived: sum.archived, names: codex.threadNames() });
  full.title = sum.title || full.title;
  full.tokensInclSub = sum.tokensInclSub;
  full.children = (sum.children || []).map(listItem).map((c, i) => ({ ...c, agentPath: sum.children[i].agentPath }));
  const parent = sum.parentId ? all.find(s => s.id === sum.parentId) : null;
  full.parent = parent ? { id: parent.id, title: parent.title || parent.firstPrompt } : null;
  return full;
}

function overview(provider) {
  const all = summaries(provider);
  const main = all.filter(s => s.kind === 'main');
  const o = {
    provider, sessions: main.length, threads: all.length,
    turns: 0, toolCalls: 0, toolErrors: 0, costUSD: 0, hasCost: false,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 },
    skills: {}, references: {}, tools: {}, plugins: {}, mcpServers: {}, models: {}, projects: {}, byDay: {},
  };
  for (const s of all) {
    for (const k of Object.keys(o.tokens)) o.tokens[k] += s.tokensInclSub?.[k] ?? s.tokens[k] ?? 0;
    // avoid double-counting Codex child tokens (already rolled into parent tokensInclSub)
    if (provider === 'codex' && s.kind !== 'main' && s.parentId && all.some(x => x.id === s.parentId)) {
      for (const k of Object.keys(o.tokens)) o.tokens[k] -= s.tokens[k] || 0;
    }
    o.toolCalls += s.toolCalls; o.toolErrors += s.toolErrors;
    if (s.kind === 'main') o.turns += s.turns;
    if (s.costUSD != null) { o.costUSD += s.costUSD; o.hasCost = true; }
    for (const [t, n] of Object.entries(s.tools)) o.tools[t] = (o.tools[t] || 0) + n;
    for (const sa of s.subagents || []) for (const [t, n] of Object.entries(sa.tools || {})) o.tools[t] = (o.tools[t] || 0) + n;
    const seenSkill = new Set();
    for (const sk of s.skills) {
      const r = o.skills[sk.name] || (o.skills[sk.name] = { count: 0, sessions: 0, plugin: sk.plugin, via: {} });
      r.count++;
      r.via[sk.via] = (r.via[sk.via] || 0) + 1;
      if (!seenSkill.has(sk.name)) { r.sessions++; seenSkill.add(sk.name); }
    }
    const seenRef = new Set();
    for (const ref of s.references || []) {
      const sk = o.references[ref.skill] || (o.references[ref.skill] = { count: 0, plugin: ref.plugin, folders: {} });
      sk.count++;
      const f = sk.folders[ref.folder] || (sk.folders[ref.folder] = { count: 0, sessions: 0, files: {} });
      f.count++;
      f.files[ref.file] = (f.files[ref.file] || 0) + 1;
      const key = ref.skill + '/' + ref.folder;
      if (!seenRef.has(key)) { f.sessions++; seenRef.add(key); }
    }
    for (const [p, v] of Object.entries(s.plugins)) {
      const r = o.plugins[p] || (o.plugins[p] = { count: 0, sessions: 0, items: [] });
      r.count += v.count; r.sessions++;
      for (const it of v.items) if (!r.items.includes(it)) r.items.push(it);
    }
    for (const [m, n] of Object.entries(s.mcpServers)) o.mcpServers[m] = (o.mcpServers[m] || 0) + n;
    for (const [m, v] of Object.entries(s.tokensByModel)) o.models[m] = (o.models[m] || 0) + v.total;
    if (s.kind === 'main' && s.project) o.projects[s.project] = (o.projects[s.project] || 0) + 1;
    if (s.startedAt) {
      const day = s.startedAt.slice(0, 10);
      const b = o.byDay[day] || (o.byDay[day] = { sessions: 0, tokens: 0 });
      if (s.kind === 'main') b.sessions++;
      b.tokens += s.tokens.total + (s.subagents || []).reduce((a, x) => a + (x.tokens?.total || 0), 0);
    }
  }
  return o;
}

module.exports = { summaries, detail, overview, listItem };
