// The intake as one journey through a small neighbourhood. Every input row is
// a dot. The sales team lives in a row of houses on the ground. Step by step
// the dots are cleaned, scored, selected and sorted by language, until the
// chosen leads move into the house of the rep who gets them. Whatever drops
// out lands in one of two skips on the left: "cleaned out" and "not pursued".
import { parseCsv } from '../src/csv.js';
import { tierOf } from '../src/score.js';
import { weekCap } from '../src/route.js?v=2';
import { parseUtc, lisbonParts, workWeekOf, addDays } from '../src/time.js';
const lisbonDate = t => lisbonParts(t).date;

export const STEP_NAMES = ['Arrive', 'Repeats', 'Invalid', 'Merge', 'Score', 'Select', 'Language', 'Assign'];
// The six phases of the process; each step belongs to one.
export const PHASES = [['Incoming', [0]], ['Data cleaning', [1, 2, 3]], ['Qualification', [4]], ['Prioritisation', [5]], ['Assignment', [6]], ['Final allocation', [7]]];

// How the pool changes at each step: how many come in, how many leave and why,
// how many move on. The pool only ever shrinks or gets sorted.
export function stageCounts(f) {
  const out = s => BINS.filter(b => b[2] === s).map(([k, label]) => [label, f.stats.bins[k]]).filter(([, v]) => v);
  let pool = f.stats.events;
  return STEP_NAMES.map((_, s) => {
    const parts = out(s), gone = parts.reduce((a, [, v]) => a + v, 0);
    const r = { in: pool, out: gone, parts, next: pool - gone };
    pool -= gone;
    return r;
  });
}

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
  ['carry', 'Partner, next week', 5, 'skip'],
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
  const notPursued = ext => /^(not pursued|carried over to next week:)/.test(rejByExt.get(ext) || '') && !/merged into/.test(rejByExt.get(ext));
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
      if (why.startsWith('not pursued') || why.startsWith('carried over to next week:')) {
        d.fate = why.startsWith('carried') ? 'carry' : why.includes('low score') ? 'low' : 'noroom';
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

  // Which working week each row belongs to: the week it arrived. Reps work
  // Mon-Fri, so a row from Saturday or Sunday belongs to the next week. The
  // weekly quota is counted the same way (src/pipeline.js).
  // A partner lead carried over (the partner manager's quota was full) belongs
  // to the week it is worked in.
  for (const d of dots) {
    const t = parseUtc(d.lead ? d.lead.created_at_utc : d.raw.occurred_at_utc);
    d.week = d.lead?.work_week || (t ? workWeekOf(t) : '');
    d.carried = !!d.lead && /carried over/.test(d.lead.assignment_reason);
  }
  const weeks = [...new Set(dots.map(d => d.week).filter(Boolean))].sort();
  // Partner leads held for the next run show in the last week, where the
  // partner manager's quota ran out.
  for (const d of dots) if (d.fate === 'carry') d.week = weeks[weeks.length - 1];
  const allDots = dots;
  if (week) dots = dots.filter(d => d.week === week);
  const leads = dots.filter(d => d.fate === 'lead');
  const scored = dots.filter(d => d.fate === 'lead' || d.fate === 'low' || d.fate === 'noroom' || d.fate === 'carry');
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
    partner: n(leads, d => d.cat === 'partner'), carried: n(leads, d => d.carried), queue: n(leads, d => d.cat === 'queue'),
    weeklyQuota: pool.reduce((a, t) => a + weekCap(t, week), 0),
    perRep: team.map(t => ({ ...t, n: n(leads, d => d.owner === t.id), hot: n(leads, d => d.owner === t.id && d.tier === 'hot'),
      partner: n(leads, d => d.owner === t.id && d.cat === 'partner'), queue: n(leads, d => d.owner === t.id && d.cat === 'queue'),
      ev: leads.filter(d => d.owner === t.id).reduce((a, d) => a + +d.lead.expected_value_eur, 0) })),
    ev: leads.reduce((a, d) => a + +d.lead.expected_value_eur, 0),
    openDays: s.open_days,
  };
  return { dots, leads, scored, stats, team, model, week, weeks, weekLabel: weekLabel(weeks, allDots, result.state) };
}

// Tab labels: "16–20 Nov", "21–27 Nov", "28 Nov – 1 Dec". A week runs from
// the Saturday before it to Friday; the first and last week are cut to the
// dates that are in the file.
function weekLabel(weeks, dots, state) {
  // Number weeks from the first week the memory knows, so a later file
  // continues the count (Week 3, Week 4) instead of starting at Week 1.
  const known = Object.values(state?.leads || {}).map(l => l.wk).filter(Boolean);
  const first = [...known, ...weeks].sort()[0];
  const num = w => Math.round((Date.parse(w) - Date.parse(first)) / 6048e5) + 1;
  const day = d => +d.slice(8, 10), mon = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' });
  const range = (a, b) => a === b ? `${day(a)} ${mon(a)}` : mon(a) === mon(b) ? `${day(a)}–${day(b)} ${mon(b)}` : `${day(a)} ${mon(a)} – ${day(b)} ${mon(b)}`;
  const dates = dots.map(d => { const t = parseUtc(d.raw.occurred_at_utc); return t ? lisbonDate(t) : ''; }).filter(Boolean).sort();
  const firstDay = dates[0], last = dates[dates.length - 1];
  return Object.fromEntries(weeks.map(w => {
    let a = addDays(w, -2), b = addDays(w, 4);
    if (firstDay && a < firstDay) a = firstDay < w ? firstDay : w;
    if (last && b > last) b = last;
    // A week after the file's last day holds only carried-over partner leads.
    if (last && a > last) return [w, { name: `Week ${num(w)}`, days: `from ${day(w)} ${mon(w)}, carried over` }];
    return [w, { name: `Week ${num(w)}`, days: range(a, b) }];
  }));
}

// ---------------------------------------------------------------- renderer

const THEMES = {
  light: {
    sky: ['#fdf3e7', '#f3e8f7', '#e4eefb'], ground: '#e9e2f2', groundLine: '#d6cbe6', hill: 'rgba(160,140,200,.10)',
    raw: '#9aa3b8', out: '#c4c9d6', lead: '#9aa3b8', de: '#5b8def', en: '#ef6f8e', pt: '#26b3a3',
    hot: '#f2762e', standard: '#7d8aa3', low: '#c3c7d1',
    ink: '#24223a', muted: '#7b7893', badge: 'rgba(255,255,255,.85)', badgeLine: 'rgba(36,34,58,.08)',
    wall: '#ffffff', wallSide: '#e9e4f2', window: '#2c2a4a', glow: '#ffd27a', glass: 'rgba(255,255,255,.92)', shadow: 'rgba(60,40,110,.14)', skip: '#9aa1b5',
    plank: '#d9b27c', plankSide: '#b38b57', log: '#8a6237', door: '#7a5230', pane: '#a9d8ee', stone: '#9b9aa6', glassFill: 'rgba(235,246,252,.95)',
    grass: '#6fbf4e', grassTop: '#8ad460', earth: '#9b7148', labelInk: '#fff8ef', labelMuted: 'rgba(255,248,239,.85)',
    leaf: '#4c9a36', cloud: 'rgba(255,255,255,.9)', sun: '#ffd45a', smoke: '#e8e8ee', floor: '#b8895a',
  },
  dark: {
    sky: ['#0f1530', '#1b1f45', '#2a2357'], ground: '#151a38', groundLine: '#2c3363', hill: 'rgba(120,110,220,.10)',
    raw: '#7d86a6', out: '#3c4468', lead: '#7d86a6', de: '#7aa5ff', en: '#ff8aa6', pt: '#3fd6c4',
    hot: '#ff9a55', standard: '#9aa6bf', low: '#6b7190',
    ink: '#eef0ff', muted: '#a3a6c9', badge: 'rgba(30,34,70,.85)', badgeLine: 'rgba(255,255,255,.08)',
    wall: '#2a3060', wallSide: '#20264f', window: '#11152f', glow: '#ffcf6e', glass: 'rgba(20,24,52,.92)', shadow: 'rgba(0,0,0,.35)', skip: '#4a5277',
    plank: '#8f7350', plankSide: '#6d5639', log: '#5a4025', door: '#4a321c', pane: '#3b5a78', stone: '#5d5c6e', glassFill: 'rgba(18,22,48,.95)',
    grass: '#3f7a32', grassTop: '#58983f', earth: '#5a4129', labelInk: '#fff8ef', labelMuted: 'rgba(255,248,239,.8)',
    leaf: '#2f6a2a', cloud: 'rgba(200,205,235,.16)', sun: '#f1f0d8', smoke: '#8a8ca6', floor: '#7a5a3a',
  },
};
// Houses are coloured by the rep's seniority; the partner manager has her own colour.
export const ROLE_COLORS = { senior: '#3f6fd8', mid: '#8b5cf6', junior: '#22a394', partner: '#d9579b' };
const ROLE_NAME = { senior: 'Senior', mid: 'Mid', junior: 'Junior', partner: 'Partner manager' };
const roleOf = rep => rep.partner ? 'partner' : ROLE_COLORS[rep.seniority] ? rep.seniority : 'mid';

const easeInOut = x => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

export function createFlow({ canvas, tooltip, card }) {
  const ctx = canvas.getContext('2d');
  let W = 1000, H = 620, R = 3.6, flow = null, step = 0, raf = 0, now = 0, labels = [], c = THEMES.light, narrow = false;
  let houses = [], sprites = {}, groundY = 0, PW = 6;
  const isDark = () => window.matchMedia('(prefers-color-scheme: dark)').matches;

  function resize() {
    const w = canvas.clientWidth || 800;
    narrow = w < 600;
    let cssH = narrow ? w * 1.35 : Math.min(w * 0.62, Math.max(480, window.innerHeight * 0.72));
    // Side by side with the step text: fill the panel's full height, so the
    // scene never floats in an empty band.
    const side = canvas.parentElement?.previousElementSibling;
    if (side && side.offsetHeight && side.getBoundingClientRect().top === canvas.parentElement.getBoundingClientRect().top) cssH = Math.max(cssH, side.offsetHeight);
    W = 1000; H = Math.round(W * cssH / w); R = narrow ? 6 : 3.6; PW = R * 2;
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
    makePeople();
  }

  // Blocky people for the last step: 8 x 16 pixels, drawn once per shirt
  // colour and look, then scaled up without smoothing so they stay crisp.
  const FIGURE = [
    '.HHHHHH.', '.HHHHHH.', '.HSSSSH.', '.SESSES.', '.SSSSSS.', '.SSMMSS.',
    '..TTTT..', 'TTTTTTTT', 'TTTTTTTT', 'STTTTTTS', 'STTTTTTS', 'S.PPQQ.S',
    '..PPQQ..', '..PPQQ..', '..BBBB..', '........',
  ];
  const SKIN = ['#f3cfae', '#e0aa82', '#b67a52', '#7a4e33'];
  const HAIR = ['#3b2a1e', '#6b4423', '#d9b45e', '#1f1f28', '#a8452c', '#8d8d99'];
  const PANTS = ['#36468a', '#46464f', '#5a3e2b', '#2f6d5a'];
  let people = {};
  function makePeople() {
    people = {};
    for (const k of ['raw', 'out', 'lead', 'de', 'en', 'pt', ...TIERS]) {
      people[k] = [];
      for (let v = 0; v < 24; v++) {
        const cv = document.createElement('canvas'); cv.width = 8; cv.height = 16;
        const g = cv.getContext('2d'), skin = SKIN[v % 4], hair = HAIR[(v * 5) % 6], pants = PANTS[(v * 7) % 4], shirt = c[k];
        const col = { H: hair, S: skin, E: '#26264a', M: shade(skin, -0.18), T: shirt, P: pants, Q: shade(pants, -0.18), B: '#2a2320' };
        FIGURE.forEach((row, y) => [...row].forEach((ch, x) => {
          if (!col[ch]) return;
          // Light from the top left: shade the right half of the shirt a little.
          g.fillStyle = ch === 'T' && x >= 4 ? shade(shirt, -0.12) : col[ch];
          g.fillRect(x, y, 1, 1);
        }));
        people[k].push(cv);
      }
    }
  }

  // Loose, organic cluster around (cx, cy).
  function cluster(dots, cx, cy, spread = 1, chaos = 1, squash = 1.25) {
    chaos *= 0.45; if (!narrow) spread *= Math.max(1, Math.sqrt(H / 620));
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
    // People who drop out lie down, so a cell is wide and flat.
    const gx = PW * 2.05, gy = PW * 1.05, base = Math.max(2, Math.min(narrow ? 7 : 10, Math.ceil(Math.sqrt(dots.length * 1.8))));
    let row = 0, k = 0, w = base;
    dots.forEach(d => {
      if (k >= w) { row++; k = 0; w = Math.max(2, Math.round(base - row * 0.35)); }
      target(d, cx + (k - (w - 1) / 2) * gx + (row % 2) * gx * 0.25 + (hash(d.i + 3) - 0.5) * 2, baseY - gy * 0.6 - row * gy + (hash(d.i + 4) - 0.5) * 1.5);
      d.lie = true;
      k++;
    });
    return (row + 1) * gy;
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
  // People stand in rows, each cell twice as tall as wide, bottom row first.
  function crowd(dots, x, y, w, h, cap) {
    const n = Math.max(1, dots.length);
    let s = Math.min(cap, w, h / 2);
    while (s > 2 && Math.floor(w / s) * Math.floor(h / (2 * s)) < n) s *= 0.96;
    const cols = Math.max(1, Math.floor(w / s)), rows = Math.ceil(n / cols);
    const ox = x + (w - Math.min(n, cols) * s) / 2 + s / 2;
    dots.forEach((d, k) => { target(d, ox + (k % cols) * s, y + h - Math.floor(k / cols) * 2 * s - s); d.pw = s * 0.88; });
    return Array.from({ length: rows }, (_, r) => y + h - r * 2 * s);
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
      if (final && !narrow) {
        // The same street, but every house grows into a tall glass-front
        // building, so the leads inside are easy to see.
        // All houses the same size: just tall enough for the busiest rep,
        // with people as large as that allows.
        const cw = 0.96 * W / k; h.C = 8;
        const b = Math.min(cw * 0.72 / h.C, 26), gw = b * (h.C - 2.4), hAvail = groundY - 44 - b * 4.6;
        const maxN = Math.max(1, ...flow.stats.perRep.map(r => r.n));
        let ps = b * 1.5;
        while (ps > 3 && Math.floor(gw / ps) * Math.floor(hAvail / (2 * ps)) < maxN) ps *= 0.95;
        h.ps = ps;
        h.Rb = Math.max(5, Math.ceil(Math.ceil(maxN / Math.floor(gw / ps)) * 2 * ps / b + 1.6));
        h.tw = b * h.C; h.th = b * (h.Rb + 3);
        h.tx = 0.02 * W + cw * j + (cw - h.tw) / 2; h.ty = groundY - h.th;
      } else if (final) {
        const cols = 2, rowsN = Math.ceil(k / cols), top = 50;
        const cw = W / cols, ch = (H - top - 20) / rowsN;
        h.C = 9; h.Rb = 6;
        const fr = 0.5, b = Math.min(cw * 0.74 / h.C, ch * fr / (h.Rb + 3));
        h.tw = b * h.C; h.th = b * (h.Rb + 3);
        h.tx = cw * (j % cols) + (cw - h.tw) / 2; h.ty = top + ch * Math.floor(j / cols) + (ch * fr - h.th);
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
    groundY = narrow ? H - fs(66) : H - 92;
    placeHouses(final);
    const X = f => f * W, Y = f => f * H;
    const sky = narrow ? Y(0.34) : (groundY - 60) * 0.48;

    // Skips on the ground, left: what was cleaned out, and what we chose not to pursue.
    const skipX = narrow ? [X(0.2), X(0.62)] : [X(0.07), X(0.215)];
    const skipY = narrow ? groundY - (houses[0]?.th || 0) - fs(34) : groundY;
    for (const [which, j] of [['clean', 0], ['skip', 1]]) {
      const ds = dots.filter(d => { const b = binOf(d); return b && b[3] === which && b[2] <= s; });
      if (!ds.length || final) { for (const d of ds) d.ta = 0; continue; }
      for (const d of ds) d.lie = false;
      const hh = heap(ds, skipX[j], skipY);
      // On a phone the houses fill the ground, so each pile rests on its own
      // small grass ledge above the roofs instead of on the houses.
      if (narrow) labels.push({ kind: 'ledge', x: skipX[j], y: skipY, w: Math.min(W * 0.36, 7 * PW * 2.05 + fs(14)) });
      for (const d of ds) { d.color = 'out'; d.ta = 0.95; }
      const parts = BINS.filter(b => b[3] === which && b[2] <= s && stats.bins[b[0]]);
      title(skipX[j], skipY - hh - fs(22) - parts.length * fs(15), which === 'clean' ? 'Cleaned out' : stats.bins.carry ? 'Not pursued or next week' : 'Not pursued', ds.length, { small: true });
      parts.forEach((b, q) => note(skipX[j], skipY - hh - fs(12) - (parts.length - 1 - q) * fs(15), `${b[1]} ${stats.bins[b[0]]}`, { bold: b[2] === s, size: narrow ? 9.5 : 11.5 }));
    }

    const inPlay = dots.filter(d => { const b = binOf(d); return !b || b[2] > s; });
    for (const d of inPlay) d.lie = false;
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
          const cx = narrow ? X(0.5) : X(0.46), cy = narrow ? Y(0.1 + j * 0.15) : 30 + (j + 0.5) * (groundY - 130) / 3;
          const rows = narrow ? 5 : 6, gap = R * 2.3, cols = Math.ceil(ds.length / rows);
          ds.sort((a, b) => b.score - a.score || a.i - b.i).forEach((d, q) => {
            target(d, cx + (Math.floor(q / rows) - cols / 2) * gap + (hash(d.i + 7) - 0.5) * gap * 0.25, cy + ((q % rows) - (rows - 1) / 2) * gap * 1.6 + (hash(d.i + 8) - 0.5) * gap * 0.25);
            d.color = k;
          });
          const lx = narrow ? cx : cx - cols * gap / 2 - 16;
          title(lx, narrow ? cy - rows * gap * 0.8 - 18 : cy, TIER_NAME[k], ds.length, { align: narrow ? 'center' : 'right' });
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
        const cx = k === 'de' ? (narrow ? X(0.4) : X(0.5)) : k === 'en' ? (narrow ? X(0.8) : X(0.82)) : narrow ? X(0.8) : xs[0];
        const cy = k === 'de' ? (narrow ? Y(0.24) : Y(0.32)) : k === 'en' ? (narrow ? Y(0.2) : Y(0.24)) : (narrow ? Y(0.36) : Y(0.56));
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
        const floors = crowd(ds, h.tx + b * 1.2, h.ty + b * 3.4, h.tw - b * 2.4, b * (h.Rb - 1.5), h.ps || b * 0.95);
        h.floors = floors.slice(1).map(y => y - h.ty);
        for (const d of ds) d.color = d.tier;
      }
    }
    for (const d of dots) if (!final) d.pw = 0;
    for (const h of houses) { if (!final) h.floors = []; h.lang = s === 6; h.final = final; h.count = final ? stats.perRep.find(r => r.id === h.rep.id).n : 0; h.stat = stats.perRep.find(r => r.id === h.rep.id); }

    // Start each dot's tween from where it is now.
    for (const d of dots) {
      d.sx = d.x; d.sy = d.y; d.sa = d.a; d.t0 = now + (d.delay || 0) * 1000; d.dur = instant ? 0 : 1100 + hash(d.i + 21) * 500;
      d.bend = (hash(d.i + 31) - 0.5) * 120;
      d.sr = d.r || 0; d.tr = d.lie && d.ta > 0 ? (hash(d.i + 41) < 0.5 ? -1 : 1) * Math.PI / 2 : 0;
      if (instant) d.r = d.tr;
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
        // Falling over happens at the end of the trip, with a small bounce.
        const f = Math.max(0, Math.min(1, (p - 0.7) / 0.3)), fb = f < 1 ? f * f * (1 + 0.35 * Math.sin(f * Math.PI)) : 1;
        d.r = (d.sr ?? 0) + ((d.tr ?? 0) - (d.sr ?? 0)) * (d.tr ? fb : e);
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
    if (step === STEP_NAMES.length - 1 && narrow) return drawWorld();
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

  // The last step: a small blocky village. A sun, drifting clouds, a strip of
  // grass under each row of houses and trees between the houses.
  function drawWorld() {
    const u = narrow ? 2 : 1;
    for (let k = 0; k < 5; k++) {
      const cb = (10 + hash(k + 40) * 6) * u, len = 3 + Math.floor(hash(k + 50) * 4);
      const span = W + len * cb * 2, x = ((hash(k + 60) * span + now * 0.006 * (0.6 + hash(k + 70))) % span) - len * cb;
      const y = (8 + hash(k + 80) * (narrow ? 60 : 40)) * u + k * 6;
      ctx.fillStyle = c.cloud;
      ctx.fillRect(x, y + cb, len * cb, cb); ctx.fillRect(x + cb, y, (len - 2) * cb + cb * 0.5, cb);
    }
    const rows = [...new Set(houses.map(h => Math.round(h.ty + h.th)))];
    for (const gy of rows) {
      const row = houses.filter(h => Math.round(h.ty + h.th) === gy).sort((a, z) => a.tx - z.tx);
      const b = row[0].tw / row[0].C, gb = b * 0.75;
      for (let x = 0, i = 0; x < W; x += gb, i++) {
        const n = hash(i * 7 + gy) * 0.08 - 0.04;
        ctx.fillStyle = shade(c.earth, n); ctx.fillRect(x, gy, gb + 0.5, gb);
        ctx.fillStyle = shade(c.grassTop, n); ctx.fillRect(x, gy, gb + 0.5, gb * 0.4);
        ctx.fillStyle = 'rgba(0,0,0,.07)'; ctx.fillRect(x + gb - 1, gy, 1, gb);
      }
      const spots = [];
      for (let j = 0; j + 1 < row.length; j++) spots.push((row[j].tx + row[j].tw + row[j + 1].tx) / 2);
      if (row[0].tx > b * 3) spots.push(row[0].tx / 2);
      const last = row[row.length - 1]; if (W - last.tx - last.tw > b * 3) spots.push((last.tx + last.tw + W) / 2);
      spots.forEach((x, j) => tree(x, gy, b * 0.72, gy + j));
    }
  }
  function tree(x, base, tb, seed) {
    const hgt = 2 + Math.floor(hash(seed) * 2);
    for (let r = 1; r <= hgt; r++) block(x - tb / 2, base - r * tb, tb, c.log, -0.05);
    const top = base - hgt * tb;
    for (const [cols, r] of [[3, 1], [3, 2], [1, 3]]) for (let q = 0; q < cols; q++) block(x - cols * tb / 2 + q * tb, top - r * tb, tb, c.leaf, (hash(seed + r * 5 + q) - 0.5) * 0.16);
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
      // A stone foundation and a big glass front to look inside.
      for (let q = 1; q < C - 1; q++) block(x + q * b, wallY + (Rb - 1) * b, b, c.stone, (hash(seed + q * 9) - 0.5) * 0.14);
      const gx = x + b, gy = wallY + b * 0.35, gw = h.w - 2 * b, gh = b * (Rb - 1.35);
      ctx.fillStyle = c.glassFill; ctx.fillRect(gx, gy, gw, gh);
      const glow = ctx.createLinearGradient(0, gy, 0, gy + gh); glow.addColorStop(0, hexA(c.glow, 0.28)); glow.addColorStop(1, hexA(c.glow, 0));
      ctx.fillStyle = glow; ctx.fillRect(gx, gy, gw, gh);
      ctx.fillStyle = c.floor;
      for (const fy of h.floors || []) ctx.fillRect(gx, y + fy, gw, Math.max(2, b * 0.12));
      ctx.strokeStyle = hexA(h.color, 0.8); ctx.lineWidth = Math.max(1.5, b * 0.08); ctx.strokeRect(gx, gy, gw, gh);
      // Bushes at the corners.
      for (const bx of [x - b * 0.85, x + h.w + b * 0.05]) { block(bx, y + h.h - b * 0.8, b * 0.8, c.leaf, 0.02); block(bx + b * 0.15, y + h.h - b * 1.45, b * 0.65, c.leaf, 0.08); }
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
    // Chimney, with a little smoke at the end.
    block(x + (C - 2) * b, wallY - 4 * b, b * 0.8, c.stone, 0);
    if (final) for (let k = 0; k < 3; k++) {
      const t = (now / 2600 + k / 3 + hash(seed) ) % 1, sz = b * (0.3 + t * 0.35);
      ctx.fillStyle = hexA(c.smoke, (1 - t) * 0.7);
      ctx.fillRect(x + (C - 2) * b + b * 0.4 - sz / 2 + Math.sin(t * 5 + k) * b * 0.3, wallY - 4 * b - t * b * 2.6 - sz, sz, sz);
    }
    // Labels: the same on every step. Name and role, languages, and at the
    // end how much of the weekly quota is used.
    const cx = x + h.w / 2, onEarth = !(final && narrow), base = onEarth ? groundY : y + h.h + b * 0.8;
    const ink = onEarth ? c.labelInk : c.ink, soft = onEarth ? c.labelMuted : c.muted;
    ctx.textBaseline = 'middle';
    const role = ROLE_NAME[roleOf(h.rep)].replace(' manager', '');
    ctx.font = `800 ${fs(13)}px Nunito, system-ui, sans-serif`; const nw = ctx.measureText(h.rep.name).width;
    ctx.font = `600 ${fs(11)}px Nunito, system-ui, sans-serif`; const rw = narrow ? 0 : ctx.measureText(' · ' + role).width;
    ctx.textAlign = 'left';
    ctx.font = `800 ${fs(13)}px Nunito, system-ui, sans-serif`; ctx.fillStyle = ink; ctx.fillText(h.rep.name, cx - (nw + rw) / 2, base + fs(17));
    if (!narrow) { ctx.font = `600 ${fs(11)}px Nunito, system-ui, sans-serif`; ctx.fillStyle = soft; ctx.fillText(' · ' + role, cx - (nw + rw) / 2 + nw, base + fs(17.5)); }
    langTags(h.rep.languages, cx, base + fs(35), !onEarth);
    if (final && h.stat) {
      const quota = (flow.week ? weekCap(h.rep, flow.week) : flow.weeks.reduce((a, w) => a + weekCap(h.rep, w), 0) || h.rep.max), used = h.stat.n;
      const bw = Math.min(h.w, fs(120)), bh = fs(5), by = base + fs(51);
      ctx.fillStyle = onEarth ? 'rgba(255,255,255,.25)' : c.badgeLine; roundRect(cx - bw / 2, by, bw, bh, bh / 2); ctx.fill();
      ctx.fillStyle = used > quota ? '#ffb4a2' : onEarth ? '#ffffff' : h.color; roundRect(cx - bw / 2, by, bw * Math.min(1, used / quota), bh, bh / 2); ctx.fill();
      ctx.textAlign = 'center'; ctx.font = `700 ${fs(10.5)}px Nunito, system-ui, sans-serif`; ctx.fillStyle = soft;
      const off = flow.week ? Math.round((h.rep.max - weekCap(h.rep, flow.week)) * 5 / h.rep.max) : 0;
      ctx.fillText(`${used} of ${quota}${flow.week ? ' this week' : ''}${off ? ` · ${off} day${off > 1 ? 's' : ''} off` : ''}${h.rep.partner ? ' · partners' : ''}`, cx, by + fs(14));
    }
  }

  const fs = px => px * (narrow ? 2.1 : 1);

  // Small language tags, e.g. DE EN, centred on x.
  function langTags(langs, x, y, dark = false) {
    ctx.font = `800 ${fs(9)}px Nunito, system-ui, sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const pad = fs(4), gap = fs(3), hgt = fs(13), ws = langs.map(l => ctx.measureText(l.toUpperCase()).width + pad * 2);
    let x0 = x - (ws.reduce((a, v) => a + v, 0) + gap * (langs.length - 1)) / 2;
    langs.forEach((l, j) => {
      ctx.fillStyle = dark ? c.badge : 'rgba(255,255,255,.22)'; roundRect(x0, y - hgt / 2, ws[j], hgt, hgt / 2); ctx.fill();
      if (dark) { ctx.strokeStyle = c.badgeLine; ctx.lineWidth = 1; ctx.stroke(); }
      ctx.fillStyle = dark ? c.muted : c.labelInk; ctx.fillText(l.toUpperCase(), x0 + ws[j] / 2, y + 0.5);
      x0 += ws[j] + gap;
    });
  }

  function drawLabel(l) {
    ctx.textBaseline = 'middle';
    if (l.kind === 'ledge') {
      const bs = fs(5), n = Math.ceil(l.w / bs), x0 = l.x - n * bs / 2;
      for (let q = 0; q < n; q++) for (let r = 0; r < 2; r++) {
        const v = hash(q * 7 + r * 13) * 0.08 - 0.04;
        ctx.fillStyle = shade(r === 0 ? c.grass : c.earth, v); ctx.fillRect(x0 + q * bs, l.y + r * bs, bs, bs);
        if (r === 0) { ctx.fillStyle = shade(c.grassTop, v); ctx.fillRect(x0 + q * bs, l.y, bs, bs * 0.34); }
      }
      return;
    }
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
    if (l.kind === 'roles') {
      // Which colour means which kind of rep, top right.
      const roles = [...new Set(flow.team.map(roleOf))].sort((a, z) => Object.keys(ROLE_COLORS).indexOf(a) - Object.keys(ROLE_COLORS).indexOf(z));
      ctx.font = `700 ${fs(12)}px Nunito, system-ui, sans-serif`; ctx.textAlign = 'right';
      const sq = fs(10), y = narrow ? 34 + (step >= 4 ? fs(22) : 0) : 22;
      let x = W - (narrow ? 30 : 22);
      for (const k of [...roles].reverse()) {
        const name = narrow && k === 'partner' ? 'Partner' : ROLE_NAME[k];
        ctx.fillStyle = c.muted; ctx.fillText(name, x, y + 0.5); x -= ctx.measureText(name).width + sq * 0.6;
        block(x - sq, y - sq / 2, sq, ROLE_COLORS[k]); x -= sq + fs(14);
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
    for (const l of labels) if (l.kind === 'skip' || l.kind === 'ledge') drawLabel(l);
    for (const h of houses) drawHouse(h);
    const town = step === STEP_NAMES.length - 1;
    ctx.imageSmoothingEnabled = false;
    for (const d of flow.dots) {
      if (d.a < 0.02) continue;
      const fig = people[d.color] || people.lead;
      if (fig) {
        const pw = (town && d.pw) || PW, img = fig[Math.floor(hash(d.i + 90) * 24)];
        ctx.globalAlpha = d.a;
        if (d.r) { ctx.save(); ctx.translate(d.x, d.y); ctx.rotate(d.r); ctx.drawImage(img, -pw / 2, -pw, pw, pw * 2); ctx.restore(); }
        else ctx.drawImage(img, d.x - pw / 2, d.y - pw, pw, pw * 2);
        // Hot leads carry a small gold star, so priority never depends on colour alone.
        if (d.color === 'hot' && !d.r) { const u = Math.max(0.9, pw / 6), sx = d.x - u * 1.5, sy = d.y - pw - u * 3.4; ctx.fillStyle = '#ffcf3f'; ctx.fillRect(sx + u, sy, u, u * 3); ctx.fillRect(sx, sy + u, u * 3, u); }
        continue;
      }
      const sp = sprites[d.color] || sprites.lead;
      ctx.globalAlpha = d.a;
      ctx.drawImage(sp.cv, d.x - sp.size / 2, d.y - sp.size / 2, sp.size, sp.size);
    }
    ctx.globalAlpha = 1;
    if (hover) { ctx.strokeStyle = c.ink; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(hover.x, hover.y, R + 3, 0, Math.PI * 2); ctx.stroke(); }
    for (const l of labels) if (l.kind !== 'skip' && l.kind !== 'ledge') drawLabel(l);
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
  canvas.style.cursor = 'pointer';
  canvas.addEventListener('click', e => {
    if (!flow || !card) return;
    const r = canvas.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width * W, y = (e.clientY - r.top) / r.height * H;
    let best = (R * 3.2) ** 2, hit = null;
    for (const d of flow.dots) { if (d.a < 0.3) continue; const dd = (d.x - x) ** 2 + (d.y - y) ** 2; if (dd < best) { best = dd; hit = d; } }
    if (hit) return showCard(leadCard(hit));
    const h = houses.find(h => x >= h.x - 10 && x <= h.x + h.w + 10 && y >= h.y - 40 && y <= (h.final && narrow ? h.y + h.h : groundY) + fs(70));
    if (h) return showCard(houseCard(h));
    card.hidden = true;
  });
  function showCard(html) {
    card.innerHTML = `<button class="sc-close" aria-label="Close">×</button>${html}`;
    card.hidden = false;
    card.querySelector('.sc-close').onclick = () => { card.hidden = true; };
  }
  const human = t => esc(String(t || '').replace(/_/g, ' ').replace(/ -> /g, ' → ').replace(/; /g, ' · '));
  function leadCard(d) {
    const l = d.lead, raw = d.raw || {};
    const name = l ? `${l.first_name} ${l.last_name}` : [raw.first_name, raw.last_name].filter(Boolean).join(' ') || d.ext || d.id;
    const bin = binOf(d), out = bin && bin[2] <= step;
    const rep = l && flow.team.find(t => t.id === l.owner_rep_id);
    const status = out ? `${bin[3] === 'clean' ? 'Cleaned out' : d.fate === 'carry' ? 'Next week' : 'Not pursued'}: ${human(d.reason)}` : step === STEP_NAMES.length - 1 && rep ? `Assigned to ${esc(rep.name)}` : step >= 4 && l ? 'Selected, on its way to a rep' : 'Still in the pool';
    const rows = [
      d.tier && step >= 4 ? ['Priority', `<span class="dot ${d.tier}"></span>${TIER_NAME[d.tier]}`] : null,
      d.score != null && step >= 4 ? ['Predicted', `${Math.round(d.score * 100)}% win chance`] : null,
      l ? ['Language', esc(l.language)] : null,
      l ? ['Service', human(l.service)] : null,
      l && rep && step >= 6 ? ['Rep', `${esc(rep.name)} · ${ROLE_NAME[roleOf(rep)]}`] : null,
      l && step >= 6 ? ['Expected', keur(+l.expected_value_eur)] : null,
    ].filter(Boolean);
    return `<small class="sc-over">Lead · ${esc(d.ext || d.id)}</small><h4>${esc(name)}</h4><p class="sc-status">${status}</p>
      <dl>${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>
      ${l && step >= 6 ? `<p class="sc-why"><b>Why this rep</b>${human(l.assignment_reason)}</p>` : ''}`;
  }
  function houseCard(h) {
    const p = flow.stats.perRep.find(r => r.id === h.rep.id);
    const quota = (flow.week ? weekCap(h.rep, flow.week) : flow.weeks.reduce((a, w) => a + weekCap(h.rep, w), 0) || h.rep.max);
    const mine = flow.leads.filter(d => d.owner === h.rep.id).sort((a, b) => b.score - a.score);
    const med = mine.filter(d => d.tier === 'standard').length, low = mine.filter(d => d.tier === 'low').length;
    return `<small class="sc-over" style="color:${h.color}">${ROLE_NAME[roleOf(h.rep)]}</small><h4>${esc(h.rep.name)}</h4>
      <p class="sc-status">${h.rep.languages.map(x => `<span class="tag">${esc(x.toUpperCase())}</span>`).join('')} ${esc(h.rep.services.map(x => x.replace(/_/g, ' ')).join(', '))}</p>
      <div class="sc-stats"><div><b>${p.n}</b><small>assigned</small></div><div><b>${quota}</b><small>${flow.week ? 'weekly quota' : 'quota, all weeks'}</small></div><div><b>${Math.max(0, quota - p.n)}</b><small>room left</small></div></div>
      <span class="sc-bar"><i style="width:${Math.min(100, p.n / quota * 100).toFixed(0)}%;background:${h.color}"></i></span>
      <dl><div><dt>Priority</dt><dd><span class="dot hot"></span>${p.hot} hot · <span class="dot standard"></span>${med} medium${low ? ` · <span class="dot low"></span>${low} low` : ''}</dd></div><div><dt>Expected</dt><dd>${keur(p.ev)}</dd></div></dl>
      ${mine.length ? `<ol class="sc-list">${mine.map(d => `<li><span class="dot ${d.tier}"></span>${esc(d.lead.first_name)} ${esc(d.lead.last_name)}<small>${Math.round(d.score * 100)}%</small></li>`).join('')}</ol>` : '<p class="sc-status">No leads in this view.</p>'}`;
  }

  function describe(d) {
    const head = `<b>${esc(d.ext || d.id)}</b> <span class="t-mute">${esc(d.type.replace('lead.', ''))}</span>`;
    const bin = binOf(d);
    if (bin && bin[2] <= step) return `${head}<br>${esc(d.reason)}${d.host ? ` → ${esc(d.host)}` : ''}`;
    if (step < 4 || d.score == null) return head;
    if (step <= 5 || !d.lead) return `${head}<br>${TIER_NAME[d.tier]} · predicted win chance ${Math.round(d.score * 100)}%`;
    const l = d.lead, rep = flow.team.find(t => t.id === d.owner);
    if (step === 6) return `${head}<br>${esc(l.language)} · ${esc(l.service.replace(/_/g, ' '))} · ${TIER_NAME[d.tier]}`;
    return `${head}<br>${esc(rep ? rep.name : d.owner)} · ${TIER_NAME[d.tier]}<br><span class="t-mute">${esc(l.assignment_reason)}</span>`;
  }

  window.addEventListener('resize', () => { if (card) card.hidden = true; resize(); });
  // The step text changes height from step to step; keep the scene as tall.
  let lastSide = 0;
  if (window.ResizeObserver && canvas.parentElement?.previousElementSibling) new ResizeObserver(([e]) => {
    const hgt = Math.round(e.contentRect.height);
    if (Math.abs(hgt - lastSide) < 4) return;
    lastSide = hgt;
    requestAnimationFrame(() => { const before = canvas.style.height; resizeKeep(); if (canvas.style.height !== before && flow) layout(step, false); });
  }).observe(canvas.parentElement.previousElementSibling);
  function resizeKeep() {
    // Like resize(), but lets the dots glide to their new places.
    const w = canvas.clientWidth || 800; narrow = w < 600;
    let cssH = narrow ? w * 1.35 : Math.min(w * 0.62, Math.max(480, window.innerHeight * 0.72));
    const side = canvas.parentElement.previousElementSibling;
    if (side.offsetHeight && side.getBoundingClientRect().top === canvas.parentElement.getBoundingClientRect().top) cssH = Math.max(cssH, side.offsetHeight);
    if (Math.abs(parseFloat(canvas.style.height || 0) - cssH) < 2) return;
    W = 1000; H = Math.round(W * cssH / w); R = narrow ? 6 : 3.6; PW = R * 2;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(cssH * dpr); canvas.style.height = cssH + 'px';
    makeSprites();
  }
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => { makeSprites(); layout(step, false); });

  return {
    load(f) {
      const first = !flow;
      flow = f; step = 0;
      houses = f.team.map(rep => ({ rep, color: ROLE_COLORS[roleOf(rep)], x: 0, y: 0, w: 0, h: 0 }));
      resize();
      for (const d of flow.dots) { d.x = -30 - hash(d.i + 2) * 160; d.y = H * 0.35 + (hash(d.i) - 0.5) * H * 0.4; d.a = 1; }
      layout(0);
      for (const h of houses) Object.assign(h, { x: h.tx, y: h.ty, w: h.tw, h: h.th });
      if (first || !raf) raf = requestAnimationFrame(frame);
    },
    go(s) {
      step = s; if (card) card.hidden = true;
      layout(s, window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    },
    get step() { return step; },
  };
}

const keur = v => v >= 10000 ? `€${Math.round(v / 1000)}k` : `€${(v / 1000).toFixed(1)}k`;
const hash = n => { const x = Math.sin(n * 12.9898 + 78.233) * 43758.5453; return x - Math.floor(x); };
const esc = s => String(s ?? '').replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
function rgb(hex) { const v = parseInt(hex.slice(1), 16); return [v >> 16 & 255, v >> 8 & 255, v & 255]; }
function hexA(hex, a) { if (!hex.startsWith('#')) return hex; const [r, g, b] = rgb(hex); return `rgba(${r},${g},${b},${a})`; }
function mix(a, b, t) { if (!a.startsWith('#') || !b.startsWith('#')) return a; const x = rgb(a), y = rgb(b); return `rgb(${x.map((v, i) => Math.round(v + (y[i] - v) * t)).join(',')})`; }
function shade(hex, t) { return t < 0 ? mix(hex, '#000000', -t) : mix(hex, '#ffffff', t); }
