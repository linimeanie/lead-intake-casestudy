// The intake as one journey. Every input row is a dot. The sales team lives in
// a row of houses on the right. Step by step the dots are cleaned, enriched,
// scored and matched, moving closer to the houses, until each lead is inside
// the house of the rep who gets it.
import { parseCsv } from '../src/csv.js';
import { normLanguage, detectLanguage } from '../src/clean.js';
import { tierOf } from '../src/score.js';

export const STEP_NAMES = ['Arrive', 'Repeats', 'Invalid', 'Merge', 'Language', 'Score', 'Match', 'Assign'];

// Grey heaps along the bottom: what drops out, at which step, and where.
const BINS = [
  ['repeat', 'Repeated', 1, 0.07],
  ['noname', 'Missing name', 2, 0.18],
  ['test', 'Test lead', 2, 0.28],
  ['nocontact', 'No contact', 2, 0.28],
  ['junk', 'Other invalid', 2, 0.28],
  ['merge', 'Joined its lead', 3, 0.4],
  ['deleted', 'Deleted', 3, 0.51],
  ['known', 'Already in CRM', 3, 0.51],
];
const binOf = d => BINS.find(b => b[0] === d.fate);
const junkKind = why => why.startsWith('test') ? 'test' : /missing (first|last)_name/.test(why) ? 'noname' : /no email or phone|invalid/.test(why) ? 'nocontact' : 'junk';

export function categoryOf(r) {
  const a = r.assignment_reason;
  if (a.startsWith('partner_api')) return 'partner';
  if (a.startsWith('queue')) return 'queue';
  return 'team';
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
    const d = { i, id, ext, type, fate: 'junk', reason: '', raw: r };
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
      if (crmById.has(ext)) { d.fate = 'lead'; d.lead = crmById.get(ext); return d; }
      if (mergedInto.has(ext)) { d.fate = 'merge'; d.host = mergedInto.get(ext); d.reason = 'same person, merged'; return d; }
      const why = rejByExt.get(ext) || 'rejected';
      d.reason = why;
      d.fate = why.startsWith('deleted') ? 'deleted' : why.startsWith('already in CRM') ? 'known' : junkKind(why);
      return d;
    }
    d.reason = 'unknown event type';
    return d;
  });

  const pool = team.filter(t => !t.partner);
  const manager = team.find(t => t.partner) || team[team.length - 1];
  const leads = dots.filter(d => d.fate === 'lead');
  for (const d of leads) {
    const l = d.lead;
    d.cat = categoryOf(l);
    d.tier = tierOf(model, +l.lead_score);
    d.owner = l.owner_rep_id;
    const given = normLanguage(d.raw.language);
    d.langSource = given ? 'form' : detectLanguage(d.raw.message, l.country).source;
    // Which reps could take this lead (language and service), before capacity and time.
    d.eligible = d.cat === 'partner' ? [manager.id] : pool.filter(t => t.languages.includes(l.language) && t.services.includes(l.service)).map(t => t.id);
    if (!d.eligible.length) d.eligible = [manager.id];
  }
  const n = f => leads.filter(f).length;
  const s = result.summary;
  const stats = {
    events: rows.length, leads: leads.length,
    dropped: dots.length - leads.length,
    bins: Object.fromEntries(BINS.map(([k]) => [k, dots.filter(d => d.fate === k).length])),
    lang: Object.fromEntries(['de', 'en', 'pt'].map(k => [k, n(d => d.lead.language === k)])),
    langSource: Object.fromEntries(['form', 'message', 'assumed'].map(k => [k, n(d => d.langSource === k)])),
    tiers: Object.fromEntries(['hot', 'standard', 'low'].map(k => [k, n(d => d.tier === k)])),
    askPhone: n(d => !d.lead.phone),
    partner: n(d => d.cat === 'partner'), queue: n(d => d.cat === 'queue'),
    single: n(d => d.cat === 'team' && d.eligible.length === 1),
    perRep: team.map(t => ({ ...t, n: n(d => d.owner === t.id), hot: n(d => d.owner === t.id && d.tier === 'hot'), low: n(d => d.owner === t.id && d.tier === 'low'),
      partner: n(d => d.owner === t.id && d.cat === 'partner'), queue: n(d => d.owner === t.id && d.cat === 'queue') })),
    openDays: s.open_days,
  };
  return { dots, leads, stats, team, model };
}

// ---------------------------------------------------------------- renderer

// Colour = meaning. Grey: not yet known or dropped. After scoring, a dot's
// colour is its priority. Each rep's house has its own colour.
export const PALETTE = {
  light: { raw: '#8a93a6', out: '#c9ced9', outText: '#7a8398', lead: '#4cc9f0', de: '#3a86ff', en: '#ff6b6b', pt: '#2ec4b6',
    hot: '#ff9f1c', standard: '#4cc9f0', low: '#a78bfa', ink: '#23233a', muted: '#5d6178', card: '#ffffff', line: '#23233a', glass: '#f4f8fc' },
  dark: { raw: '#8f98b8', out: '#3e4664', outText: '#8f98b8', lead: '#5fd4f7', de: '#5f9dff', en: '#ff8080', pt: '#3fe0cf',
    hot: '#ffb347', standard: '#5fd4f7', low: '#b9a2ff', ink: '#eef0ff', muted: '#a7aed0', card: '#1e2645', line: '#0b0f22', glass: '#151c36' },
};
export const HOUSE_COLORS = ['#3a86ff', '#ff6b6b', '#2ec4b6', '#f15bb5', '#80c442', '#8b5cf6'];

export function createFlow({ canvas, tooltip }) {
  const ctx = canvas.getContext('2d');
  let W = 1000, H = 620, R = 4, flow = null, step = 0, raf = 0, last = 0, t = 0, labels = [], c = PALETTE.light, narrow = false;
  let houses = []; // { rep, color, x, y, w, h (current), tx, ty, tw, th (target), lines }
  const isDark = () => window.matchMedia('(prefers-color-scheme: dark)').matches;

  function resize() {
    const w = canvas.clientWidth || 800;
    narrow = w < 600;
    const cssH = narrow ? w * 1.45 : Math.min(w * 0.66, Math.max(480, window.innerHeight * 0.72));
    W = 1000; H = Math.round(W * cssH / w); R = narrow ? 6 : 4;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(cssH * dpr);
    canvas.style.height = cssH + 'px';
    if (flow) layout(step, true);
  }

  // Loose, organic cluster around (cx, cy).
  function cluster(dots, cx, cy, spread = 1, chaos = 1) {
    const gap = R * 2.6 * spread;
    dots.forEach((d, k) => {
      const r = gap * 0.56 * Math.sqrt(k + 0.5) * (0.85 + hash(d.i + 11) * 0.3), a = k * 2.39996 + (hash(d.i) - 0.5) * 0.9 * chaos;
      d.tx = cx + Math.cos(a) * r * 1.15 + (hash(d.i + 9) - 0.5) * gap * chaos;
      d.ty = cy + Math.sin(a) * r * 0.9 + (hash(d.i + 5) - 0.5) * gap * chaos;
      d.ta = 1;
    });
    return gap * 0.56 * Math.sqrt(dots.length + 0.5) * 0.9;
  }
  // Dots in neat rows inside a rectangle: leads seen through the windows.
  function grid(dots, x, y, w, h) {
    const n = Math.max(1, dots.length);
    let cols = Math.max(1, Math.ceil(Math.sqrt(n * w / h)));
    let rows = Math.ceil(n / cols);
    const gap = Math.min(w / cols, h / rows, R * 3.2);
    cols = Math.max(1, Math.floor(w / gap)); rows = Math.ceil(n / cols);
    const ox = x + (w - cols * gap) / 2 + gap / 2, oy = y + h - rows * gap + gap / 2;
    dots.forEach((d, k) => { d.tx = ox + (k % cols) * gap; d.ty = oy + Math.floor(k / cols) * gap; d.ta = 1; });
  }
  const text = (x, y, s, o = {}) => labels.push({ x, y, text: s, color: o.color || c.ink, size: o.size || 14, bold: o.bold, align: o.align || 'center' });

  // Where the houses stand. During the journey: a column on the right (a row
  // at the bottom on phones). At the end: big, in a 3 x 2 grid.
  function placeHouses(final) {
    const team = flow.team, k = team.length;
    team.forEach((rep, j) => {
      const h = houses[j];
      if (final) {
        const cols = narrow ? 2 : 3, rowsN = Math.ceil(k / cols);
        const top = narrow ? 70 : 30, cw = W / cols, ch = (H - top - (narrow ? 110 : 60)) / rowsN;
        h.tw = cw * (narrow ? 0.8 : 0.72); h.th = ch * (narrow ? 0.62 : 0.64);
        h.tx = cw * (j % cols) + (cw - h.tw) / 2; h.ty = top + ch * Math.floor(j / cols) + ch * 0.06;
      } else if (narrow) {
        const cw = W / 3;
        h.tw = 150; h.th = 78;
        h.tx = cw * (j % 3) + (cw - h.tw) / 2; h.ty = H * 0.72 + Math.floor(j / 3) * 135;
      } else {
        const ch = (H - 40) / k;
        h.tw = 78; h.th = ch * 0.5;
        h.tx = W * 0.775; h.ty = 20 + ch * j + ch * 0.32;
      }
    });
  }
  const houseCenter = h => [h.tx + h.tw / 2, h.ty + h.th / 2];
  const houseOf = id => houses.find(h => h.rep.id === id);

  function layout(s, instant = false) {
    if (!flow) return;
    c = PALETTE[isDark() ? 'dark' : 'light'];
    labels = [];
    const { dots, leads, stats } = flow;
    for (const d of dots) d.delay = instant ? 0 : hash(d.i + 3) * 0.6;
    const X = f => f * W, Y = f => f * H;
    const final = s === STEP_NAMES.length - 1;
    placeHouses(final);
    for (const h of houses) h.lines = null;

    // Journey area: the crowd starts on the left and moves right step by step.
    const jx = f => narrow ? X(0.5) : X(f);
    const jy = narrow ? Y(0.3) : Y(0.4);
    const bottom = narrow ? Y(0.64) : Y(0.86);

    // Dropout heaps along the bottom, staying where they fell.
    const heaps = new Map();
    for (const [k, name, at, fx] of BINS) {
      const ds = dots.filter(d => d.fate === k);
      if (!ds.length || at > s) continue;
      if (!heaps.has(fx)) heaps.set(fx, { parts: [], ds: [] });
      heaps.get(fx).parts.push([name, ds.length, at]); heaps.get(fx).ds.push(...ds);
    }
    for (const [fx, { parts, ds }] of heaps) {
      const hx = narrow ? X(0.08 + fx * 1.6) : X(fx);
      const rad = cluster(ds, hx, bottom, 0.9, 1.3);
      for (const d of ds) { d.color = 'out'; d.ta = final ? 0 : 0.9; }
      if (final) continue;
      let ly = bottom + rad + 14;
      for (const [name, n, at] of parts) { text(hx, ly, `${name} ${n}`, { color: c.outText, size: narrow ? 10 : 12.5, bold: at === s }); ly += narrow ? 26 : 15; }
    }
    const inPlay = dots.filter(d => { const b = binOf(d); return !b || b[2] > s; });

    if (s <= 3) {
      const at = [jx([0.2, 0.25, 0.3, 0.34][s]), jy];
      const rad = cluster(inPlay, ...at, 1.1, 1.1);
      for (const d of inPlay) d.color = s === 3 ? 'lead' : 'raw';
      text(at[0], at[1] - rad - 26, s === 0 ? 'Rows arrived' : s === 3 ? 'Real leads' : 'Still in play', { bold: true, size: 15 });
      text(at[0], at[1] - rad - 9, `${inPlay.length}`, { color: c.muted, size: 13 });
    } else if (s === 4) {
      // Enrich: language, the first thing that decides who can take a lead.
      const order = ['de', 'en', 'pt'], names = { de: 'German', en: 'English', pt: 'Portuguese' };
      const pos = narrow ? [[0.3, 0.26], [0.7, 0.2], [0.72, 0.42]] : [[0.36, 0.42], [0.58, 0.24], [0.6, 0.6]];
      order.forEach((k, j) => {
        const ds = leads.filter(d => d.lead.language === k);
        if (!ds.length) return;
        const rad = cluster(ds, X(pos[j][0]), Y(pos[j][1]), 1);
        for (const d of ds) d.color = k;
        text(X(pos[j][0]), Y(pos[j][1]) - rad - 24, names[k], { bold: true, size: 15 });
        text(X(pos[j][0]), Y(pos[j][1]) - rad - 8, `${ds.length}`, { color: c.muted, size: 13 });
      });
    } else if (s === 5) {
      // Score: three lanes. Colour is now priority and stays with the lead.
      const lanes = [['hot', 'Hot: senior rep first'], ['standard', 'Standard: lowest workload'], ['low', 'Low: not a senior rep']];
      lanes.forEach(([k, name], j) => {
        const ds = leads.filter(d => d.tier === k);
        const cx = narrow ? X(0.5) : X(0.5), cy = narrow ? Y(0.1 + j * 0.17) : Y(0.17 + j * 0.25);
        const gap = R * 2.6, cols = Math.ceil(ds.length / (narrow ? 5 : 8));
        ds.forEach((d, q) => {
          d.tx = cx + ((q % cols) - cols / 2) * gap + (hash(d.i + 7) - 0.5) * gap * 0.9;
          d.ty = cy + (Math.floor(q / cols) - (narrow ? 2.5 : 3.5)) * gap + (hash(d.i + 8) - 0.5) * gap * 0.9; d.ta = 1; d.color = k;
        });
        const lx = cx - cols * gap / 2 - 12;
        if (narrow) { text(cx, cy - 4 * gap - 6, `${name} · ${ds.length}`, { bold: true, size: 13 }); }
        else { text(lx, cy - 7, name.split(':')[0], { bold: true, size: 15, align: 'right' }); text(lx, cy + 11, `${ds.length}`, { color: c.muted, size: 13, align: 'right' }); }
      });
      // Senior houses get a hint: they wait for the hot lane.
      for (const h of houses) if (h.rep.seniority === 'senior' && !h.rep.partner) h.lines = 'hot';
    } else if (s === 6) {
      // Match: each lead floats in front of the reps who could take it
      // (language + service). Partner leads and leads nobody fits go to Caro.
      for (const d of leads) {
        const cs = d.eligible.map(id => houseCenter(houseOf(id)));
        const mx = cs.reduce((a, p) => a + p[0], 0) / cs.length, my = cs.reduce((a, p) => a + p[1], 0) / cs.length;
        const spreadOut = 1 + (cs.length - 1) * 0.6;
        if (narrow) { d.tx = mx + (hash(d.i + 4) - 0.5) * 220; d.ty = Y(0.5) + (hash(d.i + 6) - 0.5) * Y(0.13); }
        else { d.tx = W * 0.57 + hash(d.i + 4) * W * 0.16; d.ty = my + (hash(d.i + 6) - 0.5) * 34 * spreadOut; }
        d.ta = 1; d.color = d.tier;
      }
      text(narrow ? X(0.5) : X(0.65), narrow ? Y(0.4) : Y(0.035), 'Who could take it?', { bold: true, size: 15 });
    } else if (final) {
      // Assign: every lead inside the house of the rep who gets it.
      for (const h of houses) {
        const ds = leads.filter(d => d.owner === h.rep.id).sort((a, b) => ['hot', 'standard', 'low'].indexOf(a.tier) - ['hot', 'standard', 'low'].indexOf(b.tier) || a.i - b.i);
        const roof = h.th * 0.3, pad = 12;
        grid(ds, h.tx + pad, h.ty + roof + pad, h.tw - pad * 2, h.th - roof - pad * 2);
        for (const d of ds) d.color = d.tier;
        const p = stats.perRep.find(r => r.id === h.rep.id);
        const extra = h.rep.partner ? `${p.partner} partner · ${p.queue} queue` : `${p.hot} hot · ${p.low} low`;
        const sc = narrow ? 2.2 : 1;
        text(h.tx + h.tw / 2, h.ty + h.th + 18 * sc, `${h.rep.name} · ${p.n}`, { bold: true, size: 16 });
        text(h.tx + h.tw / 2, h.ty + h.th + 37 * sc, extra, { color: c.muted, size: 13 });
      }
      if (narrow) { text(W / 2, H - 60, `${stats.leads} leads assigned, none without a rep.`, { color: c.muted, size: 13 }); text(W / 2, H - 24, `${stats.dropped} rows dropped in cleaning.`, { color: c.muted, size: 13 }); }
      else text(W / 2, H - 16, `${stats.leads} leads assigned, none left without a rep. ${stats.dropped} rows dropped in cleaning (rejected.csv).`, { color: c.muted, size: 13.5 });
    }
    if (s >= 5) legend();
    finish(instant);
  }

  function legend() {
    const items = [['hot', 'Hot'], ['standard', 'Standard'], ['low', 'Low']];
    let x = 24; const y = narrow ? 30 : 22;
    labels.push({ legend: items, x, y });
  }

  function finish(instant) {
    if (instant && flow) {
      for (const d of flow.dots) { d.x = d.tx; d.y = d.ty; d.a = d.ta ?? 1; d.delay = 0; }
      for (const h of houses) Object.assign(h, { x: h.tx, y: h.ty, w: h.tw, h: h.th });
    }
  }

  function frame(ms) {
    const dt = Math.min(0.05, (ms - (last || ms)) / 1000); last = ms; t += dt;
    if (flow) {
      const k = Math.min(1, dt * 3.2);
      for (const d of flow.dots) {
        if (d.delay > 0) { d.delay -= dt; continue; }
        const still = step === STEP_NAMES.length - 1 && d.fate === 'lead';
        const amp = still ? 0 : step === 0 ? 5 : 2;
        const tx = d.tx + Math.sin(t * 1.1 + d.i * 0.7) * amp, ty = d.ty + Math.cos(t * 0.9 + d.i * 1.3) * amp;
        d.x += (tx - d.x) * k; d.y += (ty - d.y) * k; d.a += ((d.ta ?? 1) - d.a) * k;
      }
      for (const h of houses) { h.x += (h.tx - h.x) * k; h.y += (h.ty - h.y) * k; h.w += (h.tw - h.w) * k; h.h += (h.th - h.h) * k; }
    }
    draw();
    raf = requestAnimationFrame(frame);
  }

  function drawHouse(h) {
    const final = step === STEP_NAMES.length - 1;
    const roof = h.h * 0.3, body = h.h - roof;
    ctx.lineJoin = 'round'; ctx.lineWidth = final ? 3 : 2.5; ctx.strokeStyle = c.line;
    // Roof in the rep's colour.
    ctx.fillStyle = h.color;
    ctx.beginPath(); ctx.moveTo(h.x - 6, h.y + roof); ctx.lineTo(h.x + h.w / 2, h.y); ctx.lineTo(h.x + h.w + 6, h.y + roof); ctx.closePath(); ctx.fill(); ctx.stroke();
    // Body: a window you can see the leads through.
    ctx.fillStyle = final ? c.glass : c.card;
    ctx.fillRect(h.x, h.y + roof, h.w, body); ctx.strokeRect(h.x, h.y + roof, h.w, body);
    if (!final) {
      // Door and window, so it reads as a house at small size.
      ctx.fillStyle = h.color; ctx.globalAlpha = 0.85;
      const dw = h.w * 0.2, dh = body * 0.55;
      ctx.fillRect(h.x + h.w * 0.62, h.y + h.h - dh, dw, dh);
      ctx.globalAlpha = 0.35; ctx.fillRect(h.x + h.w * 0.16, h.y + roof + body * 0.25, h.w * 0.28, body * 0.35);
      ctx.globalAlpha = 1;
      const tag = h.rep.partner ? 'partners + queue' : `${h.rep.seniority} · ${h.rep.languages.join(' ')}`;
      ctx.textAlign = narrow ? 'center' : 'left'; ctx.textBaseline = 'middle';
      const lx = narrow ? h.x + h.w / 2 : h.x + h.w + 14, ly = narrow ? h.y + h.h + 16 : h.y + h.h * 0.45;
      ctx.font = `800 ${narrow ? 22 : 14.5}px Nunito, system-ui, sans-serif`; ctx.fillStyle = c.ink; ctx.fillText(h.rep.name, lx, ly);
      ctx.font = `600 ${narrow ? 18 : 12}px Nunito, system-ui, sans-serif`; ctx.fillStyle = h.lines === 'hot' ? c.hot : c.muted;
      ctx.fillText(h.lines === 'hot' ? 'senior: hot first' : tag, lx, ly + (narrow ? 22 : 16));
    }
  }

  function draw() {
    const scale = canvas.width / W;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, W, H);
    if (!flow) return;
    for (const h of houses) drawHouse(h);
    for (const d of flow.dots) {
      if (d.a < 0.02) continue;
      ctx.globalAlpha = d.a;
      ctx.fillStyle = c[d.color] || c.lead;
      ctx.beginPath(); ctx.arc(d.x, d.y, R, 0, Math.PI * 2); ctx.fill();
      if (d === hover) { ctx.strokeStyle = c.ink; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(d.x, d.y, R + 3, 0, Math.PI * 2); ctx.stroke(); }
    }
    ctx.globalAlpha = 1;
    ctx.textBaseline = 'middle';
    for (const l of labels) {
      if (l.legend) {
        let x = l.x;
        ctx.font = `700 ${narrow ? 28 : 13}px Nunito, system-ui, sans-serif`; ctx.textAlign = 'left';
        for (const [k, name] of l.legend) {
          const r0 = narrow ? 10 : 5;
          ctx.fillStyle = c[k]; ctx.beginPath(); ctx.arc(x + r0, l.y, r0, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = c.ink; ctx.fillText(name, x + r0 * 3, l.y); x += ctx.measureText(name).width + r0 * 7;
        }
        continue;
      }
      ctx.font = `${l.bold ? 800 : 600} ${l.size * (narrow ? 2.2 : 1)}px Nunito, system-ui, sans-serif`;
      ctx.textAlign = l.align; ctx.fillStyle = l.color; ctx.fillText(l.text, l.x, l.y);
    }
  }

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
    const bin = binOf(d);
    if (bin && bin[2] <= step) return `${head}<br>${esc(d.reason)}${d.host ? ` → ${esc(d.host)}` : ''}`;
    if (step < 3 || !d.lead) return head;
    const l = d.lead, svc = esc(l.service.replace(/_/g, ' '));
    if (step === 3) return `${head}<br>${esc(l.first_name)} ${esc(l.last_name)} · ${svc}`;
    if (step === 4) return `${head}<br>language ${esc(l.language)} (${d.langSource === 'form' ? 'from the form' : d.langSource === 'message' ? 'read from the message' : 'assumed'})`;
    if (step === 5) return `${head}<br>${d.tier} · win chance ${Math.round(l.lead_score * 100)}% · expected €${(+l.expected_value_eur).toLocaleString('en-US')}`;
    const names = d.eligible.map(id => flow.team.find(t => t.id === id)?.name).join(', ');
    if (step === 6) return `${head}<br>${l.language} · ${svc}<br>could go to: ${esc(names)}`;
    const rep = flow.team.find(t => t.id === d.owner);
    return `${head}<br>${esc(rep ? rep.name : d.owner)} · ${d.tier}<br><span class="t-mute">${esc(l.assignment_reason)}</span>`;
  }

  window.addEventListener('resize', () => resize());
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => layout(step, false));

  return {
    load(f) {
      const first = !flow;
      flow = f; step = 0;
      houses = f.team.map((rep, j) => ({ rep, color: HOUSE_COLORS[j % HOUSE_COLORS.length], x: 0, y: 0, w: 0, h: 0 }));
      resize();
      for (const d of flow.dots) { d.x = -20 - hash(d.i + 2) * 200; d.y = H * 0.4 + (hash(d.i) - 0.5) * H * 0.6; d.a = 1; }
      layout(0);
      for (const h of houses) Object.assign(h, { x: h.tx, y: h.ty, w: h.tw, h: h.th });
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
