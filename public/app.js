/* Agent Trace frontend: vanilla JS, no build step. */
const $ = (s, el = document) => el.querySelector(s);
const state = {
  provider: 'claude',
  lists: {},          // provider -> sessions[]
  current: null,      // session detail
  filters: { reference: true, user: true, assistant: true, thinking: false, tool: true, skill: true, subagent: true, command: true, system: true, compaction: true, error: true },
  solo: null,        // kind shown exclusively, or null
  traceQuery: '',
  traceLimit: 400,
  showCacheReads: false,
};

/* ---------- formatting ---------- */
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function fmtNum(n) {
  if (n == null || isNaN(n)) return '–';
  const a = Math.abs(n);
  if (a >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return (n / 1e6).toFixed(a >= 1e8 ? 0 : 1) + 'M';
  if (a >= 1e4) return (n / 1e3).toFixed(0) + 'k';
  if (a >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(Math.round(n));
}
function fmtDur(ms) {
  if (!ms || ms < 0) return '–';
  const s = Math.round(ms / 1000);
  if (s < 60) return s + 's';
  const m = Math.round(s / 60);
  if (m < 60) return m + 'm';
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.round(h / 24)}d`;
}
const fmtDate = iso => iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–';
const fmtTime = iso => iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
const fmtDay = iso => {
  if (!iso) return 'Unknown';
  const d = new Date(iso), now = new Date();
  const diff = Math.floor((new Date(now.toDateString()) - new Date(d.toDateString())) / 864e5);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: diff < 7 ? 'long' : undefined, month: 'short', day: 'numeric', year: d.getFullYear() !== now.getFullYear() ? 'numeric' : undefined });
};
const shortPath = p => p ? p.replace(/^\/Users\/[^/]+/, '~') : '';
const usd = n => n == null ? '–' : '$' + (n >= 100 ? n.toFixed(0) : n.toFixed(2));
const sum = o => Object.values(o || {}).reduce((a, b) => a + b, 0);

async function api(path) {
  const r = await fetch(path);
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
  return r.json();
}

/* ---------- routing ---------- */
function parseHash() {
  const [, provider, kind, ...rest] = location.hash.split('/');
  return { provider: provider === 'codex' ? 'codex' : 'claude', id: kind === 's' ? decodeURIComponent(rest.join('/')) : null };
}
function go(provider, id) { location.hash = id ? `#/${provider}/s/${encodeURIComponent(id)}` : `#/${provider}`; }

async function route() {
  const { provider, id } = parseHash();
  const switched = provider !== state.provider || !state.lists[provider];
  state.provider = provider;
  document.body.classList.toggle('codex', provider === 'codex');
  document.querySelectorAll('.provider-switch button').forEach(b => b.classList.toggle('active', b.dataset.provider === provider));
  if (switched) await loadList(provider);
  else renderList();
  $('#overview-link').classList.toggle('active', !id);
  if (id) await showSession(id); else await showOverview();
}

/* ---------- list ---------- */
async function loadList(provider, force) {
  if (!state.lists[provider] || force) {
    $('#session-list').innerHTML = '<div class="loading">Reading sessions…</div>';
    const r = await api(`/api/sessions?provider=${provider}`);
    state.lists[provider] = r.sessions;
    $('#count-' + provider).textContent = r.sessions.filter(s => s.kind === 'main').length;
  }
  renderList();
}

function filteredList() {
  const q = $('#search').value.trim().toLowerCase();
  const onlySkills = $('#only-skills').checked;
  const threads = state.provider === 'codex' && $('#show-threads').checked;
  let list = (state.lists[state.provider] || []).filter(s => threads || s.kind === 'main' || !s.parentId);
  if (onlySkills) list = list.filter(s => s.skills.length);
  if (q) list = list.filter(s => [s.title, s.firstPrompt, s.project, s.id, ...s.skills, ...(s.refFolders || []), ...s.plugins, ...s.models].join(' ').toLowerCase().includes(q));
  const key = $('#sort').value;
  const by = { tokens: s => s.tokensInclSub, turns: s => s.turns, tools: s => s.toolCalls, skills: s => s.skills.length }[key];
  if (by) list = [...list].sort((a, b) => by(b) - by(a));
  return { list, grouped: key === 'recent' };
}

function renderList() {
  const { list, grouped } = filteredList();
  const box = $('#session-list');
  if (!list.length) { box.innerHTML = '<div class="empty">No sessions match.</div>'; return; }
  let html = '', lastDay = null;
  const curId = state.current?.id;
  for (const s of list) {
    if (grouped) {
      const day = fmtDay(s.startedAt);
      if (day !== lastDay) { html += `<div class="day">${esc(day)}</div>`; lastDay = day; }
    }
    const title = s.title || s.firstPrompt || '(no prompt)';
    const chips = [
      ...s.skills.slice(0, 4).map(k => `<span class="chip skill">★ ${esc(k)}</span>`),
      s.skills.length > 4 ? `<span class="chip skill">+${s.skills.length - 4}</span>` : '',
      ...(s.refFolders || []).slice(0, 3).map(r => `<span class="chip ref">❏ ${esc(r)}</span>`),
      (s.refFolders || []).length > 3 ? `<span class="chip ref">+${s.refFolders.length - 3}</span>` : '',
      ...s.plugins.slice(0, 2).map(p => `<span class="chip plugin">⧉ ${esc(p)}</span>`),
      s.kind !== 'main' ? `<span class="chip kind">${esc(s.kind)}</span>` : '',
      s.archived ? '<span class="chip">archived</span>' : '',
    ].join('');
    html += `<a class="sess ${s.id === curId ? 'active' : ''} ${s.kind !== 'main' && s.parentId ? 'child' : ''}" href="#/${s.provider}/s/${encodeURIComponent(s.id)}">
      <div class="t">${esc(title)}</div>
      <div class="p">${esc(shortPath(s.project))}</div>
      <div class="m"><span>${s.turns} turn${s.turns === 1 ? '' : 's'}</span><span>${fmtNum(s.tokensInclSub)} tok</span><span>${s.toolCalls} tools</span>${s.costUSD != null ? `<span>${usd(s.costUSD)}</span>` : ''}${!grouped ? `<span>${fmtDate(s.startedAt)}</span>` : ''}</div>
      ${chips ? `<div class="chips">${chips}</div>` : ''}
    </a>`;
  }
  box.innerHTML = html;
}

/* ---------- shared widgets ---------- */
function card(k, v, s, hl) { return `<div class="card ${hl ? 'hl' : ''}"><div class="k">${esc(k)}</div><div class="v">${v}</div>${s ? `<div class="s">${s}</div>` : ''}</div>`; }
function bars(obj, cls = '', limit = 15) {
  const entries = Object.entries(obj || {}).sort((a, b) => b[1] - a[1]);
  if (!entries.length) return '<div class="none">None</div>';
  const max = entries[0][1];
  const shown = entries.slice(0, limit);
  return `<div class="bars">${shown.map(([k, n]) => `<div class="bar ${cls}" title="${esc(k)}: ${n}"><span class="l">${esc(k)}</span><span class="track"><span class="fill" style="width:${Math.max(2, n / max * 100)}%;display:block"></span></span><span class="n">${fmtNum(n)}</span></div>`).join('')}</div>${entries.length > limit ? `<div class="none" style="margin-top:6px">+${entries.length - limit} more</div>` : ''}`;
}

// Stacked bar chart. series: [{key,label,color}], rows: [{label, ...values}]
function stackedChart(rows, series, { height = 150, onClick } = {}) {
  const W = 1000, H = height, pad = 18;
  const totals = rows.map(r => series.reduce((a, s) => a + (r[s.key] || 0), 0));
  const max = Math.max(1, ...totals);
  const bw = (W - pad) / Math.max(rows.length, 1);
  let svg = `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" style="height:${H}px">`;
  for (let g = 1; g <= 3; g++) { const y = H - pad - (H - pad * 2) * g / 3; svg += `<line x1="0" x2="${W}" y1="${y}" y2="${y}" stroke="#262b38" stroke-width="1" vector-effect="non-scaling-stroke"/>`; }
  rows.forEach((r, i) => {
    let y = H - pad;
    const x = pad + i * bw + bw * 0.12, w = Math.max(bw * 0.76, 1);
    for (const s of series) {
      const v = r[s.key] || 0;
      const h = v / max * (H - pad * 2);
      if (h > 0) { y -= h; svg += `<rect x="${x}" y="${y}" width="${w}" height="${h}" style="fill:${s.color}" rx="1"/>`; }
    }
    svg += `<rect class="hit" data-i="${i}" x="${pad + i * bw}" y="0" width="${bw}" height="${H}" fill="transparent" style="cursor:${onClick ? 'pointer' : 'default'}"/>`;
  });
  svg += `<text x="2" y="12" fill="#5d6478" font-size="11">${fmtNum(max)}</text></svg>`;
  const legend = `<div class="legend">${series.map(s => `<span><i style="background:${s.color}"></i>${esc(s.label)}</span>`).join('')}</div>`;
  const id = 'c' + Math.random().toString(36).slice(2);
  setTimeout(() => {
    const el = document.getElementById(id);
    if (!el) return;
    const tip = document.createElement('div'); tip.className = 'tip'; tip.style.display = 'none'; document.body.appendChild(tip);
    el.addEventListener('mousemove', e => {
      const i = e.target.dataset?.i; if (i == null) { tip.style.display = 'none'; return; }
      const r = rows[i];
      tip.textContent = `${r.label}\n` + series.map(s => `${s.label}: ${fmtNum(r[s.key] || 0)}`).join('\n') + (r.extra ? '\n' + r.extra : '');
      tip.style.display = 'block'; tip.style.left = e.clientX + 12 + 'px'; tip.style.top = e.clientY + 12 + 'px';
    });
    el.addEventListener('mouseleave', () => tip.style.display = 'none');
    if (onClick) el.addEventListener('click', e => { const i = e.target.dataset?.i; if (i != null) onClick(rows[i], +i); });
    new MutationObserver((_, o) => { if (!document.body.contains(el)) { tip.remove(); o.disconnect(); } }).observe(document.body, { childList: true, subtree: true });
  });
  return `<div id="${id}">${svg}${legend}</div>`;
}

/* ---------- overview ---------- */
async function showOverview() {
  state.current = null;
  renderList();
  const main = $('#main');
  main.innerHTML = '<div class="loading">Crunching numbers…</div>';
  const o = await api(`/api/overview?provider=${state.provider}`);
  const name = state.provider === 'claude' ? 'Claude Code' : 'Codex';
  const skillRows = Object.entries(o.skills).sort((a, b) => b[1].count - a[1].count);
  const days = Object.entries(o.byDay).sort((a, b) => a[0].localeCompare(b[0])).slice(-45);
  main.innerHTML = `
    <h1>${name} — all sessions</h1>
    <div class="meta"><span>${o.sessions} sessions</span>${o.threads !== o.sessions ? `<span>${o.threads} threads incl. sub-threads</span>` : ''}</div>
    <div class="cards">
      ${card('Sessions', o.sessions)}
      ${card('User turns', fmtNum(o.turns))}
      ${card('Total tokens', fmtNum(o.tokens.total), `${fmtNum(o.tokens.input)} in · ${fmtNum(o.tokens.output)} out`)}
      ${card('Cache reads', fmtNum(o.tokens.cacheRead), `${fmtNum(o.tokens.cacheWrite)} cache writes`)}
      ${o.hasCost ? card('Cost', usd(o.costUSD), 'as recorded by Claude Code') : ''}
      ${card('Tool calls', fmtNum(o.toolCalls), o.toolErrors ? `${o.toolErrors} errors` : '')}
      ${card('Skill invocations', sum(Object.fromEntries(skillRows.map(([k, v]) => [k, v.count]))), `${skillRows.length} distinct skills`, true)}
      ${card('Plugins used', Object.keys(o.plugins).length)}
    </div>
    <div class="panel" style="margin-bottom:14px"><h2>Tokens per day (last ${days.length} active days)</h2>
      ${stackedChart(days.map(([d, v]) => ({ label: d, tokens: v.tokens, extra: `${v.sessions} sessions` })), [{ key: 'tokens', label: 'tokens (incl. cache)', color: 'var(--accent)' }], { height: 130 })}
    </div>
    <div class="grid2">
      <div class="panel skills"><h2>★ Skills</h2>
        ${skillRows.length ? `<table><thead><tr><th>Skill</th><th>Plugin</th><th>How</th><th class="n">Calls</th><th class="n">Sessions</th></tr></thead><tbody>
        ${skillRows.map(([k, v]) => `<tr class="click" data-skill="${esc(k)}"><td class="skillname">${esc(k)}</td><td>${v.plugin ? `<span class="chip plugin">${esc(v.plugin)}</span>` : '<span class="none">–</span>'}</td><td style="color:var(--muted);font-size:12px">${Object.entries(v.via).map(([w, n]) => `${esc(w)}${n > 1 ? ' ×' + n : ''}`).join('<br>')}</td><td class="n">${v.count}</td><td class="n">${v.sessions}</td></tr>`).join('')}
        </tbody></table>` : '<div class="none">No skills invoked yet.</div>'}
      </div>
      <div class="panel"><h2>Plugins</h2>
        ${Object.keys(o.plugins).length ? `<table><thead><tr><th>Plugin</th><th>Used via</th><th class="n">Uses</th><th class="n">Sessions</th></tr></thead><tbody>
        ${Object.entries(o.plugins).sort((a, b) => b[1].count - a[1].count).map(([k, v]) => `<tr><td><span class="chip plugin">⧉ ${esc(k)}</span></td><td style="font-size:11.5px;color:var(--muted);font-family:var(--mono)">${v.items.slice(0, 5).map(esc).join('<br>')}${v.items.length > 5 ? `<br>+${v.items.length - 5} more` : ''}</td><td class="n">${v.count}</td><td class="n">${v.sessions}</td></tr>`).join('')}
        </tbody></table>` : '<div class="none">No plugins detected.</div>'}
      </div>
    </div>
    <div class="panel refs" style="margin-bottom:14px"><h2>❏ Skill references read</h2>${overviewRefs(o.references)}</div>
    <div class="grid2">
      <div class="panel"><h2>Top tools</h2>${bars(o.tools, '', 20)}</div>
      <div class="panel"><h2>MCP servers & connectors</h2>${bars(o.mcpServers, 'accent', 15)}
        <h2 style="margin-top:18px">Tokens by model</h2>${bars(o.models, 'accent', 8)}</div>
    </div>
    <div class="panel"><h2>Projects</h2>${bars(Object.fromEntries(Object.entries(o.projects).map(([k, v]) => [shortPath(k), v])), 'accent', 15)}</div>
  `;
  main.querySelectorAll('tr[data-skill]').forEach(tr => tr.addEventListener('click', () => {
    $('#search').value = tr.dataset.skill; $('#only-skills').checked = true; renderList();
  }));
}

/* ---------- session ---------- */
async function showSession(id) {
  const main = $('#main');
  main.innerHTML = '<div class="loading">Loading trace…</div>';
  let d;
  try { d = await api(`/api/session?provider=${state.provider}&id=${encodeURIComponent(id)}`); }
  catch (e) { main.innerHTML = `<div class="empty">Couldn't load session: ${esc(e.message)}</div>`; return; }
  state.current = d;
  state.traceLimit = 400;
  d.trace.forEach((e, i) => e.idx = i);
  renderList();
  document.querySelector('.sess.active')?.scrollIntoView({ block: 'nearest' });
  renderSession(d);
}

function renderSession(d) {
  const main = $('#main');
  main.scrollTop = 0;
  const t = d.tokens, ti = d.tokensInclSub || t;
  const hasSubTokens = ti.total !== t.total;
  const uniqueSkills = [...new Set(d.skills.map(s => s.name))];
  const subCount = d.subagents.length + (d.children?.length || 0);
  const title = d.title || d.firstPrompt || '(untitled session)';

  main.innerHTML = `
    ${d.parent ? `<div class="crumb">Sub-thread of <a href="#/${d.provider}/s/${encodeURIComponent(d.parent.id)}">${esc(d.parent.title || d.parent.id)}</a></div>` : ''}
    <h1>${esc(title)}</h1>
    <div class="meta">
      <span class="mono">${esc(shortPath(d.cwd))}</span>
      ${d.gitBranch ? `<span>⎇ ${esc(d.gitBranch)}</span>` : ''}
      <span>${fmtDate(d.startedAt)}</span>
      <span>${(d.models || []).map(esc).join(', ') || 'model unknown'}</span>
      ${d.entrypoint ? `<span>${esc(d.entrypoint)}${d.version ? ' ' + esc(d.version) : ''}</span>` : ''}
      ${d.kind !== 'main' ? `<span class="chip kind">${esc(d.kind)}</span>` : ''}
      ${d.archived ? '<span class="chip">archived</span>' : ''}
      <span class="mono" title="Session file: ${esc(d.file)}" style="cursor:copy" onclick="navigator.clipboard.writeText('${esc(d.id)}')">${esc(d.id)}</span>
    </div>
    <div class="cards">
      ${card('Turns', d.turns, `${d.apiCalls} model calls`)}
      ${card('Tokens', fmtNum(hasSubTokens ? ti.total : t.total), hasSubTokens ? `${fmtNum(t.total)} main · ${fmtNum(ti.total - t.total)} sub-agents` : `${fmtNum(t.cacheRead)} from cache`)}
      ${card('Input / Output', `${fmtNum(t.input + t.cacheWrite)} / ${fmtNum(t.output)}`, `${t.reasoning ? fmtNum(t.reasoning) + ' reasoning · ' : ''}${fmtNum(t.cacheWrite)} cache writes`)}
      ${d.costUSD != null ? card('Cost', usd(d.costUSD), d.linesAdded != null ? `+${d.linesAdded} / −${d.linesRemoved} lines` : '') : ''}
      ${card('Skills', d.skills.length, uniqueSkills.length ? esc(uniqueSkills.slice(0, 3).join(', ')) + (uniqueSkills.length > 3 ? '…' : '') : 'none used', true)}
      ${card('References', (d.references || []).length, refSummary(d.references), true)}
      ${card('Tool calls', d.toolCalls, `${Object.keys(d.tools).length} distinct${d.toolErrors ? ` · <span style="color:var(--err)">${d.toolErrors} errors</span>` : ''}`)}
      ${card('Plugins', Object.keys(d.plugins).length, esc(Object.keys(d.plugins).join(', ')) || 'none')}
      ${card(d.provider === 'claude' ? 'Subagents' : 'Sub-threads', subCount, d.provider === 'codex' && d.children?.length ? `${d.children.filter(c => c.kind === 'guardian').length} auto-reviews` : '')}
      ${card('Duration', fmtDur(d.durationMs), `${d.compactions ? d.compactions + ' compactions · ' : ''}${d.errors ? d.errors + ' errors' : 'wall clock'}`)}
    </div>

    <div class="grid2">
      <div class="panel skills"><h2>★ Skills called</h2>${skillsTable(d)}</div>
      <div class="panel refs"><h2>❏ References called</h2>${refsPanel(d)}${(d.references || []).length ? `<div class="rd-legend"><span class="rd full">● full</span> read the whole file <span class="rd partial">◐ partial</span> only some lines (head, sed -n, offset/limit…); the bar shows which part <span class="rd other">⌕ searched</span> grep/rg only. Hover a badge for the exact command.</div>` : ''}</div>
    </div>
    <div class="grid2">
      <div class="panel"><h2>Tokens per turn</h2>
        <label class="chk" style="float:right;margin-top:-30px"><input type="checkbox" id="cache-toggle" ${state.showCacheReads ? 'checked' : ''}> include cache reads</label>
        <div id="turn-chart"></div>
        ${Object.keys(d.tokensByModel).length ? `<table style="margin-top:10px"><thead><tr><th>Model</th><th class="n">Calls</th><th class="n">Input</th><th class="n">Cache R/W</th><th class="n">Output</th></tr></thead><tbody>
          ${Object.entries(d.tokensByModel).map(([m, v]) => `<tr><td><code>${esc(m)}</code></td><td class="n">${v.calls}</td><td class="n">${fmtNum(v.input)}</td><td class="n">${fmtNum(v.cacheRead)} / ${fmtNum(v.cacheWrite)}</td><td class="n">${fmtNum(v.output)}</td></tr>`).join('')}
        </tbody></table>` : ''}
      </div>
      <div class="panel"><h2>Tools called</h2>${bars(d.tools, '', 25)}</div>
    </div>
    <div class="grid2">
      <div class="panel"><h2>Plugins</h2>${pluginsTable(d.plugins)}
        <h2 style="margin-top:18px">MCP servers & connectors</h2>${bars(d.mcpServers, 'accent', 10)}
        ${Object.keys(d.commands || {}).length ? `<h2 style="margin-top:18px">Slash commands</h2>${bars(Object.fromEntries(Object.entries(d.commands).map(([k, v]) => ['/' + k, v])), 'accent', 10)}` : ''}
        ${Object.keys(d.skillAttributedMsgs || {}).length ? `<h2 style="margin-top:18px">Model calls under a skill</h2>${bars(d.skillAttributedMsgs, 'skill', 10)}` : ''}
      </div>
    </div>
    ${subCount ? `<div class="panel" style="margin-bottom:14px"><h2>${d.provider === 'claude' ? 'Subagents' : 'Sub-threads (subagents & auto-review)'}</h2><div class="sublist">${subagentsHtml(d)}</div></div>` : ''}

    <div class="trace-head">
      <h2>Trace <span style="text-transform:none;letter-spacing:0;color:var(--faint)">· ${d.trace.length} events</span></h2>
      <div class="filters" id="filters" role="toolbar" aria-label="Trace event types"></div>
      <input id="trace-q" type="search" placeholder="Filter trace…" value="${esc(state.traceQuery)}">
    </div>
    <div id="trace"></div>
  `;

  renderTurnChart(d);
  $('#cache-toggle').addEventListener('change', e => { state.showCacheReads = e.target.checked; renderTurnChart(d); });
  renderFilters();
  $('#filters').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.reset != null) {
      state.solo = null;
    } else if (b.dataset.only) {
      const k = b.dataset.only;
      state.solo = state.solo === k ? null : k;
    } else if (b.dataset.k) {
      const k = b.dataset.k;
      if (state.solo) state.solo = state.solo === k ? null : k; // while soloing, a pill click moves the solo
      else state.filters[k] = !state.filters[k];
    }
    state.traceLimit = 400;
    renderFilters();
    renderTrace();
  });
  $('#trace-q').addEventListener('input', e => { state.traceQuery = e.target.value; renderTrace(); });
  main.querySelectorAll('[data-jump]').forEach(el => el.addEventListener('click', () => jumpTo(+el.dataset.jump)));
  main.querySelectorAll('[data-subtrace]').forEach(btn => btn.addEventListener('click', () => toggleSubTrace(btn)));
  renderTrace();
}

const KIND = {
  user: { label: 'User', icon: 'U', color: 'var(--user)' },
  assistant: { label: 'Assistant', icon: 'A', color: 'var(--accent)' },
  thinking: { label: 'Thinking', icon: '…', color: 'var(--think)' },
  tool: { label: 'Tools', icon: '⚙', color: 'var(--tool)' },
  skill: { label: 'Skills', icon: '★', color: 'var(--skill)' },
  reference: { label: 'References', icon: '❏', color: 'var(--ref)' },
  subagent: { label: 'Subagents', icon: '⑂', color: 'var(--sub)' },
  command: { label: 'Commands', icon: '/', color: 'var(--warn)' },
  system: { label: 'System', icon: 'i', color: 'var(--muted)' },
  compaction: { label: 'Compaction', icon: '⇣', color: 'var(--muted)' },
  error: { label: 'Errors', icon: '!', color: 'var(--err)' },
};
const countKind = (trace, k) => trace.filter(e => e.kind === k).length || '';

const FOCUS = '<svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="8" cy="8" r="2.4" fill="currentColor"/></svg>';

function renderFilters() {
  const box = $('#filters');
  if (!box) return;
  const trace = state.current.trace;
  const solo = state.solo;
  box.classList.toggle('soloing', !!solo);
  box.innerHTML = Object.entries(KIND).map(([k, v]) => {
    const n = countKind(trace, k);
    const on = solo ? solo === k : state.filters[k] !== false;
    const cls = ['pill', on ? 'on' : 'off', solo === k ? 'solo' : '', !n ? 'zero' : ''].join(' ');
    const stateLabel = solo === k ? 'showing only' : on ? 'shown' : 'hidden';
    return `<span class="${cls}" style="--c:${v.color}">
      <button class="tog" data-k="${k}" aria-pressed="${on}" title="${v.label}: ${stateLabel}${solo ? ' (click to show only this)' : ' (click to toggle)'}"><span class="ind" aria-hidden="true"></span>${v.label}${n ? ` <span class="cnt">${n}</span>` : ''}</button><button class="only" data-only="${k}" ${!n && solo !== k ? 'disabled' : ''} aria-pressed="${solo === k}" title="${solo === k ? 'Exit: show all types again' : `Focus: show only ${v.label}`}" aria-label="${solo === k ? 'Show all types again' : `Show only ${v.label}`}">${solo === k ? '✕' : FOCUS}</button>
    </span>`;
  }).join('') + (solo ? `<button class="reset" data-reset title="Show all event types">↺ Show all</button>` : '');
}

function skillsTable(d) {
  if (!d.skills.length) return `<div class="none">No skills were called in this session.</div>`;
  return `<table><thead><tr><th>#</th><th>Skill</th><th>How</th><th>Plugin</th><th class="n">Turn</th><th class="n">Time</th></tr></thead><tbody>
    ${d.skills.map((s, i) => {
      const ev = d.trace.find(e => e.kind === 'skill' && e.turn === s.turn && (e.name === s.name || (e.input?.skill === s.name)));
      return `<tr class="click" ${ev ? `data-jump="${ev.idx}"` : ''} title="${esc(s.path || '')}"><td class="n" style="color:var(--faint)">${i + 1}</td><td class="skillname">${esc(s.name)}${s.args ? `<div style="color:var(--muted);font-weight:400;font-family:var(--sans);font-size:11.5px">${esc(String(s.args).slice(0, 80))}</div>` : ''}</td><td style="color:var(--muted);font-size:12px">${esc(s.via)}</td><td>${s.plugin ? `<span class="chip plugin">${esc(s.plugin)}</span>` : '<span class="none">–</span>'}</td><td class="n">${s.turn}</td><td class="n" style="color:var(--muted)">${fmtTime(s.at)}</td></tr>`;
    }).join('')}</tbody></table>`;
}

const READ_RANK = { full: 5, partial: 4, search: 3, listing: 2, meta: 1, unknown: 0 };
const fmtRanges = rs => (rs || []).map(r => r.from === r.to ? `L${r.from}` : `L${r.from}–${r.to === Infinity || r.to == null ? 'end' : r.to}`).join(', ');

// A badge saying how much of a reference file the agent actually saw.
function readBadge(read, { compact = false } = {}) {
  if (!read) return '';
  const tip = [read.how && `via: ${read.how}`, read.ranges?.length && `lines: ${fmtRanges(read.ranges)}`, read.total != null && `file: ${read.total} lines (current copy on disk)`, read.note].filter(Boolean).join('\n');
  const t = esc(tip);
  switch (read.mode) {
    case 'full':
      return `<span class="rd full" title="${t}">● full${!compact && read.total ? ` · ${read.total} lines` : ''}</span>`;
    case 'partial': {
      const pct = read.coverage != null ? Math.round(read.coverage * 100) : null;
      const bar = read.total && read.ranges?.length ? `<span class="cov" aria-hidden="true">${read.ranges.map(r => `<i style="left:${(r.from - 1) / read.total * 100}%;width:${Math.max(2, ((Math.min(r.to, read.total) - r.from + 1) / read.total) * 100)}%"></i>`).join('')}</span>` : '';
      const what = read.bytes ? 'first bytes' : read.ranges?.length ? fmtRanges(read.ranges) : 'part';
      return `<span class="rd partial" title="${t}">◐ partial${compact ? '' : ` · ${esc(what)}${read.total ? ` of ${read.total}` : ''}`}${pct != null ? ` · ${pct}%` : ''}${bar}${read.truncated ? ' · truncated' : ''}</span>`;
    }
    case 'search': return `<span class="rd other" title="${t}">⌕ searched</span>`;
    case 'listing': return `<span class="rd other" title="${t}">▫ listed</span>`;
    case 'meta': return `<span class="rd other" title="${t}">ⓘ inspected</span>`;
    default: return `<span class="rd other" title="${t}">? unclear</span>`;
  }
}
// Of several reads of one file, the one that saw the most.
const bestRead = reads => reads.map(r => r.read).filter(Boolean).sort((a, b) => (READ_RANK[b.mode] - READ_RANK[a.mode]) || ((b.coverage || 0) - (a.coverage || 0)))[0];

function refSummary(refs) {
  if (!refs?.length) return 'none read';
  const full = refs.filter(r => r.read?.mode === 'full').length, part = refs.filter(r => r.read?.mode === 'partial').length;
  if (full || part) return `<span style="color:var(--ok)">${full} full</span> · <span style="color:var(--warn)">${part} partial</span>`;
  const folders = new Set(refs.filter(r => r.folder !== '(root)').map(r => r.folder));
  const skills = new Set(refs.map(r => r.skill));
  return `${folders.size} folder${folders.size === 1 ? '' : 's'} · ${skills.size} skill${skills.size === 1 ? '' : 's'}`;
}

// Tree: skill -> folder -> file, every read in session order.
function refsPanel(d) {
  const refs = d.references || [];
  if (!refs.length) return '<div class="none">No skill reference files were read in this session.</div>';
  const tree = {};
  refs.forEach((r, i) => {
    const sk = tree[r.skill] || (tree[r.skill] = { plugin: r.plugin, folders: {}, n: 0, order: i });
    sk.n++;
    const f = sk.folders[r.folder] || (sk.folders[r.folder] = { files: {}, n: 0, turns: new Set(), order: i });
    f.n++; f.turns.add(r.turn);
    const fileKey = r.isDir ? (r.file === '/' ? '(folder listing)' : r.file + '/') : r.file;
    const fl = f.files[fileKey] || (f.files[fileKey] = { n: 0, reads: [], isDir: r.isDir || r.file === '/', isGlob: r.isGlob });
    fl.n++; fl.reads.push(r);
  });
  const jumpAttr = r => {
    const ev = d.trace.find(e => e.refs && e.turn === r.turn && e.refs.some(x => x.path === r.path));
    return ev ? `data-jump="${ev.idx}"` : '';
  };
  let html = '<div class="reftree">';
  for (const [skill, sk] of Object.entries(tree).sort((a, b) => a[1].order - b[1].order)) {
    const folderCount = Object.keys(sk.folders).filter(f => f !== '(root)').length;
    html += `<div class="rt-skill"><span class="skillname">${esc(skill)}</span>${sk.plugin ? ` <span class="chip plugin">${esc(sk.plugin)}</span>` : ''}<span class="rt-n">${sk.n} read${sk.n === 1 ? '' : 's'}${folderCount ? ` · ${folderCount} folder${folderCount === 1 ? '' : 's'}` : ''}</span></div>`;
    for (const [folder, f] of Object.entries(sk.folders).sort((a, b) => a[1].order - b[1].order)) {
      const turns = [...f.turns].sort((a, b) => a - b);
      if (folder !== '(root)') {
        const first = Object.values(f.files)[0].reads[0];
        html += `<div class="rt-folder click" ${jumpAttr(first)} title="references/${esc(folder)}/"><span class="rt-ic">▸</span><span class="rt-name">${esc(folder)}/</span>${folderReadSummary(f)}<span class="rt-n">${f.n}× · turn${turns.length > 1 ? 's' : ''} ${turns.join(', ')}</span></div>`;
      }
      for (const [file, fl] of Object.entries(f.files)) {
        const r = fl.reads[0];
        html += `<div class="rt-file click ${folder === '(root)' ? 'root' : ''}" ${jumpAttr(r)} title="${esc(r.path)}"><span class="rt-ic">${fl.isDir ? '▫' : fl.isGlob ? '✱' : '·'}</span><span class="rt-name">${esc(file)}</span>${readBadge(bestRead(fl.reads), { compact: true })}<span class="rt-n">${fl.n > 1 ? fl.n + '× · ' : ''}${esc([...new Set(fl.reads.map(x => x.via))].join(', '))} · t${fl.reads.map(x => x.turn).filter((v, i, a) => a.indexOf(v) === i).join(',')}</span></div>`;
      }
    }
  }
  return html + '</div>';
}

function folderReadSummary(f) {
  const files = Object.values(f.files).filter(x => !x.isDir);
  if (!files.length) return '';
  const best = files.map(x => bestRead(x.reads)?.mode);
  const full = best.filter(m => m === 'full').length, part = best.filter(m => m === 'partial').length;
  return `<span class="rt-sum">${full ? `<b class="ok">${full} full</b>` : ''}${full && part ? ' · ' : ''}${part ? `<b class="warn">${part} partial</b>` : ''}</span>`;
}

function overviewRefs(refs) {
  const skills = Object.entries(refs || {}).sort((a, b) => b[1].count - a[1].count);
  if (!skills.length) return '<div class="none">No reference files read yet.</div>';
  return `<div class="grid2" style="margin:0">${skills.map(([skill, sk]) => {
    const folders = Object.entries(sk.folders).sort((a, b) => b[1].count - a[1].count);
    const max = folders[0][1].count;
    return `<div><div class="rt-skill" style="margin-top:0"><span class="skillname">${esc(skill)}</span>${sk.plugin ? ` <span class="chip plugin">${esc(sk.plugin)}</span>` : ''}<span class="rt-n">${sk.count} reads</span></div>
      <div class="bars">${folders.map(([f, v]) => `<div class="bar ref" title="${esc(Object.entries(v.files).map(([n, c]) => `${n} ×${c}`).join('\n'))}"><span class="l">${esc(f === '(root)' ? 'references/' : f + '/')}</span><span class="track"><span class="fill" style="width:${Math.max(3, v.count / max * 100)}%;display:block"></span></span><span class="n">${v.count} · ${v.sessions}s</span></div>`).join('')}</div></div>`;
  }).join('')}</div><div class="none" style="margin-top:8px">Bars show reads per reference folder; "s" is the number of sessions. Hover a bar to see its files.</div>`;
}

function pluginsTable(p) {
  const e = Object.entries(p || {});
  if (!e.length) return '<div class="none">No plugins used.</div>';
  return `<table><tbody>${e.sort((a, b) => b[1].count - a[1].count).map(([k, v]) => `<tr><td><span class="chip plugin">⧉ ${esc(k)}</span><div style="color:var(--faint);font-size:11px;margin-top:3px">via ${v.kinds.map(esc).join(' + ')}</div></td><td style="font-family:var(--mono);font-size:11.5px;color:var(--muted)">${v.items.slice(0, 6).map(esc).join('<br>')}${v.items.length > 6 ? `<br>+${v.items.length - 6} more` : ''}</td><td class="n">${v.count}×</td></tr>`).join('')}</tbody></table>`;
}

function subagentsHtml(d) {
  if (d.provider === 'claude') {
    return d.subagents.map((a, i) => {
      const ev = d.trace.find(e => e.id && e.id === a.toolUseId);
      return `<div class="sa"><div class="h"><b>${esc(a.type)}</b><span>${esc(a.description || '')}</span></div>
      <div class="d">${fmtNum(a.tokens.total)} tokens · ${a.toolCalls} tool calls · ${esc(a.model || '')} · ${fmtDur(a.durationMs)}${a.skills?.length ? ` · <span style="color:var(--skill)">★ ${a.skills.map(s => esc(s.name)).join(', ')}</span>` : ''}
      · <button data-subtrace="${i}">show trace ▸</button>${ev ? ` · <button data-jump="${ev.idx}">jump to spawn</button>` : ''}</div>
      <div class="subtrace" id="subtrace-${i}" hidden></div></div>`;
    }).join('');
  }
  return (d.children || []).map(c => `<div class="sa"><div class="h"><b>${esc(c.kind)}</b><a href="#/codex/s/${encodeURIComponent(c.id)}" style="color:var(--text)">${esc(c.title || c.agentPath || c.id)}</a></div>
    <div class="d">${fmtNum(c.tokens)} tokens · ${c.toolCalls} tool calls · ${fmtDate(c.startedAt)}${c.skills?.length ? ` · <span style="color:var(--skill)">★ ${c.skills.map(esc).join(', ')}</span>` : ''}</div></div>`).join('');
}

function toggleSubTrace(btn) {
  const i = +btn.dataset.subtrace;
  const box = $('#subtrace-' + i);
  box.hidden = !box.hidden;
  btn.textContent = box.hidden ? 'show trace ▸' : 'hide trace ▾';
  if (!box.hidden && !box.dataset.done) {
    const events = state.current.subagents[i].trace || [];
    events.forEach((e, j) => e.idx = j);
    box.innerHTML = events.map(e => eventHtml(e, 'sub' + i)).join('') || '<div class="none">Empty</div>';
    box.dataset.done = 1;
    wireEvents(box, events, 'sub' + i);
  }
}

function renderTurnChart(d) {
  const rows = (d.tokensByTurn || []).map((b, i) => b ? { label: i === 0 ? 'Before first prompt' : `Turn ${i}`, turn: i, input: b.input + b.cacheWrite, output: b.output, cacheRead: state.showCacheReads ? b.cacheRead : 0, extra: `${b.calls} model calls${state.showCacheReads ? '' : `\ncache reads: ${fmtNum(b.cacheRead)}`}` } : null).filter(Boolean);
  const series = [{ key: 'input', label: 'input + cache writes', color: '#5fb3f9' }, { key: 'output', label: 'output', color: 'var(--accent)' }];
  if (state.showCacheReads) series.unshift({ key: 'cacheRead', label: 'cache reads', color: '#3a4256' });
  $('#turn-chart').innerHTML = rows.length ? stackedChart(rows, series, { height: 140, onClick: r => {
    const ev = d.trace.find(e => e.turn === r.turn && (e.kind === 'user' || e.kind === 'command')) || d.trace.find(e => e.turn === r.turn);
    if (ev) jumpTo(ev.idx);
  } }) : '<div class="none">No token data.</div>';
}

/* ---------- trace ---------- */
function visibleEvents() {
  const q = state.traceQuery.trim().toLowerCase();
  return state.current.trace.filter(e => (state.solo ? e.kind === state.solo : state.filters[e.kind] !== false) && (!q || [e.text, e.name, JSON.stringify(e.input || ''), e.output].join(' ').toLowerCase().includes(q)));
}

function renderTrace() {
  const d = state.current;
  const box = $('#trace');
  const events = visibleEvents();
  const shown = events.slice(0, state.traceLimit);
  let html = '', lastTurn = -1;
  const turnTok = d.tokensByTurn || [];
  for (const e of shown) {
    if (e.turn !== lastTurn) {
      const b = turnTok[e.turn];
      html += `<div class="turn-sep">${e.turn === 0 ? 'Setup' : 'Turn ' + e.turn}${b ? `<span class="tk">${fmtNum(b.input + b.cacheWrite)} in · ${fmtNum(b.output)} out · ${b.calls} calls</span>` : ''}</div>`;
      lastTurn = e.turn;
    }
    html += eventHtml(e);
  }
  if (!events.length) html = state.solo
    ? `<div class="empty">No ${esc(KIND[state.solo].label)} events in this session. <button class="ghost" id="solo-reset">Show all</button></div>`
    : '<div class="empty">No events match these filters.</div>';
  if (events.length > shown.length) html += `<div class="more"><button id="more">Show ${Math.min(400, events.length - shown.length)} more (${events.length - shown.length} hidden)</button></div>`;
  box.innerHTML = html;
  $('#solo-reset')?.addEventListener('click', () => { state.solo = null; renderFilters(); renderTrace(); });
  $('#more')?.addEventListener('click', () => { state.traceLimit += 400; renderTrace(); });
  wireEvents(box, d.trace);
}

function toolSummary(e) {
  const i = e.input;
  if (i == null) return '';
  if (typeof i === 'string') return i.slice(0, 200);
  for (const k of ['command', 'skill', 'file_path', 'path', 'pattern', 'query', 'url', 'description', 'prompt', 'files', 'cmd']) {
    if (i[k] != null) return (Array.isArray(i[k]) ? i[k].join(', ') : String(i[k])).slice(0, 220);
  }
  const s = JSON.stringify(i);
  return s === '{}' ? '' : s.slice(0, 220);
}

function eventHtml(e, scope = '') {
  const k = KIND[e.kind] || KIND.system;
  const time = `<span class="time">${fmtTime(e.at)}</span>`;
  const key = scope + ':' + (e.idx ?? '');
  if (e.kind === 'tool' || e.kind === 'reference' || (e.kind === 'subagent' && e.input) || (e.kind === 'skill' && e.input)) {
    const label = e.kind === 'tool' || e.kind === 'reference' ? '' : `<span style="color:${k.color}">${e.kind === 'skill' ? 'skill' : 'subagent'}</span>`;
    const sub = state.current?.subagents?.find(a => a.toolUseId && a.toolUseId === e.id);
    return `<div class="ev ${e.kind}" data-ev="${key}"><div class="ic">${k.icon}</div><div class="body">
      <div class="hd toolline" data-toggle="${key}" role="button" aria-expanded="false" title="Click to show/hide input and output"><span class="chev" aria-hidden="true">▸</span>${label}<span class="nm">${esc(e.name)}</span>${e.isError ? '<span class="badge-err">error</span>' : ''}<span class="summary">${esc(e.kind === 'tool' || e.kind === 'reference' ? toolSummary(e) : e.text || toolSummary(e))}</span>${time}</div>
      ${e.refs?.length ? `<div class="reftags">${e.refs.map(r => `<span class="reftag"><span class="chip ref" title="${esc(r.path)}">❏ ${esc(r.skill)} › ${r.folder === '(root)' ? '' : esc(r.folder) + ' › '}${esc(r.isDir ? (r.file === '/' ? '(folder)' : r.file + '/') : r.file)}</span>${readBadge(r.read)}</span>`).join('')}</div>` : ''}
      ${sub ? `<div style="font-size:12px;margin-top:3px"><button class="ghost" style="padding:1px 8px;font-size:11.5px" data-subtrace-open="${state.current.subagents.indexOf(sub)}">⑂ view subagent trace · ${fmtNum(sub.tokens.total)} tok · ${sub.toolCalls} tools</button></div>` : ''}
      <div class="tooldetail" data-detail="${key}" hidden></div></div></div>`;
  }
  if (e.kind === 'subagent' && e.childId) {
    return `<div class="ev subagent"><div class="ic">${k.icon}</div><div class="body"><div class="hd"><span class="nm">subagent</span>${time}</div><div class="txt"><a href="#/codex/s/${encodeURIComponent(e.childId)}">${esc(e.text)} →</a></div></div></div>`;
  }
  const name = e.kind === 'command' ? e.name : e.kind === 'skill' ? e.name : k.label;
  return `<div class="ev ${e.kind}" data-ev="${key}"><div class="ic">${k.icon}</div><div class="body">
    <div class="hd"><span class="nm">${esc(name)}</span>${e.phase ? `<span>${esc(e.phase)}</span>` : ''}${time}</div>
    ${e.text ? `<div class="txt" ${e.kind === 'thinking' ? 'data-expand' : ''}>${esc(e.text)}</div>` : ''}
    ${e.detail ? `<div class="summary" style="font-family:var(--mono);font-size:11px;color:var(--faint);margin-top:2px">${esc(shortPath(e.detail))}</div>` : ''}
  </div></div>`;
}

function wireEvents(box, events, scope = '') {
  box.onclick = ev => {
    const t = ev.target.closest('[data-toggle]');
    if (t) {
      const key = t.dataset.toggle;
      const det = box.querySelector(`[data-detail="${CSS.escape(key)}"]`);
      if (det.hidden && !det.dataset.done) {
        const idx = +key.split(':')[1];
        const e = events.find(x => x.idx === idx) || events[idx];
        det.innerHTML = `<div class="lbl">Input</div><pre>${esc(typeof e.input === 'string' ? e.input : JSON.stringify(e.input, null, 2))}</pre>${e.output != null ? `<div class="lbl">Output${e.exitCode != null ? ' · exit ' + esc(e.exitCode) : ''}</div><pre>${esc(e.output)}</pre>` : ''}`;
        det.dataset.done = 1;
      }
      det.hidden = !det.hidden;
      t.classList.toggle('open', !det.hidden);
      t.setAttribute('aria-expanded', String(!det.hidden));
      return;
    }
    const x = ev.target.closest('[data-expand]');
    if (x) { x.classList.toggle('open'); return; }
    const so = ev.target.closest('[data-subtrace-open]');
    if (so) {
      const btn = document.querySelector(`[data-subtrace="${so.dataset.subtraceOpen}"]`);
      if (btn) { if ($('#subtrace-' + so.dataset.subtraceOpen).hidden) toggleSubTrace(btn); btn.closest('.sa').scrollIntoView({ behavior: 'smooth', block: 'start' }); }
    }
  };
  // give events stable indexes within their own list
  events.forEach((e, i) => { if (e.idx == null) e.idx = i; });
}

function jumpTo(idx) {
  const e = state.current.trace[idx];
  if (!e) return;
  if (state.solo && state.solo !== e.kind) { state.solo = null; renderFilters(); }
  if (state.filters[e.kind] === false) { state.filters[e.kind] = true; renderFilters(); }
  if (state.traceQuery) { state.traceQuery = ''; $('#trace-q').value = ''; }
  const pos = visibleEvents().indexOf(e);
  if (pos >= state.traceLimit) state.traceLimit = pos + 50;
  renderTrace();
  const el = document.querySelector(`[data-ev=":${idx}"]`);
  if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); }
}

/* ---------- wiring ---------- */
document.querySelectorAll('.provider-switch button').forEach(b => b.addEventListener('click', () => go(b.dataset.provider)));
$('#overview-link').addEventListener('click', () => go(state.provider));
['#search', '#sort', '#only-skills', '#show-threads'].forEach(s => $(s).addEventListener('input', renderList));
$('#refresh').addEventListener('click', async () => {
  state.lists = {};
  await Promise.all(['claude', 'codex'].map(p => loadList(p, true)));
  route();
});
window.addEventListener('hashchange', route);

(async () => {
  // load counts for both providers up front so the toggle shows totals
  const other = parseHash().provider === 'claude' ? 'codex' : 'claude';
  await route();
  api(`/api/sessions?provider=${other}`).then(r => { state.lists[other] = r.sessions; $('#count-' + other).textContent = r.sessions.filter(s => s.kind === 'main').length; });
})();
