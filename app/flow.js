// The intake as one journey through a small neighbourhood. Every input row is
// a dot. The sales team lives in a row of houses on the ground. Step by step
// the dots are cleaned, scored, selected and sorted by language, until the
// chosen leads move into the house of the rep who gets them. Whatever drops
// out lands in one of two skips on the left: "cleaned out" and "not pursued".
import { parseCsv } from '../src/csv.js';
import { tierOf } from '../src/score.js';
import { parseUtc, lisbonToUtc, weekOf, workWeekOf, addDays } from '../src/time.js';

export const STEP_NAMES = ['Arrive', 'Repeats', 'Invalid', 'Merge', 'Score', 'Select', 'Language', 'Assign'];

// [fate, label, step it leaves at, skip]
const BINS = [
  ['repeat', 'Repeated', 1, 'clean'],
  ['noname', 'Missing name', 2, 'clean'],
  ['test', 'Test lead', 2, 'clean'],
  ['nocontact', 'No contact', 2, 'clean'],
  ['junk', 'Other invalid', 2, 'clean'],
  ['merge', 'Joined its lead', 3, 'clean'],
  ['deleted', 'Deleted', 3, 'clean'],
  ['known', 'Already in CRM', 3, 'clean'],
  ['low', 'Low score', 5, 'skip'],
  ['noroom', 'Medium, no room', 5, 'skip'],
];
const binOf = d => BINS.find(b => b[0] === d.fate);
const junkKind = why => why.startsWith('test') ? 'test' : /missing (first|last)_name/.test(why) ? 'noname' : /no email or phone|invalid/.test(why) ? 'nocontact' : 'junk';
const TIERS = ['hot', 'standard', 'low'];
const TIER_NAME = { hot: 'Hot', standard: 'Medium', low: 'Low' };

export function categoryOf(r) {
  const a = r.assignment_reason;
  if (a.startsWith('partner_api')) return 'partner';
  if (a.startsWith('queue')) return 'queue';
  return 'team';
}

// Work out what happened to every input row, using the pipeline's own result.
export function buildFlow(eventsCsv, result, team, model, week = null) {
  const rows = parseCsv(eventsCsv).rows;
  const crmById = new Map(result.crm.map(r => [r.external_id, r]));
  const mergedInto = new Map();
  for (const r of result.crm) for (const m of (r.merged_external_ids || '').split(';').filter(Boolean)) mergedInto.set(m, r.external_id);
  const rejByExt = new Map();
  const earlierRepeat = new Set();
  for (const r of result.rejected) {
    if (r.reason.startsWith('repeated event (already processed')) earlierRepeat.add(r.event_id);
    else if (!r.reason.startsWith('repeated') && !rejByExt.has(r.external_id)) rejByExt.set(r.external_id, r.reason);
    const m = r.reason.match(/\(merged into (\S+)\)/);
    if (m) mergedInto.set(r.external_id, m[1]);
  }
  const notPursued = ext => (rejByExt.get(ext) || '').startsWith('not pursued') && !/merged into/.test(rejByExt.get(ext));
  const seen = new Set();
  let dots = rows.map((r, i) => {
    const id = String(r.event_id || '').trim() || 'row' + i;
    const ext = String(r.external_id || '').trim();
    const type = String(r.event_type || '').trim().toLowerCase();
    const d = { i, id, ext, type, fate: 'junk', reason: '', raw: r };
    if (seen.has(id) || earlierRepeat.has(id)) { d.fate = 'repeat'; d.reason = 'repeated event'; return d; }
    seen.add(id);
    const hostOf = e => (crmById.has(e) || notPursued(e) ? e : mergedInto.get(e));
    if (type === 'lead.deletion_requested') { d.fate = 'deleted'; d.reason = 'deletion request'; return d; }
    if (type === 'lead.updated') {
      const host = hostOf(ext);
      if (host) { d.fate = 'merge'; d.host = host; d.reason = 'update joins its lead'; }
      else if (result.summary.crm_updates.some(u => u.external_id === ext)) { d.fate = 'known'; d.reason = 'update for a lead already in the CRM'; }
      else { d.fate = (rejByExt.get(ext) || '').startsWith('deleted') ? 'deleted' : 'junk'; d.reason = 'update for a removed lead'; }
      return d;
    }
    if (type === 'lead.created') {
      if (crmById.has(ext)) { d.fate = 'lead'; d.lead = crmById.get(ext); d.score = +d.lead.lead_score; return d; }
      if (mergedInto.has(ext)) { d.fate = 'merge'; d.host = mergedInto.get(ext); d.reason = 'same person, merged'; return d; }
      const why = rejByExt.get(ext) || 'rejected';
      d.reason = why;
      if (why.startsWith('not pursued')) {
        d.fate = why.includes('low score') ? 'low' : 'noroom';
        d.score = +(why.match(/\(([\d.]+)\)/) || [0, 0])[1];
        d.language = String(r.language || '').trim().toLowerCase();
        return d;
      }
      d.fate = why.startsWith('deleted') ? 'deleted' : why.startsWith('already in CRM') ? 'known' : junkKind(why);
      return d;
    }
    d.reason = 'unknown event type';
    return d;
  });

  // Which working week each row belongs to. A selected lead counts in the week
  // its rep starts on it (that is where the weekly quota is used); every other
  // row in the week it arrived (after Friday 19:00 = next week).
  for (const d of dots) {
    if (d.lead) { const [dt, hm] = d.lead.assigned_at_lisbon.split(' '); const [h, m] = hm.split(':').map(Number); d.week = weekOf(lisbonToUtc(dt, h * 60 + m)); }
    else { const t = parseUtc(d.raw.occurred_at_utc); d.week = t ? workWeekOf(t) : ''; }
  }
  const weeks = [...new Set(dots.map(d => d.week).filter(Boolean))].sort();
  const allDots = dots;
  if (week) dots = dots.filter(d => d.week === week);
  const leads = dots.filter(d => d.fate === 'lead');
  const scored = dots.filter(d => d.fate === 'lead' || d.fate === 'low' || d.fate === 'noroom');
  for (const d of scored) d.tier = tierOf(model, d.score);
  for (const d of leads) { d.cat = categoryOf(d.lead); d.owner = d.lead.owner_rep_id; d.language = d.lead.language; }
  const n = (arr, f) => arr.filter(f).length;
  const pool = team.filter(t => !t.partner);
  const s = result.summary;
  const stats = {
    events: dots.length, leads: leads.length, scored: scored.length,
    cleaned: dots.length - scored.length,
    bins: Object.fromEntries(BINS.map(([k]) => [k, n(dots, d => d.fate === k)])),
    tiers: Object.fromEntries(TIERS.map(k => [k, n(scored, d => d.tier === k)])),
    keptTiers: Object.fromEntries(TIERS.map(k => [k, n(leads, d => d.tier === k)])),
    lang: Object.fromEntries(['de', 'en', 'pt'].map(k => [k, n(leads, d => d.language === k)])),
    partner: n(leads, d => d.cat === 'partner'), queue: n(leads, d => d.cat === 'queue'),
    weeklyQuota: pool.reduce((a, t) => a + t.max, 0),
    perRep: team.map(t => ({ ...t, n: n(leads, d => d.owner === t.id), hot: n(leads, d => d.owner === t.id && d.tier === 'hot'),
      partner: n(leads, d => d.owner === t.id && d.cat === 'partner'), queue: n(leads, d => d.owner === t.id && d.cat === 'queue') })),
    openDays: s.open_days,
  };
  return { dots, leads, scored, stats, team, model, week, weeks, weekLabel: weekLabel(weeks, allDots) };
}

// Tab labels: "Week 1 · 16–20 Nov". A week that only holds rows from the
// weekend before it is labelled as carried over.
function weekLabel(weeks, dots) {
  const fmt = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  return Object.fromEntries(weeks.map((w, j) => {
    const fri = addDays(w, 4);
    const dates = dots.filter(d => d.week === w).map(d => String(d.raw.occurred_at_utc).slice(0, 10)).sort();
    const last = dates[dates.length - 1] || fri;
    // A week the file stops in the middle of is shown as partial.
    const days = last < fri ? `Fri ${fmt(addDays(w, -3))} eve – ${fmt(last)}, file ends` : `${fmt(w).split(' ')[0]}–${fmt(fri)}`;
    return [w, { name: `Week ${j + 1}`, days }];
  }));
}

// ---------------------------------------------------------------- renderer

const THEMES = {
  light: {
    sky: ['#fdf3e7', '#f3e8f7', '#e4eefb'], ground: '#e9e2f2', groundLine: '#d6cbe6', hill: 'rgba(160,140,200,.10)',
    raw: '#9aa3b8', out: '#c4c9d6', lead: '#5b8def', de: '#5b8def', en: '#ef6f8e', pt: '#26b3a3',
    hot: '#ff8a3d', standard: '#5b8def', low: '#b49cf0',
    ink: '#24223a', muted: '#7b7893', badge: 'rgba(255,255,255,.85)', badgeLine: 'rgba(36,34,58,.08)',
    wall: '#ffffff', wallSide: '#e9e4f2', window: '#2c2a4a', glow: '#ffd27a', glass: 'rgba(255,255,255,.92)', shadow: 'rgba(60,40,110,.14)', skip: '#9aa1b5',
    plank: '#d9b27c', plankSide: '#b38b57', log: '#8a6237', door: '#7a5230', pane: '#a9d8ee', stone: '#9b9aa6', glassFill: 'rgba(235,246,252,.95)',
    grass: '#6fbf4e', grassTop: '#8ad460', earth: '#9b7148', labelInk: '#fff8ef', labelMuted: 'rgba(255,248,239,.85)',
  },
  dark: {
    sky: ['#0f1530', '#1b1f45', '#2a2357'], ground: '#151a38', groundLine: '#2c3363', hill: 'rgba(120,110,220,.10)',
    raw: '#7d86a6', out: '#3c4468', lead: '#7aa5ff', de: '#7aa5ff', en: '#ff8aa6', pt: '#3fd6c4',
    hot: '#ffa45c', standard: '#7aa5ff', low: '#c3aefc',
    ink: '#eef0ff', muted: '#a3a6c9', badge: 'rgba(30,34,70,.85)', badgeLine: 'rgba(255,255,255,.08)',
    wall: '#2a3060', wallSide: '#20264f', window: '#11152f', glow: '#ffcf6e', glass: 'rgba(20,24,52,.92)', shadow: 'rgba(0,0,0,.35)', skip: '#4a5277',
    plank: '#8f7350', plankSide: '#6d5639', log: '#5a4025', door: '#4a321c', pane: '#3b5a78', stone: '#5d5c6e', glassFill: 'rgba(18,22,48,.95)',
    grass: '#3f7a32', grassTop: '#58983f', earth: '#5a4129', labelInk: '#fff8ef', labelMuted: 'rgba(255,248,239,.8)',
  },
};
export const HOUSE_COLORS = ['#5b8def', '#ef6f8e', '#26b3a3', '#f2a541', '#8e6cf0', '#e05fb4'];

const easeInOut = x => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

export function createFlow({ canvas, tooltip }) {
  const ctx = canvas.getContext('2d');
  let W = 1000, H = 620, R = 3.6, flow = null, step = 0, raf = 0, now = 0, labels = [], c = THEMES.light, narrow = false;
  let houses = [], sprites = {}, groundY = 0;
  const isDark = () => window.matchMedia('(prefers-color-scheme: dark)').matches;

  function resize() {
    const w = canvas.clientWidth || 800;
    narrow = w < 600;
    const cssH = narrow ? w * 1.35 : Math.min(w * 0.62, Math.max(480, window.innerHeight * 0.72));
    W = 1000; H = Math.round(W * cssH / w); R = narrow ? 6 : 3.6;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(cssH * dpr);
    canvas.style.height = cssH + 'px';
    makeSprites();
    if (flow) layout(step, true);
  }

  // A soft, lit dot per colour, drawn once and stamped many times.
  function makeSprites() {
    c = THEMES[isDark() ? 'dark' : 'light'];
    const scale = (canvas.width / W) || 1, r = R * scale, size = Math.ceil(r * 2.4);
    sprites = {};
    for (const k of ['raw', 'out', 'lead', 'de', 'en', 'pt', 'hot', 'standard', 'low']) {
      // A tiny bevelled block: light top-left edge, dark bottom-right edge.
      const cv = document.createElement('canvas'); cv.width = cv.height = size;
      const g = cv.getContext('2d'), o = (size - r * 2) / 2, a = r * 2, e = Math.max(1, a * 0.18);
      g.fillStyle = c[k]; g.fillRect(o, o, a, a);
      g.fillStyle = mix(c[k], '#ffffff', 0.4); g.fillRect(o, o, a, e); g.fillRect(o, o, e, a);
      g.fillStyle = mix(c[k], '#000000', 0.28); g.fillRect(o, o + a - e, a, e); g.fillRect(o + a - e, o, e, a);
      sprites[k] = { cv, size: size / scale };
    }
  }

  // Loose, organic cluster around (cx, cy).
  function cluster(dots, cx, cy, spread = 1, chaos = 1, squash = 0.85) {
    const gap = R * 2.7 * spread;
    dots.forEach((d, k) => {
      const r = gap * 0.56 * Math.sqrt(k + 0.5) * (0.85 + hash(d.i + 11) * 0.3), a = k * 2.39996 + (hash(d.i) - 0.5) * 0.9 * chaos;
      target(d, cx + Math.cos(a) * r * 1.18 + (hash(d.i + 9) - 0.5) * gap * chaos, cy + Math.sin(a) * r * squash + (hash(d.i + 5) - 0.5) * gap * chaos);
    });
    return gap * 0.56 * Math.sqrt(dots.length + 0.5) * squash;
  }
  // A heap that settles on the ground, widest at the bottom.
  function heap(dots, cx, baseY) {
    // A mound: a wide base row, each row a little narrower.
    const gap = R * 2.05, base = Math.max(3, Math.ceil(Math.sqrt(dots.length * 2.4)));
    let row = 0, k = 0, w = base;
    dots.forEach(d => {
      if (k >= w) { row++; k = 0; w = Math.max(3, Math.round(base - row * 0.9)); }
      target(d, cx + (k - (w - 1) / 2) * gap + (hash(d.i + 3) - 0.5) * 2, baseY - R - row * gap * 0.86 + (hash(d.i + 4) - 0.5) * 2);
      k++;
    });
    return (row + 1) * gap * 0.86;
  }
  function grid(dots, x, y, w, h) {
    const n = Math.max(1, dots.length);
    let cols = Math.max(1, Math.ceil(Math.sqrt(n * w / h)));
    let rows = Math.ceil(n / cols);
    const gap = Math.min(w / cols, h / rows, R * 3.1);
    cols = Math.max(1, Math.floor(w / gap)); rows = Math.ceil(n / cols);
    const ox = x + (w - cols * gap) / 2 + gap / 2, oy = y + h - rows * gap + gap / 2;
    dots.forEach((d, k) => target(d, ox + (k % cols) * gap, oy + Math.floor(k / cols) * gap));
  }
  function target(d, x, y) { d.tx = x; d.ty = y; d.ta = 1; }
  const title = (x, y, text, count, o = {}) => labels.push({ kind: 'title', x, y, text, count, ...o });
  const note = (x, y, text, o = {}) => labels.push({ kind: 'note', x, y, text, ...o });

  // Houses are built from blocks: C blocks wide, Rb rows of wall, 3 rows of
  // stepped roof. A street along the ground during the journey; at the end
  // bigger houses in a 3 x 2 grid with a glass front to see the leads inside.
  function placeHouses(final) {
    const k = flow.team.length;
    houses.forEach((h, j) => {
      if (final) {
        const cols = narrow ? 2 : 3, rowsN = Math.ceil(k / cols), top = narrow ? 80 : 46;
        const cw = W / cols, ch = (H - top - (narrow ? 120 : 64)) / rowsN;
        h.C = 9; h.Rb = 6;
        const b = Math.min(cw * (narrow ? 0.8 : 0.66) / h.C, ch * 0.74 / (h.Rb + 3));
        h.tw = b * h.C; h.th = b * (h.Rb + 3);
        h.tx = cw * (j % cols) + (cw - h.tw) / 2; h.ty = top + ch * Math.floor(j / cols) + (ch * 0.74 - h.th);
      } else {
        const x0 = narrow ? 0.05 : 0.32, x1 = 0.98, cw = (x1 - x0) * W / k;
        h.C = 6; h.Rb = 4;
        const b = cw * (narrow ? 0.66 : 0.56) / h.C;
        h.tw = b * h.C; h.th = b * (h.Rb + 3);
        h.tx = x0 * W + cw * j + (cw - h.tw) / 2 - b * 0.4; h.ty = groundY - h.th;
      }
    });
  }
  const houseOf = id => houses.find(h => h.rep.id === id);

  function layout(s, instant = false) {
    if (!flow) return;
    c = THEMES[isDark() ? 'dark' : 'light'];
    labels = [];
    const { dots, leads, scored, stats } = flow;
    const final = s === STEP_NAMES.length - 1;
    groundY = narrow ? H * 0.86 : H * 0.8;
    placeHouses(final);
    const X = f => f * W, Y = f => f * H;
    const sky = narrow ? Y(0.36) : Y(0.4);

    // Skips on the ground, left: what was cleaned out, and what we chose not to pursue.
    const skipX = narrow ? [X(0.2), X(0.62)] : [X(0.07), X(0.215)];
    const skipY = narrow ? Y(0.74) : groundY;
    for (const [which, j] of [['clean', 0], ['skip', 1]]) {
      const ds = dots.filter(d => { const b = binOf(d); return b && b[3] === which && b[2] <= s; });
      if (!ds.length || final) { for (const d of ds) d.ta = 0; continue; }
      const hh = heap(ds, skipX[j], skipY);
      for (const d of ds) { d.color = 'out'; d.ta = 0.95; }
      const parts = BINS.filter(b => b[3] === which && b[2] <= s && stats.bins[b[0]]);
      title(skipX[j], skipY - hh - fs(22) - parts.length * fs(15), which === 'clean' ? 'Cleaned out' : 'Not pursued', ds.length, { small: true });
      parts.forEach((b, q) => note(skipX[j], skipY - hh - fs(12) - (parts.length - 1 - q) * fs(15), `${b[1]} ${stats.bins[b[0]]}`, { bold: b[2] === s, size: narrow ? 9.5 : 11.5 }));
      labels.push({ kind: 'skip', x: skipX[j], y: skipY });
    }

    const inPlay = dots.filter(d => { const b = binOf(d); return !b || b[2] > s; });
    for (const d of dots) d.delay = instant ? 0 : hash(d.i + 3) * 0.5;

    if (s <= 3) {
      const at = [narrow ? X(0.5) : X([0.2, 0.25, 0.3, 0.34][s]), sky];
      const rad = cluster(inPlay, ...at, 1.1, 1.1);
      for (const d of inPlay) d.color = s === 3 ? 'lead' : 'raw';
      title(at[0], at[1] - rad - 18, s === 0 ? 'Rows arrived' : s === 3 ? 'Real leads' : 'Still in play', inPlay.length);
    } else if (s === 4 || s === 5) {
      // Score: three lanes, best on top. Select: low and medium-without-room
      // fall into the "not pursued" skip; the rest moves on as one group.
      const lanes = TIERS.map((k, j) => ({ k, ds: (s === 4 ? scored : leads).filter(d => d.tier === k) }));
      if (s === 4) {
        lanes.forEach(({ k, ds }, j) => {
          const cx = narrow ? X(0.5) : X(0.46), cy = narrow ? Y(0.1 + j * 0.15) : Y(0.12 + j * 0.2);
          const rows = narrow ? 5 : 6, gap = R * 2.7, cols = Math.ceil(ds.length / rows);
          ds.sort((a, b) => b.score - a.score || a.i - b.i).forEach((d, q) => {
            target(d, cx + (Math.floor(q / rows) - cols / 2) * gap + (hash(d.i + 7) - 0.5) * gap * 0.8, cy + ((q % rows) - (rows - 1) / 2) * gap + (hash(d.i + 8) - 0.5) * gap * 0.8);
            d.color = k;
          });
          const lx = narrow ? cx : cx - cols * gap / 2 - 16;
          title(lx, narrow ? cy - rows * gap / 2 - 14 : cy, TIER_NAME[k], ds.length, { align: narrow ? 'center' : 'right' });
        });
      } else {
        const at = [narrow ? X(0.5) : X(0.52), sky];
        const kept = [...leads].sort((a, b) => TIERS.indexOf(a.tier) - TIERS.indexOf(b.tier) || b.score - a.score);
        const rad = cluster(kept, ...at, 1, 0.9);
        for (const d of kept) d.color = d.tier;
        title(at[0], at[1] - rad - 18, 'Selected', kept.length);
        note(at[0], at[1] + rad + 18, `${stats.keptTiers.hot} hot · ${stats.keptTiers.standard} medium${stats.keptTiers.low ? ` · ${stats.keptTiers.low} partner` : ''}`);
      }
    } else if (s === 6) {
      // Language: the selected leads split by language and gather above the
      // houses of the reps who speak it.
      const names = { de: 'German', en: 'English', pt: 'Portuguese' };
      for (const k of ['de', 'en', 'pt']) {
        const ds = leads.filter(d => d.language === k);
        if (!ds.length) continue;
        const speakers = houses.filter(h => h.rep.languages.includes(k));
        const xs = speakers.map(h => h.tx + h.tw / 2);
        const cx = k === 'de' ? (narrow ? X(0.4) : X(0.5)) : k === 'en' ? (narrow ? X(0.8) : X(0.82)) : xs[0];
        const cy = k === 'de' ? (narrow ? Y(0.24) : Y(0.32)) : k === 'en' ? (narrow ? Y(0.2) : Y(0.24)) : (narrow ? Y(0.52) : Y(0.56));
        const rad = cluster(ds.sort((a, b) => TIERS.indexOf(a.tier) - TIERS.indexOf(b.tier)), cx, cy, 1, 0.9);
        for (const d of ds) d.color = d.tier;
        title(cx, cy - rad - 18, names[k], ds.length);
        for (const h of speakers) h.hint = (h.hint || 0) + 1;
      }
      for (const h of houses) h.lang = true;
    } else if (final) {
      for (const h of houses) {
        const ds = leads.filter(d => d.owner === h.rep.id).sort((a, b) => TIERS.indexOf(a.tier) - TIERS.indexOf(b.tier) || a.i - b.i);
        const b = h.tw / h.C;
        grid(ds, h.tx + b * 1.25, h.ty + b * 3.35, h.tw - b * 2.5, b * (h.Rb - 1.7));
        for (const d of ds) d.color = d.tier;
        const p = stats.perRep.find(r => r.id === h.rep.id);
        const extra = (h.rep.partner ? `${p.partner} partner · ${p.queue} queue` : `${p.hot} hot · ${p.n - p.hot} medium`) + (flow.week && !h.rep.partner ? ` · quota ${h.rep.max}` : '');
        title(h.tx + h.tw / 2, h.ty + h.th + 22, h.rep.name, p.n, { big: true });
        note(h.tx + h.tw / 2, h.ty + h.th + 44, extra);
      }
      if (narrow) { note(W / 2, H - 70, `${stats.leads} leads assigned.`, { size: 12 }); note(W / 2, H - 34, `Not pursued ${stats.bins.low + stats.bins.noroom} · cleaned out ${stats.cleaned}.`, { size: 12 }); }
      else note(W / 2, H - 18, `${stats.leads} leads assigned. Not pursued: ${stats.bins.low} low score, ${stats.bins.noroom} medium without room. Cleaned out: ${stats.cleaned} rows.`, { size: 13 });
    }
    for (const h of houses) { h.lang = s === 6; h.final = final; h.count = final ? stats.perRep.find(r => r.id === h.rep.id).n : 0; }
    if (s >= 4) labels.push({ kind: 'legend' });
    // Start each dot's tween from where it is now.
    for (const d of dots) {
      d.sx = d.x; d.sy = d.y; d.sa = d.a; d.t0 = now + (d.delay || 0) * 1000; d.dur = instant ? 0 : 1100 + hash(d.i + 21) * 500;
      d.bend = (hash(d.i + 31) - 0.5) * 120;
      if (instant) { d.x = d.tx; d.y = d.ty; d.a = d.ta ?? 1; }
    }
    if (instant) for (const h of houses) Object.assign(h, { x: h.tx, y: h.ty, w: h.tw, h: h.th });
  }

  function frame(ms) {
    const dt = Math.min(0.05, (ms - (now || ms)) / 1000); now = ms;
    if (flow) {
      for (const d of flow.dots) {
        const p = d.dur ? Math.max(0, Math.min(1, (ms - d.t0) / d.dur)) : 1;
        const e = easeInOut(p);
        // Curved path: a gentle arc instead of a straight line.
        const mx = (d.sx + d.tx) / 2 + d.bend * 0.3, my = (d.sy + d.ty) / 2 - Math.abs(d.bend) * 0.4;
        const bx = (1 - e) * (1 - e) * d.sx + 2 * (1 - e) * e * mx + e * e * d.tx;
        const by = (1 - e) * (1 - e) * d.sy + 2 * (1 - e) * e * my + e * e * d.ty;
        const settled = step === STEP_NAMES.length - 1 || binOf(d)?.[2] <= step;
        const amp = settled ? 0 : (step === 0 ? 3 : 1.4) * e;
        d.x = bx + Math.sin(ms / 900 + d.i * 0.7) * amp; d.y = by + Math.cos(ms / 1100 + d.i * 1.3) * amp;
        d.a = (d.sa ?? 1) + ((d.ta ?? 1) - (d.sa ?? 1)) * e;
      }
      const k = Math.min(1, dt * 4);
      for (const h of houses) { h.x += (h.tx - h.x) * k; h.y += (h.ty - h.y) * k; h.w += (h.tw - h.w) * k; h.h += (h.th - h.h) * k; }
    }
    draw();
    raf = requestAnimationFrame(frame);
  }

  function drawBackground() {
    const g = ctx.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, c.sky[0]); g.addColorStop(0.55, c.sky[1]); g.addColorStop(1, c.sky[2]);
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    if (step === STEP_NAMES.length - 1) return;
    const b = narrow ? 34 : 18;
    // Stepped, blocky hills far away.
    ctx.fillStyle = c.hill;
    for (let x = 0, i = 0; x < W; x += b, i++) {
      const hgt = Math.round((Math.sin(i * 0.35) * 0.5 + 0.5) * 3 + (Math.sin(i * 0.11 + 1) * 0.5 + 0.5) * 3) * b * 0.6;
      ctx.fillRect(x, groundY - hgt, b, hgt);
    }
    // A row of grass blocks with earth underneath.
    for (let x = 0, i = 0; x < W; x += b, i++) {
      for (let y = groundY, r = 0; y < H; y += b, r++) {
        const n = hash(i * 7 + r * 13) * 0.08 - 0.04;
        ctx.fillStyle = shade(r === 0 ? c.grass : c.earth, n);
        ctx.fillRect(x, y, b, b);
        if (r === 0) { ctx.fillStyle = shade(c.grassTop, n); ctx.fillRect(x, y, b, b * 0.34); }
        ctx.fillStyle = 'rgba(0,0,0,.06)'; ctx.fillRect(x + b - 1, y, 1, b); ctx.fillRect(x, y + b - 1, b, 1);
      }
    }
  }

  // One block with a bevel, so flat colour reads as a cube face.
  function block(x, y, s, col, n = 0) {
    const e = Math.max(1, s * 0.12);
    ctx.fillStyle = shade(col, n); ctx.fillRect(x, y, s + 0.5, s + 0.5);
    ctx.fillStyle = 'rgba(255,255,255,.22)'; ctx.fillRect(x, y, s, e); ctx.fillRect(x, y, e, s);
    ctx.fillStyle = 'rgba(0,0,0,.18)'; ctx.fillRect(x, y + s - e, s, e); ctx.fillRect(x + s - e, y, e, s);
  }

  function drawHouse(h) {
    const final = h.final, C = h.C || 6, Rb = h.Rb || 4, b = h.w / C;
    const x = h.x, y = h.y, wallY = y + 3 * b, seed = h.rep.id.length * 7 + houses.indexOf(h) * 31;
    // Shadow on the ground.
    ctx.fillStyle = c.shadow; ctx.fillRect(x - b * 0.2, y + h.h - b * 0.1, h.w + b * 1.2, b * 0.35);
    // Side face, set back: a darker strip gives the house depth.
    const d = b * 0.6;
    if (!final) for (let r = 0; r < Rb; r++) block(x + h.w, wallY + r * b - d * 0.5, d, c.plankSide, (hash(seed + r) - 0.5) * 0.08);
    // Front wall: wooden planks with log corners.
    for (let r = 0; r < Rb; r++) for (let q = 0; q < C; q++) {
      const corner = q === 0 || q === C - 1;
      block(x + q * b, wallY + r * b, b, corner ? c.log : c.plank, (hash(seed + r * 17 + q * 3) - 0.5) * 0.12);
    }
    if (final) {
      // A big glass front to look inside, framed by the planks.
      ctx.fillStyle = c.glassFill; ctx.fillRect(x + b, wallY + b * 0.35, h.w - 2 * b, b * (Rb - 1.2));
      ctx.strokeStyle = hexA(h.color, 0.8); ctx.lineWidth = Math.max(1.5, b * 0.08); ctx.strokeRect(x + b, wallY + b * 0.35, h.w - 2 * b, b * (Rb - 1.2));
    } else {
      // Two glass windows and a door.
      const lit = h.lang;
      for (const q of [1, C - 2]) {
        if (lit) { const gg = ctx.createRadialGradient(x + q * b + b / 2, wallY + b * 1.5, 1, x + q * b + b / 2, wallY + b * 1.5, b * 1.6); gg.addColorStop(0, hexA(c.glow, 0.6)); gg.addColorStop(1, hexA(c.glow, 0)); ctx.fillStyle = gg; ctx.fillRect(x + q * b - b, wallY, b * 3, b * 3); }
        block(x + q * b + b * 0.12, wallY + b * 1.12, b * 0.76, lit ? c.glow : c.pane);
      }
      const dq = Math.floor(C / 2) - (C % 2 ? 0 : 1) + (C % 2 ? 0 : 0.5);
      block(x + dq * b, wallY + (Rb - 2) * b, b, c.door, -0.04); block(x + dq * b, wallY + (Rb - 1) * b, b, c.door, -0.1);
      ctx.fillStyle = c.glow; ctx.fillRect(x + dq * b + b * 0.72, wallY + (Rb - 1.5) * b, b * 0.12, b * 0.12);
    }
    // Stepped roof in the rep's colour: 3 rows, each narrower.
    const roofRows = [[C + 2, 0], [C, 1], [C - 2, 2]];
    for (const [cols, r] of roofRows) {
      const rx = x + (C - cols) / 2 * b, ry = wallY - (r + 1) * b;
      for (let q = 0; q < cols; q++) block(rx + q * b, ry, b, h.color, (hash(seed + r * 11 + q) - 0.5) * 0.1 - r * 0.04);
    }
    // Chimney.
    if (!final) block(x + (C - 2) * b, wallY - 4 * b, b * 0.8, c.stone, 0);
    if (!final) {
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      const cx = x + h.w / 2;
      ctx.font = `700 ${fs(13)}px Nunito, system-ui, sans-serif`; ctx.fillStyle = c.labelInk;
      ctx.fillText(h.rep.name, cx, groundY + fs(narrow ? 22 : 30));
      ctx.font = `600 ${fs(10.5)}px Nunito, system-ui, sans-serif`; ctx.fillStyle = c.labelMuted;
      ctx.fillText(h.rep.partner ? 'partners + queue' : `${h.rep.languages.join(' · ')}${narrow ? '' : ' · ' + h.rep.seniority}`, cx, groundY + fs(narrow ? 38 : 45));
    }
  }

  const fs = px => px * (narrow ? 2.1 : 1);

  function drawLabel(l) {
    ctx.textBaseline = 'middle';
    if (l.kind === 'skip') {
      // A small skip (waste container) under the heap.
      const bs = narrow ? 18 : 9, n = narrow ? 9 : 9;
      for (let q = 0; q < n; q++) block(l.x - n * bs / 2 + q * bs, l.y - bs, bs, c.skip, (q % 2) * 0.05);
      return;
    }
    if (l.kind === 'legend') {
      let x = narrow ? 30 : 22; const y = narrow ? 34 : 22;
      ctx.font = `700 ${fs(12)}px Nunito, system-ui, sans-serif`; ctx.textAlign = 'left';
      for (const k of TIERS) {
        if (step >= 5 && k === 'low') continue;
        const sp = sprites[k]; const r = fs(9);
        ctx.drawImage(sp.cv, x - r / 2, y - r / 2, r * 2, r * 2);
        ctx.fillStyle = c.muted; ctx.fillText(TIER_NAME[k], x + r * 1.8, y + r / 2); x += ctx.measureText(TIER_NAME[k]).width + r * 4;
      }
      return;
    }
    if (l.kind === 'note') {
      ctx.font = `${l.bold ? 800 : 600} ${fs(l.size || 11.5)}px Nunito, system-ui, sans-serif`;
      ctx.textAlign = 'center'; ctx.fillStyle = c.muted; ctx.fillText(l.text, l.x, l.y);
      return;
    }
    // Title with a count badge.
    const size = fs(l.big ? 16 : l.small ? 12.5 : 14.5);
    ctx.font = `800 ${size}px Nunito, system-ui, sans-serif`;
    const tw = ctx.measureText(l.text).width;
    ctx.font = `800 ${size * 0.82}px Nunito, system-ui, sans-serif`;
    const cnt = l.count != null ? l.count.toLocaleString('en-US') : '';
    const cw = cnt ? ctx.measureText(cnt).width + size * 0.9 : 0, gap = cnt ? size * 0.4 : 0, total = tw + gap + cw;
    let x0 = l.align === 'right' ? l.x - total : l.x - total / 2;
    ctx.textAlign = 'left'; ctx.font = `800 ${size}px Nunito, system-ui, sans-serif`; ctx.fillStyle = c.ink; ctx.fillText(l.text, x0, l.y);
    if (cnt) {
      const bx = x0 + tw + gap, bh = size * 1.25;
      ctx.fillStyle = c.badge; roundRect(bx, l.y - bh / 2, cw, bh, bh / 2); ctx.fill();
      ctx.strokeStyle = c.badgeLine; ctx.lineWidth = 1; ctx.stroke();
      ctx.font = `800 ${size * 0.82}px Nunito, system-ui, sans-serif`; ctx.fillStyle = c.muted; ctx.textAlign = 'center'; ctx.fillText(cnt, bx + cw / 2, l.y + 0.5);
    }
  }

  function draw() {
    const scale = canvas.width / W;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, W, H);
    if (!flow) return;
    drawBackground();
    for (const l of labels) if (l.kind === 'skip') drawLabel(l);
    for (const h of houses) drawHouse(h);
    for (const d of flow.dots) {
      if (d.a < 0.02) continue;
      const sp = sprites[d.color] || sprites.lead;
      ctx.globalAlpha = d.a;
      ctx.drawImage(sp.cv, d.x - sp.size / 2, d.y - sp.size / 2, sp.size, sp.size);
    }
    ctx.globalAlpha = 1;
    if (hover) { ctx.strokeStyle = c.ink; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(hover.x, hover.y, R + 3, 0, Math.PI * 2); ctx.stroke(); }
    for (const l of labels) if (l.kind !== 'skip') drawLabel(l);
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
    const bin = binOf(d);
    if (bin && bin[2] <= step) return `${head}<br>${esc(d.reason)}${d.host ? ` → ${esc(d.host)}` : ''}`;
    if (step < 4 || d.score == null) return head;
    if (step <= 5 || !d.lead) return `${head}<br>${TIER_NAME[d.tier]} · win chance ${Math.round(d.score * 100)}%`;
    const l = d.lead, rep = flow.team.find(t => t.id === d.owner);
    if (step === 6) return `${head}<br>${esc(l.language)} · ${esc(l.service.replace(/_/g, ' '))} · ${TIER_NAME[d.tier]}`;
    return `${head}<br>${esc(rep ? rep.name : d.owner)} · ${TIER_NAME[d.tier]}<br><span class="t-mute">${esc(l.assignment_reason)}</span>`;
  }

  window.addEventListener('resize', () => resize());
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => { makeSprites(); layout(step, false); });

  return {
    load(f) {
      const first = !flow;
      flow = f; step = 0;
      houses = f.team.map((rep, j) => ({ rep, color: HOUSE_COLORS[j % HOUSE_COLORS.length], x: 0, y: 0, w: 0, h: 0 }));
      resize();
      for (const d of flow.dots) { d.x = -30 - hash(d.i + 2) * 160; d.y = H * 0.35 + (hash(d.i) - 0.5) * H * 0.4; d.a = 1; }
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
function rgb(hex) { const v = parseInt(hex.slice(1), 16); return [v >> 16 & 255, v >> 8 & 255, v & 255]; }
function hexA(hex, a) { if (!hex.startsWith('#')) return hex; const [r, g, b] = rgb(hex); return `rgba(${r},${g},${b},${a})`; }
function mix(a, b, t) { if (!a.startsWith('#') || !b.startsWith('#')) return a; const x = rgb(a), y = rgb(b); return `rgb(${x.map((v, i) => Math.round(v + (y[i] - v) * t)).join(',')})`; }
function shade(hex, t) { return t < 0 ? mix(hex, '#000000', -t) : mix(hex, '#ffffff', t); }
