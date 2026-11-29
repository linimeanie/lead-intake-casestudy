// Time helpers. Reps work in Lisbon time; we convert with the built-in
// Intl time zone data, so summer/winter time is handled.

export const TZ = 'Europe/Lisbon';

const fmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, weekday: 'short',
});

// Parse a timestamp. Accepts ISO with or without milliseconds/Z, or
// "YYYY-MM-DD HH:MM[:SS]" (treated as UTC). Returns a Date or null.
export function parseUtc(s) {
  s = String(s ?? '').trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i);
  if (!m) return null;
  let iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] ?? '00'}`;
  let tz = m[7] ? m[7].toUpperCase() : 'Z';
  if (tz !== 'Z' && !tz.includes(':')) tz = tz.slice(0, 3) + ':' + tz.slice(3);
  const d = new Date(iso + tz);
  return isNaN(d) ? null : d;
}

export function isoUtc(d) { return d.toISOString().replace(/\.\d{3}Z$/, 'Z'); }

// Wall-clock parts of an instant in Lisbon.
export function lisbonParts(d) {
  const p = {};
  for (const { type, value } of fmt.formatToParts(d)) p[type] = value;
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    minutes: (+p.hour % 24) * 60 + +p.minute,
    weekday: p.weekday, // Mon..Sun
    text: `${p.year}-${p.month}-${p.day} ${p.hour === '24' ? '00' : p.hour}:${p.minute}`,
  };
}

// The instant at which Lisbon wall-clock shows `date` (YYYY-MM-DD) at `minutes`.
export function lisbonToUtc(date, minutes) {
  const [y, mo, da] = date.split('-').map(Number);
  const guess = Date.UTC(y, mo - 1, da, Math.floor(minutes / 60), minutes % 60);
  let d = new Date(guess);
  // Correct by the offset Lisbon had at that moment (0 or +60 min).
  for (let i = 0; i < 2; i++) {
    const p = lisbonParts(d);
    const shown = Date.UTC(...p.date.split('-').map((v, k) => k === 1 ? v - 1 : +v), 0, p.minutes);
    d = new Date(d.getTime() - (shown - guess));
  }
  return d;
}

export function addDays(date, n) {
  const d = new Date(date + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Monday (Lisbon date) of the week that contains d.
const WD = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
export function weekOf(d) { const p = lisbonParts(d); return addDays(p.date, -WD[p.weekday]); }

// The working week a lead belongs to (its Monday): the week it arrives in, or
// the next one if it arrives on Saturday or Sunday. So a week bucket runs
// Saturday to Friday. A Friday-evening lead stays in its week: it is routed
// at once and the rep picks it up first thing Monday.
export function workWeekOf(d) {
  const p = lisbonParts(d), wk = weekOf(d);
  const late = p.weekday === 'Sat' || p.weekday === 'Sun';
  return late ? addDays(wk, 7) : wk;
}

export const hhmm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
