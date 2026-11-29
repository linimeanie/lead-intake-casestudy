// The intake as an animated flow. Every input event is a dot. Step by step the
// dots fall off (repeats, junk, deletions), merge into their lead, get a score,
// split by language, by partner/time, and finally land with a rep.
import { parseCsv } from '../src/csv.js';

export const STEP_NAMES = ['Arrive', 'Repeats', 'Invalid', 'Merge', 'Score', 'Partner', 'Language', 'Reps', 'Ready'];

// Every pile a dot can drop into, the step it leaves at, and where it lands
// (fractions of the stage). Piles that share a spot are drawn as one heap.
const BINS = [
  ['repeat', 'Repeated event', 1, [0.1, 0.22]],
  ['noname', 'Missing name', 2, [0.1, 0.52]],
  ['test', 'Test lead', 2, [0.1, 0.8]],
  ['nocontact', 'No way to contact', 2, [0.1, 0.8]],
  ['junk', 'Other invalid', 2, [0.1, 0.8]],
  ['merge', 'Joined its lead', 3, [0.9, 0.22]],
  ['deleted', 'Deleted on request', 3, [0.9, 0.52]],
  ['known', 'Already in CRM', 3, [0.9, 0.8]],
];
const junkKind = why => why.startsWith('test') ? 'test' : /missing (first|last)_name/.test(why) ? 'noname' : /no email or phone|invalid/.test(why) ? 'nocontact' : 'junk';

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
      d.fate = why.startsWith('deleted') ? 'deleted' : why.startsWith('already in CRM') ? 'known' : junkKind(why);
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
  light: { sky: '#4cc9f0', coral: '#ff6b6b', mint: '#2ec4b6', sun: '#ffbe0b', violet: '#8b5cf6', pink: '#f15bb5', lime: '#80c442', ocean: '#3a86ff', raw: '#8a93a6',
    out: '#c9ced9', outText: '#8a93a6', ink: '#23233a', muted: '#5d6178', card: '#ffffff', line: '#23233a' },
  dark: { sky: '#5fd4f7', coral: '#ff8080', mint: '#3fe0cf', sun: '#ffc93c', violet: '#a78bfa', pink: '#f57ac6', lime: '#9be05c', ocean: '#5f9dff', raw: '#8f98b8',
    out: '#3e4664', outText: '#8f98b8', ink: '#eef0ff', muted: '#a7aed0', card: '#1e2645', line: '#0b0f22' },
};
const REP_COLORS = ['ocean', 'coral', 'mint', 'violet', 'lime', 'pink'];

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
  // `chaos` scatters the dots so a cluster looks like a loose crowd.
  function cluster(dots, cx, cy, spread = 1, chaos = 1) {
    const gap = R * 2.6 * spread;
    dots.forEach((d, k) => {
      const r = gap * 0.56 * Math.sqrt(k + 0.5) * (0.85 + hash(d.i + 11) * 0.3), a = k * 2.39996 + (hash(d.i) - 0.5) * 0.9 * chaos;
      d.tx = cx + Math.cos(a) * r * 1.15 + (hash(d.i + 9) - 0.5) * gap * 1.1 * chaos;
      d.ty = cy + Math.sin(a) * r * 0.9 + (hash(d.i + 5) - 0.5) * gap * 1.1 * chaos;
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
    for (const d of dots) d.delay = instant ? 0 : hash(d.i + 3) * 0.6;
    const X = f => f * W, Y = f => f * H;
    const cx = X(0.5), cy = Y(narrow ? 0.5 : 0.55);
    const binOf = d => BINS.find(b => b[0] === d.fate);

    // Dropouts: once a dot leaves, it stays in its grey heap on the side.
    if (s > 0) {
      const spots = new Map();
      for (const [k, name, at, pos] of BINS) {
        if (at > s) continue;
        const ds = dots.filter(d => d.fate === k);
        if (!ds.length) continue;
        const key = pos.join();
        if (!spots.has(key)) spots.set(key, { pos, parts: [], ds: [] });
        const g = spots.get(key);
        g.parts.push([name, ds.length, at]); g.ds.push(...ds);
      }
      for (const { pos, parts, ds } of spots.values()) {
        const left = pos[0] < 0.5;
        const px = narrow ? (left ? 0.15 : 0.85) : pos[0], py = narrow ? 0.1 + pos[1] * 0.8 : pos[1];
        const rad = cluster(ds, X(px), Y(py), 1.1, 1.2);
        for (const d of ds) { d.color = 'out'; d.ta = 0.85; }
        let ly = Y(py) + rad + 18;
        for (const [name, n, at] of parts) {
          labels.push({ x: X(px), y: ly, text: `${name} · ${n}`, color: c.outText, size: 13, bold: at === s });
          ly += 17;
        }
      }
    }
    const inCrowd = dots.filter(d => { const b = binOf(d); return !b || b[2] > s; });

    if (s <= 3) {
      // Until the merge step, everything still in play is one grey crowd.
      // After it, only the real leads remain, and they get their colour.
      const rad = cluster(inCrowd, cx, cy, 1.15, 1.1);
      for (const d of inCrowd) d.color = s === 3 ? 'sky' : 'raw';
      label(cx, cy, rad, s === 0 ? 'Rows arrived' : s === 3 ? 'Real leads' : 'Still in play', inCrowd.length);
    } else if (s === 4) {
      // Score floors: each band one floor higher. Nobody drops out here:
      // a low score still gets a rep, the score only decides which one.
      const hs = model.high_score;
      const bands = [['Low', d => d < 0.1, 'violet'], ['Medium', d => d >= 0.1 && d < 0.2, 'sky'], ['Good', d => d >= 0.2 && d < hs, 'mint'], [`Hot · ${Math.round(hs * 100)}%+`, d => d >= hs, 'sun']];
      const pos = narrow ? [[0.36, 0.82], [0.64, 0.64], [0.36, 0.44], [0.64, 0.24]] : [[0.3, 0.8], [0.42, 0.64], [0.54, 0.48], [0.66, 0.32]];
      bands.forEach(([name, test, col], j) => {
        const ds = leads.filter(d => test(+d.lead.lead_score));
        const rad = cluster(ds, X(pos[j][0]), Y(pos[j][1]), 1.05);
        for (const d of ds) d.color = col;
        label(X(pos[j][0]), Y(pos[j][1]), rad, name, ds.length);
      });
    } else if (s === 5 || s === 6) {
      // Partner leads peel off to Caro first. Then the rest split by language;
      // leads with no free rep for their language and service go to Caro's queue.
      const caro = [X(narrow ? 0.64 : 0.68), Y(narrow ? 0.2 : 0.28)];
      const partner = leads.filter(d => d.cat === 'partner');
      const r1 = cluster(partner, ...caro, 1);
      for (const d of partner) d.color = 'pink';
      label(...caro, r1, 'Partner → Caro', partner.length);
      if (s === 5) {
        const rest = leads.filter(d => d.cat !== 'partner');
        const at = [X(narrow ? 0.42 : 0.4), Y(narrow ? 0.62 : 0.62)];
        const rad = cluster(rest, ...at, 1.1);
        for (const d of rest) d.color = 'sky';
        label(...at, rad, 'To the sales team', rest.length);
      } else {
        const queue = [X(narrow ? 0.64 : 0.7), Y(narrow ? 0.86 : 0.78)];
        const q = leads.filter(d => d.cat === 'queue');
        const rq = cluster(q, ...queue, 1);
        for (const d of q) d.color = 'sun';
        label(...queue, rq, 'No free rep → queue', q.length);
        const rest = leads.filter(d => d.cat !== 'partner' && d.cat !== 'queue');
        const names = { de: 'German', en: 'English', pt: 'Portuguese' }, cols = { de: 'ocean', en: 'coral', pt: 'mint' };
        const n = k => rest.filter(d => d.lead.language === k).length;
        const keys = [...new Set(rest.map(d => d.lead.language))].sort((a, b) => n(b) - n(a));
        const pos = narrow ? [[0.36, 0.46], [0.36, 0.8], [0.64, 0.56], [0.5, 0.94]] : [[0.36, 0.5], [0.5, 0.82], [0.47, 0.2], [0.3, 0.86]];
        keys.forEach((k, j) => {
          const ds = rest.filter(d => d.lead.language === k);
          const p = pos[Math.min(j, pos.length - 1)];
          const rad = cluster(ds, X(p[0]), Y(p[1]));
          for (const d of ds) d.color = cols[k] || 'violet';
          label(X(p[0]), Y(p[1]), rad, names[k] || k, ds.length);
        });
      }
    } else if (s === 7) {
      team.forEach((rep, j) => {
        const ds = leads.filter(d => d.lead.owner_rep_id === rep.id);
        const px = narrow ? 0.36 + (j % 2) * 0.28 : 0.3 + (j % 3) * 0.2;
        const py = narrow ? 0.24 + Math.floor(j / 2) * 0.28 : 0.34 + Math.floor(j / 3) * 0.42;
        const rad = cluster(ds, X(px), Y(py), 1);
        for (const d of ds) d.color = REP_COLORS[j % REP_COLORS.length];
        label(X(px), Y(py), rad, rep.name, ds.length);
      });
    } else if (s === 8) {
      const rad = cluster([...leads].sort((a, b) => a.i - b.i), cx, cy, 1);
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
        // Gentle float, so the crowd feels alive.
        const amp = step === 0 ? 5 : 2.2;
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
    const bin = BINS.find(b => b[0] === d.fate);
    if (bin && bin[2] <= step) return `${head}<br>${esc(d.reason)}${d.host ? ` → ${esc(d.host)}` : ''}`;
    if (step < 3 || !d.lead) return head;
    const l = d.lead;
    if (step === 3) return `${head}<br>${esc(l.first_name)} ${esc(l.last_name)} · ${esc(l.service.replace(/_/g, ' '))}`;
    if (step === 4) return `${head}<br>win chance ${Math.round(l.lead_score * 100)}% · expected €${(+l.expected_value_eur).toLocaleString('en-US')}`;
    if (step === 5 || step === 6) return `${head}<br>${esc(l.source.replace(/_/g, ' '))} · language ${esc(l.language)} · ${esc(l.service.replace(/_/g, ' '))}`;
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
