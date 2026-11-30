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
// Klaus: brown hair, glasses and a beard.
const FACE2 = ['HHHHHHHH', 'HHHHHHHH', 'HSSSSSSH', 'SKWKKWKS', 'SSSSSSSS', 'SSSNNSSS', 'SBSSSSBS', 'SBBBBBBS'];
const FACE2_COL = { H: '#6b4423', S: '#f0c9a4', K: '#2a2f45', W: '#dff1fb', N: '#d9a882', B: '#7a5130' };
const pixels = (rows, col) => `<svg viewBox="0 0 8 8" shape-rendering="crispEdges" aria-hidden="true">${rows.map((row, y) => [...row].map((ch, x) => `<rect x="${x}" y="${y}" width="1" height="1" fill="${col[ch]}"/>`).join('')).join('')}</svg>`;
const AV = { Lina: avatar, Klaus: pixels(FACE2, FACE2_COL) };
const ROLE = { Lina: 'growth', Klaus: 'sales' };
// A comment from a colleague: 1 to 3 sentences on what a number means.
const say = (who, text) => `<div class="lina">${AV[who]}<div class="msg"><div class="who">${who} <small>${ROLE[who]}</small></div><p>${text}</p></div></div>`;
const kpi = (label, value, unit, note, missing) => `<div class="kpi${missing ? ' missing' : ''}"><small>${label}</small><b>${value}${unit ? `<i>${unit}</i>` : ''}</b><span>${note}</span></div>`;
const pair = (a, b) => `<div class="pair">${[a, b].map(([v, l]) => `<div><b>${v}</b><small>${l}</small></div>`).join('<span class="vs">vs</span>')}</div>`;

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
  const cal = model.check.calibration, calMax = cal ? Math.max(...[...cal.quintiles, ...cal.tiers].flatMap(q => [q.predicted, q.actual])) : 1;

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

  const ch = groups[2][1], len = groups[7][1];
  const insights = [
    { title: 'Leads with a real problem buy', data: pair([pct(G.stage[0].rate), 'Application rejected'], [pct(G.stage[G.stage.length - 1].rate), 'Just an idea']), rows: G.stage,
      why: 'Project stage is the strongest signal in the score. Urgent leads get a senior rep.' },
    { title: 'Some sources bring better leads', data: pair([pct(ch[0].rate), L(ch[0].k)], [pct(ch[ch.length - 1].rate), L(ch[ch.length - 1].k)]), rows: ch,
      why: 'The channel goes into the score. Where to spend is a marketing question.' },
    { title: 'A phone number doubles the odds', data: pair([pct(G.phone[0].rate), 'Phone given'], [pct(G.phone[1].rate), 'No phone']), rows: G.phone,
      why: 'Leads without a phone are flagged "ask for phone", so the rep starts there.' },
    { title: 'Calling fast wins more', data: pair([pct(G.speed[0].rate), 'Called within 15 min'], [pct(G.speed[G.speed.length - 1].rate), 'After 4 hours']), rows: G.speed,
      why: 'Speed is only known after routing, so it is not in the score. Routing sends leads to a rep who is working now.' },
    { title: 'Service and language: small effects', data: pair([pct(groups[4][1][0].rate), L(groups[4][1][0].k)], [pct(groups[4][1][groups[4][1].length - 1].rate), L(groups[4][1][groups[4][1].length - 1].k)]), rows: groups[4][1],
      why: 'Both stay in the score with small weights. Portuguese has only 90 past leads, so it is read with care.' },
    { title: 'Weekend and message length don’t matter', data: pair([pct(G.weekend[0].rate, 1), 'Weekend'], [pct(G.weekend[1].rate, 1), 'Weekday']), rows: len,
      why: 'Both are left out of the score, so they add no noise.' },
  ];
  const CRIT = [['project_stage', 'An urgent problem buys; an idea rarely does.'], ['channel', 'Where a lead comes from says how serious it is.'], ['phone_given', 'A phone number means they want a call.'], ['service', 'Small effect on the chance, bigger on the contract value.'], ['language', 'Small effect; few past leads in English or Portuguese.']];
  const REF = { project_stage: 'Planning', channel: 'Google', phone_given: 'Yes', service: 'Structural', language: 'German' };
  // Score distribution of all real leads in the file, in 2-point bins.
  const binW = 0.02, top = Math.max(0.3, Math.ceil(Math.max(0, ...allScores) / binW) * binW);
  const hist = Array.from({ length: Math.round(top / binW) }, (_, j) => ({ from: j * binW, n: allScores.filter(v => v >= j * binW - 1e-9 && v < (j + 1) * binW - 1e-9).length }));
  const hmax = Math.max(1, ...hist.map(h => h.n));
  const chainD = [
    ['Historical data', `${n(rows.length)} leads`, '#a-perf'], ['Business insights', `${insights.length} findings`, '#a-good'], ['Scoring criteria', `${factors.length} weights`, '#a-score'],
    ['New leads', last ? `${n(allScores.length)} scored` : 'no file yet', '#a-apply'], ['Prioritisation', last ? `${tierCount('hot')} hot · ${tierCount('standard')} medium` : '–', '#a-apply'],
  ];

  el.innerHTML = `
  <header class="learn-head">
    <h2>What 3,200 past leads teach us, and how that scores new ones</h2>
    <p class="muted">From <code>historical_leads.csv</code> and <code>ad_spend.csv</code>. The same weights score every lead in the file you upload.</p>
  </header>

  <section class="panel" id="a-perf">
    <small class="overline">A · Historical lead performance</small>
    <h2>How past leads performed</h2>
    <div class="kpis">
      ${kpi('Past leads', n(rows.length), '', `${month(dates[0])} to ${month(dates[dates.length - 1])}`)}
      ${kpi('Contracts won', n(won.length), '', 'Leads that signed a contract')}
      ${kpi('Conversion rate', (base * 100).toFixed(1), '%', 'Past leads that became contracts')}
      ${kpi('Average contract', eur(mean(values)), '', `Median ${eur(median(values))}`)}
      ${kpi('Time to contract', 'Not in data', '', 'The history has no contract date', true)}
    </div>
    ${say('Klaus', 'We can’t say how long a deal takes, because nobody recorded the contract date. What we do have is how fast we first called, and that turns out to matter a lot.')}
    <details class="more"><summary>More numbers: first contact, contract sizes, campaigns</summary>
      <div class="kpis small">
        ${kpi('First contact, median', mins(median(speedAll)), '', `Average ${mins(mean(speedAll))}`)}
        ${kpi('Fastest / slowest', mins(Math.min(...speedAll)), '', `Slowest ${mins(Math.max(...speedAll))}`)}
        ${kpi('Won vs lost, median', mins(median(speedWon)), '', `Lost leads: ${mins(median(speedLost))}`)}
        ${kpi('Contract range', eur(Math.min(...values)), '', `Up to ${eur(Math.max(...values))}`)}
      </div>
      <h3>Campaigns</h3>
      <p class="muted small">Win rate over all past leads. Cost per contract uses Aug to Oct 2026 only, the months with spend data.</p>
      <div class="tbl plain"><table class="camp"><thead><tr><th>Campaign</th><th>Channel</th><th class="num">Leads</th><th>Win rate</th><th class="num">Avg contract</th><th class="num">Spend</th><th class="num">Cost per contract</th></tr></thead><tbody>
        ${camps.map(c => `<tr><td>${esc(c.campaign.replace(/_/g, ' '))}</td><td>${L(c.channel)}</td><td class="num">${n(c.n)}</td>
          <td><span class="cell-bar"><span class="bar" title="${pct(c.rate, 1)} of ${n(c.n)} leads won"><i style="width:${(c.rate / maxRate * 100).toFixed(1)}%"></i></span><span class="num">${pct(c.rate, 1)}</span></span></td>
          <td class="num">${eur(c.value)}</td><td class="num">${c.cost ? eur(c.cost) : '–'}</td><td class="num">${c.cpc ? eur(c.cpc) : '–'}</td></tr>`).join('')}
      </tbody></table></div>
      ${say('Lina', `A contract from ${esc(cheap.campaign.replace(/_/g, ' '))} costs a fraction of one from ${esc(dear.campaign.replace(/_/g, ' '))}. That’s a budget question for marketing, not for intake.`)}
    </details>
  </section>

  <section class="panel" id="a-good">
    <small class="overline">B · What did we learn?</small>
    <h2>Six findings, and what they mean for sales</h2>
    <p class="muted small">Every percentage in these cards is an actual win rate: the share of past leads in that group that signed a contract.</p>
    <div class="insights">${insights.map((x, i) => `<article class="insight">
      <small class="overline muted">Finding ${i + 1}</small>
      <h3>${x.title}</h3>
      ${x.data}
      <p><b>Why it matters</b> ${x.why}</p>
    </article>`).join('')}</div>
    ${say('Lina', 'The surprise for me is the weekend. People assume weekend leads are just browsing, but they win as often as weekday leads, so we don’t push them down.')}
    ${say('Klaus', 'Speed is the one we control. A lead called within 15 minutes wins almost three times as often as one that waits half a day, so the routing sends it to whoever is at their desk.')}
    <details class="more"><summary>All signals in detail</summary>
      <p class="muted small">Win rate by each signal. The line marks the average, ${pct(base, 1)}.</p>
      <div class="groups">${groups.map(([title, g, note, used]) => `<div class="group"><h3>${title} ${used ? '<span class="pill">in the score</span>' : '<span class="pill off">not used</span>'}</h3>
        ${g.map(x => barRow(x, base)).join('')}<p class="small muted">${note}</p></div>`).join('')}</div>
      <div class="limits"><b>Not in the data, so not used:</b> company size, industry, location (the history has no postcode), time to contract.</div>
    </details>
  </section>

  <section class="panel" id="a-score">
    <small class="overline">C · Lead scoring</small>
    <h2>How the findings become a score</h2>
    <div class="formula">
      <div><small>Start · predicted</small><b>${pct(baseP)}</b><span>Model estimate for a reference lead: Google, planning, phone given, structural, German</span></div>
      <i>×</i>
      <div><small>Each signal</small><b>factor</b><span>Multiplies the odds; ×1.00 means no effect</span></div>
      <i>=</i>
      <div><small>Result</small><b>predicted win chance</b><span>Then a priority: hot, medium or low</span></div>
    </div>
    <div class="criteria">${CRIT.map(([k, why]) => { const fs = factors.filter(f => f.k === k); return fs.length ? `<div class="crit">
      <div class="crit-head"><h3>${L(k)}</h3><p>${why} <span class="muted">Compared with ${REF[k]} (×1.00).</span></p></div>
      <div>${fs.map(f => factorRow(f, maxLog, true)).join('')}</div></div>` : ''; }).join('')}</div>
    <h3>What happens to each priority</h3>
    <div class="tiers-cards">${[['hot', 'Hot', `predicted ${pct(T.hot.from)}+`, 'Always pursued. The most senior rep who can start first.'], ['standard', 'Medium', `predicted ${pct(T.standard.from)}–${pct(T.hot.from)}`, 'Pursued while a fitting rep has quota left that week.'], ['low', 'Low', `predicted < ${pct(T.standard.from)}`, 'Not pursued, except partner leads. Listed for nurturing.']].map(([k, name, rule, what]) => `<div class="tier-card ${k}">
      <div class="tier-top"><span class="dot ${k}"></span><b>${name}</b><small>${rule}</small></div>
      <div class="tier-nums"><div><b>${pct(T[k].win_rate)}</b><small>actual win rate, history</small></div><div><b>${pct(T[k].share)}</b><small>of past leads</small></div></div>
      <p>${what}</p></div>`).join('')}</div>
    ${say('Lina', 'This is the whole case for skipping low leads. A rep has 15 to 25 slots a week, and a hot lead is about seven times more likely to sign.')}
    <details class="more"><summary>Method and rules</summary>
      <ul class="rules">
        <li><b>Model:</b> logistic regression on all ${n(rows.length)} past leads. Trained on the oldest 70% and tested on the newest 30%, it ranks leads well (AUC ${model.check.test_auc}; 0.5 is a coin flip).</li>
        <li><b>Needs more information:</b> no phone number cuts the odds to ×${model.odds['phone_given=no']}; the reason says "ask for phone".</li>
        <li><b>Expected value</b> = predicted win chance × average won contract for the service (${Object.entries(model.value_by_service).map(([k, v]) => `${L(k).toLowerCase()} ${eur(v)}`).join(', ')}).</li>
        <li><b>Not used:</b> response speed (known only after routing), weekend, message length, ad spend (a cost, not lead quality).</li>
      </ul>
      ${cal ? `<h3>Calibration: does a predicted 30% win about 30% of the time?</h3>
      <p class="muted small">Checked on the ${n(model.check.test_size)} newest past leads, with a model trained only on the older 70%. The fifths are five equal groups by predicted chance, a neutral test of the whole range. The tiers are our own cut-offs that routing uses: hot is the top 20% of leads (about the highest fifth), low the bottom 30%, medium the rest.</p>
      <div class="tbl plain"><table class="calib"><thead><tr><th>Leads, by predicted chance</th><th class="num">Leads</th><th class="num">Predicted</th><th class="num">Actual win rate</th><th>Predicted vs actual</th></tr></thead><tbody>
        ${cal.quintiles.map((q, i) => `<tr><td>${['Lowest fifth', 'Second fifth', 'Middle fifth', 'Fourth fifth', 'Highest fifth'][i]}</td><td class="num">${n(q.n)}</td><td class="num">${pct(q.predicted, 1)}</td><td class="num">${pct(q.actual, 1)}</td>
          <td><span class="calbar"><i class="pred" style="width:${(q.predicted / calMax * 100).toFixed(1)}%"></i><i class="act" style="width:${(q.actual / calMax * 100).toFixed(1)}%"></i></span></td></tr>`).join('')}
        ${cal.tiers.map(t => `<tr class="tier-row"><td><span class="dot ${t.name}"></span>${{ hot: 'Hot', standard: 'Medium', low: 'Low' }[t.name]} tier</td><td class="num">${n(t.n)}</td><td class="num">${pct(t.predicted, 1)}</td><td class="num">${pct(t.actual, 1)}</td>
          <td><span class="calbar"><i class="pred" style="width:${(t.predicted / calMax * 100).toFixed(1)}%"></i><i class="act" style="width:${(t.actual / calMax * 100).toFixed(1)}%"></i></span></td></tr>`).join('')}
      </tbody></table></div>
      <div class="legend-row"><span><i class="cal-key pred"></i>Predicted</span><span><i class="cal-key act"></i>Actual</span></div>
      <p class="small">Brier score ${cal.brier.toFixed(3)} vs ${cal.brier_base.toFixed(3)} for always guessing the average (lower is better, ${Math.round((1 - cal.brier / cal.brier_base) * 100)}% better). On these newer leads the model predicted ${pct(cal.predicted_mean, 1)} on average; ${pct(cal.actual_rate, 1)} actually won.</p>
      ${say('Klaus', 'So the ranking holds up and the percentages are in the right range, but read them as rough. On newer leads the top groups won a few points more than predicted, so the score is, if anything, a little cautious.')}` : ''}
    </details>
  </section>

  <section class="panel" id="a-apply">
    <small class="overline">D · Applied to new leads</small>
    <h2>From history to today’s priorities</h2>
    <ol class="chain">${chainD.map(([t, v, href]) => `<li><a href="${href}"><small>${t}</small><b>${esc(v)}</b></a></li>`).join('')}</ol>
    ${last ? `
    <div class="apply">
      <div>
        <h3>Predicted win chance of the leads in this file</h3>
        <div class="hist" role="img" aria-label="Number of leads per score band">${hist.map(h => `<span class="${tierOf(model, h.from + 1e-6)}" style="height:${(h.n / hmax * 100).toFixed(1)}%" title="${pct(h.from)} to ${pct(h.from + binW)}: ${h.n} leads"></span>`).join('')}</div>
        <div class="hist-axis"><span style="left:0">0%</span><span style="left:${(T.standard.from / top * 100).toFixed(1)}%">${pct(T.standard.from)}</span><span style="left:${(T.hot.from / top * 100).toFixed(1)}%">${pct(T.hot.from)}</span><span style="left:100%">${pct(top)}</span></div>
        <div class="legend-row"><span><span class="dot low"></span>Low</span><span><span class="dot standard"></span>Medium</span><span><span class="dot hot"></span>Hot</span></div>
        <h3>Priority mix: this file vs the past</h3>
        ${['hot', 'standard', 'low'].map(k => { const c = fileTier(k); return `<div class="cmp"><span><span class="dot ${k}"></span>${{ hot: 'Hot', standard: 'Medium', low: 'Low' }[k]}</span><span class="bar" title="${c} leads"><i class="${k}" style="width:${(c / allScores.length * 100).toFixed(1)}%"></i></span><b>${pct(c / allScores.length)}</b><small>past ${pct(T[k].share)}</small></div>`; }).join('')}
      </div>
      <div>
        <h3>Why did this lead get its score?</h3>
        <select id="explain-pick">${leadOptions.map(r => `<option value="${esc(r.external_id)}">${esc(r.external_id)} · ${esc(r.first_name)} ${esc(r.last_name)} · ${Math.round(r.lead_score * 100)}%</option>`).join('')}</select>
        <div id="explain-out"></div>
      </div>
    </div>
    ${say('Klaus', `The mix looks like the past, so the score should hold for this file. That matters, because a strange mix would mean the leads changed and the weights need a refresh.`)}
    <h3>Expected value per week</h3>
    <div class="kpis small">${money.weeks.map(w => kpi(`${money.label[w].name} · ${money.label[w].days}`, eur(money.week[w]), '', `${n(crm.filter(r => workWeekOf(parseUtc(r.created_at_utc)) === w).length)} leads assigned`)).join('')}${kpi('All weeks', eur(money.total), '', 'Win chance × average contract')}</div>
    <details class="more"><summary>Per rep and week</summary>
      <p class="muted small">Expected value = win chance × average won contract for the service. An estimate from past win rates and contract sizes, not booked revenue.</p>
      <div class="tbl plain"><table class="ev"><thead><tr><th>Rep</th>${money.weeks.map(w => `<th class="num">${esc(money.label[w].name)}<br><small>${esc(money.label[w].days)}</small></th>`).join('')}<th class="num">Total</th></tr></thead><tbody>
        ${money.reps.map(r => `<tr><td>${esc(r.name)}</td>${money.weeks.map(w => `<td class="num">${r.byWeek[w] ? eur(r.byWeek[w]) : '–'}</td>`).join('')}<td class="num"><b>${eur(r.total)}</b></td></tr>`).join('')}
        <tr class="sum"><td><b>All reps</b></td>${money.weeks.map(w => `<td class="num"><b>${eur(money.week[w])}</b></td>`).join('')}<td class="num"><b>${eur(money.total)}</b></td></tr>
      </tbody></table></div>
    </details>
    ${say('Lina', 'Read these as a ballpark, not a forecast. They assume we win as often as before, and how fast we call can still move them.')}` : '<p class="muted">Upload a file on the Intake tab to see how its leads are scored.</p>'}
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
        <li><span>Reference lead (predicted)</span><b>${pct(ex.base)}</b></li>${steps.join('') || '<li><span>Same as the typical lead</span><b>×1.00</b></li>'}
        <li class="total"><span>Predicted win chance</span><b>${pct(p)}</b></li></ol>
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

function factorRow(f, maxLog, short = false) {
  const half = Math.abs(f.w) / maxLog * 50;
  const style = f.w >= 0 ? `left:50%;width:${half}%` : `left:${50 - half}%;width:${half}%`;
  return `<div class="frow" title="odds ×${f.odds.toFixed(2)}"><span class="bl">${short ? `<b>${L(f.v)}</b>` : `${L(f.k)}: <b>${L(f.v)}</b>`}</span>
    <span class="fbar"><i class="${f.w >= 0 ? 'up' : 'down'}" style="${style}"></i><em></em></span><b class="${f.w >= 0 ? 'up' : 'down'}">×${f.odds.toFixed(2)}</b></div>`;
}
