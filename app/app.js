// Web app: the same core as the CLI (src/), run in the browser.
import { run, emptyState, CRM_COLUMNS, REJECTED_COLUMNS } from '../src/pipeline.js';
import { parseCsv } from '../src/csv.js';
import { parseTeam } from '../src/route.js';
import { createFlow, buildFlow, STEP_NAMES } from './flow.js?v=11';
import { renderLearnings } from './learn.js?v=9';

const $ = id => document.getElementById(id);
const KEY = 'planeco-intake-v7';
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const known = st => Object.values(st.leads).filter(l => !l.merged_into).length;
const pct = v => Math.round(v * 100) + '%';
const n = v => Number(v).toLocaleString('en-US');

let model, teamCsv, defaultTeamCsv, history, spend, memory = load(), last = memory.last || null, lastCsv = memory.lastCsv || null;
let flowView, flowData, playing = 0, curWeek = null, flowTeam = null;

function load() { try { return JSON.parse(localStorage.getItem(KEY)) || { state: emptyState() }; } catch { return { state: emptyState() }; } }
function save() { try { localStorage.setItem(KEY, JSON.stringify({ state: memory.state, last, lastCsv })); } catch { /* storage full or blocked: keep in memory only */ } }

async function init() {
  [model, defaultTeamCsv, history, spend] = await Promise.all([
    fetch('model/model.json').then(r => r.json()),
    fetch('data/sales_team.csv').then(r => r.text()),
    fetch('data/historical_leads.csv').then(r => r.text()).then(t => parseCsv(t).rows),
    fetch('data/ad_spend.csv').then(r => r.text()).then(t => parseCsv(t).rows).catch(() => []),
  ]);
  teamCsv = defaultTeamCsv;
  flowView = createFlow({ canvas: $('flow'), tooltip: $('tip') });
  bindUi();
  // Memory saved by an older version of the app cannot be reused: start clean.
  if (last && !last.summary?.priority) { memory = { state: emptyState() }; last = null; lastCsv = null; save(); }
  if (!last || !lastCsv) await runSample(); else render();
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
    const k = b.dataset.dl;
    if (k === 'crm') download('crm_import.csv', last.crmCsv, 'text/csv');
    if (k === 'rej') download('rejected.csv', last.rejectedCsv, 'text/csv');
    if (k === 'rep') download('run_report.txt', last.report, 'text/plain');
  };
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
  process(text, 'lead_events.csv');
}
async function readFile(f) { process(await f.text(), f.name); }

function process(text, name) {
  $('err').hidden = true;
  const t0 = performance.now();
  try {
    const od = $('opendays').value;
    const remember = $('remember').checked;
    const result = run({ eventsCsv: text, teamCsv, model, state: remember ? memory.state : emptyState(), fileName: name, openDays: od === 'none' ? null : od === 'week' ? 'week' : Number(od) });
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
  const runs = memory.state.runs || [];
  $('memory').textContent = runs.length
    ? `${runs.length} earlier run${runs.length > 1 ? 's' : ''}: ${known(memory.state)} leads known, ${memory.state.seen_events.length} events seen. A new file is checked against these, so nobody is imported twice.`
    : 'Empty. The next file starts with an empty CRM.';
  $('downloads').hidden = !last;
  $('flow-panel').hidden = !last;
  if (!last) { $('fileinfo').textContent = ''; renderLearnings($('learn-body'), { history, spend, model, last: null, team: parseTeam(parseCsv(teamCsv).rows) }); return; }
  const s = last.summary;
  $('fileinfo').innerHTML = `<b>${esc(s.file)}</b><br>${n(s.events)} rows in, ${n(s.imported)} leads selected · ${last.ms ?? '?'} ms`;
  $('n-crm').textContent = `${n(last.crm.length)} selected leads, CRM template`;
  $('n-rej').textContent = `${n(last.rejected.length)} rows, incl. not pursued`;
  $('n-rep').textContent = 'per rep, actions for the CRM';
  const team = parseTeam(parseCsv(teamCsv).rows);
  flowTeam = team;
  const all = buildFlow(lastCsv, last, team, model);
  if (!all.weeks.includes(curWeek) && curWeek !== 'all') curWeek = all.weeks[0] || 'all';
  renderWeekTabs(all);
  flowData = curWeek === 'all' ? all : buildFlow(lastCsv, last, team, model, curWeek);
  $('flow-steps').innerHTML = STEP_NAMES.map((nm, i) => `<li><button data-s="${i}"><span>${i + 1}</span>${nm}</button></li>`).join('');
  flowView.load(flowData);
  goStep(0);
  renderLearnings($('learn-body'), { history, spend, model, last, team });
}

// Week tabs: each week is worked with its own quota, so each tab is a full run
// of the journey for the rows of that week.
function renderWeekTabs(all) {
  const el = $('weektabs');
  el.hidden = all.weeks.length < 2;
  el.innerHTML = [...all.weeks.map(w => { const l = all.weekLabel[w]; return `<button role="tab" data-week="${w}" aria-selected="${w === curWeek}"><b>${l.name}</b><small>${l.days}</small></button>`; }),
    `<button role="tab" data-week="all" aria-selected="${curWeek === 'all'}"><b>All weeks</b><small>whole file</small></button>`].join('');
  el.onclick = e => {
    const b = e.target.closest('[data-week]'); if (!b || b.dataset.week === curWeek) return;
    stopPlay(); curWeek = b.dataset.week;
    for (const x of el.querySelectorAll('[data-week]')) x.setAttribute('aria-selected', x.dataset.week === curWeek);
    const keep = flowView.step;
    flowData = buildFlow(lastCsv, last, flowTeam, model, curWeek === 'all' ? null : curWeek);
    flowView.load(flowData); goStep(keep);
  };
}

function goStep(i) {
  if (!flowData) return;
  i = Math.max(0, Math.min(STEP_NAMES.length - 1, i));
  flowView.go(i);
  for (const b of $('flow-steps').querySelectorAll('button')) { b.setAttribute('aria-current', +b.dataset.s === i ? 'step' : 'false'); b.classList.toggle('done', +b.dataset.s < i); }
  const t = STEP_TEXT[i](flowData.stats);
  $('flow-lead').textContent = t.what;
  $('flow-why').innerHTML = [['Why', t.why], ['Uses', t.uses], ['Result', t.result], ['We learn', t.learn], ['Next', t.next]]
    .filter(([, v]) => v).map(([k, v]) => `<div class="fact"><dt>${k}</dt><dd>${v}</dd></div>`).join('');
  $('flow-extra').innerHTML = t.extra || '';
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

// Left panel: one short answer per question, and how the step leads on.
// Counts live on the scheme; here only shares and rules.
const STEP_TEXT = [
  s => ({
    what: 'Every row of the file becomes a dot. The houses are the sales team.',
    why: 'We see the whole pool before anything is decided.',
    uses: 'The raw CSV: new leads, updates and deletion requests, in delivery order.',
    result: `Only ${pct(s.leads / s.events)} of these rows will end up in a house.`,
    next: 'Throw out what the source sent twice.',
  }),
  s => ({
    what: 'Repeated events drop out.',
    why: 'The source sometimes sends the same event again; without this a person is imported twice.',
    uses: 'event_id, in this file and in earlier runs.',
    learn: `${pct(s.bins.repeat / s.events)} of rows were repeats: worth raising with the form provider.`,
    next: 'Check that each row is a real, reachable person.',
  }),
  () => ({
    what: 'Rows we cannot work with drop out.',
    why: 'A rep cannot call a lead with no name or no way to reach them, and test leads waste time.',
    uses: 'Name, email, phone, test patterns ("Test Test", test@…). A bad email is fine if the phone works.',
    next: 'Join rows that belong to the same lead or person.',
  }),
  s => ({
    what: 'Updates and duplicates join their lead; deletion requests remove it. What is left are real leads.',
    why: 'One person, one lead. Updates often add the phone number, which raises the score next.',
    uses: 'external_id for updates; the same email or phone for duplicates.',
    learn: `${pct(s.scored / s.events)} of rows are real leads. That is the pool we score.`,
    next: 'Score every real lead with what past leads taught us.',
  }),
  s => ({
    what: 'Every lead gets a win chance from 3,200 past leads, and a priority: hot, medium or low.',
    why: 'The team can only work about ' + s.weeklyQuota + ' leads a week, but more arrive. The score tells us which ones are worth their time.',
    uses: `Project stage, channel, phone given, service, language (<a href="#learnings" data-go-tab="learn">see Learnings</a>).`,
    learn: `Hot leads won ${pct(model.tiers[0].win_rate)} in the past, medium ${pct(model.tiers[1].win_rate)}, low ${pct(model.tiers[2].win_rate)}.`,
    next: 'Keep only the leads worth a rep’s week.',
  }),
  s => ({
    what: 'We keep every hot lead and the best medium leads that still fit this week’s quotas. Low leads are not pursued.',
    why: 'A rep’s week is the scarce resource. Filling it with the highest chances first wins the most contracts.',
    uses: 'Weekly quota per rep (max_open_leads), worked week by week, best score first.',
    result: `Medium leads without a free rep that week, and low leads, go to "not pursued" in rejected.csv, so marketing can nurture them. Partner leads always stay (rule 1).`,
    learn: `${pct(s.leads / s.scored)} of real leads are worth pursuing with this team.`,
    next: 'Sort the kept leads by language, because language decides who can take them.',
  }),
  s => ({
    what: 'The selected leads gather by language above the houses of the reps who speak it.',
    why: 'Only some reps speak English or Portuguese, so language narrows the choice first.',
    uses: 'The form’s language; if empty, the message text; else German. Nobody checks by hand.',
    learn: `Portuguese leads have one possible rep (Carla), so her quota decides how many we can serve.`,
    next: 'Pick one rep per lead.',
  }),
  s => ({
    what: 'Every selected lead moves into one house.',
    why: 'This answers the question: which rep gets which lead?',
    uses: 'Language and service, weekly quota, absences, Lisbon working hours, seniority.',
    result: 'Hot leads go to the most senior rep who can start first; medium leads to the lowest workload. Partner leads go to Caro, and hot leads nobody can take go to her queue, so no hot lead is lost.',
    learn: 'Each lead’s reason is in assignment_reason, so every choice can be checked.',
    extra: `<button class="btn" onclick="document.querySelector('[data-dl=crm]').click()">Download crm_import.csv</button>`,
  }),
];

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

init().catch(e => { $('err').textContent = 'Could not start: ' + e.message; $('err').hidden = false; });
