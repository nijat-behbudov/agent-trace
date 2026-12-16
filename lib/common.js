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

// ---- how much of a reference file was read ----
const lineCountCache = new Map();
function fileLineCount(p) {
  try {
    const abs = p.startsWith('~/') ? require('path').join(require('os').homedir(), p.slice(2)) : p;
    if (!abs.startsWith('/')) return null;
    const st = fs.statSync(abs);
    if (!st.isFile()) return null;
    const key = abs + ':' + st.mtimeMs;
    if (!lineCountCache.has(key)) {
      const t = fs.readFileSync(abs, 'utf8');
      lineCountCache.set(key, t.length ? t.split('\n').length - (t.endsWith('\n') ? 1 : 0) : 0);
    }
    return lineCountCache.get(key);
  } catch { return null; }
}

// Positions of shell separators (; && || | newline $( `) that are not inside quotes.
function shellSeparators(str) {
  const out = [];
  let q = null;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (q) { if (c === q && str[i - 1] !== '\\') q = null; continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    const two = str.slice(i, i + 2);
    if (two === '&&' || two === '||' || two === '$(') { out.push({ start: i, end: i + 2, tok: two }); i++; continue; }
    if (c === ';' || c === '|' || c === '\n' || c === '`') out.push({ start: i, end: i + 1, tok: c });
  }
  return out;
}

// Shell: look at the command that touches the path (and anything piped after it).
function classifyShell(str, idx, len) {
  const seps = shellSeparators(str);
  let segStart = 0;
  for (const sp of seps) if (sp.end <= idx) segStart = sp.end;
  const pre = str.slice(segStart, idx).trim();
  const next = seps.find(sp => sp.start >= idx + len && sp.tok !== '|');
  const restEnd = next ? next.start : str.length;
  const firstPipe = seps.find(sp => sp.start >= idx + len && sp.start < restEnd && sp.tok === '|');
  const pipe = firstPipe ? str.slice(firstPipe.end, restEnd).trim() : '';
  const words = pre.replace(/^(\s*\w+=\S+\s+)+/, '').replace(/^(sudo|command|exec|time)\s+/, '').split(/\s+/);
  const cmd = (words[0] || '').split('/').pop();
  const how = (pre.replace(/(^|\s)['"]$/, '') + ' …' + (pipe ? ' | ' + pipe : '')).replace(/\s+/g, ' ').slice(0, 120);

  const fromHead = t => { const m = /(?:^|\s)-n\s*(\d+)|(?:^|\s)-(\d+)\b|--lines[= ](\d+)/.exec(t); return m ? +(m[1] || m[2] || m[3]) : 10; };
  const sedRanges = t => {
    if (!/(^|\s)-n\b/.test(t) && !/\bp['"]?\s*$/.test(t)) return null;
    const rs = [...t.matchAll(/(\d+)\s*(?:,\s*(\d+|\$))?\s*p/g)].map(m => ({ from: +m[1], to: m[2] === '$' ? Infinity : m[2] ? +m[2] : +m[1] }));
    return rs.length ? rs : null;
  };
  const awkRange = t => {
    const lo = /NR\s*>=?\s*(\d+)/.exec(t), hi = /NR\s*<=?\s*(\d+)/.exec(t);
    return lo || hi ? { from: lo ? +lo[1] : 1, to: hi ? +hi[1] : Infinity } : null;
  };
  // a filter later in the pipeline narrows whatever the first command produced
  const narrow = t => {
    const c = (t.split(/\s+/)[0] || '').split('/').pop();
    if (c === 'head') return { mode: 'partial', ranges: [{ from: 1, to: fromHead(t) }] };
    if (c === 'tail') { const m = /-n\s*\+(\d+)|\+(\d+)/.exec(t); return m ? { mode: 'partial', ranges: [{ from: +(m[1] || m[2]), to: Infinity }] } : { mode: 'partial', tail: fromHead(t) }; }
    if (c === 'sed') { const r = sedRanges(t); return r ? { mode: 'partial', ranges: r } : null; }
    if (c === 'awk') { const r = awkRange(t); return r ? { mode: 'partial', ranges: [r] } : null; }
    if (/^(grep|rg|ag|egrep)$/.test(c)) return { mode: 'search' };
    return null;
  };

  let r;
  if (/^(cat|bat|less|more|nl|type|view|bunx?|batcat)$/.test(cmd)) r = { mode: 'full' };
  else if (cmd === 'head') r = /(^|\s)-c\b/.test(pre) ? { mode: 'partial', bytes: true } : { mode: 'partial', ranges: [{ from: 1, to: fromHead(pre) }] };
  else if (cmd === 'tail') r = narrow(pre);
  else if (cmd === 'sed') r = sedRanges(pre) ? { mode: 'partial', ranges: sedRanges(pre) } : { mode: 'unknown' };
  else if (cmd === 'awk') r = awkRange(pre) ? { mode: 'partial', ranges: [awkRange(pre)] } : { mode: 'unknown' };
  else if (/^(grep|rg|ag|ack|egrep|fgrep|git)$/.test(cmd)) r = { mode: 'search' };
  else if (/^(ls|find|tree|fd|eza|exa)$/.test(cmd)) r = { mode: 'listing' };
  else if (/^(wc|stat|file|test|\[|du|md5|shasum|diff|cmp|cd|pushd|realpath|readlink)$/.test(cmd)) r = { mode: 'meta' };
  else r = { mode: 'unknown' };
  if (pipe && (r.mode === 'full' || r.mode === 'unknown')) r = narrow(pipe) || r;
  r.how = how;
  return r;
}

function classifyTool(tool, input) {
  if (tool === 'Read') {
    const off = input?.offset, lim = input?.limit;
    if (off == null && lim == null) return { mode: 'full', how: 'Read' };
    const from = off || 1;
    return { mode: 'partial', ranges: [{ from, to: lim ? from + lim - 1 : Infinity }], how: `Read offset=${off ?? 1} limit=${lim ?? '∞'}` };
  }
  if (tool === 'Grep') return { mode: 'search', how: `Grep "${String(input?.pattern || '').slice(0, 40)}"` };
  if (tool === 'Glob') return { mode: 'listing', how: 'Glob' };
  return null;
}

// Fill in lines read / total / coverage, using the file's current size on disk.
function finalizeRead(read, p, isDir) {
  if (isDir || read.mode === 'listing') { if (!['search', 'meta'].includes(read.mode)) read.mode = 'listing'; return read; }
  const total = fileLineCount(p);
  read.total = total;
  if (read.tail && total != null) read.ranges = [{ from: Math.max(1, total - read.tail + 1), to: total }];
  if (read.mode === 'partial' && read.ranges) {
    const cap = total ?? Infinity;
    // merge ranges and clamp to the file
    const rs = read.ranges.map(r => ({ from: Math.max(1, r.from), to: Math.min(r.to, cap) })).filter(r => r.to >= r.from).sort((a, b) => a.from - b.from);
    const merged = [];
    for (const r of rs) { const l = merged[merged.length - 1]; if (l && r.from <= l.to + 1) l.to = Math.max(l.to, r.to); else merged.push({ ...r }); }
    read.ranges = merged;
    read.lines = merged.reduce((a, r) => a + (r.to === Infinity ? 0 : r.to - r.from + 1), 0);
    if (total != null) {
      read.coverage = total ? Math.min(1, read.lines / total) : 1;
      if (read.coverage >= 1) { read.mode = 'full'; read.note = `range covers the whole file (${total} lines)`; }
    }
  } else if (read.mode === 'full' && total != null) {
    read.lines = total; read.coverage = 1;
  }
  return read;
}

// Returns [{skill, folder, file, path, isDir, plugin, read}] for every skill reference path mentioned in `input`.
// ctx.tool: the tool name ('Read', 'Bash', 'shell', ...) so we know how to judge how much was read.
function findRefs(input, ctx = {}) {
  const seen = new Set(), refs = [];
  const toolRead = classifyTool(ctx.tool, input);
  for (const str of collectStrings(input)) {
    for (const m of str.matchAll(REF_RE)) for (const raw of expandBraces(m[0])) {
      let p = raw.replace(/[\\.:]+$/, '');
      p = require('path').posix.normalize(p);
      const mm = /\/skills\/([^/]+)\/references(?:\/(.*))?$/.exec(p);
      if (!mm) continue; // a ".." walked out of references/
      if (seen.has(p)) {
        // same file touched twice in one call: keep the read that saw the most
        const prev = refs.find(r => r.path === p);
        const again = finalizeRead(toolRead ? { ...toolRead } : classifyShell(str, m.index, m[0].length), p, prev.isDir);
        prev.read = mergeReads(prev.read, again, p, prev.isDir);
        continue;
      }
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
      let read = toolRead ? { ...toolRead, ranges: toolRead.ranges?.map(r => ({ ...r })) } : (ctx.tool === 'shell' || ctx.tool === 'Bash' || !ctx.tool) ? classifyShell(str, m.index, m[0].length) : { mode: 'unknown', how: ctx.tool };
      if (isGlob) read = { mode: read.mode === 'search' ? 'search' : 'listing', how: read.how };
      read = finalizeRead(read, p, isDir);
      refs.push({ skill: mm[1], folder, file, path: p, isDir, isGlob, plugin: pm ? pm[1] : null, read });
    }
  }
  return refs;
}

const READ_RANK = { full: 5, partial: 4, search: 3, listing: 2, meta: 1, unknown: 0 };
function mergeReads(a, b, p, isDir) {
  if (a.mode === 'partial' && b.mode === 'partial' && a.ranges && b.ranges) {
    return finalizeRead({ mode: 'partial', ranges: [...a.ranges, ...b.ranges], how: a.how + ' + ' + b.how }, p, isDir);
  }
  const best = (READ_RANK[b.mode] ?? 0) > (READ_RANK[a.mode] ?? 0) ? b : a;
  return { ...best, how: a.how + ' + ' + b.how };
}

// Claude Code logs a notice when Read truncates a long file: "showing lines 1-1105 of 1393 total".
function applyTruncation(refs, banner) {
  const m = /showing lines (\d+)-(\d+) of (\d+)/.exec(banner || '');
  if (!m) return;
  for (const r of refs) {
    if (!r.read || (banner.indexOf(r.path) === -1 && refs.length > 1)) continue;
    Object.assign(r.read, { mode: 'partial', ranges: [{ from: +m[1], to: +m[2] }], total: +m[3], lines: +m[2] - +m[1] + 1, coverage: (+m[2] - +m[1] + 1) / +m[3], note: 'Read tool truncated the file', truncated: true });
  }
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

module.exports = { findRefs, addRefs, applyTruncation, newSession, addTool, addSkill, addPlugin, addTokens, clip, finish, readLines, readText, summarize };
