// "Who got what": the last run, shown per rep.
import { esc, eur, nice, pct, SERVICE_ORDER, serviceVar } from './viz.js';
import { parseUtc, lisbonParts } from '../src/time.js';

const CATS = [
  ['partner', 'Partner lead → partner manager', r => r.assignment_reason.startsWith('partner_api')],
  ['queue-fit', 'Queue: no rep speaks it / covers it', r => r.assignment_reason.startsWith('queue: no rep for')],
  ['queue-cap', 'Queue: every fitting rep at capacity', r => r.assignment_reason.startsWith('queue')],
  ['senior', 'High score → senior rep', r => r.assignment_reason.includes('high score')],
  ['now', 'Rep working now, lowest workload', r => r.assignment_reason.includes('working now')],
  ['later', 'Outside hours → first rep to start', () => true],
];
export const categoryOf = r => CATS.find(c => c[2](r))[0];

let filter = { rep: null, cat: null };

export function renderResults(root, { last, team, model }) {
  if (!last || !last.crm.length) {
    root.innerHTML = '<div class="panel empty">Run a file on the first tab to see who got which leads.</div>';
    return;
  }
  const crm = last.crm.map(r => ({ ...r, cat: categoryOf(r), t: parseUtc(r.created_at_utc).getTime() }));
  const openDays = last.summary.open_days;
  const byRep = Object.fromEntries(team.map(t => [t.id, crm.filter(r => r.owner_rep_id === t.id)]));

  root.innerHTML = `
    <div class="panel">
      <div class="sec-head"><h2>Who got which leads</h2><p class="muted small">${esc(last.summary.file)} · ${crm.length} leads. Click a rep or a reason to see the leads behind it.</p></div>
      <div class="legend-row">${SERVICE_ORDER.map(s => `<span><i style="background:${serviceVar(s)}"></i>${nice(s)}</span>`).join('')}</div>
      <div class="rep-grid" id="rep-grid"></div>
    </div>
    <div class="two">
      <div class="panel"><h3 class="mt0">Why each lead went where</h3><p class="muted small">The routing rule that decided it.</p><div id="cats"></div></div>
      <div class="panel"><h3 class="mt0">Language and service per rep</h3><p class="muted small">Rule 1: a rep only gets leads they can speak and serve.</p><div id="matrix"></div></div>
    </div>
    <div class="panel"><h3 class="mt0">Open leads over time vs capacity</h3>
      <p class="muted small">A lead counts as open for ${openDays == null ? 'ever' : openDays + ' days'}. The dashed line is the rep's capacity; when it is reached, leads go to the next rep or the queue. Hover to read a point.</p>
      <div class="multiples" id="multiples"></div></div>
    <div class="panel" id="leadlist-panel"><div class="sec-head"><h3 class="mt0" id="list-title"></h3><button class="link" id="clear-filter">Show all</button></div><div class="tbl" id="leadlist"></div></div>`;

  // Rep cards
  const maxLeads = Math.max(...team.map(t => byRep[t.id].length), 1);
  root.querySelector('#rep-grid').innerHTML = team.map(t => {
    const leads = byRep[t.id];
    const segs = SERVICE_ORDER.map(s => [s, leads.filter(r => r.service === s).length]).filter(x => x[1]);
    const hi = leads.filter(r => +r.lead_score >= model.high_score).length;
    const q = leads.filter(r => r.cat.startsWith('queue')).length;
    const value = leads.reduce((a, r) => a + +r.expected_value_eur, 0);
    const peak = peakOpen(leads, openDays);
    return `<button class="rep-card ${filter.rep === t.id ? 'on' : ''}" data-rep="${t.id}">
      <div class="rc-top"><b>${esc(t.name)}</b><span class="chip ${t.seniority}">${t.seniority}${t.partner ? ' · partner mgr' : ''}</span></div>
      <div class="rc-sub">${t.id} · ${t.languages.join(' ')} · ${minutes(t.start)}–${minutes(t.end)}${t.absent.length ? ' · away ' + t.absent.map(a => a[0].slice(5) + '→' + a[1].slice(5)).join(', ') : ''}</div>
      <div class="rc-num"><b>${leads.length}</b> leads <span class="muted">· ${eur(value)} expected</span></div>
      <div class="stack" style="width:${Math.max(4, leads.length / maxLeads * 100)}%">${segs.map(([s, n]) =>
        `<i style="flex:${n};background:${serviceVar(s)}" data-tip="<b>${esc(t.name)}</b><br>${nice(s)}: ${n} leads"></i>`).join('')}</div>
      <div class="rc-foot"><span data-tip="Score ${model.high_score} or more">${hi} high score</span><span data-tip="Most open leads at one time vs max_open_leads">peak ${peak}/${t.max} open</span>${q ? `<span class="warn">${q} queue</span>` : ''}</div>
      <div class="rc-svc">${t.services.map(s => `<i style="background:${serviceVar(s)}" data-tip="Covers ${nice(s)}"></i>`).join('')}</div>
    </button>`;
  }).join('');

  // Categories
  const catCounts = CATS.map(([k, label]) => [k, label, crm.filter(r => r.cat === k).length]);
  const maxCat = Math.max(...catCounts.map(c => c[2]), 1);
  root.querySelector('#cats').innerHTML = '<div class="hbars">' + catCounts.map(([k, label, n]) =>
    `<button class="hbar ${filter.cat === k ? 'on' : ''}" data-cat="${k}" data-tip="${n} leads (${pct(n / crm.length)})">
      <span class="hl">${label}</span><span class="ht"><i class="${k.startsWith('queue') ? 'q' : ''}" style="width:${n / maxCat * 100}%"></i></span><span class="hv">${n}</span></button>`).join('') + '</div>';

  // Matrix
  const langs = [...new Set(crm.map(r => r.language || '?'))].sort();
  const cell = (n, max, tipText) => `<td class="mx" style="--a:${n ? 0.15 + 0.85 * n / max : 0}" data-tip="${tipText}">${n || ''}</td>`;
  const table = (rows, key, label) => {
    const counts = rows.map(v => team.map(t => byRep[t.id].filter(r => (r[key] || '?') === v).length));
    const max = Math.max(1, ...counts.flat());
    return `<tr><th>${label}</th>${team.map(t => `<th>${esc(t.name)}</th>`).join('')}</tr>` + rows.map((v, i) =>
      `<tr><td class="rowh">${key === 'service' ? `<i class="dot" style="background:${serviceVar(v)}"></i>` : ''}${nice(v)}</td>${counts[i].map((n, j) =>
        cell(n, max, `${esc(team[j].name)}: ${n} ${nice(v)} leads${team[j][key === 'language' ? 'languages' : 'services'].includes(v) ? '' : ' (not theirs: partner or queue)'}`)).join('')}</tr>`).join('');
  };
  root.querySelector('#matrix').innerHTML = `<div class="tbl plain"><table class="matrix">${table(langs, 'language', 'Language')}<tr class="gap"><td colspan="${team.length + 1}"></td></tr>${table(SERVICE_ORDER, 'service', 'Service')}</table></div>`;

  // Small multiples
  const mult = root.querySelector('#multiples');
  mult.innerHTML = team.map(t => `<div class="mult" data-rep="${t.id}"><div class="mh"><b>${esc(t.name)}</b><span class="readout muted small">max ${t.max}</span></div><svg viewBox="0 0 300 96" preserveAspectRatio="none"></svg></div>`).join('');
  const tMin = Math.min(...crm.map(r => r.t)), tMax = Math.max(...crm.map(r => r.t));
  for (const t of team) lineChart(mult.querySelector(`[data-rep="${t.id}"]`), byRep[t.id], t, openDays, tMin, tMax);

  renderList(root, crm, team);

  root.querySelector('#rep-grid').onclick = e => { const b = e.target.closest('[data-rep]'); if (!b) return; filter.rep = filter.rep === b.dataset.rep ? null : b.dataset.rep; renderResults(root, { last, team, model }); scrollList(root); };
  root.querySelector('#cats').onclick = e => { const b = e.target.closest('[data-cat]'); if (!b) return; filter.cat = filter.cat === b.dataset.cat ? null : b.dataset.cat; renderResults(root, { last, team, model }); scrollList(root); };
  root.querySelector('#clear-filter').onclick = () => { filter = { rep: null, cat: null }; renderResults(root, { last, team, model }); };
}

function scrollList(root) { root.querySelector('#leadlist-panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }

function renderList(root, crm, team) {
  const rows = crm.filter(r => (!filter.rep || r.owner_rep_id === filter.rep) && (!filter.cat || r.cat === filter.cat))
    .sort((a, b) => b.lead_score - a.lead_score);
  const repName = filter.rep && team.find(t => t.id === filter.rep)?.name;
  const catName = filter.cat && CATS.find(c => c[0] === filter.cat)[1];
  root.querySelector('#list-title').textContent = `${rows.length} leads${repName ? ' for ' + repName : ''}${catName ? ' · ' + catName : ''}, best score first`;
  root.querySelector('#clear-filter').hidden = !filter.rep && !filter.cat;
  const cols = [['Lead', r => `${esc(r.first_name)} ${esc(r.last_name)}`], ['Rep', r => esc(r.owner_rep_id)], ['Lang', r => esc(r.language)],
    ['Service', r => `<i class="dot" style="background:${serviceVar(r.service)}"></i>${nice(r.service)}`], ['Source', r => esc(r.source)],
    ['Score', r => esc(r.lead_score)], ['Expected', r => eur(r.expected_value_eur)], ['Assigned (Lisbon)', r => esc(r.assigned_at_lisbon)], ['Reason', r => esc(r.assignment_reason)]];
  root.querySelector('#leadlist').innerHTML = `<table><thead><tr>${cols.map(c => `<th>${c[0]}</th>`).join('')}</tr></thead><tbody>${rows.slice(0, 200).map(r =>
    `<tr>${cols.map(c => `<td>${c[1](r)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}

function peakOpen(leads, openDays) {
  const w = openDays == null ? Infinity : openDays * 864e5;
  let peak = 0;
  for (const r of leads) { const t = parseUtc(r.created_at_utc).getTime(); peak = Math.max(peak, leads.filter(x => { const u = parseUtc(x.created_at_utc).getTime(); return u <= t && u > t - w; }).length); }
  return peak;
}

function lineChart(box, leads, rep, openDays, tMin, tMax) {
  const svg = box.querySelector('svg'), W = 300, H = 96, pad = 4;
  const w = openDays == null ? Infinity : openDays * 864e5;
  const times = leads.map(r => r.t).sort((a, b) => a - b);
  // open count sampled every 2 hours
  const pts = [];
  for (let t = tMin; t <= tMax + 1; t += 7.2e6) pts.push([t, times.filter(u => u <= t && u > t - w).length]);
  const yMax = Math.max(rep.max * 1.15, ...pts.map(p => p[1]), 1);
  const x = t => pad + (t - tMin) / Math.max(1, tMax - tMin) * (W - 2 * pad);
  const y = v => H - pad - v / yMax * (H - 2 * pad);
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join('');
  svg.innerHTML = `
    <line x1="0" x2="${W}" y1="${y(0)}" y2="${y(0)}" class="axis"/>
    <line x1="0" x2="${W}" y1="${y(rep.max)}" y2="${y(rep.max)}" class="cap"/>
    <path d="${path}L${x(pts.at(-1)[0])},${y(0)}L${x(pts[0][0])},${y(0)}Z" class="area"/>
    <path d="${path}" class="line"/>
    <line class="cross" y1="0" y2="${H}" x1="-10" x2="-10"/>
    <circle class="pt" r="3.5" cx="-10" cy="-10"/>`;
  const readout = box.querySelector('.readout');
  const cross = svg.querySelector('.cross'), dot = svg.querySelector('.pt');
  svg.onmousemove = e => {
    const r = svg.getBoundingClientRect();
    const tx = tMin + ((e.clientX - r.left) / r.width * W - pad) / (W - 2 * pad) * (tMax - tMin);
    let best = pts[0]; for (const p of pts) if (Math.abs(p[0] - tx) < Math.abs(best[0] - tx)) best = p;
    cross.setAttribute('x1', x(best[0])); cross.setAttribute('x2', x(best[0]));
    dot.setAttribute('cx', x(best[0])); dot.setAttribute('cy', y(best[1]));
    const lp = lisbonParts(new Date(best[0]));
    readout.textContent = `${lp.weekday} ${lp.text.slice(5)} · ${best[1]} of ${rep.max} open`;
  };
  svg.onmouseleave = () => { cross.setAttribute('x1', -10); cross.setAttribute('x2', -10); dot.setAttribute('cx', -10); readout.textContent = `max ${rep.max}`; };
}

const minutes = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
