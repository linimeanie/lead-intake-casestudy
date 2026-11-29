// Step 1: Clean. Normalise fields, fold created/updated/deleted events per
// lead, validate, spot test/junk leads, and merge the same person.
import { parseUtc, isoUtc } from './time.js';

export const SERVICES = ['building_permit', 'change_of_use', 'structural', 'fire_safety'];
export const LANGUAGES = ['de', 'en', 'pt'];
export const STAGES = ['idea', 'planning', 'application_submitted', 'rejected_needs_fix'];
export const LEAD_FIELDS = ['first_name', 'last_name', 'email', 'phone', 'postcode', 'country', 'language',
  'service', 'project_stage', 'message', 'utm_source', 'utm_campaign', 'gclid', 'fbclid'];

const SERVICE_ALIASES = {
  building_permit: ['building permit', 'permit', 'baugenehmigung', 'bauantrag', 'genehmigung'],
  change_of_use: ['change of use', 'nutzungsänderung', 'nutzungsaenderung', 'umnutzung'],
  structural: ['structural engineering', 'statik', 'tragwerksplanung', 'structure'],
  fire_safety: ['fire safety', 'brandschutz', 'fire protection'],
};
const LANGUAGE_ALIASES = {
  de: ['german', 'deutsch', 'ger', 'deu'],
  en: ['english', 'englisch', 'eng'],
  pt: ['portuguese', 'portugiesisch', 'português', 'portugues', 'por'],
};
const STAGE_ALIASES = {
  idea: ['idee'], planning: ['planung', 'plan'],
  application_submitted: ['submitted', 'application submitted', 'eingereicht', 'antrag eingereicht'],
  rejected_needs_fix: ['rejected', 'abgelehnt', 'needs fix'],
};

const key = s => String(s ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
function lookup(value, codes, aliases) {
  const k = key(value);
  if (!k) return '';
  if (codes.includes(k)) return k;
  for (const [code, list] of Object.entries(aliases)) if (list.some(a => key(a) === k)) return code;
  return null; // given but not recognised
}
export const normService = v => lookup(v, SERVICES, SERVICE_ALIASES);
export const normLanguage = v => lookup(v, LANGUAGES, LANGUAGE_ALIASES);
export const normStage = v => lookup(v, STAGES, STAGE_ALIASES);

// Fallback when the form has no usable language: read it from the message.
// Simple word lists are enough here and never block a lead; with no clue at
// all we assume German for German leads (every rep speaks it).
const LANG_HINTS = {
  pt: /\b(preciso|para|obra|licença|licenca|olá|ola|não|nao|obrigad[oa]|casa|projeto)\b|[çãõ]/i,
  de: /\b(und|bitte|wir|für|fuer|brauche|nötig|noetig|ist|was|kostet|das|der|die|haus|umbau)\b|[äöüß]/i,
  en: /\b(need|the|please|we|my|for|and|house|help|renovation|permit)\b/i,
};
export function detectLanguage(message, country) {
  const m = String(message || '');
  const hits = Object.entries(LANG_HINTS).filter(([, re]) => re.test(m)).map(([k]) => k);
  if (hits.length === 1) return { language: hits[0], source: 'message' };
  if (String(country || '').toUpperCase() === 'DE' || !country) return { language: 'de', source: 'assumed' };
  return { language: '', source: 'unknown' };
}

export function normEmail(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return '';
  return /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(s) ? s : null;
}

// German numbers: "0151 2345678", "+49 151 ...", "0049 151 ..." -> +491512345678
export function normPhone(v, country = 'DE') {
  let s = String(v ?? '').trim();
  if (!s) return '';
  s = s.replace(/[\s()./-]/g, '');
  if (s.startsWith('00')) s = '+' + s.slice(2);
  if (/^0\d/.test(s)) s = (country === 'PT' ? '+351' : '+49') + s.slice(1);
  if (/^\d{9,}$/.test(s) && country === 'PT') s = '+351' + s;
  return /^\+\d{8,15}$/.test(s) ? s : null;
}

export function normName(v) {
  const s = String(v ?? '').trim().replace(/\s+/g, ' ');
  if (s && (s === s.toUpperCase() || s === s.toLowerCase())) {
    return s.toLowerCase().replace(/(^|[\s-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
  }
  return s;
}

export function normPostcode(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  return /^\d{4,5}$/.test(s) || /^\d{4}-\d{3}$/.test(s) ? s : null;
}

const TEST_NAMES = new Set(['test', 'testing', 'tester', 'asdf', 'qwert', 'qwertz', 'xxx', 'dummy', 'sample', 'foo', 'bar']);
export function testReason(lead) {
  const names = [lead.first_name, lead.last_name].map(n => String(n || '').trim().toLowerCase());
  if (names.some(n => TEST_NAMES.has(n))) return 'test lead (name)';
  if (/(^|[.@_+-])test([.@_+-]|$)/i.test(lead.email || '') || /@(example\.(com|org|net)|mailinator\.com)$/i.test(lead.email || ''))
    return 'test lead (email)';
  if (/^\s*test\b|\btest\b.*\b(ignore|ignorieren|bitte nicht)/i.test(lead.message || '')) return 'test lead (message)';
  return null;
}

// Turn raw rows into one record per lead (external_id), applying updates and
// deletions in delivery order. Repeated events (same event_id, in this file or an
// earlier run) are skipped.
export function foldEvents(rows, seenEvents = new Set()) {
  const leads = new Map();
  const skipped = []; // {event_id, external_id, reason}
  const orphanUpdates = [], deletions = [];
  const seenNow = new Set();
  rows.forEach((r, i) => {
    const eventId = String(r.event_id ?? '').trim();
    const extId = String(r.external_id ?? '').trim();
    const type = String(r.event_type ?? '').trim().toLowerCase();
    const contentKey = eventId || 'row:' + JSON.stringify(r);
    if (seenNow.has(contentKey)) { skipped.push({ event_id: eventId, external_id: extId, reason: 'repeated event (same event_id earlier in this file)', type }); return; }
    seenNow.add(contentKey);
    if (eventId && seenEvents.has(eventId)) { skipped.push({ event_id: eventId, external_id: extId, reason: 'repeated event (already processed in an earlier run)', type }); return; }
    if (!extId) { skipped.push({ event_id: eventId, external_id: '', reason: 'missing external_id', type }); return; }
    const at = parseUtc(r.occurred_at_utc);
    if (type === 'lead.created') {
      if (!at) { skipped.push({ event_id: eventId, external_id: extId, reason: 'invalid occurred_at_utc', type }); return; }
      const prev = leads.get(extId);
      if (prev && prev.created) { skipped.push({ event_id: eventId, external_id: extId, reason: 'repeated lead.created for the same external_id', type }); return; }
      const lead = prev || { external_id: extId, updates: 0 };
      Object.assign(lead, { created: true, event_id: eventId, created_at: at, source: String(r.source ?? '').trim().toLowerCase(), order: i });
      for (const f of LEAD_FIELDS) lead[f] = lead[f] || String(r[f] ?? '');
      leads.set(extId, lead);
    } else if (type === 'lead.updated') {
      const lead = leads.get(extId);
      if (!lead) { orphanUpdates.push({ event_id: eventId, external_id: extId, fields: changed(r) }); return; }
      for (const f of LEAD_FIELDS) if (String(r[f] ?? '').trim() !== '') lead[f] = String(r[f]);
      lead.updates++;
    } else if (type === 'lead.deletion_requested') {
      deletions.push({ event_id: eventId, external_id: extId, reason: String(r.deletion_reason ?? '').trim() || 'deletion requested' });
      const lead = leads.get(extId);
      if (lead) lead.deleted = deletions.at(-1).reason;
      else leads.set(extId, { external_id: extId, updates: 0, deleted: deletions.at(-1).reason, created: false });
    } else {
      skipped.push({ event_id: eventId, external_id: extId, reason: `unknown event_type "${type}"`, type });
    }
  });
  // Updates that arrived before their create in the same file are applied too.
  for (const u of orphanUpdates.splice(0)) {
    const lead = leads.get(u.external_id);
    if (lead && lead.created) { Object.assign(lead, u.fields); lead.updates++; } else orphanUpdates.push(u);
  }
  return { leads: [...leads.values()], skipped, orphanUpdates, deletions, seenNow };
}

function changed(r) {
  const o = {};
  for (const f of LEAD_FIELDS) if (String(r[f] ?? '').trim() !== '') o[f] = String(r[f]);
  return o;
}

// Normalise and validate one folded lead. Returns {lead, problems[]}.
export function validate(raw) {
  const problems = [];
  const country = String(raw.country || '').trim().toUpperCase() || 'DE';
  const lead = { ...raw, country };
  lead.first_name = normName(raw.first_name);
  lead.last_name = normName(raw.last_name);
  if (!lead.first_name) problems.push('missing first_name');
  if (!lead.last_name) problems.push('missing last_name');

  const email = normEmail(raw.email), phone = normPhone(raw.phone, country);
  lead.email = email || '';
  lead.phone = phone || '';
  if (!email && !phone) {
    // No way to reach the person: say exactly why.
    if (email === null) problems.push('invalid email');
    if (phone === null) problems.push('invalid phone');
    if (email === '' && phone === '') problems.push('no email or phone');
  } else {
    if (email === null) lead.notes = [...(lead.notes || []), 'invalid email dropped'];
    if (phone === null) lead.notes = [...(lead.notes || []), 'invalid phone dropped'];
  }

  const pc = normPostcode(raw.postcode);
  lead.postcode = pc || '';
  if (pc === null) lead.notes = [...(lead.notes || []), `postcode "${raw.postcode}" dropped`];

  const lang = normLanguage(raw.language), svc = normService(raw.service), stage = normStage(raw.project_stage);
  lead.language = lang || '';
  lead.language_source = lang ? 'form' : '';
  lead.service = svc || '';
  lead.project_stage = stage || '';
  if (svc === null && String(raw.service).trim().toLowerCase() !== 'unknown') lead.notes = [...(lead.notes || []), `service "${raw.service}" not recognised`];
  if (lang === null) lead.notes = [...(lead.notes || []), `language "${raw.language}" not recognised`];

  for (const f of ['message', 'utm_source', 'utm_campaign', 'gclid', 'fbclid']) lead[f] = String(raw[f] ?? '').trim();
  if (!lead.language) {
    const d = detectLanguage(lead.message, lead.country);
    lead.language = d.language; lead.language_source = d.source;
    if (d.language) lead.notes = [...(lead.notes || []), `language ${d.language} (${d.source})`];
  }
  lead.utm_source = lead.utm_source.toLowerCase();
  lead.utm_campaign = lead.utm_campaign.toLowerCase();

  const t = testReason({ ...lead, email: String(raw.email || '').trim().toLowerCase() });
  if (t) problems.unshift(t);
  return { lead, problems };
}

// Group leads that are the same person (same email or same phone).
// The earliest lead stays; later ones are merged into it.
export function mergeSamePerson(leads) {
  const parent = leads.map((_, i) => i);
  const find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const byKey = new Map();
  leads.forEach((l, i) => {
    for (const k of personKeys(l)) {
      if (byKey.has(k)) {
        const a = find(byKey.get(k)), b = find(i);
        if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
      } else byKey.set(k, i);
    }
  });
  const groups = new Map();
  leads.forEach((l, i) => {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(l);
  });
  return [...groups.values()].map(g => {
    g.sort((a, b) => a.created_at - b.created_at || a.order - b.order);
    const main = { ...g[0], merged: g.slice(1).map(x => x.external_id) };
    for (const other of g.slice(1)) for (const f of LEAD_FIELDS) if (!main[f] && other[f]) main[f] = other[f];
    return main;
  });
}

export function personKeys(l) {
  const keys = [];
  if (l.email) keys.push('e:' + l.email);
  if (l.phone) keys.push('p:' + l.phone);
  return keys;
}

export const fmtCreated = d => isoUtc(d);
