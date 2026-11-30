// Web app: the same core as the CLI (src/), run in the browser.
import { run, emptyState, CRM_COLUMNS, REJECTED_COLUMNS } from '../src/pipeline.js?v=32';
import { parseCsv } from '../src/csv.js';
import { parseTeam } from '../src/route.js?v=2';
import { createFlow, buildFlow, STEP_NAMES, PHASES, stageCounts } from './flow.js?v=25';
import { renderLearnings } from './learn.js?v=15';

const $ = id => document.getElementById(id);
const KEY = 'planeco-intake-v11';
// Bump when the rules change, so results saved by an older version are dropped.
const RULES = 'r4-flags';
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const known = st => Object.values(st.leads).filter(l => !l.merged_into).length;
const pct = v => Math.round(v * 100) + '%';
const n = v => Number(v).toLocaleString('en-US');

let model, teamCsv, defaultTeamCsv, history, spend, memory = load(), shown = loadShown(), last = shown.last || null, lastCsv = shown.lastCsv || null;
let flowView, flowData, playing = 0, curWeek = null, flowTeam = null, dlWeek = 'all', weekNames = {};

function load() { try { const v = JSON.parse(localStorage.getItem(KEY)); return v && v.rules === RULES ? v : { state: emptyState() }; } catch { return { state: emptyState() }; } }
// Two kinds of saved data: the memory of earlier runs lives in localStorage
// (kept across visits), the results on screen live in sessionStorage (kept
// when the tab is refreshed, gone in a new tab or visit, so a visit opens clean).
function loadShown() { try { const v = JSON.parse(sessionStorage.getItem(KEY)) || {}; return v.rules === RULES ? v : {}; } catch { return {}; } }
function save() {
  try { localStorage.setItem(KEY, JSON.stringify({ rules: RULES, state: memory.state })); } catch { /* storage blocked: keep in memory only */ }
  try { sessionStorage.setItem(KEY, JSON.stringify({ rules: RULES, last, lastCsv })); } catch { /* storage full or blocked */ }
}

async function init() {
  [model, defaultTeamCsv, history, spend] = await Promise.all([
    fetch('model/model.json').then(r => r.json()),
    fetch('data/sales_team.csv').then(r => r.text()),
    fetch('data/historical_leads.csv').then(r => r.text()).then(t => parseCsv(t).rows),
    fetch('data/ad_spend.csv').then(r => r.text()).then(t => parseCsv(t).rows).catch(() => []),
  ]);
  teamCsv = defaultTeamCsv;
  flowView = createFlow({ canvas: $('flow'), tooltip: $('tip'), card: $('scene-card') });
  bindUi();
  // Memory saved by an older version of the app cannot be reused: start clean.
  if (last && !last.summary?.priority) { memory = { state: emptyState() }; last = null; lastCsv = null; save(); }
  // A new visit opens clean; a refresh of the same tab keeps the results.
  // The memory of earlier runs (quota used, leads already in the CRM, partner
  // leads carried over) is kept, so an uploaded file builds on it.
  render();
}

function bindUi() {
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
  $('downloads').onclick = e => {
    const b = e.target.closest('[data-dl],[data-open]'); if (!b || !last) return;
    if (b.dataset.open) return openViewer(b.dataset.open);
    const k = b.dataset.dl, w = dlScope(), tag = w ? `_week${w.n}_${w.week}` : '';
    if (k === 'crm') download(`crm_import${tag}.csv`, w ? w.crmCsv : last.crmCsv, 'text/csv');
    if (k === 'rej') download(`rejected${tag}.csv`, w ? w.rejectedCsv : last.rejectedCsv, 'text/csv');
    if (k === 'rep') download('run_report.txt', last.report, 'text/plain');
  };
  $('dl-weeks').onclick = e => { const b = e.target.closest('[data-dlw]'); if (!b) return; dlWeek = b.dataset.dlw; renderDownloads(); };
  $('viewer-close').onclick = () => $('viewer').close();
  $('flow-back').onclick = () => { stopPlay(); goStep(flowView.step - 1); };
  $('flow-next').onclick = () => { stopPlay(); goStep(flowView.step + 1); };
  $('flow-play').onclick = () => (playing ? stopPlay() : play());
  $('flow-steps').onclick = e => { const b = e.target.closest('[data-s]'); if (b) { stopPlay(); goStep(+b.dataset.s); } };
  for (const b of document.querySelectorAll('.tabs [data-tab]')) b.onclick = () => showTab(b.dataset.tab);
  document.addEventListener('click', e => { const a = e.target.closest('[data-go-tab]'); if (a) { e.preventDefault(); showTab(a.dataset.goTab); } });
  const want = location.hash === '#learnings' ? 'learn' : 'run';
  showTab(want, true);
}

function showTab(tab, quiet) {
  for (const b of document.querySelectorAll('.tabs [data-tab]')) b.setAttribute('aria-selected', b.dataset.tab === tab);
  $('v-run').hidden = tab !== 'run'; $('v-learn').hidden = tab !== 'learn';
  if (!quiet) window.scrollTo({ top: 0 });
  try { window.history.replaceState(null, '', tab === 'learn' ? '#learnings' : '#'); } catch { /* sandboxed */ }
  if (tab === 'run' && flowView && flowData) flowView.go(flowView.step);
}

async function runSample() {
  const text = await fetch('data/lead_events.csv').then(r => r.text());
  // The case file is the demo: it always runs from a clean memory, so
  // opening it twice never turns every row into a repeat.
  process(text, 'lead_events.csv', true);
}
async function readFile(f) { process(await f.text(), f.name); }

function process(text, name, fresh = false) {
  $('err').hidden = true;
  const t0 = performance.now();
  try {
    const od = $('opendays').value;
    const remember = $('remember').checked;
    const result = run({ eventsCsv: text, teamCsv, model, state: remember && !fresh ? memory.state : emptyState(), fileName: name, openDays: od === 'none' ? null : od === 'week' ? 'week' : Number(od) });
    memory.state = result.state;
    last = { ...result, ms: Math.round(performance.now() - t0) };
    lastCsv = text;
    save();
    render();
  } catch (e) {
    $('err').textContent = e.message; $('err').hidden = false;
  }
}

function render() {
  $('downloads').hidden = !last;
  $('flow-panel').hidden = !last;
  if (!last) { $('fileinfo').textContent = ''; renderLearnings($('learn-body'), { history, spend, model, last: null, team: parseTeam(parseCsv(teamCsv).rows) }); return; }
  const s = last.summary;
  $('fileinfo').innerHTML = `<b>${esc(s.file)}</b><br>${n(s.events)} rows in, ${n(s.imported)} leads selected · ${last.ms ?? '?'} ms`;
  $('n-rep').textContent = 'per rep, actions for the CRM';
  const team = parseTeam(parseCsv(teamCsv).rows);
  flowTeam = team;
  const all = buildFlow(lastCsv, last, team, model);
  weekNames = all.weekLabel;
  if (dlWeek !== 'all' && !(last.byWeek || []).some(w => w.week === dlWeek)) dlWeek = 'all';
  renderDownloads();
  // The scheme always shows one week (each week has its own quota); only a
  // file with a single week shows the whole file.
  if (!all.weeks.includes(curWeek)) curWeek = all.weeks.length > 1 ? all.weeks[0] : 'all';
  renderWeekTabs(all);
  flowData = curWeek === 'all' ? all : buildFlow(lastCsv, last, team, model, curWeek);
  $('flow-steps').innerHTML = PHASES.map(([ph, steps]) => `<div class="phase"><small>${ph}</small><div class="chips">${steps.map(i => `<button data-s="${i}"><span>${i + 1}</span>${STEP_NAMES[i]}</button>`).join('')}</div></div>`).join('');
  flowView.load(flowData);
  goStep(0);
  renderLearnings($('learn-body'), { history, spend, model, last, team });
}

// Week tabs: each week is worked with its own quota, so each tab is a full run
// of the journey for the rows of that week.
function renderWeekTabs(all) {
  const el = $('weektabs');
  el.hidden = all.weeks.length < 2;
  el.innerHTML = all.weeks.map(w => { const l = all.weekLabel[w]; return `<button role="tab" data-week="${w}" aria-selected="${w === curWeek}"><b>${l.name}</b><small>${l.days}</small></button>`; }).join('');
  el.onclick = e => {
    const b = e.target.closest('[data-week]'); if (!b || b.dataset.week === curWeek) return;
    stopPlay(); curWeek = b.dataset.week;
    for (const x of el.querySelectorAll('[data-week]')) x.setAttribute('aria-selected', x.dataset.week === curWeek);
    const keep = flowView.step;
    flowData = buildFlow(lastCsv, last, flowTeam, model, curWeek);
    flowView.load(flowData); goStep(keep);
  };
}

function goStep(i) {
  if (!flowData) return;
  i = Math.max(0, Math.min(STEP_NAMES.length - 1, i));
  flowView.go(i);
  for (const b of $('flow-steps').querySelectorAll('button')) { b.setAttribute('aria-current', +b.dataset.s === i ? 'step' : 'false'); b.classList.toggle('done', +b.dataset.s < i); }
  const cur = $('flow-steps').querySelector(`[data-s="${i}"]`), bar = $('flow-steps');
  if (cur && bar.scrollWidth > bar.clientWidth) bar.scrollTo({ left: cur.offsetLeft - bar.clientWidth / 2 + cur.offsetWidth / 2, behavior: 'smooth' });
  const t = STEP_TEXT[i](flowData.stats), c = stageCounts(flowData)[i];
  $('flow-phase').textContent = `Step ${i + 1} of ${STEP_NAMES.length} · ${PHASES.find(p => p[1].includes(i))[0]}`;
  $('flow-title').textContent = t.title;
  $('flow-lead').textContent = t.what;
  $('flow-stats').innerHTML = (t.stats ? t.stats(c) : [[c.in, t.inLabel || 'In'], [c.out, t.outLabel || 'Out', 'out'], [c.next, t.nextLabel || 'Move on', 'next']])
    .map(([v, label, cls]) => `<div class="stat ${cls || ''}"><b>${typeof v === 'number' ? n(v) : v}</b><small>${label}</small></div>`).join('');
  $('flow-result').innerHTML = t.result || '';
  $('flow-nextline').innerHTML = t.next ? `<b>Next</b> ${t.next}` : '';
  $('flow-why').innerHTML = [['Why', t.why], ['Uses', t.uses], ['Learn', t.learn], ['Out', c.parts.length ? c.parts.map(([l, v]) => `${l} ${n(v)}`).join(' · ') : '']]
    .filter(([, v]) => v).map(([k, v]) => `<div class="fact"><dt>${k}</dt><dd>${v}</dd></div>`).join('');
  // Flags for this week, at the steps where the week is planned.
  const flags = (last?.summary?.flags || []).filter(f => !flowData.week || f.week === flowData.week);
  const flagBox = (i === 5 || i === STEP_NAMES.length - 1) && flags.length
    ? `<div class="flags"><b>⚑ Flags this week</b><ul>${flags.map(f => `<li class="${f.kind}">${esc(f.text)}</li>`).join('')}</ul></div>` : '';
  $('flow-extra').innerHTML = flagBox + (t.extra || '');
  $('flow-back').disabled = i === 0;
  $('flow-next').disabled = i === STEP_NAMES.length - 1;
}

function play() {
  $('flow-play').textContent = 'Pause';
  if (flowView.step === STEP_NAMES.length - 1) goStep(0);
  playing = setInterval(() => {
    if (flowView.step >= STEP_NAMES.length - 1) return stopPlay();
    goStep(flowView.step + 1);
  }, 4200);
}
function stopPlay() { clearInterval(playing); playing = 0; $('flow-play').textContent = 'Play all'; }

// Stage card: a short title, one sentence, the numbers (in, out, move on),
// the result and what comes next. Why and what it uses sit behind a toggle.
const kEur = v => '€' + n(Math.round(v / 1000)) + 'k';
const STEP_TEXT = [
  s => ({
    title: 'Rows arrive',
    what: 'Every row of the file becomes a little person. Nothing is decided yet.',
    stats: c => [[c.in, 'Rows in the file'], [s.leads, 'Will reach a house', 'next']],
    result: `Only ${pct(s.leads / s.events)} of these rows end up with a rep. The next steps show why.`,
    next: 'Drop what the source sent twice.',
    why: 'We see the whole pool before anything is decided.',
    uses: 'The raw CSV: new leads, updates and deletion requests, in delivery order.',
  }),
  s => ({
    title: 'Repeats drop out',
    what: 'The same event sent twice is processed once.',
    outLabel: 'Repeated',
    result: 'Without this, a person would be imported twice.',
    next: 'Check that each row is a real, reachable person.',
    why: 'The source sometimes sends the same event again.',
    uses: 'event_id, in this file and in earlier runs.',
    learn: `${pct(s.bins.repeat / s.events)} of rows were repeats: worth raising with the form provider.`,
  }),
  () => ({
    title: 'Unusable rows drop out',
    what: 'No name, no way to reach them, or a test lead.',
    outLabel: 'Invalid',
    result: 'A rep can only work a lead they can call or email.',
    next: 'Join rows that belong to the same lead.',
    why: 'Test leads and unreachable leads waste a rep’s time.',
    uses: 'Name, email, phone, test patterns ("Test Test", test@…). A bad email is fine if the phone works.',
  }),
  s => ({
    title: 'One person, one lead',
    what: 'Updates and duplicates join their lead; deletion requests remove it.',
    outLabel: 'Joined or deleted', nextLabel: 'Real leads',
    result: 'What is left is the pool we score.',
    next: 'Score every real lead.',
    why: 'Updates often add a phone number, which raises the score next.',
    uses: 'external_id for updates; the same email or phone for duplicates.',
  }),
  s => ({
    title: 'Every lead gets a predicted win chance',
    what: 'The score comes from what 3,200 past leads taught us.',
    stats: () => [[s.tiers.hot, 'Hot', 'hot'], [s.tiers.standard, 'Medium', 'standard'], [s.tiers.low, 'Low', 'low']],
    result: `In the history, hot leads actually won ${pct(model.tiers[0].win_rate)}, low ones ${pct(model.tiers[2].win_rate)}.`,
    next: 'Keep the leads worth a rep’s week.',
    why: `The team can work about ${s.weeklyQuota} leads a week, and more arrive.`,
    uses: `Project stage, channel, phone given, service, language (<a href="#learnings" data-go-tab="learn">see Learnings</a>).`,
  }),
  s => ({
    title: 'Keep the best, within quota',
    what: 'Every hot lead stays; medium leads stay while a fitting rep has room this week.',
    outLabel: s.bins.carry ? 'Not pursued or next week' : 'Not pursued', nextLabel: 'Selected',
    result: 'Not pursued leads go to rejected.csv, so marketing can nurture them.' + (s.bins.carry ? ` ${s.bins.carry} partner lead${s.bins.carry === 1 ? '' : 's'} did not fit Caro’s quota this week: carried over to next week (in rejected.csv for now; the next file puts them back in Caro’s pool, ranked by score).` : ''),
    next: 'Sort by language.',
    why: 'A rep’s week is the scarce resource. Filling it with the highest chances first wins the most contracts.',
    uses: 'Weekly quota per rep, worked week by week, best score first. Partner leads always stay, up to Caro’s quota; the rest carry over to next week by score.',
    learn: `${pct(s.leads / s.scored)} of real leads are worth pursuing with this team.`,
  }),
  s => ({
    title: 'Match by language',
    what: 'Leads gather above the houses of the reps who speak their language.',
    stats: () => [[s.lang.de, 'German'], [s.lang.en, 'English'], [s.lang.pt, 'Portuguese']].filter(([v]) => v),
    result: 'Language narrows who can take a lead before anything else.',
    next: 'Pick one rep per lead.',
    why: 'Only some reps speak English or Portuguese.',
    uses: 'The form’s language; if empty, the message text; else German. Nobody checks by hand.',
    learn: 'Portuguese leads have one possible rep (Carla), so her quota decides how many we can serve.',
  }),
  s => ({
    title: 'Every lead has a rep',
    what: 'Each selected lead moves into one house.',
    stats: () => [[s.leads, 'Assigned'], [s.partner, 'Partner leads'], [kEur(s.ev), 'Expected value', 'next']],
    result: 'Hot leads go to the most senior rep who can start first, the rest to whoever has the most room.' + (s.carried ? ` ${s.carried} partner lead${s.carried === 1 ? ' was' : 's were'} carried over from an earlier week because Caro’s quota was full.` : '') + (s.bins.carry ? ` ${s.bins.carry} more partner lead${s.bins.carry === 1 ? '' : 's'} did not fit this week and carr${s.bins.carry === 1 ? 'ies' : 'y'} over to next week.` : ''),
    why: 'Partner leads only ever go to Caro. She takes the highest scoring ones up to her weekly quota of 30; the rest carry over to next week and compete there by score. A hot lead nobody can take goes to her queue, so no hot lead is lost.',
    uses: 'Language, service, weekly quota, absences, Lisbon working hours, seniority.',
    learn: 'Each lead’s reason is in assignment_reason, so every choice can be checked.',
    extra: `<button class="btn" onclick="document.querySelector('[data-dl=crm]').click()">Download crm_import.csv</button>`,
  }),
];

// Downloads: the whole run, or one work week (same columns, rows of that week).
function dlScope() {
  if (dlWeek === 'all' || !last?.byWeek) return null;
  const i = last.byWeek.findIndex(w => w.week === dlWeek);
  return i < 0 ? null : { ...last.byWeek[i], n: last.byWeek[i].n ?? i + 1 };
}
function renderDownloads() {
  const weeks = last?.byWeek || [], el = $('dl-weeks');
  el.hidden = weeks.length < 2;
  el.innerHTML = `<span class="muted small">Download</span>` + [['all', 'All weeks', 'whole file'], ...weeks.map((w, i) => [w.week, weekNames[w.week]?.name || `Week ${i + 1}`, weekNames[w.week]?.days || w.week])]
    .map(([k, a, b]) => `<button role="tab" data-dlw="${k}" aria-selected="${k === dlWeek}"><b>${a}</b> <small>${b}</small></button>`).join('');
  const w = dlScope(), crm = w ? w.crm : last.crm.length, rej = w ? w.rejected : last.rejected.length;
  $('n-crm').textContent = `${n(crm)} selected leads${w ? ' this week' : ''}, CRM template`;
  $('n-rej').textContent = `${n(rej)} rows${w ? ' this week' : ''}, incl. not pursued`;
}

function openViewer(kind) {
  if (!last) return;
  const w = dlScope(), tag = w ? ` · ${weekNames[w.week]?.name || ''} ${weekNames[w.week]?.days || w.week}` : '';
  const title = { crm: 'crm_import.csv', rej: 'rejected.csv', rep: 'run_report.txt' }[kind] + (kind === 'rep' ? '' : tag);
  $('viewer-title').textContent = title;
  if (kind === 'rep') $('viewer-body').innerHTML = `<pre class="report">${esc(last.report)}</pre>`;
  else {
    const cols = kind === 'crm' ? CRM_COLUMNS : REJECTED_COLUMNS;
    const rows = w ? parseCsv(kind === 'crm' ? w.crmCsv : w.rejectedCsv).rows : kind === 'crm' ? last.crm : last.rejected;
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

init().catch(e => { $('err').textContent = 'Could not start: ' + e.message; $('err').hidden = false; });
