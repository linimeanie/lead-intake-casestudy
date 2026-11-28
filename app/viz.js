// Shared chart helpers: a hover tooltip, Wilson intervals, number formats.

export const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
export const pct = (v, d = 1) => (v * 100).toFixed(d) + '%';
export const eur = v => '€' + Math.round(v).toLocaleString('en-US');
export const nice = s => String(s).replace(/_/g, ' ');

// Service colours: fixed order, validated categorical palette (slots 1-4).
export const SERVICE_ORDER = ['building_permit', 'change_of_use', 'structural', 'fire_safety'];
export const serviceVar = s => `var(--svc-${SERVICE_ORDER.indexOf(s) + 1}, var(--muted))`;

// 95% Wilson score interval for a proportion.
export function wilson(wins, n, z = 1.96) {
  if (!n) return [0, 0];
  const p = wins / n, d = 1 + z * z / n;
  const c = (p + z * z / (2 * n)) / d, h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

// One tooltip for the whole page. Any element with data-tip shows it on hover/focus.
let tip;
export function initTooltip() {
  tip = document.createElement('div');
  tip.className = 'tip'; tip.hidden = true; tip.setAttribute('role', 'tooltip');
  document.body.appendChild(tip);
  const showFor = (el, x, y) => {
    tip.innerHTML = el.dataset.tip; tip.hidden = false;
    const r = tip.getBoundingClientRect();
    const left = Math.min(window.innerWidth - r.width - 8, Math.max(8, x + 14));
    const top = y + 16 + r.height > window.innerHeight ? y - r.height - 12 : y + 16;
    tip.style.left = left + 'px'; tip.style.top = top + 'px';
  };
  document.addEventListener('mousemove', e => {
    const el = e.target.closest?.('[data-tip]');
    if (el) showFor(el, e.clientX, e.clientY); else tip.hidden = true;
  });
  document.addEventListener('focusin', e => {
    const el = e.target.closest?.('[data-tip]');
    if (el) { const r = el.getBoundingClientRect(); showFor(el, r.left, r.bottom); }
  });
  document.addEventListener('focusout', () => { tip.hidden = true; });
}
