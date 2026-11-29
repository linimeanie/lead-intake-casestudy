// The intake as an animated flow. Every input event is a dot. Step by step the
// dots fall off (repeats, junk, deletions), merge into their lead, get a score,
// split by language, by partner/time, and finally land with a rep.
import { parseCsv } from '../src/csv.js';

export const STEP_NAMES = ['Arrive', 'Clean', 'Score', 'Language', 'Partner & time', 'Reps', 'Ready'];

const LANG_COLORS = { de: '--svc-1', en: '--svc-2', pt: '--svc-3' };
const BINS = [
  ['repeat', 'Repeated events'],
  ['junk', 'Junk, test, invalid'],
  ['deleted', 'Deleted on request'],
  ['known', 'Already in CRM'],
];
const ROUTE_GROUPS = [
  ['partner', 'Partner lead → Caro'],
  ['now', 'A rep is working now'],
  ['later', 'After hours → first rep to start'],
  ['queue', 'Nobody free → queue'],
];

export function categoryOf(r) {
  const a = r.assignment_reason;
  if (a.startsWith('partner_api')) return 'partner';
  if (a.startsWith('queue')) return 'queue';
  if (a.includes('working now')) return 'now';
  return 'later';
}

// Work out what happened to every input row, using the pipeline's own result.
export function buildFlow(eventsCsv, result, team, model) {
  const rows = parseCsv(eventsCsv).rows;
  const crmById = new Map(result.crm.map(r => [r.external_id, r]));
  const mergedInto = new Map();
  for (const r of result.crm) for (const m of (r.merged_external_ids || '').split(';').filter(Boolean)) mergedInto.set(m, r.external_id);
  const rejByExt = new Map();
  const earlierRepeat = new Set();
  for (const r of result.rejected) {
    if (r.reason.startsWith('repeated event (already processed')) earlierRepeat.add(r.event_id);
    else if (!r.reason.startsWith('repeated') && !rejByExt.has(r.external_id)) rejByExt.set(r.external_id, r.reason);
  }
  const seen = new Set();
  const dots = rows.map((r, i) => {
    const id = String(r.event_id || '').trim() || 'row' + i;
    const ext = String(r.external_id || '').trim();
    const type = String(r.event_type || '').trim().toLowerCase();
    const d = { i, id, ext, type, fate: 'junk', reason: '' };
    if (seen.has(id) || earlierRepeat.has(id)) { d.fate = 'repeat'; d.reason = 'repeated event'; return d; }
    seen.add(id);
    const hostOf = e => (crmById.has(e) ? e : mergedInto.get(e));
    if (type === 'lead.deletion_requested') { d.fate = 'deleted'; d.reason = 'deletion request'; return d; }
    if (type === 'lead.updated') {
      const host = hostOf(ext);
      if (host) { d.fate = 'merge'; d.host = host; d.reason = 'update joins its lead'; }
      else if (result.summary.crm_updates.some(u => u.external_id === ext)) { d.fate = 'known'; d.reason = 'update for a lead already in the CRM'; }
      else { d.fate = (rejByExt.get(ext) || '').startsWith('deleted') ? 'deleted' : 'junk'; d.reason = 'update for a removed lead'; }
      return d;
    }
    if (type === 'lead.created') {
      if (crmById.has(ext)) { d.fate = 'lead'; d.lead = crmById.get(ext); d.cat = categoryOf(d.lead); return d; }
      if (mergedInto.has(ext)) { d.fate = 'merge'; d.host = mergedInto.get(ext); d.reason = 'same person, merged'; return d; }
      const why = rejByExt.get(ext) || 'rejected';
      d.reason = why;
      d.fate = why.startsWith('deleted') ? 'deleted' : why.startsWith('already in CRM') ? 'known' : 'junk';
      return d;
    }
    d.reason = 'unknown event type';
    return d;
  });
  const leads = dots.filter(d => d.fate === 'lead');
  const byId = new Map(leads.map(d => [d.ext, d]));
  for (const d of dots) if (d.host) d.hostDot = byId.get(d.host);
  // Score order for the score step.
  [...leads].sort((a, b) => a.lead.lead_score - b.lead.lead_score || a.i - b.i).forEach((d, k) => { d.scoreRank = k; });
  const count = f => dots.filter(d => d.fate === f).length;
  const s = result.summary;
  const hi = leads.filter(d => +d.lead.lead_score >= model.high_score).length;
  const lang = l => leads.filter(d => d.lead.language === l).length;
  const cat = c => leads.filter(d => d.cat === c).length;
  const perRep = team.map(t => ({ ...t, n: leads.filter(d => d.lead.owner_rep_id === t.id).length, peak: s.per_rep.find(p => p.id === t.id) }));
  const stats = {
    events: rows.length, created: rows.filter(r => r.event_type === 'lead.created').length,
    updates: rows.filter(r => r.event_type === 'lead.updated').length, deletions: rows.filter(r => r.event_type === 'lead.deletion_requested').length,
    repeat: count('repeat'), junk: count('junk'), deleted: count('deleted'), known: count('known'), merge: count('merge'),
    leads: leads.length, hi, avg: leads.length ? leads.reduce((a, d) => a + +d.lead.lead_score, 0) / leads.length : 0,
    value: s.expected_value, de: lang('de'), en: lang('en'), pt: lang('pt'), other: leads.length - lang('de') - lang('en') - lang('pt'),
    partner: cat('partner'), now: cat('now'), later: cat('later'), queue: cat('queue'), perRep,
  };
  return { dots, leads, stats, team, model };
}

// ---------------------------------------------------------------- renderer
export function createFlow({ canvas, tooltip }) {
  const ctx = canvas.getContext('2d');
  let W = 1000, H = 560, R = 4, flow = null, step = 0, raf = 0, last = 0, t = 0, labels = [];
  const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#888';
  let colors = {};
  const readColors = () => {
    colors = { ink: css('--ink'), muted: css('--muted'), soft: css('--soft'), card: css('--card'), tomato: css('--tomato'), sun: css('--sun'), teal: css('--teal'),
      de: css('--svc-1'), en: css('--svc-2'), pt: css('--svc-3'), neutral: css('--flow-dot'), line: css('--line') };
  };

  function resize() {
    const w = canvas.clientWidth || 800;
    const narrow = w < 640;
    const cssH = narrow ? w * 1.25 : Math.min(w * 0.56, Math.max(430, window.innerHeight * 0.62));
    W = 1000; H = Math.round(W * cssH / w); R = narrow ? 5.5 : Math.max(3.2, Math.min(4, H / 140));
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(cssH * dpr);
    canvas.style.height = cssH + 'px';
    if (flow) layout(step, true);
  }

  // Place n dots in a grid inside a box; returns positions.
  function grid(n, x, y, w, gap = R * 2.3) {
    const cols = Math.max(1, Math.floor(w / gap));
    return Array.from({ length: n }, (_, k) => [x + (k % cols) * gap + gap / 2, y + Math.floor(k / cols) * gap + gap / 2]);
  }
  const rowsFor = (n, w, gap = R * 2.3) => Math.ceil(n / Math.max(1, Math.floor(w / gap)));

  function binsLayout(dots, active) {
    // Fallen dots collect in small piles along the bottom.
    const present = BINS.filter(([k]) => dots.some(d => d.fate === k || (k === 'junk' && d.fate === 'junk')));
    const bw = W / Math.max(4, present.length);
    const gap = R * 1.9;
    present.forEach(([k, name], j) => {
      const ds = dots.filter(d => d.fate === k);
      const x0 = j * bw + 30, w = bw - 60;
      const rows = rowsFor(ds.length, w, gap);
      const yBase = H - 22;
      grid(ds.length, x0, yBase - rows * gap, w, gap).forEach((p, m) => { ds[m].tx = p[0]; ds[m].ty = p[1]; ds[m].ta = active ? 1 : 0.35; });
      labels.push({ x: x0, y: H - 6, text: `${name} · ${ds.length}`, color: colors.muted, size: 13, faded: !active });
    });
  }

  function bandsLayout(groups, top, bottom, leftLabel = 230) {
    // Groups stacked as horizontal bands, each a grid of dots.
    const gap = R * 2.3, x0 = leftLabel, w = W - x0 - 30;
    const need = groups.map(g => Math.max(Math.ceil(40 / gap), rowsFor(g.dots.length, w, gap)));
    const total = need.reduce((a, b) => a + b, 0) * gap + (groups.length - 1) * 18;
    let y = top + Math.max(0, (bottom - top - total) / 2);
    groups.forEach((g, j) => {
      grid(g.dots.length, x0, y, w, gap).forEach((p, m) => { g.dots[m].tx = p[0]; g.dots[m].ty = p[1]; g.dots[m].ta = 1; });
      labels.push({ x: x0 - 16, y: y + gap * 0.8, text: g.label, align: 'right', color: colors.ink, size: 15, bold: true });
      labels.push({ x: x0 - 16, y: y + gap * 0.8 + 18, text: `${g.dots.length} leads`, align: 'right', color: colors.muted, size: 13 });
      y += need[j] * gap + 18;
    });
  }

  function layout(s, instant = false) {
    if (!flow) return;
    readColors();
    labels = [];
    const { dots, leads, team, model } = flow;
    const narrow = H > W * 0.9;
    const fallen = dots.filter(d => !['lead', 'merge'].includes(d.fate));
    const merges = dots.filter(d => d.fate === 'merge');
    const stagger = d => (instant ? 0 : (d.i % 97) / 97 * 0.7);
    for (const d of dots) { d.delay = stagger(d); d.style = 'neutral'; }

    if (s === 0) {
      // A chaotic cloud of everything that arrived.
      const cx = W / 2, cy = H * 0.47, rx = W * 0.42, ry = H * 0.4;
      for (const d of dots) {
        const a = hash(d.i * 3 + 1) * Math.PI * 2, rr = Math.sqrt(hash(d.i * 7 + 2));
        d.tx = cx + Math.cos(a) * rx * rr; d.ty = cy + Math.sin(a) * ry * rr; d.ta = 1; d.wander = true;
      }
      return;
    }
    for (const d of dots) d.wander = false;
    binsLayout(dots, s === 1);
    for (const d of merges) { const h = d.hostDot; d.follow = h; d.ta = s === 1 ? 0.9 : 0; }

    const top = 20, bottom = H - (narrow ? 140 : 90);
    if (s === 1) {
      const w = Math.min(W * 0.7, 760), x = (W - w) / 2;
      const rows = rowsFor(leads.length, w);
      grid(leads.length, x, (top + bottom) / 2 - rows * R * 1.15, w).forEach((p, k) => { leads[k].tx = p[0]; leads[k].ty = p[1]; leads[k].ta = 1; });
      labels.push({ x: W / 2, y: (top + bottom) / 2 - rows * R * 1.15 - 12, text: `${leads.length} real leads`, align: 'center', color: colors.ink, size: 16, bold: true });
    } else if (s === 2) {
      const w = Math.min(W * 0.8, 820), x = (W - w) / 2;
      const sorted = [...leads].sort((a, b) => a.scoreRank - b.scoreRank);
      const rows = rowsFor(sorted.length, w);
      // Fill column by column from left (low) to right (high).
      const gap = R * 2.3, cols = Math.ceil(sorted.length / rows);
      const y0 = (top + bottom) / 2 - rows * gap / 2;
      const xs = (W - cols * gap) / 2;
      sorted.forEach((d, k) => { d.tx = xs + Math.floor(k / rows) * gap + gap / 2; d.ty = y0 + (rows - 1 - (k % rows)) * gap + gap / 2; d.ta = 1; d.style = 'score'; });
      const firstHi = sorted.findIndex(d => +d.lead.lead_score >= model.high_score);
      if (firstHi >= 0) labels.push({ line: true, x: xs + Math.floor(firstHi / rows) * gap, y1: y0 - 14, y2: y0 + rows * gap + 6, color: colors.sun });
      labels.push({ x: xs, y: y0 + rows * gap + 26, text: '← low win chance', color: colors.muted, size: 14 });
      labels.push({ x: xs + cols * gap, y: y0 + rows * gap + 26, text: 'high win chance →', align: 'right', color: colors.muted, size: 14 });
      if (firstHi >= 0) labels.push({ x: xs + Math.floor(firstHi / rows) * gap + 6, y: y0 - 20, text: `best ${leads.length - firstHi}: score ${model.high_score}+`, color: colors.ink, size: 14, bold: true });
    } else if (s === 3) {
      const names = { de: 'German', en: 'English', pt: 'Portuguese' };
      const keys = [...new Set(leads.map(d => d.lead.language || '?'))].sort((a, b) => leads.filter(d => d.lead.language === b).length - leads.filter(d => d.lead.language === a).length);
      bandsLayout(keys.map(k => ({ label: names[k] || 'Unknown', dots: leads.filter(d => (d.lead.language || '?') === k) })), top, bottom, narrow ? 260 : 230);
      for (const d of leads) d.style = 'lang';
    } else if (s === 4) {
      bandsLayout(ROUTE_GROUPS.map(([k, label]) => ({ label, dots: leads.filter(d => d.cat === k) })).filter(g => g.dots.length), top, bottom, narrow ? 380 : 300);
      for (const d of leads) d.style = 'lang';
    } else if (s === 6) {
      // Everything packs into the import file.
      const w = Math.min(W * 0.6, 640), x = (W - w) / 2;
      const ordered = [...leads].sort((a, b) => a.i - b.i);
      const y0 = H * 0.3 + 60;
      grid(ordered.length, x, y0, w).forEach((p, k) => { ordered[k].tx = p[0]; ordered[k].ty = p[1]; ordered[k].ta = 1; ordered[k].style = 'lang'; });
      labels.push({ x: W / 2, y: H * 0.3, text: `crm_import.csv · ${leads.length} rows`, align: 'center', color: colors.ink, size: narrow ? 36 : 26, bold: true, box: true });
    } else if (s === 5) {
      // Columns per rep, best leads at the bottom of each column.
      const n = team.length, colW = (W - 40) / n, gap = R * 2.3;
      const perCol = Math.max(1, Math.floor((colW - 16) / gap));
      const base = bottom - 10;
      team.forEach((rep, j) => {
        const ds = leads.filter(d => d.lead.owner_rep_id === rep.id).sort((a, b) => b.lead.lead_score - a.lead.lead_score);
        const x0 = 20 + j * colW + (colW - perCol * gap) / 2;
        ds.forEach((d, k) => { d.tx = x0 + (k % perCol) * gap + gap / 2; d.ty = base - Math.floor(k / perCol) * gap - gap / 2; d.ta = 1; d.style = 'lang'; });
        const info = flow.stats.perRep[j];
        labels.push({ x: 20 + j * colW + colW / 2, y: base + 22, text: rep.name, align: 'center', color: colors.ink, size: narrow ? 22 : 15, bold: true });
        labels.push({ x: 20 + j * colW + colW / 2, y: base + (narrow ? 48 : 40), text: `${info.n} leads`, align: 'center', color: colors.muted, size: narrow ? 19 : 13 });
      });
    }
    if (instant) for (const d of dots) { d.x = d.tx ?? d.x; d.y = d.ty ?? d.y; d.a = d.ta ?? 1; d.delay = 0; }
  }

  function dotColor(d) {
    if (['repeat', 'junk', 'deleted', 'known'].includes(d.fate) && step >= 1) return d.fate === 'known' ? colors.muted : colors.tomato;
    if (d.fate === 'merge' && step >= 1) return colors.teal;
    if (d.style === 'score') {
      const s = +d.lead.lead_score;
      if (s >= flow.model.high_score) return colors.sun;
      return mix(colors.soft, colors.de, Math.min(1, 0.25 + s / flow.model.high_score * 0.75));
    }
    if (d.style === 'lang' && d.lead) return colors[d.lead.language] || colors.muted;
    return colors.neutral;
  }

  function frame(ms) {
    const dt = Math.min(0.05, (ms - (last || ms)) / 1000); last = ms; t += dt;
    if (flow) {
      for (const d of flow.dots) {
        if (d.delay > 0) { d.delay -= dt; continue; }
        let tx = d.tx, ty = d.ty;
        if (d.follow && step >= 1) { tx = d.follow.x; ty = d.follow.y; }
        if (d.wander) { tx += Math.sin(t * 1.3 + d.i) * 6; ty += Math.cos(t * 1.1 + d.i * 1.7) * 6; }
        const k = Math.min(1, dt * 4.5);
        d.x += (tx - d.x) * k; d.y += (ty - d.y) * k; d.a += ((d.ta ?? 1) - d.a) * k;
      }
    }
    draw();
    raf = requestAnimationFrame(frame);
  }

  function draw() {
    const scale = canvas.width / W;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, W, H);
    if (!flow) return;
    for (const l of labels) if (l.line) { ctx.strokeStyle = l.color; ctx.lineWidth = 3; ctx.setLineDash([6, 5]); ctx.beginPath(); ctx.moveTo(l.x, l.y1); ctx.lineTo(l.x, l.y2); ctx.stroke(); ctx.setLineDash([]); }
    for (const d of flow.dots) {
      if (d.a < 0.02) continue;
      ctx.globalAlpha = d.a;
      ctx.fillStyle = dotColor(d);
      ctx.beginPath(); ctx.arc(d.x, d.y, R, 0, Math.PI * 2); ctx.fill();
      if (d.lead && step >= 3 && +d.lead.lead_score >= flow.model.high_score) { ctx.strokeStyle = colors.sun; ctx.lineWidth = 2; ctx.stroke(); }
      if (d === hover) { ctx.strokeStyle = colors.ink; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(d.x, d.y, R + 3, 0, Math.PI * 2); ctx.stroke(); }
    }
    ctx.globalAlpha = 1;
    for (const l of labels) {
      if (l.line) continue;
      ctx.font = `${l.bold ? 800 : 600} ${l.size}px Nunito, system-ui, sans-serif`;
      ctx.textAlign = l.align || 'left'; ctx.textBaseline = 'middle';
      if (l.box) {
        const w = ctx.measureText(l.text).width + 40, h = l.size + 26;
        const x = l.align === 'center' ? l.x - w / 2 : l.x;
        ctx.fillStyle = colors.card; ctx.strokeStyle = colors.line; ctx.lineWidth = 3;
        ctx.fillRect(x, l.y - h / 2, w, h); ctx.strokeRect(x, l.y - h / 2, w, h);
      }
      ctx.globalAlpha = l.faded ? 0.5 : 1;
      ctx.fillStyle = l.color; ctx.fillText(l.text, l.x, l.y);
      ctx.globalAlpha = 1;
    }
  }

  // Hover: show the id and what happened to it.
  let hover = null;
  canvas.addEventListener('mousemove', e => {
    if (!flow) return;
    const r = canvas.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width * W, y = (e.clientY - r.top) / r.height * H;
    hover = null; let best = (R * 3) ** 2;
    for (const d of flow.dots) { if (d.a < 0.3) continue; const dd = (d.x - x) ** 2 + (d.y - y) ** 2; if (dd < best) { best = dd; hover = d; } }
    if (!hover) { tooltip.hidden = true; return; }
    tooltip.innerHTML = describe(hover);
    tooltip.hidden = false;
    tooltip.style.left = Math.min(window.innerWidth - 300, e.clientX + 14) + 'px';
    tooltip.style.top = (e.clientY + 16) + 'px';
  });
  canvas.addEventListener('mouseleave', () => { hover = null; tooltip.hidden = true; });

  function describe(d) {
    const head = `<b>${esc(d.ext || d.id)}</b> <span class="t-mute">${esc(d.type.replace('lead.', ''))}</span>`;
    if (step === 0) return head;
    if (d.fate !== 'lead') return `${head}<br>${esc(d.reason)}${d.host ? ` → ${esc(d.host)}` : ''}`;
    const l = d.lead;
    if (step === 1) return `${head}<br>${esc(l.first_name)} ${esc(l.last_name)} · ${esc(l.service.replace(/_/g, ' '))}`;
    if (step === 2) return `${head}<br>score ${l.lead_score} · expected €${(+l.expected_value_eur).toLocaleString('en-US')}`;
    if (step === 3) return `${head}<br>language ${esc(l.language)} · score ${l.lead_score}`;
    return `${head}<br>${esc(l.owner_rep_id)} at ${esc(l.assigned_at_lisbon)}<br><span class="t-mute">${esc(l.assignment_reason)}</span>`;
  }

  window.addEventListener('resize', () => resize());
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => layout(step, false));

  return {
    load(f) {
      flow = f; step = 0; resize();
      for (const d of flow.dots) { d.x = W / 2 + (Math.random() - 0.5) * 60; d.y = -20 - Math.random() * 200; d.a = 1; }
      layout(0);
      if (!raf) raf = requestAnimationFrame(frame);
    },
    go(s) {
      step = s;
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) layout(s, true); else layout(s);
    },
    get step() { return step; },
  };
}

const hash = n => { const x = Math.sin(n * 12.9898) * 43758.5453; return x - Math.floor(x); };

function mix(a, b, f) {
  const p = h => { h = h.replace('#', ''); if (h.length === 3) h = h.split('').map(c => c + c).join(''); return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16)); };
  try { const x = p(a), y = p(b); return `rgb(${x.map((v, i) => Math.round(v + (y[i] - v) * f)).join(',')})`; } catch { return b; }
}
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
