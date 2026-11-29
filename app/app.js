// Web app: the same core as the CLI (src/), run in the browser.
import { run, emptyState, CRM_COLUMNS, REJECTED_COLUMNS, DEFAULT_OPEN_DAYS } from '../src/pipeline.js';
import { parseCsv } from '../src/csv.js';
import { parseTeam } from '../src/route.js';
import { createScene } from './scene.js?v=4';
import { createFlow, buildFlow, STEP_NAMES } from './flow.js?v=4';

const $ = id => document.getElementById(id);
const KEY = 'planeco-intake-v2';
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const known = st => Object.values(st.leads).filter(l => !l.merged_into).length;
const pct = v => (v * 100).toFixed(1) + '%';
const eur = v => 'EUR ' + Math.round(v).toLocaleString('en-US');
const n = v => Number(v).toLocaleString('en-US');

let model, teamCsv, defaultTeamCsv, memory = load(), last = memory.last || null, lastCsv = memory.lastCsv || null;
let flowView, flowData, playing = 0;

function load() { try { return JSON.parse(localStorage.getItem(KEY)) || { state: emptyState() }; } catch { return { state: emptyState() }; } }
function save() { try { localStorage.setItem(KEY, JSON.stringify({ state: memory.state, last, lastCsv })); } catch { /* storage full or blocked: keep in memory only */ } }

async function init() {
  [model, defaultTeamCsv] = await Promise.all([
    fetch('model/model.json').then(r => r.json()),
    fetch('data/sales_team.csv').then(r => r.text()),
  ]);
  teamCsv = defaultTeamCsv;
  flowView = createFlow({ canvas: $('flow'), tooltip: $('tip') });
  bindUi();
  if (!last || !lastCsv) await runSample(); else render();
}

function bindUi() {
  for (const t of ['run', 'build']) $('t-' + t).onclick = () => tab(t);
  const drop = $('drop');
  $('file').onchange = e => e.target.files[0] && readFile(e.target.files[0]);
  drop.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('file').click(); } };
  drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = e => { e.preventDefault(); drop.classList.remove('over'); e.dataTransfer.files[0] && readFile(e.dataTransfer.files[0]); };
  $('sample').onclick = runSample;
  $('reset').onclick = () => { memory = { state: emptyState() }; last = null; lastCsv = null; save(); render(); };
  $('teamfile').onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    const text = await f.text();
    try {
      const reps = parseTeam(parseCsv(text).rows);
      if (!reps.length) throw new Error('no reps found');
      teamCsv = text; $('teaminfo').textContent = `Using ${f.name} (${reps.length} reps).`;
    } catch (err) { $('teaminfo').textContent = 'Could not read that team file: ' + err.message; }
  };
  $('dl-crm').onclick = () => last && download('crm_import.csv', last.crmCsv, 'text/csv');
  $('dl-rej').onclick = () => last && download('rejected.csv', last.rejectedCsv, 'text/csv');
  $('dl-rep').onclick = () => last && download('run_report.txt', last.report, 'text/plain');
  $('downloads').onclick = e => { const b = e.target.closest('[data-open]'); if (b) openViewer(b.dataset.open); };
  $('viewer-close').onclick = () => $('viewer').close();
  $('flow-back').onclick = () => { stopPlay(); goStep(flowView.step - 1); };
  $('flow-next').onclick = () => { stopPlay(); goStep(flowView.step + 1); };
  $('flow-play').onclick = () => (playing ? stopPlay() : play());
  $('flow-steps').onclick = e => { const b = e.target.closest('[data-s]'); if (b) { stopPlay(); goStep(+b.dataset.s); } };
  $('flow-why-btn').onclick = () => {
    const open = $('flow-why').hidden;
    $('flow-why').hidden = !open; $('flow-why-btn').setAttribute('aria-expanded', open);
    $('flow-why-btn').textContent = open ? 'Hide why' : 'Why?';
  };
}

async function runSample() {
  const text = await fetch('data/lead_events.csv').then(r => r.text());
  process(text, 'lead_events.csv');
}
async function readFile(f) { process(await f.text(), f.name); }

function process(text, name) {
  $('err').hidden = true;
  const t0 = performance.now();
  try {
    const od = $('opendays').value;
    const remember = $('remember').checked;
    const result = run({ eventsCsv: text, teamCsv, model, state: remember ? memory.state : emptyState(), fileName: name, openDays: od === 'none' ? null : Number(od) });
    memory.state = result.state;
    last = { ...result, ms: Math.round(performance.now() - t0) };
    lastCsv = text;
    save();
    render();
    rebuildTower();
  } catch (e) {
    $('err').textContent = e.message; $('err').hidden = false;
  }
}

function render() {
  const runs = memory.state.runs || [];
  $('memory').textContent = runs.length
    ? `${runs.length} earlier run${runs.length > 1 ? 's' : ''}: ${known(memory.state)} leads known, ${memory.state.seen_events.length} events seen. A new file is checked against these, so nobody is imported twice.`
    : 'Empty. The next file starts with an empty CRM.';
  $('downloads').hidden = !last;
  $('flow-panel').hidden = !last;
  if (!last) { $('fileinfo').textContent = ''; return; }
  const s = last.summary;
  $('fileinfo').innerHTML = `<b>${esc(s.file)}</b> · ${s.events} events · ${s.imported} leads ready · ${last.ms ?? '?'} ms`;
  flowData = buildFlow(lastCsv, last, parseTeam(parseCsv(teamCsv).rows), model);
  $('flow-steps').innerHTML = STEP_NAMES.map((nm, i) => `<button data-s="${i}" role="tab"><span>${i + 1}</span>${nm}</button>`).join('');
  flowView.load(flowData);
  goStep(0);
}

function goStep(i) {
  if (!flowData) return;
  i = Math.max(0, Math.min(STEP_NAMES.length - 1, i));
  flowView.go(i);
  for (const b of $('flow-steps').children) { b.setAttribute('aria-selected', +b.dataset.s === i); b.classList.toggle('done', +b.dataset.s < i); }
  const t = STEP_TEXT[i](flowData.stats, last.summary);
  $('flow-title').textContent = `${i + 1}. ${STEP_NAMES[i]}`;
  $('flow-stat').innerHTML = t.stat;
  $('flow-extra').innerHTML = t.extra || '';
  $('flow-why').innerHTML = `<ul>${t.why.map(w => `<li>${w}</li>`).join('')}</ul>`;
  $('flow-back').disabled = i === 0;
  $('flow-next').disabled = i === STEP_NAMES.length - 1;
}

function play() {
  $('flow-play').textContent = 'Pause';
  if (flowView.step === STEP_NAMES.length - 1) goStep(0);
  playing = setInterval(() => {
    if (flowView.step >= STEP_NAMES.length - 1) return stopPlay();
    goStep(flowView.step + 1);
  }, 3200);
}
function stopPlay() { clearInterval(playing); playing = 0; $('flow-play').textContent = 'Play all'; }

const STEP_TEXT = [
  s => ({
    stat: `<b>${n(s.events)}</b> rows arrive: ${n(s.created)} new leads, ${n(s.updates)} updates and ${n(s.deletions)} deletion requests. Some are messy, repeated or fake.`,
    why: ['Every row of the uploaded CSV is one dot.', 'Rows come from web forms, chat and the partner API, in delivery order.'],
  }),
  s => ({
    stat: `<b>${n(s.repeat + s.junk + s.deleted + s.known)}</b> fall off and <b>${n(s.merge)}</b> join a lead they belong to. <b>${n(s.leads)}</b> real leads remain.`,
    extra: chips([[s.repeat, 'repeated events'], [s.junk, 'junk, test or invalid'], [s.deleted, 'deleted on request'], [s.known, 'already in the CRM'], [s.merge, 'duplicates and updates merged']]),
    why: ['Same event twice: processed once.', 'Same person twice (same email or phone, even typed differently): merged into the first lead.',
      'No name, or no way to contact them, or a test lead ("Test Test", test@…): rejected with the reason.',
      'Deletion request: the lead is removed (GDPR). Updates fill in the fields they carry.'],
  }),
  s => ({
    stat: `Each lead gets a win chance learned from 3,200 past leads. The <b>${n(s.hi)}</b> gold ones score ${model.high_score}+ and are the best to call first. Together the leads are worth <b>€${n(s.value)}</b> expected.`,
    why: [`Biggest drivers: rejected application ${pct(model.win_rates.project_stage.rejected_needs_fix.rate)} won vs just an idea ${pct(model.win_rates.project_stage.idea.rate)}; partner ${pct(model.win_rates.channel.partner.rate)} vs Meta ${pct(model.win_rates.channel.meta.rate)}; phone given ${pct(model.win_rates.phone_given.yes.rate)} vs none ${pct(model.win_rates.phone_given.no.rate)}.`,
      `No effect: weekend (${pct(model.win_rates.weekend.yes.rate)} vs ${pct(model.win_rates.weekend.no.rate)}).`,
      `Expected value = win chance × average won contract for the service.`, `Checked on the newest 30% of past leads: AUC ${model.check.test_auc}.`],
  }),
  s => ({
    stat: `Rule 1: a rep must speak the lead's language. <b>${n(s.de)}</b> German, <b>${n(s.en)}</b> English, <b>${n(s.pt)}</b> Portuguese${s.other ? `, ${n(s.other)} unknown` : ''}.`,
    why: [['de', 'German'], ['en', 'English'], ['pt', 'Portuguese']].map(([k, nm]) => { const who = flowData.team.filter(t => t.languages.includes(k)).map(t => t.name); return `${nm}: ${who.length === flowData.team.length ? 'every rep' : who.length === 1 ? 'only ' + who[0] : who.join(', ')}.`; })
      .concat(['The rep must also cover the service (permit, change of use, structural, fire safety).']),
  }),
  s => ({
    stat: `<b>${n(s.partner)}</b> partner leads go straight to Caro. <b>${n(s.now)}</b> reach a rep who is working now, <b>${n(s.later)}</b> came after hours and wait for the first rep to start, and <b>${n(s.queue)}</b> find nobody free.`,
    why: ['Rule 2: partner_api leads always go to the partner manager.', 'Rule 4: times are in Lisbon. Outside working hours (or at the weekend) the lead goes to the eligible rep who starts first.',
      'Rule 3: reps who are absent or at capacity are skipped.', 'Rule 5: nobody eligible → the sales lead (rep_06) gets it with reason "queue".'],
  }),
  (s, sum) => ({
    stat: `Every lead now has an owner. Gold leads went to the most senior rep available; the rest to whoever has the lowest workload.`,
    extra: `<div class="rep-chips">${s.perRep.map(r => `<span><b>${esc(r.name)}</b> ${r.n} leads${r.id === 'rep_06' && s.queue ? ` (${s.queue} queue)` : ''}</span>`).join('')}</div>`,
    why: [`Capacity: a lead counts as open for ${sum.open_days == null ? 'ever' : sum.open_days + ' days'}. When a rep is full, the next eligible rep gets the lead.`,
      'Caro is kept for partner leads and the queue, so she is not in the normal pool.', 'The reason for every assignment is written into assignment_reason.'],
  }),
  s => ({
    stat: `<b>${n(s.leads)}</b> rows in crm_import.csv, in exactly the CRM template format. Ready to upload.`,
    extra: `<div class="row"><button class="btn" onclick="document.getElementById('dl-crm').click()">Download crm_import.csv</button></div>`,
    why: ['rejected.csv lists every row that was not imported, with the reason.', 'run_report.txt has the counts per rep and the actions for the CRM (leads to delete from earlier runs).',
      'Run the next file and the app remembers who is already in the CRM.'],
  }),
];

function chips(items) { return `<div class="fate-chips">${items.filter(([v]) => v).map(([v, l]) => `<span><b>${n(v)}</b> ${l}</span>`).join('')}</div>`; }

function openViewer(kind) {
  if (!last) return;
  const title = { crm: 'crm_import.csv', rej: 'rejected.csv', rep: 'run_report.txt' }[kind];
  $('viewer-title').textContent = title;
  if (kind === 'rep') $('viewer-body').innerHTML = `<pre class="report">${esc(last.report)}</pre>`;
  else {
    const cols = kind === 'crm' ? CRM_COLUMNS : REJECTED_COLUMNS, rows = kind === 'crm' ? last.crm : last.rejected;
    $('viewer-body').innerHTML = `<p class="muted small">${rows.length} rows${rows.length > 300 ? ', showing the first 300' : ''}.</p><div class="tbl"><table><thead><tr>${cols.map(c => `<th>${c}</th>`).join('')}</tr></thead><tbody>${rows.slice(0, 300).map(r => `<tr>${cols.map(c => `<td>${esc(r[c])}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  }
  $('viewer').showModal();
}

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type: type + ';charset=utf-8' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function tab(t) {
  for (const x of ['run', 'build']) { $('v-' + x).hidden = x !== t; $('t-' + x).setAttribute('aria-selected', x === t); }
  if (t === 'build') openTower(); else scene?.stop();
}

// ---------- Tab 2: the tower ----------
const ORDER = ['state', 'clean', 'score', 'route', 'output'];
const STEPS = {
  state: { nm: 'State', sub: 'Memory between runs', eyebrow: 'Foundation · kept between runs', base: '#9aa3b5', light: '#c3cad8', dark: '#4b5266', kind: 'base', w: 72, h: 22 },
  clean: { nm: 'Clean', sub: 'Validate, dedupe, filter junk', eyebrow: 'Floor 1 · clean data first', base: '#20a39e', light: '#5fd0c9', dark: '#11615e', w: 60, h: 24 },
  score: { nm: 'Score', sub: 'Win chance and EUR', eyebrow: 'Floor 2 · what makes a good lead', base: '#f2b632', light: '#ffd877', dark: '#94661a', w: 60, h: 24 },
  route: { nm: 'Route', sub: 'Right rep, with a reason', eyebrow: 'Floor 3 · who calls first', base: '#ff6b4a', light: '#ff9d86', dark: '#a03520', w: 60, h: 24 },
  output: { nm: 'Output', sub: 'CRM file and report', eyebrow: 'Roof · ready to upload', base: '#6a7fe0', light: '#9cacf2', dark: '#33408f', kind: 'roof', w: 60, h: 20 },
};
let current = null, scene = null, sceneStarted = false;

function setupScene() {
  scene = createScene({
    canvas: $('scene'), overlay: $('overlay'),
    floors: ORDER.map(k => ({ key: k, label: STEPS[k].nm, ...STEPS[k] })),
    onSelect: k => show(k),
    onLanded: (k, done) => { show(k); hud(); if (done) $('drop-btn').disabled = true; },
  });
  $('drop-btn').onclick = e => { e.stopPropagation(); scene.drop(); };
  $('rebuild').onclick = e => { e.stopPropagation(); scene.reset({ autoBuild: false }); $('drop-btn').disabled = false; current = null; hint(); hud(); };
  hint(); hud();
}

function openTower() {
  if (!scene) setupScene();
  scene.start();
  if (!sceneStarted) { sceneStarted = true; scene.reset({ autoBuild: true }); }
}

function hud() {
  $('hud-floor').textContent = `Floor ${scene ? scene.count : 0}/${ORDER.length}`;
  $('hud-coins').innerHTML = last ? `<i></i>${last.summary.imported} leads` : '';
}

function hint() {
  $('detail').innerHTML = `<div class="hint"><b>Build the pipeline</b><p class="muted">Tap the sky or press Drop. Each floor is one step; click a floor to read its rules.</p></div>`;
}

function rebuildTower() { hud(); if (current) show(current); }

function liveCount(k) {
  if (!last) return '';
  const s = last.summary;
  return {
    state: `${known(memory.state)} leads remembered`,
    clean: `${s.events} events → ${s.imported} leads, ${s.rejected} rejected`,
    score: `average score ${(last.crm.reduce((a, r) => a + +r.lead_score, 0) / (last.crm.length || 1)).toFixed(2)}`,
    route: `${s.queue} to the queue, ${last.crm.filter(r => r.source === 'partner_api').length} partner leads`,
    output: `${s.imported} rows ready`,
  }[k];
}

function show(k) {
  current = k;
  scene?.select(k);
  const s = STEPS[k];
  $('detail').innerHTML = `<div class="eyebrow">${s.eyebrow}</div><h2><span class="badge" style="background:${s.base}"></span>${s.nm}</h2>${last ? `<p class="muted small">${liveCount(k)}</p>` : ''}${DETAIL[k]()}`;
}

const LABELS = { 'phone_given=no': 'no phone', 'channel=meta': 'Meta', 'channel=partner': 'partner', 'channel=bing': 'Bing', 'channel=organic': 'organic',
  'project_stage=idea': 'just an idea', 'project_stage=rejected_needs_fix': 'rejected, needs fix', 'project_stage=application_submitted': 'submitted', 'language=pt': 'Portuguese', 'language=en': 'English' };
const label = k => LABELS[k] || k.split('=')[1].replace(/_/g, ' ');
const rules = list => '<ul class="rules">' + list.map(([a, b]) => `<li><b>${a}:</b> ${b}</li>`).join('') + '</ul>';
const qa = list => '<div class="qa"><h3>If they ask</h3>' + list.map(([q, a]) => `<details><summary>${q}</summary><p>${a}</p></details>`).join('') + '</div>';
const bars = (items, maxV) => '<div class="bars">' + items.map(([l, v, hl]) =>
  `<div class="bar"><span>${l}</span><span class="tr"><i class="${hl ? 'hl' : ''}" style="width:${v / maxV * 100}%"></i></span><span class="v">${pct(v)}</span></div>`).join('') + '</div>';
const live = html => (last ? `<div class="live"><b>Last run (${esc(last.summary.file)}):</b> ${html}</div>` : '');

const DETAIL = {
  state: () => `<p>After every run the program saves a small memory file (state.json; in this web app, your browser). The next file is checked against it, so running again never creates duplicates.</p>
    ${rules([
      ['Seen events', 'every event_id already processed. If it comes again, it is skipped.'],
      ['People in the CRM', 'normalised email and phone of everyone imported. The same person in a later file is not imported again; rejected.csv says which lead they already are.'],
      ['Leads and owners', 'which rep got each lead and when, so capacity carries over to the next run.'],
      ['Deletions', 'a deletion request for a lead from an earlier run removes it from memory, frees the rep, and the report lists it under "ACTION: delete these leads from the CRM".'],
    ])}
    <p class="muted small" style="margin-top:12px">Assumption: the data has no "lead closed" events. A lead counts against a rep's capacity for ${DEFAULT_OPEN_DAYS} days after it arrives (changeable). Without that, every rep is full after about three days, because about 40 leads arrive per day and the whole team holds 135. In production the CRM would tell us when a lead is closed.</p>
    ${live(`${memory.state.runs.length} run(s) so far, ${known(memory.state)} leads and ${memory.state.seen_events.length} events remembered.`)}
    ${qa([
      ['What happens if you run the same file twice?', 'Nothing new is imported. Every event_id is already in memory, so each one is listed as "repeated event (already processed in an earlier run)".'],
      ['How would this run every few minutes in production?', 'Same code on a schedule (cron or a cloud function). State in a database instead of a file, with one run at a time (a lock). Events are only marked as seen after the CRM import succeeds, so a crash means a retry, not a lost lead. The CRM keeps external_id unique as a second safety net.'],
      ['Why not keep everything forever as open?', 'Reps would be full after day 3 and almost every lead would go to the queue. That is a data gap, not a real rule, so I made it a setting and state it as an assumption.'],
    ])}`,

  clean: () => `<p>Every event is checked and tidied before anything else. Created, updated and deleted events are first combined per lead in the order they arrived.</p>
    ${rules([
      ['Repeated events', 'the same event_id twice is processed once.'],
      ['Updates', 'lead.updated overwrites only the fields it carries (in the data: usually a phone number added later).'],
      ['Deletion requests', 'the lead is removed from the output (GDPR). Only the ids stay in rejected.csv, no personal data.'],
      ['Normalise', 'emails lower-case and trimmed; phones to +49… (0151… and 0049… are the same number); names in title case if typed in caps; language and service mapped to codes (Statik → structural, Deutsch → de).'],
      ['Reject', 'missing first or last name; no way to contact (no valid email and no valid phone). Every reason is written, like "missing last_name; invalid email".'],
      ['Test leads', 'names like Test or asdf, emails like test@… or @test.de, messages like "test bitte ignorieren".'],
      ['Same person twice', 'same email or same phone, even if formatted differently. The earliest lead stays, the later ids go into merged_external_ids, and missing fields are filled from the later ones.'],
      ['Kept but flagged', 'an unknown service or language does not throw the lead away. It goes to the queue so a human can look.'],
    ])}
    ${last ? live(`${last.summary.reasons.map(([r, n]) => `${n} ${esc(r)}`).join(', ') || 'nothing rejected'}; ${last.summary.merged} merged; ${last.summary.updates_applied} updates applied.`) : ''}
    ${qa([
      ['Why not reject leads with a bad email if the phone works?', 'A sales rep can still call them. We drop the bad email and keep the lead. Only leads we cannot contact at all are rejected.'],
      ['How do you know two leads are the same person?', 'Same email after trimming and lower-casing, or same phone after normalising. In the case file 29 leads were merged this way, often the same form sent twice with the phone typed differently.'],
      ['What would you add before production?', 'An email/phone validation service, a postcode check against the real list, and a review screen for borderline junk instead of auto-reject.'],
    ])}`,

  score: () => {
    const wr = model.win_rates;
    const items = [
      ['Stage: rejected, needs fix', wr.project_stage.rejected_needs_fix.rate, 1], ['Channel: partner', wr.channel.partner.rate, 1],
      ['Stage: submitted', wr.project_stage.application_submitted.rate], ['Phone given', wr.phone_given.yes.rate],
      ['Average lead', model.base_rate], ['Channel: Meta', wr.channel.meta.rate], ['No phone', wr.phone_given.no.rate],
      ['Stage: just an idea', wr.project_stage.idea.rate],
    ];
    const top = Object.entries(model.odds).sort((a, b) => Math.abs(Math.log(b[1])) - Math.abs(Math.log(a[1]))).slice(0, 6);
    return `<p>Learned from ${model.check.trained_on.toLocaleString('en-US')} past leads. ${pct(model.base_rate)} of them were won; a won contract is worth ${eur(model.value_overall)} on average.</p>
    <h3>Win rate in the history</h3>${bars(items, 0.4)}
    <h3>How the score is made</h3>
    ${rules([
      ['Model', `a logistic regression on five things we know when the lead arrives: project stage, channel, phone given, service, language. Strongest effects (odds vs. a planning-stage Google lead with phone): ${top.map(([k, v]) => `${label(k)} × ${v}`).join(', ')}.`],
      ['Score', 'the estimated chance this lead becomes a contract (0 to 1).'],
      ['Expected value', `score × average won contract for that service: ${Object.entries(model.value_by_service).map(([k, v]) => `${k.replace(/_/g, ' ')} ${eur(v)}`).join(', ')}.`],
      ['High score', `${model.high_score} or more. That is the top 20% of past leads; they go to the most senior rep available.`],
      ['How good is it', `trained on the older 70%, tested on the newest 30%: AUC ${model.check.test_auc} (0.5 is a coin flip, 1 is perfect). It ranks leads well; it does not predict any single lead with certainty.`],
    ])}
    <h3>Speed of first contact</h3>${bars(model.speed.map(s => [s.label, s.rate, s.label === 'within 15 min']), 0.4)}
    <p class="muted small" style="margin-top:8px">Not in the score: we only know it after routing. It is the main reason routing must be fast and respect working hours.</p>
    ${live(`${last.crm.filter(r => +r.lead_score >= model.high_score).length} high-score leads, expected value ${eur(last.summary.expected_value)}.`)}
    ${qa([
      ['What drives a won lead?', 'Mostly how far the project is: people whose application was rejected and needs fixing win 35%, people with only an idea 7%. Then the channel (partner 32%, Meta 11%) and whether they left a phone number (22% vs 10%).'],
      ['What would you NOT conclude?', 'That weekend leads are worse (18.6% vs 18.5%, no difference). That Meta is bad overall: it brings early-stage people, so stage explains part of it. And that fast contact causes wins: good leads may simply be called faster. It is correlation, from one company, fictional data.'],
      ['Why not use ad spend in the score?', 'Spend says what a channel costs, not whether this lead will buy. I use it for the budget questions instead.'],
      ['Which value would you send to Google and Meta?', 'The expected value per lead (score × average contract), not a flat value. Then the ad platforms optimise for leads that are likely to sign, and the value can be corrected later with the real contract value.'],
    ])}`;
  },

  route: () => `<p>The five rules from the brief, checked in this order. The reason is written into assignment_reason, so anyone can see why.</p>
    ${rules([
      ['1 Partner first', 'source partner_api always goes to the partner manager (rep_06, Caro), even when she is at capacity. The report shows if that happens.'],
      ['2 Fit', 'the rep must speak the lead’s language and cover the service. Only Carla speaks Portuguese.'],
      ['3 Capacity and absence', 'below max open leads, and not absent on the day they would start (Moritz is away 23 to 25 Nov).'],
      ['4 Working hours', 'times are converted to Lisbon. If an eligible rep is working now, they get it. If not, the rep who starts first (Mon to Fri) gets it, and assigned_at_lisbon is that start time.'],
      ['5 Fair and smart', `among the reps who can start first: a high score (${model.high_score}+) goes to the most senior one; then the rep with the lowest workload (open leads ÷ capacity).`],
      ['Nobody eligible', 'the lead goes to the sales lead rep_06 with the reason "queue: …", so it is never lost.'],
      ['rep_06 is kept free', 'Caro is not in the normal pool, because she already gets all partner leads and the queue.'],
    ])}
    ${live(`${last.summary.per_rep.map(r => `${r.id} ${r.this_run}`).join(', ')}; ${last.summary.queue} to the queue.`)}
    ${qa([
      ['A lead comes in on Saturday night. What happens?', 'Nobody is working, so it goes to the eligible rep who starts first on Monday. For a German structural lead that is Carla at 08:00. Before, these sat until someone noticed.'],
      ['Why do senior reps get high scores?', 'The brief suggests it, and those leads carry the most expected value. But only among reps who can start equally soon: a fast call matters more than seniority (26% vs 9% win rate).'],
      ['What is "fair"?', 'Workload relative to capacity, so a junior rep with 15 slots is not filled as fast as a senior with 25.'],
    ])}`,

  output: () => `<p>Three files, usable as they are.</p>
    ${rules([
      ['crm_import.csv', 'exactly the template columns in the same order, UTF-8, comma-separated. One row per new person.'],
      ['rejected.csv', 'event_id, external_id, reason. Every created event that was not imported is here, with all reasons.'],
      ['run_report.txt', 'counts, leads per rep, queue, why leads were rejected, and actions for the CRM (leads to delete or update from earlier runs).'],
      ['One command', '<code>node bin/intake.js lead_events.csv output</code>. No installs beyond Node. This web page runs the exact same code.'],
      ['Check', 'imported + rejected + merged = number of created events, so nothing gets lost silently. There is a test for it.'],
    ])}
    ${live(`${last.summary.imported} rows in crm_import.csv, ${last.summary.rejected} in rejected.csv, ${last.summary.crm_deletions.length} CRM deletions to do.`)}
    ${qa([
      ['What would you change before production?', 'Read from and write to the CRM API instead of files; state in a database with a lock; alerts when the queue grows; a weekly retrain of the score; real "lead closed" data for capacity; logs without personal data.'],
    ])}`,
};

init().catch(e => { $('err').textContent = 'Could not start: ' + e.message; $('err').hidden = false; });
