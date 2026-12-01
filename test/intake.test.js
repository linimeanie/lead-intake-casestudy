import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCsv, toCsv } from '../src/csv.js';
import { normPhone, normEmail, normService, normLanguage, validate, testReason, mergeSamePerson, foldEvents, detectLanguage } from '../src/clean.js';
import { parseTeam, nextSlot, route, weekCap } from '../src/route.js';
import { fit, predict, auc } from '../src/score.js';
import { run, CRM_COLUMNS, REJECTED_COLUMNS } from '../src/pipeline.js';
import { lisbonParts, parseUtc } from '../src/time.js';

const read = p => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const model = JSON.parse(read('model/model.json'));
const teamCsv = read('data/sales_team.csv');
const team = parseTeam(parseCsv(teamCsv).rows);
const HEADER = 'event_id,event_type,occurred_at_utc,source,external_id,first_name,last_name,email,phone,postcode,country,language,service,project_stage,message,utm_source,utm_campaign,gclid,fbclid,deletion_reason';
const ev = (o) => ({ event_id: 'e' + Math.random().toString(36).slice(2), event_type: 'lead.created', occurred_at_utc: '2026-11-17T10:00:00Z',
  source: 'web_form', external_id: 'x1', first_name: 'Anna', last_name: 'Koch', email: 'anna@mail.example', phone: '', postcode: '20095',
  country: 'DE', language: 'de', service: 'structural', project_stage: 'planning', message: '', utm_source: 'google', utm_campaign: 'search_statik',
  gclid: '', fbclid: '', deletion_reason: '', ...o });
const csvOf = rows => toCsv(HEADER.split(','), rows);
const go = (rows, state) => run({ eventsCsv: csvOf(rows), teamCsv, model, state, now: new Date('2026-11-28T12:00:00Z') });

test('csv: quotes, commas, semicolon files and BOM', () => {
  const a = parseCsv('﻿a,b\n"x, y","he said ""hi"""\n');
  assert.deepEqual(a.rows[0], { a: 'x, y', b: 'he said "hi"' });
  const b = parseCsv('A;B\r\n1;2\r\n');
  assert.deepEqual(b.rows[0], { a: '1', b: '2' });
});

test('clean: phone, email, service and language normalisation', () => {
  assert.equal(normPhone('+49 151 3664625'), '+491513664625');
  assert.equal(normPhone('0151 3664625'), '+491513664625');
  assert.equal(normPhone('0049 (151) 366-4625'), '+491513664625');
  assert.equal(normPhone('123'), null);
  assert.equal(normEmail('  MAX.WEBER@MAIL.EXAMPLE '), 'max.weber@mail.example');
  assert.equal(normEmail('x@'), null);
  assert.equal(normService('Statik'), 'structural');
  assert.equal(normService('Brandschutz'), 'fire_safety');
  assert.equal(normLanguage('Deutsch'), 'de');
  assert.equal(normLanguage('klingon'), null);
});

test('clean: rejects junk with every reason, like the template', () => {
  const { problems } = validate({ first_name: 'Felix', last_name: '', email: 'x@', phone: '', postcode: '123', language: 'de', service: 'unknown', project_stage: 'planning' });
  assert.deepEqual(problems, ['missing last_name', 'invalid email']);
  assert.equal(testReason({ first_name: 'Test', last_name: 'Test', email: 'test@test.de' }), 'test lead (name)');
  assert.equal(testReason({ first_name: 'Anna', last_name: 'Koch', email: 'anna@test.de' }), 'test lead (email)');
  assert.equal(testReason({ first_name: 'Anna', last_name: 'Koch', email: 'anna@mail.example', message: 'Brauche Statik' }), null);
});

test('clean: an invalid email is dropped, not fatal, when the phone works', () => {
  const { lead, problems } = validate({ first_name: 'Anna', last_name: 'Koch', email: 'kein-email', phone: '01511234567', language: 'de', service: 'structural' });
  assert.deepEqual(problems, []);
  assert.equal(lead.email, '');
  assert.equal(lead.phone, '+491511234567');
});

test('clean: updates fill in fields, repeated events are skipped', () => {
  const c = ev({ event_id: 'a', external_id: 'x1' });
  const u = { event_id: 'b', event_type: 'lead.updated', external_id: 'x1', occurred_at_utc: '2026-11-17T11:00:00Z', phone: '0151 1112223' };
  const f = foldEvents([c, c, u]);
  assert.equal(f.leads.length, 1);
  assert.equal(f.leads[0].phone, '0151 1112223');
  assert.equal(f.skipped.length, 1);
  assert.match(f.skipped[0].reason, /repeated event/);
});

test('clean: same person by email or phone is merged into the earliest lead', () => {
  const t = d => new Date(d);
  const out = mergeSamePerson([
    { external_id: 'b', email: 'a@x.de', phone: '', created_at: t('2026-11-18'), order: 1 },
    { external_id: 'a', email: 'a@x.de', phone: '+491', created_at: t('2026-11-17'), order: 0 },
    { external_id: 'c', email: '', phone: '+491', created_at: t('2026-11-19'), order: 2 },
    { external_id: 'd', email: 'd@x.de', phone: '', created_at: t('2026-11-19'), order: 3 },
  ]);
  assert.equal(out.length, 2);
  assert.deepEqual(out.find(l => l.external_id === 'a').merged.sort(), ['b', 'c']);
});

test('route: partner leads always go to the partner manager', () => {
  const r = route({ source: 'partner_api', language: 'pt', service: 'structural', created_at: parseUtc('2026-11-17T10:00:00Z'), score: 0.1 }, team, () => 0, model);
  assert.equal(r.owner, 'rep_06');
  assert.match(r.reason, /partner manager/);
});

test('route: language + service must match; nobody fits -> rep_06 queue', () => {
  const r = route({ source: 'web_form', language: 'pt', service: 'fire_safety', created_at: parseUtc('2026-11-17T10:00:00Z'), score: 0.1 }, team, () => 0, model);
  assert.equal(r.owner, 'rep_04'); // only Carla speaks pt
  const q = route({ source: 'web_form', language: 'en', service: 'fire_safety', created_at: parseUtc('2026-11-17T10:00:00Z'), score: 0.1 }, team, id => (id === 'rep_03' || id === 'rep_04' ? 99 : 0), model);
  assert.equal(q.owner, 'rep_06');
  assert.match(q.reason, /^queue/);
});

test('route: outside hours -> a rep who starts on the next working day', () => {
  // Saturday night: everyone starts on Monday. Carla starting at 08:00 instead
  // of 09:00 must not give her every weekend lead: the lowest workload wins.
  const busy = { rep_01: 5, rep_03: 5, rep_04: 5, rep_05: 0 };
  const r = route({ source: 'web_form', language: 'de', service: 'structural', created_at: parseUtc('2026-11-21T22:10:00Z'), score: 0.15 }, team, id => busy[id] ?? 0, model);
  assert.equal(r.owner, 'rep_05');
  assert.equal(r.assigned_at, '2026-11-23 09:00');
  assert.match(r.reason, /starts Mon 09:00/);
});

test('route: absences are respected', () => {
  const moritz = team.find(t => t.id === 'rep_02');
  const s = nextSlot(moritz, parseUtc('2026-11-23T10:00:00Z')); // absent 23..25
  assert.equal(lisbonParts(s.at).text, '2026-11-26 09:00');
});

test('route: high score goes to the senior rep', () => {
  const r = route({ source: 'web_form', language: 'de', service: 'building_permit', created_at: parseUtc('2026-11-17T10:00:00Z'), score: 0.9 }, team, () => 0, model);
  assert.ok(['rep_01', 'rep_02'].includes(r.owner));
  assert.match(r.reason, /high score/);
});

test('route: low score stays away from senior reps; priority travels in the reason', () => {
  const r = route({ source: 'web_form', language: 'de', service: 'building_permit', created_at: parseUtc('2026-11-17T10:00:00Z'), score: 0.03 }, team, () => 0, model);
  assert.ok(['rep_04', 'rep_05'].includes(r.owner));
  assert.match(r.reason, /low score -> not a senior rep; priority low \(ask for phone\)/);
});

test('clean: missing language is read from the message, else assumed German', () => {
  assert.deepEqual(detectLanguage('Preciso de licença para obra.', 'DE'), { language: 'pt', source: 'message' });
  assert.deepEqual(detectLanguage('', 'DE'), { language: 'de', source: 'assumed' });
  const out = go([ev({ language: '', message: 'Need a structural engineer for a renovation in Hamburg.' })]);
  assert.equal(out.crm[0].language, 'en');
});

test('capacity: max_open_leads is a weekly quota per Lisbon week', () => {
  // Sarah (junior, quota 15) is the only rep for these low leads once seniors are skipped; fill her week.
  const used = { rep_05: 15 };
  const r = route({ source: 'web_form', language: 'de', service: 'structural', phone: '+49151', created_at: parseUtc('2026-11-17T10:00:00Z'), score: 0.03 },
    team.map(t => t.id === 'rep_04' ? { ...t, max: 0 } : t), id => used[id] || 0, model);
  assert.notEqual(r.owner, 'rep_05');
  const out = go(Array.from({ length: 30 }, (_, i) => ev({ event_id: 'w' + i, external_id: 'w' + i, email: `p${i}@mail.example`, language: 'pt', service: 'fire_safety', source: 'web_form' })));
  const carla = out.crm.filter(r => r.owner_rep_id === 'rep_04').length;
  assert.equal(carla, 20); // Carla is the only Portuguese speaker
  // The other 10: hot ones queue with Caro, medium ones are not pursued.
  const others = out.crm.filter(r => r.owner_rep_id !== 'rep_04').length + out.rejected.filter(r => r.reason.startsWith('not pursued')).length;
  assert.equal(others, 10);
});

test('select: low leads are not pursued, best first within a week', () => {
  const out = go([
    ev({ event_id: 'l1', external_id: 'l1', email: 'l1@mail.example', project_stage: 'idea', utm_source: 'meta' }),
    ev({ event_id: 'h1', external_id: 'h1', email: 'h1@mail.example', project_stage: 'rejected_needs_fix', phone: '+491511234567' }),
  ]);
  assert.deepEqual(out.crm.map(r => r.external_id), ['h1']);
  assert.match(out.rejected.find(r => r.external_id === 'l1').reason, /not pursued: low score/);
});

test('score: model learns the obvious signal and ranks better than chance', () => {
  const rows = [];
  for (let i = 0; i < 400; i++) rows.push({ channel: 'a', project_stage: 'p', phone_given: i % 2 ? 'yes' : 'no', service: 's', language: 'de', won: i % 2 && i % 3 ? 1 : 0 });
  const m = fit(rows, { iters: 800 });
  assert.ok(predict(m, { ...rows[1] }) > predict(m, { ...rows[0] }));
  assert.ok(model.check.test_auc > 0.65);
  assert.equal(auc([0.1, 0.9], [0, 1]), 1);
});

test('output: exact template columns', () => {
  assert.deepEqual(CRM_COLUMNS, read('data/crm_import_TEMPLATE.csv').split(/\r?\n/)[0].split(','));
  assert.deepEqual(REJECTED_COLUMNS, read('data/rejected_TEMPLATE.csv').split(/\r?\n/)[0].split(','));
});

test('state: a rerun imports nothing twice, a later deletion removes the earlier lead', () => {
  const first = go([ev({ event_id: 'a1', external_id: 'x1' }), ev({ event_id: 'a2', external_id: 'x2', email: 'b@mail.example', first_name: 'Ben' })]);
  assert.equal(first.crm.length, 2);
  const again = go([ev({ event_id: 'a1', external_id: 'x1' })], first.state);
  assert.equal(again.crm.length, 0);
  const samePerson = go([ev({ event_id: 'a9', external_id: 'x9', email: ' ANNA@mail.example ' })], first.state);
  assert.equal(samePerson.crm.length, 0);
  assert.match(samePerson.rejected[0].reason, /already in CRM as x1/);
  const del = go([{ event_id: 'd1', event_type: 'lead.deletion_requested', external_id: 'x1', occurred_at_utc: '2026-11-20T10:00:00Z', deletion_reason: 'GDPR Art. 17 request' }], first.state);
  assert.deepEqual(del.summary.crm_deletions.map(d => d.external_id), ['x1']);
  assert.equal(del.state.leads.x1, undefined);
  assert.match(del.report, /ACTION: delete these leads/);
});

test('full case file: every created event is accounted for', () => {
  const r = run({ eventsCsv: read('data/lead_events.csv'), teamCsv, model, now: new Date('2026-11-28T12:00:00Z') });
  const created = parseCsv(read('data/lead_events.csv')).rows.filter(x => x.event_type === 'lead.created').length;
  assert.equal(r.crm.length + r.rejected.length + r.summary.merged, created);
  assert.ok(r.crm.every(c => c.owner_rep_id && c.assignment_reason));
  assert.ok(r.crm.filter(c => c.source === 'partner_api').every(c => c.owner_rep_id === 'rep_06'));
});

test('partner quota: the partner manager takes the best leads up to her quota, the rest carry over by score', () => {
  const smallTeam = teamCsv.replace(/(rep_06,Caro,[^,]*,[^,]*,)30,/, '$12,');
  const p = (id, o) => ev({ event_id: id, external_id: id, email: id + '@mail.example', first_name: 'P' + id, source: 'partner_api', utm_source: 'partner', ...o });
  const rows = [
    p('a', { project_stage: 'idea' }),                                              // lowest score
    p('b', { project_stage: 'rejected_needs_fix', phone: '+491511234561' }),        // high
    p('c', { project_stage: 'application_submitted', phone: '+491511234562' }),    // high
    p('d', { occurred_at_utc: '2026-11-24T10:00:00Z', project_stage: 'planning' }), // next week
  ];
  const r = run({ eventsCsv: csvOf(rows), teamCsv: smallTeam, model, now: new Date('2026-11-28T12:00:00Z') });
  const by = Object.fromEntries(r.crm.map(c => [c.external_id, c]));
  assert.equal(r.crm.length, 4);
  assert.ok(r.crm.every(c => c.owner_rep_id === 'rep_06'));
  // Week of 16 Nov: quota 2, the two best are taken, 'a' carries to the week of 23 Nov.
  assert.equal(by.b.work_week, '2026-11-16');
  assert.equal(by.c.work_week, '2026-11-16');
  assert.equal(by.a.work_week, '2026-11-23');
  assert.equal(by.a.assigned_at_lisbon, '2026-11-23 09:00');
  assert.match(by.a.assignment_reason, /carried over from the week of 16 Nov \(partner quota full\)/);
  // The score does not change with age: only intake facts go into it.
  assert.equal(+by.a.lead_score, +go([p('a', { project_stage: 'idea' })]).crm[0].lead_score);
  assert.equal(by.d.work_week, '2026-11-23');
  assert.equal(r.byWeek.map(w => w.crm).join(), '2,2');
});

test('partner quota: a lead past the last week of the data is held and assigned by the next run', () => {
  const smallTeam = teamCsv.replace(/(rep_06,Caro,[^,]*,[^,]*,)30,/, '$11,');
  const p = (id, o) => ev({ event_id: id, external_id: id, email: id + '@mail.example', first_name: 'P' + id, source: 'partner_api', utm_source: 'partner', ...o });
  const first = run({ eventsCsv: csvOf([p('a', { project_stage: 'idea' }), p('b', { project_stage: 'rejected_needs_fix', phone: '+491511234561' })]), teamCsv: smallTeam, model, now: new Date('2026-11-28T12:00:00Z') });
  assert.deepEqual(first.crm.map(c => c.external_id), ['b']);
  assert.match(first.rejected.find(r => r.external_id === 'a').reason, /^carried over to next week: partner quota full/);
  assert.equal(first.byWeek.length, 1);
  assert.match(first.report, /1 partner lead did not fit/);
  const next = run({ eventsCsv: csvOf([p('c', { occurred_at_utc: '2026-11-24T10:00:00Z', project_stage: 'idea' })]), teamCsv: smallTeam, model, state: first.state, now: new Date('2026-11-28T12:00:00Z') });
  assert.equal(next.crm.find(c => c.external_id === 'a').assigned_at_lisbon, '2026-11-23 09:00');
  assert.match(next.rejected.find(r => r.external_id === 'c').reason, /carried over to next week/);
  // A later file goes on counting weeks from the first one in memory.
  assert.deepEqual(next.byWeek.map(w => w.n), [2]);
});

test('partner quota on the case file: never more than the quota in a week, nothing lost', () => {
  const r = run({ eventsCsv: read('data/lead_events.csv'), teamCsv, model, now: new Date('2026-11-28T12:00:00Z') });
  const pm = team.find(t => t.partner), perWeek = {};
  for (const c of r.crm.filter(c => c.owner_rep_id === pm.id)) perWeek[c.work_week] = (perWeek[c.work_week] || 0) + 1;
  assert.ok(Object.values(perWeek).every(n => n <= pm.max), JSON.stringify(perWeek));
  assert.equal(r.byWeek.length, 3);
  assert.equal(r.byWeek.reduce((a, w) => a + w.crm, 0), r.crm.length);
  assert.equal(r.byWeek.reduce((a, w) => a + w.rejected, 0), r.rejected.length);
});

test('absence: the weekly quota is max/5 per working day, hot leads still all get a rep', () => {
  const moritz = team.find(t => t.id === 'rep_02');
  assert.equal(weekCap(moritz, '2026-11-16'), 25);
  assert.equal(weekCap(moritz, '2026-11-23'), 10); // absent Mon-Wed
  const r = run({ eventsCsv: read('data/lead_events.csv'), teamCsv, model, now: new Date('2026-11-28T12:00:00Z') });
  assert.equal(r.crm.filter(c => c.owner_rep_id === 'rep_02' && c.work_week === '2026-11-23').length, 10);
  assert.equal(r.summary.priority.hot, 133);
});

test('flags: absence and partner overflow are flagged for the week', () => {
  const r = run({ eventsCsv: read('data/lead_events.csv'), teamCsv, model, now: new Date('2026-11-28T12:00:00Z') });
  const w2 = r.summary.flags.filter(f => f.week === '2026-11-23');
  assert.ok(w2.some(f => f.kind === 'capacity' && f.rep === 'rep_02' && /quota 10 instead of 25/.test(f.text)));
  assert.ok(w2.some(f => f.kind === 'partner' && /61 partner leads for 30 places/.test(f.text)));
  assert.match(r.report, /FLAGS/);
});

test('queue: a medium lead nobody can take (unknown service) goes to rep_06 as queue, not rejected', () => {
  const out = go([ev({ event_id: 'q1', external_id: 'q1', service: 'unknown', project_stage: 'planning', phone: '+491511234567' })]);
  const c = out.crm.find(r => r.external_id === 'q1');
  assert.ok(c, JSON.stringify(out.rejected));
  assert.equal(c.owner_rep_id, 'rep_06');
  assert.match(c.assignment_reason, /^queue: no rep for/);
});
