// Web app: the same core as the CLI (src/), run in the browser.
import { run, emptyState, CRM_COLUMNS, REJECTED_COLUMNS, DEFAULT_OPEN_DAYS } from '../src/pipeline.js';
import { parseCsv } from '../src/csv.js';
import { parseTeam } from '../src/route.js';
import { createFlow, buildFlow, STEP_NAMES } from './flow.js?v=6';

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
  $('flow-steps').innerHTML = STEP_NAMES.map((nm, i) => `<li><button data-s="${i}"><span>${i + 1}</span>${nm}</button></li>`).join('');
  flowView.load(flowData);
  goStep(0);
}

function goStep(i) {
  if (!flowData) return;
  i = Math.max(0, Math.min(STEP_NAMES.length - 1, i));
  flowView.go(i);
  for (const b of $('flow-steps').querySelectorAll('button')) { b.setAttribute('aria-current', +b.dataset.s === i ? 'step' : 'false'); b.classList.toggle('done', +b.dataset.s < i); }
  const t = STEP_TEXT[i](flowData.stats, last.summary);
  $('flow-lead').innerHTML = t.lead;
  $('flow-extra').innerHTML = t.extra || '';
  $('flow-why').innerHTML = t.why.map(w => `<li>${w}</li>`).join('');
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

// Left panel: what happens in each step and why. Counts live on the scheme.
const STEP_TEXT = [
  () => ({
    lead: 'Every row of the uploaded file becomes one dot: new leads, updates and deletion requests, from web forms, chat and the partner API.',
    why: ['Rows come in delivery order and in any state: messy, repeated or fake.', 'Next, we clean them.'],
  }),
  () => ({
    lead: 'Rows that are not real, new leads drop out to the sides. Duplicates and updates join the lead they belong to.',
    why: ['<b>Repeated event:</b> the same event_id again is processed once.', '<b>Same person:</b> same email or phone, even typed differently, is merged into the first lead.',
      '<b>Update:</b> fills in only the fields it carries, often a phone number added later.', '<b>Deletion request:</b> the lead is removed (GDPR); only its id is kept.',
      '<b>Rejected:</b> no name, no way to contact them, or a test lead such as "Test Test" or test@….', '<b>Tidied:</b> emails lower-cased, phones to +49…, languages and services to codes.'],
  }),
  () => ({
    lead: 'Each lead gets a win chance, learned from 3,200 past leads. The floors rise with the chance; the top floor goes to senior reps first.',
    why: [`<b>Project stage</b> matters most: rejected application ${pct(model.win_rates.project_stage.rejected_needs_fix.rate)} won vs just an idea ${pct(model.win_rates.project_stage.idea.rate)}.`,
      `<b>Channel:</b> partner ${pct(model.win_rates.channel.partner.rate)} vs Meta ${pct(model.win_rates.channel.meta.rate)}.`,
      `<b>Phone given:</b> ${pct(model.win_rates.phone_given.yes.rate)} vs ${pct(model.win_rates.phone_given.no.rate)}.`,
      `<b>No effect:</b> weekend (${pct(model.win_rates.weekend.yes.rate)} vs ${pct(model.win_rates.weekend.no.rate)}).`,
      'Expected value = win chance × average won contract for the service.', `Tested on the newest 30% of past leads: AUC ${model.check.test_auc}.`],
  }),
  () => ({
    lead: 'Rule 1: the rep must speak the lead\'s language and cover the service.',
    why: [['de', 'German'], ['en', 'English'], ['pt', 'Portuguese']].map(([k, nm]) => { const who = flowData.team.filter(t => t.languages.includes(k)).map(t => t.name); return `<b>${nm}:</b> ${who.length === flowData.team.length ? 'every rep' : who.length === 1 ? 'only ' + who[0] : who.join(', ')}.`; }),
  }),
  () => ({
    lead: 'Rules 2 to 5 decide who can take the lead, and when.',
    why: ['<b>Partner</b> leads always go to the partner manager, Caro.', '<b>Working hours</b> are in Lisbon. After hours or at the weekend, the lead goes to the eligible rep who starts first.',
      '<b>Absent</b> reps and reps at capacity are skipped.', '<b>Nobody eligible:</b> the sales lead (rep_06) gets it as "queue", so no lead is lost.'],
  }),
  (s, sum) => ({
    lead: 'Every lead lands with one rep. Best leads go to the most senior rep available; the rest to whoever has the lowest workload.',
    why: [`<b>Capacity:</b> a lead counts as open for ${sum.open_days == null ? 'ever' : sum.open_days + ' days'}; when a rep is full, the next one gets it.`,
      '<b>Caro</b> is kept for partner leads and the queue.', 'The reason for each lead is written into assignment_reason.'],
  }),
  () => ({
    lead: 'The same crowd, now one file in the exact CRM template format.',
    why: ['<b>rejected.csv:</b> every row that dropped out, with the reason.', '<b>run_report.txt:</b> leads per rep and actions for the CRM.', 'The next file is checked against this run, so nobody is imported twice.'],
    extra: `<button class="btn" onclick="document.getElementById('dl-crm').click()">Download crm_import.csv</button>`,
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
