// Learnings tab: what 3,200 past leads teach us, how that becomes the score,
// and how the score treats the leads in the uploaded file. Everything is
// computed from data/historical_leads.csv, data/ad_spend.csv and model.json.
import { featuresOf, explain, tierOf } from '../src/score.js';
import { workWeekOf, parseUtc, lisbonParts, addDays } from '../src/time.js';

// Lina's notes: the takeaways are her own thinking, so they come as a chat
// message with a small blocky avatar (our own drawing, 8 x 8 pixels).
const FACE = ['DGGDGGDG', 'GLGGGLGG', 'GWKGGWKG', 'GWKGGWKG', 'GGGGGGGG', 'GPKGGKPG', 'GGGKKGGG', 'DGGGGGGD'];
const FACE_COL = { G: '#6cc04a', D: '#4f9a36', L: '#9be07a', W: '#ffffff', K: '#26304a', P: '#f29bb0' };
const avatar = `<svg viewBox="0 0 8 8" shape-rendering="crispEdges" aria-hidden="true">${FACE.map((row, y) => [...row].map((ch, x) => `<rect x="${x}" y="${y}" width="1" height="1" fill="${FACE_COL[ch]}"/>`).join('')).join('')}</svg>`;
const lina = text => `<div class="lina">${avatar}<div class="msg"><div class="who">Lina <small>thinking out loud</small></div><p>${text}</p></div></div>`;

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const pct = (v, d = 0) => (v * 100).toFixed(d) + '%';
const n = v => Math.round(v).toLocaleString('en-US');
const eur = v => '€' + n(v);
const median = a => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
const mins = m => m < 90 ? `${Math.round(m)} min` : m < 60 * 36 ? `${(m / 60).toFixed(1)} h` : `${(m / 1440).toFixed(1)} days`;

const LABEL = {
  idea: 'Just an idea', planning: 'Planning', application_submitted: 'Application submitted', rejected_needs_fix: 'Application rejected',
  google: 'Google', meta: 'Meta', bing: 'Bing', organic: 'Organic', partner: 'Partner',
  building_permit: 'Building permit', change_of_use: 'Change of use', structural: 'Structural', fire_safety: 'Fire safety',
  de: 'German', en: 'English', pt: 'Portuguese', yes: 'Yes', no: 'No',
  channel: 'Channel', project_stage: 'Project stage', phone_given: 'Phone given', service: 'Service', language: 'Language',
};
const L = k => LABEL[k] || k;

export function renderLearnings(el, { history, spend, model, last, team }) {
  if (!el || !history?.length) return;
  const rows = history.map(r => ({ ...r, won: +r.won, value: +r.contract_value_eur_net || 0, speed: +r.minutes_to_first_contact, len: +r.message_length }));
  const won = rows.filter(r => r.won);
  const base = won.length / rows.length;
  const dates = rows.map(r => r.created_at_utc).sort();
  const month = d => new Date(d).toLocaleString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });

  // ---- live counts for the chain
  const crm = last?.crm || [];
  const tierCount = k => crm.filter(r => r.assignment_reason.includes(`priority ${k}`)).length;
  // Every real lead in the file, selected or not, with its score.
  const allScores = [...crm.map(r => +r.lead_score), ...(last?.rejected || []).filter(r => r.reason.startsWith('not pursued') && !r.reason.includes('merged into')).map(r => +(r.reason.match(/\(([\d.]+)\)/) || [0, 0])[1])];
  const fileTier = k => allScores.filter(v => tierOf(model, v) === k).length;

  const chain = [
    ['Past leads', n(rows.length), '#a-perf'],
    ['Patterns', '5 signals', '#a-good'],
    ['Score', 'transparent weights', '#a-score'],
    ['New file', last ? `${n(crm.length)} leads` : 'no file yet', '#a-apply'],
    ['Selected', last ? `${tierCount('hot')} hot · ${tierCount('standard')} medium` : '–', '#a-apply'],
    ['Reps', `${team.length} houses`, null],
  ];

  // ---- A. performance
  const values = won.map(r => r.value);
  const speedWon = won.map(r => r.speed), speedAll = rows.map(r => r.speed), speedLost = rows.filter(r => !r.won).map(r => r.speed);
  const kpis = [
    ['Past leads', n(rows.length), `${month(dates[0])} to ${month(dates[dates.length - 1])}`],
    ['Won', n(won.length), `conversion rate ${pct(base, 1)}`],
    ['Contract value', `${eur(mean(values))} avg`, `median ${eur(median(values))} · smallest ${eur(Math.min(...values))} · largest ${eur(Math.max(...values))}`],
    ['First contact', `${mins(median(speedAll))} median`, `average ${mins(mean(speedAll))} · fastest ${mins(Math.min(...speedAll))} · slowest ${mins(Math.max(...speedAll))}`],
    ['Won vs lost', `${mins(median(speedWon))} vs ${mins(median(speedLost))}`, 'median time to first contact, won leads vs lost leads'],
    ['Time to contract', 'Not in the data', 'The history has no contract date, so average, median and fastest time to contract cannot be computed.', true],
  ];

  // Campaigns: leads, win rate, value; spend only exists for Aug to Oct 2026.
  const spendMonths = [...new Set(spend.map(s => s.month))].sort();
  const camps = groupBy(rows, r => `${r.channel}|${r.campaign}`).map(([k, g]) => {
    const [channel, campaign] = k.split('|');
    const w = g.filter(r => r.won);
    const inSpend = g.filter(r => spendMonths.includes(r.created_at_utc.slice(0, 7)));
    const cost = spend.filter(s => s.channel === channel && s.campaign === campaign).reduce((s, x) => s + +x.spend_eur, 0);
    const wonInSpend = inSpend.filter(r => r.won).length;
    return { channel, campaign, n: g.length, rate: w.length / g.length, value: w.length ? mean(w.map(r => r.value)) : 0, cost, cpc: wonInSpend ? cost / wonInSpend : null, wonInSpend };
  }).sort((a, b) => b.rate - a.rate);
  const maxRate = Math.max(...camps.map(c => c.rate));
  const c1 = camps[0], cN = camps[camps.length - 1];
  const priced = camps.filter(c => c.cpc).sort((a, b) => a.cpc - b.cpc), cheap = priced[0], dear = priced[priced.length - 1];

  // ---- B. what makes a good lead
  const by = (key, order, fmt = L) => groupBy(rows, r => r[key]).map(([k, g]) => ({ k, label: fmt(k), n: g.length, rate: g.filter(r => r.won).length / g.length }))
    .sort((a, b) => (order ? order.indexOf(a.k) - order.indexOf(b.k) : b.rate - a.rate));
  const speedBands = [[0, 15, 'Within 15 min'], [16, 60, '16 to 60 min'], [61, 240, '1 to 4 hours'], [241, 1e9, 'Over 4 hours']].map(([a, b, label]) => {
    const g = rows.filter(r => r.speed >= a && r.speed <= b); return { label, n: g.length, rate: g.filter(r => r.won).length / g.length };
  });
  const lenBands = [[0, 99, 'Under 100 characters'], [100, 199, '100 to 199'], [200, 1e9, '200 or more']].map(([a, b, label]) => {
    const g = rows.filter(r => r.len >= a && r.len <= b); return { label, n: g.length, rate: g.filter(r => r.won).length / g.length };
  });
  const groups = [
    ['Project stage', by('project_stage', ['rejected_needs_fix', 'application_submitted', 'planning', 'idea']), 'The strongest signal. A rejected application is an urgent problem; "just an idea" rarely buys.', true],
    ['Phone given', by('phone_given', ['yes', 'no']), 'Leads who leave a phone number win about twice as often.', true],
    ['Channel', by('channel'), 'Partner leads win most, Meta least.', true],
    ['Response speed', speedBands, 'Fast first contact goes with more wins. Not in the score (it happens after routing), but it is why routing prefers a rep who is working now.', false],
    ['Service', by('service'), 'A small effect; it matters more for value than for the win chance.', true],
    ['Language', by('language', ['de', 'en', 'pt']), 'Portuguese looks higher, but only 90 past leads: treat with care.', true],
    ['Weekend', by('weekend', ['yes', 'no'], v => v === 'yes' ? 'Weekend' : 'Weekday'), 'No difference, so it is left out.', false],
    ['Message length', lenBands, 'Barely any difference, so it is left out.', false],
  ];

  const G = { stage: groups[0][1], phone: groups[1][1], speed: groups[3][1], weekend: groups[6][1] };

  // ---- C. scoring
  const factors = model.columns.map((c, j) => { const [k, v] = c.split('='); return { k, v, w: model.weights[j], odds: Math.exp(model.weights[j]) }; })
    .sort((a, b) => Math.abs(b.w) - Math.abs(a.w));
  const maxLog = Math.max(...factors.map(f => Math.abs(f.w)));
  const baseP = 1 / (1 + Math.exp(-model.intercept));
  const T = Object.fromEntries(model.tiers.map(t => [t.name, t]));

  // ---- D. this file
  const money = (() => {
    const wk = r => workWeekOf(parseUtc(r.created_at_utc));
    const weeks = [...new Set(crm.map(wk))].sort();
    const week = Object.fromEntries(weeks.map(w => [w, crm.filter(r => wk(r) === w).reduce((s, r) => s + +r.expected_value_eur, 0)]));
    const reps = team.map(t => { const mine = crm.filter(r => r.owner_rep_id === t.id); const byWeek = Object.fromEntries(weeks.map(w => [w, mine.filter(r => wk(r) === w).reduce((s, r) => s + +r.expected_value_eur, 0)])); return { name: t.name, byWeek, total: mine.reduce((s, r) => s + +r.expected_value_eur, 0) }; });
    // Week labels as on the Intake tab: Saturday to Friday, cut to the file.
    const day = d => +d.slice(8, 10), mon = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' });
    const range = (a, b) => mon(a) === mon(b) ? `${day(a)}–${day(b)} ${mon(b)}` : `${day(a)} ${mon(a)} – ${day(b)} ${mon(b)}`;
    const ds = crm.map(r => lisbonParts(parseUtc(r.created_at_utc)).date).sort();
    const label = Object.fromEntries(weeks.map((w, j) => { let a = addDays(w, -2), b = addDays(w, 4); if (a < ds[0]) a = ds[0] < w ? ds[0] : w; if (b > ds[ds.length - 1]) b = ds[ds.length - 1]; return [w, { name: `Week ${j + 1}`, days: range(a, b) }]; }));
    // A full week: the busiest week in the file.
    return { weeks, week, reps, label, total: Object.values(week).reduce((s, v) => s + v, 0), full: Math.max(0, ...Object.values(week)) };
  })();
  const leadOptions = [...crm].sort((a, b) => b.lead_score - a.lead_score);

  el.innerHTML = `
  <div class="panel learn-intro">
    <h2>What past leads teach us, and how it scores new ones</h2>
    <p class="muted">Every number here is computed from <code>historical_leads.csv</code> (3,200 leads) and <code>ad_spend.csv</code>. The same weights score each lead in the file you upload.</p>
    <ol class="chain">${chain.map(([t, v, href], i) => `<li>${href ? `<a href="${href}">` : '<span>'}<small>${i + 1} · ${t}</small><b>${esc(v)}</b>${href ? '</a>' : '</span>'}</li>`).join('')}</ol>
  </div>

  <section class="panel" id="a-perf">
    <h2>1 · How past leads performed</h2>
    <div class="kpis">${kpis.map(([t, v, s, missing]) => `<div class="kpi${missing ? ' missing' : ''}"><small>${t}</small><b>${v}</b><span>${s}</span></div>`).join('')}</div>
    <h3>Campaigns</h3>
    <p class="muted small">Win rate over all past leads. Cost per contract uses only Aug to Oct 2026, the months with spend data: spend ÷ contracts won from leads created in those months.</p>
    <div class="tbl plain"><table class="camp"><thead><tr><th>Campaign</th><th>Channel</th><th class="num">Leads</th><th>Win rate</th><th class="num">Avg contract</th><th class="num">Spend</th><th class="num">Cost per contract</th></tr></thead><tbody>
      ${camps.map(c => `<tr><td>${esc(c.campaign.replace(/_/g, ' '))}</td><td>${L(c.channel)}</td><td class="num">${n(c.n)}</td>
        <td><span class="bar" title="${pct(c.rate, 1)} of ${n(c.n)} leads won"><i style="width:${(c.rate / maxRate * 100).toFixed(1)}%"></i></span> ${pct(c.rate, 1)}</td>
        <td class="num">${eur(c.value)}</td><td class="num">${c.cost ? eur(c.cost) : '–'}</td><td class="num">${c.cpc ? eur(c.cpc) : '–'}</td></tr>`).join('')}
    </tbody></table></div>
    ${lina(`Okay, look at the spread here. ${esc(c1.campaign.replace(/_/g, ' '))} wins ${pct(c1.rate, 1)} of its leads, ${esc(cN.campaign.replace(/_/g, ' '))} only ${pct(cN.rate, 1)}. And a contract costs us ${eur(cheap.cpc)} via ${esc(cheap.campaign.replace(/_/g, ' '))} but ${eur(dear.cpc)} via ${esc(dear.campaign.replace(/_/g, ' '))}. Where to spend is marketing's call, not intake's. But if the source alone tells us this much about a lead, it has to go into the score. So it does.`)}
  </section>

  <section class="panel" id="a-good">
    <h2>2 · What makes a good lead</h2>
    <p class="muted">Win rate by each signal we have. The line marks the average, ${pct(base, 1)}. Signals marked <span class="pill">in the score</span> are what we know at intake and that make a difference.</p>
    <div class="groups">${groups.map(([title, g, note, used]) => `<div class="group"><h3>${title} ${used ? '<span class="pill">in the score</span>' : '<span class="pill off">not used</span>'}</h3>
      ${g.map(x => barRow(x, base)).join('')}<p class="small muted">${note}</p></div>`).join('')}</div>
    ${lina(`Stage is the big one: ${pct(G.stage[0].rate)} win when an application got rejected, ${pct(G.stage[G.stage.length - 1].rate)} when it's just an idea. Makes sense, a rejected permit is a real problem with a deadline. A phone number roughly doubles the odds (${pct(G.phone[0].rate)} vs ${pct(G.phone[1].rate)}). Weekend vs weekday? ${pct(G.weekend[0].rate, 1)} vs ${pct(G.weekend[1].rate, 1)}, basically nothing, same with message length. So those stay out, no point feeding noise into the score. Speed is interesting: ${pct(G.speed[0].rate)} within 15 minutes, ${pct(G.speed[G.speed.length - 1].rate)} after 4 hours. We only know it after routing, so it can't be in the score. It has to live in the routing instead: whoever is working right now gets the lead.`)}
    <div class="limits"><b>Not in the data, so not used:</b> company size, industry, location (the history has no postcode), time to contract. To learn from them, the CRM would need to record them first.</div>
  </section>

  <section class="panel" id="a-score">
    <h2>3 · The score: transparent, not a black box</h2>
    <p>Start from a typical lead: Google, planning stage, phone given, structural, German. It won <b>${pct(baseP)}</b> of the time. Each signal that differs multiplies the odds by its factor. The factors come from a logistic regression on all 3,200 past leads; tested on the newest 30% it ranks leads well (AUC ${model.check.test_auc}; 0.5 is a coin flip).</p>
    <div class="factors">${factors.map(f => factorRow(f, maxLog)).join('')}</div>
    <p class="small muted">Left of the middle lowers the chance, right raises it. ×1.00 means no effect.</p>
    <h3>From score to action</h3>
    <div class="tbl plain"><table class="tiers"><thead><tr><th>Priority</th><th>Rule</th><th class="num">Share of past leads</th><th class="num">Actually won</th><th>What happens</th></tr></thead><tbody>
      <tr><td><span class="dot hot"></span><b>Hot</b></td><td>${pct(T.hot.from)} or more</td><td class="num">${pct(T.hot.share)}</td><td class="num">${pct(T.hot.win_rate)}</td><td>Always pursued. Most senior rep who can start first; call the same day. If nobody has room: Caro's queue.</td></tr>
      <tr><td><span class="dot standard"></span><b>Medium</b></td><td>${pct(T.standard.from)} to ${pct(T.hot.from)}</td><td class="num">${pct(T.standard.share)}</td><td class="num">${pct(T.standard.win_rate)}</td><td>Pursued only while a fitting rep has quota left that week, best first. Otherwise not pursued.</td></tr>
      <tr><td><span class="dot low"></span><b>Low</b></td><td>under ${pct(T.standard.from)}</td><td class="num">${pct(T.low.share)}</td><td class="num">${pct(T.low.win_rate)}</td><td>Not pursued (partner leads excepted). Listed in rejected.csv for nurturing.</td></tr>
    </tbody></table></div>
    <ul class="rules">
      <li><b>Needs more information:</b> no phone number. Missing a phone cuts the odds to ×${model.odds['phone_given=no']}; the reason says "ask for phone", so the rep starts there.</li>
      <li><b>Excluded:</b> low leads (won ${pct(T.low.win_rate)}, about ${eur(T.low.win_rate * model.value_overall)} expected each) and medium leads that don't fit a rep's week. A rep's hour is worth more on a hot lead (won ${pct(T.hot.win_rate)}). They are not deleted: rejected.csv lists them as "not pursued".</li>
      <li><b>Expected value</b> = win chance × average won contract for the service (${Object.entries(model.value_by_service).map(([k, v]) => `${L(k).toLowerCase()} ${eur(v)}`).join(', ')}).</li>
    </ul>
    ${lina(`So what does the score actually buy us? Hot leads won ${pct(T.hot.win_rate)}, low ones ${pct(T.low.win_rate)}. That's about ${Math.round(T.hot.win_rate / T.low.win_rate)} times more. A rep has 15 to 25 slots a week, so every slot spent on a low lead is a hot one we didn't call. That's why low is out and medium only gets in while there's room. I'd rather call fewer leads properly than everyone badly.`)}
  </section>

  <section class="panel" id="a-apply">
    <h2>4 · Applied to the file you uploaded</h2>
    ${last ? `
    <div class="apply">
      <div>
        <h3>Priority of all real leads in this file vs the past</h3>
        ${['hot', 'standard', 'low'].map(k => { const c = fileTier(k); return `<div class="cmp"><span><span class="dot ${k}"></span>${{ hot: 'Hot', standard: 'Medium', low: 'Low' }[k]}</span><span class="bar" title="${c} leads"><i class="${k}" style="width:${(c / allScores.length * 100).toFixed(1)}%"></i></span><b>${pct(c / allScores.length)}</b><small>past ${pct(T[k].share)}</small></div>`; }).join('')}
        <p class="small muted">A mix close to the past means the file looks like the leads the score learned from.</p>
      </div>
      <div>
        <h3>Why did this lead get its score?</h3>
        <select id="explain-pick">${leadOptions.map(r => `<option value="${esc(r.external_id)}">${esc(r.external_id)} · ${esc(r.first_name)} ${esc(r.last_name)} · ${Math.round(r.lead_score * 100)}%</option>`).join('')}</select>
        <div id="explain-out"></div>
      </div>
    </div>
    <h3>Expected value per week</h3>
    <p class="muted small">Expected value = win chance × average won contract for the service, summed over the leads each rep gets. Weeks run Monday to Friday; weekend leads count for the next week. It is an estimate from past win rates and contract sizes, not booked revenue.</p>
    <div class="tbl plain"><table class="ev"><thead><tr><th>Rep</th>${money.weeks.map(w => `<th class="num">${esc(money.label[w].name)}<br><small>${esc(money.label[w].days)}</small></th>`).join('')}<th class="num">Total</th></tr></thead><tbody>
      ${money.reps.map(r => `<tr><td>${esc(r.name)}</td>${money.weeks.map(w => `<td class="num">${r.byWeek[w] ? eur(r.byWeek[w]) : '–'}</td>`).join('')}<td class="num"><b>${eur(r.total)}</b></td></tr>`).join('')}
      <tr class="sum"><td><b>All reps</b></td>${money.weeks.map(w => `<td class="num"><b>${eur(money.week[w])}</b></td>`).join('')}<td class="num"><b>${eur(money.total)}</b></td></tr>
    </tbody></table></div>
    ${lina(`This file has ${pct(fileTier('hot') / allScores.length)} hot leads, the past had ${pct(T.hot.share)}. Close enough, so I trust the score here. If we work the selected leads, we can expect roughly ${eur(money.total)} in contracts, about ${eur(money.full)} in a full week. That's a ballpark, not a forecast: it assumes we win as often as before, and how fast we call still moves it.`)}` : '<p class="muted">Upload a file on the Intake tab to see how its leads are scored.</p>'}
  </section>`;

  const pick = el.querySelector('#explain-pick');
  if (pick) {
    const show = () => {
      const r = crm.find(x => x.external_id === pick.value); if (!r) return;
      const f = featuresOf({ ...r, utm_source: r.utm_source, source: r.source });
      const ex = explain(model, f);
      const rep = team.find(t => t.id === r.owner_rep_id);
      let odds = ex.base / (1 - ex.base);
      const steps = ex.factors.map(fc => { odds *= fc.odds; return `<li><span>${L(fc.feature)}: ${L(fc.value)}</span><b class="${fc.odds >= 1 ? 'up' : 'down'}">×${fc.odds.toFixed(2)}</b></li>`; });
      const p = odds / (1 + odds), tier = tierOf(model, +r.lead_score);
      el.querySelector('#explain-out').innerHTML = `<ol class="ladder">
        <li><span>Typical lead</span><b>${pct(ex.base)}</b></li>${steps.join('') || '<li><span>Same as the typical lead</span><b>×1.00</b></li>'}
        <li class="total"><span>Win chance</span><b>${pct(p)}</b></li></ol>
        <p class="small"><span class="dot ${tier}"></span><b>${tier[0].toUpperCase() + tier.slice(1)}</b> · expected ${eur(+r.expected_value_eur)} · goes to <b>${esc(rep ? rep.name : r.owner_rep_id)}</b><br><span class="muted">${esc(r.assignment_reason)}</span></p>`;
    };
    pick.onchange = show; show();
  }
}

function groupBy(rows, f) { const m = new Map(); for (const r of rows) { const k = f(r); if (!m.has(k)) m.set(k, []); m.get(k).push(r); } return [...m]; }

function barRow(x, base) {
  const scale = 0.45; // bars run 0..45% so differences are visible
  const w = Math.min(100, x.rate / scale * 100), mark = base / scale * 100;
  return `<div class="brow" title="${esc(x.label)}: ${pct(x.rate, 1)} won (${n(x.n)} leads)"><span class="bl">${esc(x.label)}</span>
    <span class="bar"><i style="width:${w.toFixed(1)}%"></i><em style="left:${mark.toFixed(1)}%"></em></span><b>${pct(x.rate)}</b><small>${n(x.n)}</small></div>`;
}

function factorRow(f, maxLog) {
  const half = Math.abs(f.w) / maxLog * 50;
  const style = f.w >= 0 ? `left:50%;width:${half}%` : `left:${50 - half}%;width:${half}%`;
  return `<div class="frow" title="odds ×${f.odds.toFixed(2)}"><span class="bl">${L(f.k)}: <b>${L(f.v)}</b></span>
    <span class="fbar"><i class="${f.w >= 0 ? 'up' : 'down'}" style="${style}"></i><em></em></span><b class="${f.w >= 0 ? 'up' : 'down'}">×${f.odds.toFixed(2)}</b></div>`;
}
