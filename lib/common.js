const fs = require('fs');
const zlib = require('zlib');

function newSession(provider, id, file) {
  return {
    provider, id, file,
    title: null, firstPrompt: null, cwd: null, project: null, gitBranch: null, version: null, entrypoint: null,
    startedAt: null, endedAt: null, durationMs: 0,
    models: new Set(), modes: new Set(),
    turns: 0, apiCalls: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 },
    tokensInclSub: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 },
    tokensByModel: {},
    tokensByTurn: [],
    costUSD: null, linesAdded: null, linesRemoved: null,
    toolCalls: 0, toolErrors: 0, tools: {},
    skills: [], skillAttributedMsgs: {}, references: [],
    plugins: {}, mcpServers: {}, commands: {},
    subagents: [], children: [],
    errors: 0, compactions: 0,
    kind: 'main', parentId: null, archived: false,
    trace: [],
    _agentCalls: new Map(),
  };
}

function addTool(s, name) {
  s.toolCalls++;
  s.tools[name] = (s.tools[name] || 0) + 1;
}

function addSkill(s, sk) {
  s.skills.push(sk);
  if (sk.plugin) addPlugin(s, sk.plugin, 'skill', sk.name);
}

function addPlugin(s, plugin, kind, item) {
  const p = s.plugins[plugin] || (s.plugins[plugin] = { kinds: [], items: [], count: 0 });
  if (!p.kinds.includes(kind)) p.kinds.push(kind);
  if (!p.items.includes(item)) p.items.push(item);
  p.count++;
}

function addTokens(s, tok, model, turn) {
  tok.total = (tok.input || 0) + (tok.output || 0) + (tok.cacheRead || 0) + (tok.cacheWrite || 0);
  for (const k of Object.keys(s.tokens)) {
    s.tokens[k] += tok[k] || 0;
    s.tokensInclSub[k] += tok[k] || 0;
  }
  if (model) {
    const m = s.tokensByModel[model] || (s.tokensByModel[model] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, calls: 0 });
    for (const k of Object.keys(tok)) m[k] = (m[k] || 0) + (tok[k] || 0);
    m.calls++;
  }
  const t = Math.max(turn, 0);
  while (s.tokensByTurn.length <= t) s.tokensByTurn.push({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 });
  const b = s.tokensByTurn[t];
  b.input += tok.input || 0; b.output += tok.output || 0; b.cacheRead += tok.cacheRead || 0; b.cacheWrite += tok.cacheWrite || 0; b.calls++;
}

// ---- skill reference files (e.g. using-unity/references/<topic>/<topic>.md) ----
const REF_RE = /[^\s'"`;|&()<>=,]*\/skills\/[A-Za-z0-9_:-][A-Za-z0-9_.:-]*\/references(?:\/(?:\{[^}\s'"`]*\}|[^\s'"`;|&()<>,{])*)?/g;

// Expand shell brace groups: a/{b,c}.md -> [a/b.md, a/c.md]
function expandBraces(p) {
  const m = /\{([^{}]*)\}/.exec(p);
  if (!m || !m[1].includes(',')) return [p];
  return m[1].split(',').flatMap(alt => expandBraces(p.slice(0, m.index) + alt + p.slice(m.index + m[0].length)));
}

function collectStrings(v, out = []) {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach(x => collectStrings(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach(x => collectStrings(x, out));
  return out;
}

// Returns [{skill, folder, file, path, isDir, plugin}] for every skill reference path mentioned in `input`.
function findRefs(input) {
  const seen = new Set(), refs = [];
  for (const str of collectStrings(input)) {
    for (const m of str.matchAll(REF_RE)) for (const raw of expandBraces(m[0])) {
      let p = raw.replace(/[\\.:]+$/, '');
      p = require('path').posix.normalize(p);
      const mm = /\/skills\/([^/]+)\/references(?:\/(.*))?$/.exec(p);
      if (!mm) continue; // a ".." walked out of references/
      if (seen.has(p)) continue;
      seen.add(p);
      const rest = (mm[2] || '').replace(/\/+$/, '');
      const parts = rest ? rest.split('/') : [];
      const last = parts[parts.length - 1] || '';
      const isGlob = /[*?[{]/.test(rest);
      const isDir = !isGlob && !/\.[A-Za-z0-9]+$/.test(last);
      // folder = first segment when it is a sub-directory (router layout), else "(root)"
      const folder = parts.length > 1 || (isDir && parts.length === 1) ? parts[0] : '(root)';
      const file = folder === '(root)' ? (rest || '/') : (parts.slice(1).join('/') || '/');
      const pm = /\/plugins\/(?:cache|marketplaces)\/[^/]+\/([^/]+)\//.exec(p);
      refs.push({ skill: mm[1], folder, file, path: p, isDir, isGlob, plugin: pm ? pm[1] : null });
    }
  }
  return refs;
}

function addRefs(s, refs, extra) {
  for (const r of refs) s.references.push({ ...r, ...extra });
}

function clip(str, n) {
  if (str == null) return str;
  str = String(str);
  return str.length > n ? str.slice(0, n) + `\n… [${str.length - n} more chars]` : str;
}

function finish(s) {
  s.models = [...s.models];
  s.modes = [...s.modes];
  if (s.startedAt && s.endedAt) s.durationMs = Date.parse(s.endedAt) - Date.parse(s.startedAt);
  // drop an empty turn-0 bucket (tokens before the first prompt are rare)
  if (s.tokensByTurn[0] && !s.tokensByTurn[0].calls) s.tokensByTurn[0] = null;
  return s;
}

function readText(file) {
  if (file.endsWith('.zst')) return zlib.zstdDecompressSync(fs.readFileSync(file)).toString('utf8');
  return fs.readFileSync(file, 'utf8');
}

function readLines(file, fn) {
  const text = readText(file);
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    const line = text.slice(start, end);
    start = end + 1;
    if (!line.trim()) continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    fn(d);
  }
}

// Summary = everything except the heavy trace.
function summarize(s) {
  const { trace, ...rest } = s;
  return {
    ...rest,
    subagents: s.subagents.map(({ trace, ...a }) => a),
    children: (s.children || []).map(c => ({ id: c.id, kind: c.kind, title: c.title, tokens: c.tokens, toolCalls: c.toolCalls, startedAt: c.startedAt, agentPath: c.agentPath })),
  };
}

module.exports = { findRefs, addRefs, newSession, addTool, addSkill, addPlugin, addTokens, clip, finish, readLines, readText, summarize };
