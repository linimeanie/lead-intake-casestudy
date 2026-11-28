// "What we learned": what the 3,200 historical leads say, as charts.
import { esc, eur, nice, pct, wilson } from './viz.js';

const FACTORS = [
  { key: 'project_stage', label: 'Project stage', use: 'in', order: ['idea', 'planning', 'application_submitted', 'rejected_needs_fix'] },
  { key: 'channel', label: 'Channel', use: 'in' },
  { key: 'campaign', label: 'Campaign', use: 'via', note: 'Covered through channel; campaigns inside a channel are too small to separate.' },
  { key: 'phone_given', label: 'Phone given', use: 'in', order: ['no', 'yes'] },
  { key: 'service', label: 'Service', use: 'in', order: ['building_permit', 'change_of_use', 'structural', 'fire_safety'] },
  { key: 'language', label: 'Language', use: 'in', order: ['de', 'en', 'pt'] },
  { key: 'speed', label: 'Speed of first call', use: 'after', note: 'Only known after routing, so it cannot be in the score. It is why routing must be fast.', order: ['≤15 min', '16–60 min', '1–4 h', '>4 h'] },
  { key: 'msg', label: 'Message length', use: 'out', order: ['0–30', '31–100', '101–200', '200+'] },
  { key: 'weekend', label: 'Weekend', use: 'out', order: ['no', 'yes'] },
];
const USE = { in: ['In the score', 'good'], via: ['Via channel', 'mid'], after: ['Not in score: known later', 'mid'], out: ['Left out', 'off'] };

let selected = 'project_stage', metric = 'rate';

export function prepare(history) {
  return history.map(h => {
    const m = +h.minutes_to_first_contact, l = +h.message_length;
    return {
      ...h, won: +h.won, value: +h.contract_value_eur_net || 0,
      speed: m <= 15 ? '≤15 min' : m <= 60 ? '16–60 min' : m <= 240 ? '1–4 h' : '>4 h',
      msg: l <= 30 ? '0–30' : l <= 100 ? '31–100' : l <= 200 ? '101–200' : '200+',
      month: h.created_at_utc.slice(0, 7),
    };
  });
}

function groups(rows, f) {
  const g = {};
  for (const r of rows) (g[r[f.key]] ||= []).push(r);
  let vals = Object.keys(g);
  vals = f.order ? f.order.filter(v => g[v]) : vals.sort((a, b) => rate(g[b]) - rate(g[a]));
  return vals.map(v => {
    const rs = g[v], wins = rs.filter(r => r.won), n = rs.length;
    const avg = wins.length ? wins.reduce((a, r) => a + r.value, 0) / wins.length : 0;
    return { v, n, wins: wins.length, rate: wins.length / n, ci: wilson(wins.length, n), avg, perLead: wins.reduce((a, r) => a + r.value, 0) / n };
  });
}
const rate = rs => rs.filter(r => r.won).length / rs.length;

function verdict(gs) {
  const big = gs.filter(g => g.n >= 30);
  if (big.length < 2) return { spread: 0, label: 'Too little data', cls: 'off' };
  const best = big.reduce((a, b) => (b.rate > a.rate ? b : a)), worst = big.reduce((a, b) => (b.rate < a.rate ? b : a));
  const spread = best.rate - worst.rate, separate = worst.ci[1] < best.ci[0];
  return { spread, best, worst, label: !separate ? 'No clear effect' : spread >= 0.1 ? 'Strong' : 'Clear but small', cls: !separate ? 'off' : spread >= 0.1 ? 'good' : 'mid' };
}

export function renderInsights(root, { rows, model, spend }) {
  const base = rows.filter(r => r.won).length / rows.length;
  const all = FACTORS.map(f => ({ f, gs: groups(rows, f) })).map(x => ({ ...x, vd: verdict(x.gs) }))
    .sort((a, b) => b.vd.spread - a.vd.spread);
  const avgWon = rows.filter(r => r.won).reduce((a, r) => a + r.value, 0) / rows.filter(r => r.won).length;

  root.innerHTML = `
    <div class="panel">
      <div class="sec-head"><h2>What actually wins a lead</h2><p class="muted small">${rows.length.toLocaleString('en-US')} past leads, ${pct(base)} won, average contract ${eur(avgWon)}.</p></div>
      <div class="big-facts">
        ${fact(all, 'project_stage', 'rejected_needs_fix', 'idea', 'Rejected application vs just an idea')}
        ${fact(all, 'speed', '≤15 min', '>4 h', 'Called within 15 min vs after 4 hours')}
        ${fact(all, 'phone_given', 'yes', 'no', 'Phone given vs no phone')}
        ${fact(all, 'weekend', 'yes', 'no', 'Weekend vs weekday: no difference')}
      </div>
      <h3>Every factor, ranked by how much it moves the win rate</h3>
      <p class="muted small">Each line runs from the worst to the best value (groups of 30+ leads). The grey line is the average, ${pct(base)}. Click a factor to open it.</p>
      <div class="dumbbells" id="dumbbells"></div>
    </div>
    <div class="panel" id="factor"></div>
    <div class="two">
      <div class="panel"><h3 class="mt0">What the score uses</h3><p class="muted small">How each fact changes the odds of winning, compared with a planning-stage Google lead with a phone number. Right = more likely, left = less.</p><div id="odds"></div>
        <p class="muted small">Tested on the newest 30% of leads it never saw: AUC ${model.check.test_auc}. 0.5 would be guessing, 1 would be perfect.</p></div>
      <div class="panel"><h3 class="mt0">Money in, money out per campaign</h3><p class="muted small" id="spend-note"></p><div id="spend"></div></div>
    </div>`;

  // Dumbbells
  const X = v => Math.min(100, v / 0.45 * 100);
  root.querySelector('#dumbbells').innerHTML = all.map(({ f, gs, vd }) => vd.best ? `
    <button class="db ${f.key === selected ? 'on' : ''}" data-f="${f.key}">
      <span class="db-l"><b>${f.label}</b><span class="chip ${vd.cls}">${vd.label}</span></span>
      <span class="db-t">
        <i class="db-base" style="left:${X(base)}%"></i>
        <i class="db-bar" style="left:${X(vd.worst.rate)}%;width:${X(vd.best.rate) - X(vd.worst.rate)}%"></i>
        <i class="db-dot lo" style="left:${X(vd.worst.rate)}%" data-tip="<b>${nice(vd.worst.v)}</b>: ${pct(vd.worst.rate)} won (${vd.worst.n} leads)"></i>
        <i class="db-dot hi" style="left:${X(vd.best.rate)}%" data-tip="<b>${nice(vd.best.v)}</b>: ${pct(vd.best.rate)} won (${vd.best.n} leads)"></i>
      </span>
      <span class="db-v">${(vd.spread * 100).toFixed(0)} pts</span>
      <span class="db-u"><span class="chip ${USE[f.use][1]}">${USE[f.use][0]}</span></span>
    </button>` : '').join('') + `<div class="db-axis"><span></span><span class="db-t">${[0, 10, 20, 30, 40].map(v => `<em style="left:${X(v / 100)}%">${v}%</em>`).join('')}</span><span></span><span></span></div>`;
  root.querySelector('#dumbbells').onclick = e => { const b = e.target.closest('[data-f]'); if (b) { selected = b.dataset.f; renderInsights(root, { rows, model, spend }); root.querySelector('#factor').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } };

  renderFactor(root.querySelector('#factor'), all.find(x => x.f.key === selected), base, () => renderInsights(root, { rows, model, spend }));
  renderOdds(root.querySelector('#odds'), model);
  renderSpend(root, rows, spend);
}

function fact(all, key, hi, lo, label) {
  const gs = all.find(x => x.f.key === key).gs;
  const a = gs.find(g => g.v === hi), b = gs.find(g => g.v === lo);
  return `<div class="fact"><b>${pct(a.rate, 0)} <span class="vs">vs</span> ${pct(b.rate, 0)}</b><span>${label}</span></div>`;
}

function renderFactor(box, { f, gs, vd }, base, rerender) {
  const metrics = { rate: 'Win rate', avg: 'Average won contract', perLead: 'Value per lead' };
  const max = metric === 'rate' ? Math.max(0.45, ...gs.map(g => g.ci[1])) : Math.max(...gs.map(g => g[metric])) * 1.1;
  const X = v => v / max * 100;
  const fmt = v => (metric === 'rate' ? pct(v) : eur(v));
  box.innerHTML = `
    <div class="sec-head"><h3 class="mt0">${f.label} <span class="chip ${vd.cls}">${vd.label}</span> <span class="chip ${USE[f.use][1]}">${USE[f.use][0]}</span></h3>
      <div class="seg" role="tablist">${Object.entries(metrics).map(([k, l]) => `<button data-m="${k}" aria-selected="${k === metric}">${l}</button>`).join('')}</div></div>
    <p class="muted small">${metric === 'rate' ? `Dot = share won. The whisker is the 95% range: wide whiskers mean few leads, so be careful. Grey line = average ${pct(base)}.` : metric === 'avg' ? 'Average net contract value of the leads that were won.' : 'Win rate × contract value: what one lead of this kind is worth on average. This is the value to send to Google and Meta.'}${f.note ? ' ' + f.note : ''}</p>
    <div class="fchart">${gs.map(g => `
      <div class="frow" data-tip="<b>${nice(g.v)}</b><br>${g.n} leads, ${g.wins} won (${pct(g.rate)})<br>95% range ${pct(g.ci[0])}–${pct(g.ci[1])}<br>avg won contract ${eur(g.avg)}<br>value per lead ${eur(g.perLead)}">
        <span class="fl">${nice(g.v)}<em>${g.n} leads</em></span>
        <span class="ft">${metric === 'rate'
          ? `<i class="fbase" style="left:${X(base)}%"></i><i class="fci" style="left:${X(g.ci[0])}%;width:${X(g.ci[1]) - X(g.ci[0])}%"></i><i class="fdot ${g.n < 100 ? 'small-n' : ''}" style="left:${X(g.rate)}%"></i>`
          : `<i class="fbar" style="width:${X(g[metric])}%"></i>`}</span>
        <span class="fv">${fmt(g[metric])}</span>
      </div>`).join('')}${metric === 'rate' ? `<div class="frow axisrow"><span></span><span class="ft">${[0, 0.1, 0.2, 0.3, 0.4].filter(v => v <= max).map(v => `<em style="left:${X(v)}%">${v * 100}%</em>`).join('')}</span><span></span></div>` : ''}</div>`;
  box.querySelector('.seg').onclick = e => { const b = e.target.closest('[data-m]'); if (b) { metric = b.dataset.m; rerender(); } };
}

const ODD_LABELS = { 'phone_given=no': 'No phone', 'channel=meta': 'Meta', 'channel=partner': 'Partner', 'channel=bing': 'Bing', 'channel=organic': 'Organic',
  'project_stage=idea': 'Just an idea', 'project_stage=rejected_needs_fix': 'Rejected, needs fix', 'project_stage=application_submitted': 'Application submitted',
  'language=pt': 'Portuguese', 'language=en': 'English', 'service=building_permit': 'Building permit', 'service=change_of_use': 'Change of use', 'service=fire_safety': 'Fire safety' };

function renderOdds(box, model) {
  const items = Object.entries(model.odds).sort((a, b) => b[1] - a[1]);
  const L = v => Math.log2(v) / 2; // ×0.25 .. ×4 -> -1 .. 1
  box.innerHTML = `<div class="odds">${items.map(([k, v]) => {
    const w = Math.min(1, Math.abs(L(v))) * 50;
    return `<div class="orow" data-tip="<b>${ODD_LABELS[k] || k}</b>: odds × ${v.toFixed(2)}">
      <span class="ol">${ODD_LABELS[k] || k}</span>
      <span class="ot"><i class="omid"></i><i class="obar ${v >= 1 ? 'up' : 'down'}" style="${v >= 1 ? 'left:50%' : `left:${50 - w}%`};width:${w}%"></i></span>
      <span class="ov">×${v.toFixed(2)}</span></div>`;
  }).join('')}<div class="orow axis"><span></span><span class="ot"><em style="left:0">×¼</em><em style="left:25%">×½</em><em style="left:50%">×1</em><em style="left:75%">×2</em><em style="left:100%">×4</em></span><span></span></div></div>`;
}

function renderSpend(root, rows, spend) {
  const months = [...new Set(spend.map(s => s.month))].sort();
  const inWindow = rows.filter(r => months.includes(r.month));
  const camps = {};
  for (const s of spend) { const k = s.campaign; (camps[k] ||= { channel: s.channel, campaign: k, spend: 0, n: 0, wins: 0, rev: 0 }).spend += +s.spend_eur; }
  for (const r of inWindow) { const c = camps[r.campaign]; if (c) { c.n++; c.wins += r.won; c.rev += r.value; } }
  const list = Object.values(camps).map(c => ({ ...c, roas: c.rev / c.spend, cpl: c.spend / c.n, cpw: c.wins ? c.spend / c.wins : Infinity })).sort((a, b) => b.roas - a.roas);
  const max = Math.max(...list.map(c => c.roas));
  root.querySelector('#spend-note').textContent = `${months[0]} to ${months.at(-1)}: contract value won per €1 of ad spend. Hover for cost per lead and per win. The history holds about ${Math.round(inWindow.length / months.length)} leads a month, so compare campaigns with each other rather than reading the totals.`;
  root.querySelector('#spend').innerHTML = `<div class="hbars static">${list.map(c => `
    <div class="hbar" data-tip="<b>${nice(c.campaign)}</b> (${c.channel})<br>spend ${eur(c.spend)} · ${c.n} leads · ${c.wins} won<br>cost per lead ${eur(c.cpl)} · cost per win ${isFinite(c.cpw) ? eur(c.cpw) : '–'}<br>won ${eur(c.rev)}">
      <span class="hl">${nice(c.campaign)} <em>${c.channel}</em></span><span class="ht"><i class="${c.roas < 1.5 ? 'q' : ''}" style="width:${c.roas / max * 100}%"></i></span><span class="hv">€${c.roas.toFixed(1)}</span></div>`).join('')}</div>
    <p class="muted small">Orange: under €1.50 back per €1. Small numbers: most campaigns have 7 to 17 wins in this window.</p>`;
}
