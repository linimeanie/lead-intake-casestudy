// The intake as an animated flow. Every input event is a dot. Step by step the
// dots fall off (repeats, junk, deletions), merge into their lead, get a score,
// split by language, by partner/time, and finally land with a rep.
import { parseCsv } from '../src/csv.js';

export const STEP_NAMES = ['Arrive', 'Clean', 'Score', 'Language', 'Partner & time', 'Reps', 'Ready'];

const BINS = [
  ['repeat', 'Repeated events'],
  ['junk', 'Junk, test, invalid'],
  ['deleted', 'Deleted on request'],
  ['known', 'Already in CRM'],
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
// One crowd of dots that moves from step to step. Each step only gives the
// dots new targets; they always continue from where they are.

// Playful palette, one colour per segment. Grey only for dots that drop out.
export const PALETTE = {
  light: { sky: '#4cc9f0', coral: '#ff6b6b', mint: '#2ec4b6', sun: '#ffbe0b', violet: '#8b5cf6', pink: '#f15bb5', lime: '#80c442', ocean: '#3a86ff',
    out: '#b8bfcc', outText: '#8a93a6', ink: '#23233a', muted: '#5d6178', card: '#ffffff', line: '#23233a' },
  dark: { sky: '#5fd4f7', coral: '#ff8080', mint: '#3fe0cf', sun: '#ffc93c', violet: '#a78bfa', pink: '#f57ac6', lime: '#9be05c', ocean: '#5f9dff',
    out: '#4a5270', outText: '#8f98b8', ink: '#eef0ff', muted: '#a7aed0', card: '#1e2645', line: '#0b0f22' },
};
const REP_COLORS = ['ocean', 'coral', 'mint', 'violet', 'lime', 'pink'];
const OUT_SPOTS = { repeat: [0.06, 0.22], junk: [0.06, 0.8], deleted: [0.94, 0.22], known: [0.94, 0.8] };

export function createFlow({ canvas, tooltip }) {
  const ctx = canvas.getContext('2d');
  let W = 1000, H = 600, R = 4, flow = null, step = 0, raf = 0, last = 0, t = 0, labels = [], c = PALETTE.light;
  const isDark = () => window.matchMedia('(prefers-color-scheme: dark)').matches;

  function resize() {
    const w = canvas.clientWidth || 800;
    const narrow = w < 560;
    const cssH = narrow ? w * 1.2 : Math.min(w * 0.68, Math.max(460, window.innerHeight * 0.7));
    W = 1000; H = Math.round(W * cssH / w); R = narrow ? 6 : 4.2;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(cssH * dpr);
    canvas.style.height = cssH + 'px';
    if (flow) layout(step, true);
  }

  // Sunflower disc: organic, evenly filled cluster around (cx, cy).
  function cluster(dots, cx, cy, spread = 1) {
    const gap = R * 2.5 * spread;
    dots.forEach((d, k) => {
      const r = gap * 0.56 * Math.sqrt(k + 0.5), a = k * 2.39996 + (hash(d.i) - 0.5) * 0.5;
      d.tx = cx + Math.cos(a) * r * 1.12 + (hash(d.i + 9) - 0.5) * gap * 0.5;
      d.ty = cy + Math.sin(a) * r * 0.92 + (hash(d.i + 5) - 0.5) * gap * 0.5;
      d.ta = 1;
    });
    return gap * 0.56 * Math.sqrt(dots.length + 0.5) * 0.92; // vertical radius
  }
  function label(cx, cy, radius, title, count, color) {
    labels.push({ x: cx, y: cy - radius - 30, text: title, color: color || c.ink, size: 15, bold: true });
    if (count != null) labels.push({ x: cx, y: cy - radius - 12, text: `${count}`, color: c.muted, size: 14 });
  }

  function layout(s, instant = false) {
    if (!flow) return;
    c = PALETTE[isDark() ? 'dark' : 'light'];
    labels = [];
    const { dots, leads, team, model, stats } = flow;
    const narrow = H > W;
    const out = dots.filter(d => !['lead', 'merge'].includes(d.fate));
    const merges = dots.filter(d => d.fate === 'merge');
    for (const d of dots) { d.delay = instant ? 0 : hash(d.i + 3) * 0.6; }
    const X = f => f * W, Y = f => f * H;

    if (s === 0) {
      // Everything arrives as one mixed, buzzing crowd.
      cluster(dots, X(0.5), Y(0.53), 1.25);
      for (const d of dots) d.color = ['sky', 'coral', 'mint', 'sun', 'violet', 'pink'][Math.floor(hash(d.i + 1) * 6)];
      labels.push({ x: X(0.5), y: Y(0.07), text: `${stats.events} rows arrived`, color: c.ink, size: 17, bold: true });
      return finish(instant);
    }

    // Dropped dots drift to the sides and stay there, grey.
    for (const [k, name] of BINS) {
      const ds = out.filter(d => d.fate === k);
      if (!ds.length) continue;
      const [fx, fy] = OUT_SPOTS[k];
      const cx = narrow ? X(fx < 0.5 ? 0.2 : 0.8) : X(fx), cy = narrow ? Y(fy < 0.5 ? 0.09 : 0.95) : Y(fy);
      const rad = cluster(ds, cx, cy, 0.85);
      for (const d of ds) { d.color = 'out'; d.ta = s === 1 ? 1 : 0.55; }
      labels.push({ x: cx, y: cy + rad + 16, text: `${name} · ${ds.length}`, color: c.outText, size: 13, bold: s === 1 });
    }
    for (const d of merges) { d.follow = d.hostDot; d.ta = s === 1 ? 1 : 0; d.color = 'sun'; }

    const cx = X(0.5), cy = Y(0.55);
    if (s === 1) {
      const rad = cluster(leads, cx, cy, 1);
      for (const d of leads) d.color = 'sky';
      label(cx, cy, rad, 'Real leads', stats.leads);
      labels.push({ x: cx, y: cy + rad + 22, text: `${stats.merge} duplicates and updates merged in (yellow)`, color: c.muted, size: 13 });
    } else if (s === 2) {
      // Score floors: each band sits a little higher, like floors of a building.
      const hs = model.high_score;
      const bands = [['Low chance', d => d < 0.1, 'violet'], ['Some chance', d => d >= 0.1 && d < 0.2, 'sky'], ['Good chance', d => d >= 0.2 && d < hs, 'mint'], [`Best · ${hs}+`, d => d >= hs, 'sun']];
      const pos = narrow ? [[0.3, 0.8], [0.72, 0.62], [0.3, 0.42], [0.7, 0.22]] : [[0.24, 0.74], [0.42, 0.62], [0.6, 0.5], [0.77, 0.38]];
      bands.forEach(([name, test, col], j) => {
        const ds = leads.filter(d => test(+d.lead.lead_score));
        const rad = cluster(ds, X(pos[j][0]), Y(pos[j][1]), 0.95);
        for (const d of ds) d.color = col;
        label(X(pos[j][0]), Y(pos[j][1]), rad, name, ds.length);
      });
    } else if (s === 3) {
      const names = { de: 'German', en: 'English', pt: 'Portuguese' }, cols = { de: 'ocean', en: 'coral', pt: 'mint' };
      const keys = ['de', 'en', 'pt', ...new Set(leads.map(d => d.lead.language).filter(l => !['de', 'en', 'pt'].includes(l)))];
      const pos = narrow ? [[0.5, 0.42], [0.3, 0.78], [0.72, 0.78], [0.5, 0.88]] : [[0.4, 0.55], [0.7, 0.42], [0.72, 0.75], [0.84, 0.6]];
      keys.forEach((k, j) => {
        const ds = leads.filter(d => d.lead.language === k);
        if (!ds.length) return;
        const p = pos[Math.min(j, pos.length - 1)];
        const rad = cluster(ds, X(p[0]), Y(p[1]));
        for (const d of ds) d.color = cols[k] || 'violet';
        label(X(p[0]), Y(p[1]), rad, names[k] || 'Unknown', ds.length);
      });
    } else if (s === 4) {
      const groups = [['partner', 'Partner → Caro', 'pink'], ['now', 'Rep working now', 'mint'], ['later', 'After hours → first to start', 'violet'], ['queue', 'Nobody free → queue', 'sun']];
      const pos = narrow ? [[0.3, 0.3], [0.72, 0.42], [0.32, 0.7], [0.72, 0.8]] : [[0.27, 0.38], [0.5, 0.68], [0.73, 0.38], [0.86, 0.75]];
      groups.forEach(([k, name, col], j) => {
        const ds = leads.filter(d => d.cat === k);
        if (!ds.length) return;
        const rad = cluster(ds, X(pos[j][0]), Y(pos[j][1]));
        for (const d of ds) d.color = col;
        label(X(pos[j][0]), Y(pos[j][1]), rad, name, ds.length);
      });
    } else if (s === 5) {
      const cols = narrow ? 2 : 3;
      team.forEach((rep, j) => {
        const ds = leads.filter(d => d.lead.owner_rep_id === rep.id);
        const px = narrow ? 0.3 + (j % 2) * 0.42 : 0.24 + (j % 3) * 0.26;
        const py = narrow ? 0.28 + Math.floor(j / 2) * 0.27 : 0.38 + Math.floor(j / cols) * 0.36;
        const rad = cluster(ds, X(px), Y(py), 0.95);
        for (const d of ds) d.color = REP_COLORS[j % REP_COLORS.length];
        label(X(px), Y(py), rad, rep.name, ds.length);
      });
    } else if (s === 6) {
      const rad = cluster([...leads].sort((a, b) => a.i - b.i), cx, cy, 0.9);
      labels.push({ x: cx, y: cy - rad - 34, text: 'crm_import.csv', color: c.ink, size: 20, bold: true, box: true });
      labels.push({ x: cx, y: cy + rad + 24, text: `${stats.leads} rows, ready to upload`, color: c.muted, size: 14 });
    }
    finish(instant);
  }

  function finish(instant) {
    if (instant && flow) for (const d of flow.dots) { d.x = d.tx; d.y = d.ty; d.a = d.ta ?? 1; d.delay = 0; }
  }

  function frame(ms) {
    const dt = Math.min(0.05, (ms - (last || ms)) / 1000); last = ms; t += dt;
    if (flow) {
      for (const d of flow.dots) {
        if (d.delay > 0) { d.delay -= dt; continue; }
        let tx = d.tx, ty = d.ty;
        if (d.follow && step >= 1) { tx = d.follow.x; ty = d.follow.y; }
        // Gentle float, so the crowd feels alive.
        const amp = step === 0 ? 5 : 1.6;
        tx += Math.sin(t * 1.1 + d.i * 0.7) * amp; ty += Math.cos(t * 0.9 + d.i * 1.3) * amp;
        const k = Math.min(1, dt * 3.2);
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
    for (const d of flow.dots) {
      if (d.a < 0.02) continue;
      ctx.globalAlpha = d.a;
      ctx.fillStyle = c[d.color] || c.sky;
      ctx.beginPath(); ctx.arc(d.x, d.y, R, 0, Math.PI * 2); ctx.fill();
      if (d === hover) { ctx.strokeStyle = c.ink; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(d.x, d.y, R + 3, 0, Math.PI * 2); ctx.stroke(); }
    }
    ctx.globalAlpha = 1;
    for (const l of labels) {
      ctx.font = `${l.bold ? 800 : 600} ${l.size}px Nunito, system-ui, sans-serif`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      if (l.box) {
        const w = ctx.measureText(l.text).width + 32, h = l.size + 20;
        ctx.fillStyle = c.card; ctx.strokeStyle = c.line; ctx.lineWidth = 3;
        roundRect(l.x - w / 2, l.y - h / 2, w, h, 8); ctx.fill(); ctx.stroke();
      }
      ctx.fillStyle = l.color; ctx.fillText(l.text, l.x, l.y);
    }
  }
  function roundRect(x, y, w, h, r) { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }

  // Hover: the id and what happened to it.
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
    if (step === 3) return `${head}<br>language ${esc(l.language)} · ${esc(l.service.replace(/_/g, ' '))}`;
    return `${head}<br>${esc(l.owner_rep_id)} at ${esc(l.assigned_at_lisbon)}<br><span class="t-mute">${esc(l.assignment_reason)}</span>`;
  }

  window.addEventListener('resize', () => resize());
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => layout(step, false));

  return {
    load(f) {
      const first = !flow;
      flow = f; step = 0; resize();
      // Rows drop in from above the first time.
      for (const d of flow.dots) { d.x = W / 2 + (hash(d.i) - 0.5) * W * 0.8; d.y = -20 - hash(d.i + 2) * 200; d.a = 1; }
      layout(0);
      if (first || !raf) raf = requestAnimationFrame(frame);
    },
    go(s) {
      step = s;
      layout(s, window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    },
    get step() { return step; },
  };
}

const hash = n => { const x = Math.sin(n * 12.9898 + 78.233) * 43758.5453; return x - Math.floor(x); };
const esc = s => String(s ?? '').replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
