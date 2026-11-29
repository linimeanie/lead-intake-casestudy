// Web app: the same core as the CLI (src/), run in the browser.
import { run, emptyState, CRM_COLUMNS, REJECTED_COLUMNS } from '../src/pipeline.js';
import { parseCsv } from '../src/csv.js';
import { parseTeam } from '../src/route.js';
import { createFlow, buildFlow, STEP_NAMES } from './flow.js?v=8';
import { renderLearnings } from './learn.js?v=8';

const $ = id => document.getElementById(id);
const KEY = 'planeco-intake-v4';
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const known = st => Object.values(st.leads).filter(l => !l.merged_into).length;
const pct = v => Math.round(v * 100) + '%';
const n = v => Number(v).toLocaleString('en-US');

let model, teamCsv, defaultTeamCsv, history, spend, memory = load(), last = memory.last || null, lastCsv = memory.lastCsv || null;
let flowView, flowData, playing = 0;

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
  $('fileinfo').innerHTML = `<b>${esc(s.file)}</b><br>${n(s.events)} rows in, ${n(s.imported)} leads out · ${last.ms ?? '?'} ms`;
  $('n-crm').textContent = `${n(last.crm.length)} leads, CRM template`;
  $('n-rej').textContent = `${n(last.rejected.length)} rows with reason`;
  $('n-rep').textContent = 'per rep, actions for the CRM';
  const team = parseTeam(parseCsv(teamCsv).rows);
  flowData = buildFlow(lastCsv, last, team, model);
  $('flow-steps').innerHTML = STEP_NAMES.map((nm, i) => `<li><button data-s="${i}"><span>${i + 1}</span>${nm}</button></li>`).join('');
  flowView.load(flowData);
  goStep(0);
  renderLearnings($('learn-body'), { history, spend, model, last, team });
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
    what: 'Every row of the file becomes a grey dot. The houses on the right are the sales team.',
    why: 'We see the whole pool before anything is decided.',
    uses: 'The raw CSV: new leads, updates and deletion requests, in delivery order.',
    result: `All rows are still in play. ${pct((s.events - s.leads) / s.events)} of them will not become a lead of their own.`,
    next: 'Throw out what the source sent twice.',
  }),
  s => ({
    what: 'Repeated events drop out.',
    why: 'The source sometimes sends the same event again. Without this, a person would be imported twice.',
    uses: 'event_id, in this file and in earlier runs.',
    result: 'Each event counts once. Repeats go to the grey heap and to rejected.csv.',
    learn: `${pct(s.bins.repeat / s.events)} of rows were repeats: worth raising with the form provider.`,
    next: 'Check that each row is a real, reachable person.',
  }),
  () => ({
    what: 'Rows we cannot work with drop out.',
    why: 'A rep cannot call a lead with no name or no way to reach them, and test leads waste time.',
    uses: 'Name, email, phone and simple test patterns ("Test Test", test@…). A bad email is fine if the phone works.',
    result: 'Each dropped row is written to rejected.csv with every reason.',
    next: 'Join rows that belong to the same lead or person.',
  }),
  s => ({
    what: 'Updates and duplicates join their lead; deletion requests remove it. What is left are the real leads, now in colour.',
    why: 'One person should have one lead and one owner.',
    uses: 'external_id for updates; the same email or phone, even typed differently, for duplicates.',
    result: 'Fields are filled from the joined rows, and phones and emails are tidied.',
    learn: `${pct(s.leads / s.events)} of rows became a lead.`,
    next: 'Make sure we know the lead’s language, because it limits who can take it.',
  }),
  s => ({
    what: 'Each lead gets a language, without anyone checking by hand.',
    why: 'Language is the strictest routing rule: only some reps speak English or Portuguese.',
    uses: 'The form’s language field first. If it is empty, the message text. If that gives no clue, German, because every rep speaks it.',
    result: `${pct(s.langSource.form / s.leads)} from the form, ${pct(s.langSource.message / s.leads)} read from the message, ${pct(s.langSource.assumed / s.leads)} assumed. No lead waits for a check.`,
    learn: `Portuguese is the bottleneck: ${pct(s.lang.pt / s.leads)} of leads, and only one rep in the pool speaks it.`,
    next: 'Score each lead, so we know where senior time pays off.',
  }),
  s => ({
    what: 'Each lead gets a win chance and a priority.',
    why: 'Not every lead is worth the same. A senior rep’s hour should go where the chance is highest.',
    uses: `What we know at intake: project stage, channel, phone given, service, language. Weights learned from 3,200 past leads (<a href="#learnings" data-go-tab="learn">see Learnings</a>).`,
    result: `<b>Hot</b> (top 20% of past leads, won ${pct(model.tiers[0].win_rate)}) goes to a senior rep first. <b>Low</b> (bottom 30%, won ${pct(model.tiers[2].win_rate)}) stays away from seniors. ${pct(s.askPhone / s.leads)} have no phone: the rep asks for one first.`,
    learn: `Nobody is dropped for a low score: even low leads win ${pct(model.tiers[2].win_rate)}, worth about €${n(Math.round(model.tiers[2].win_rate * model.value_overall))} each.`,
    next: 'Find the reps who could take each lead.',
  }),
  s => ({
    what: 'Each lead moves towards the reps who could take it.',
    why: 'A rep must speak the language and cover the service. Partner leads always go to Caro, the partner manager.',
    uses: 'sales_team.csv: languages, services, seniority.',
    result: 'Leads that only one rep can take sit right in front of that house. The others sit between their options.',
    learn: `${pct(s.single / s.leads)} of leads have only one possible rep, so that rep’s capacity decides how fast they are served.`,
    next: 'Choose one rep per lead.',
  }),
  s => ({
    what: 'Every lead lands in exactly one house.',
    why: 'This answers the question: which rep gets which lead?',
    uses: `Capacity (${s.openDays === 'week' ? 'max_open_leads as a weekly quota, Lisbon weeks' : s.openDays == null ? 'every lead counts forever' : `a lead counts as open for ${s.openDays} days`}), absences, Lisbon working hours, and the priority from the score.`,
    result: 'Among the reps who can start first: hot to the most senior, low away from seniors, the rest to the lowest workload. When everyone who fits has used their week’s quota, the lead goes to Caro as "queue", so no lead is lost.',
    learn: 'Every lead’s reason is in assignment_reason, so each choice can be checked.',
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
