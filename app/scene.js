// Pixel-art tower scene for the "How it's built" tab.
// A crane swings each pipeline step in as a block; it drops, stacks and
// sparkles. Landed floors get an HTML button on top, so they are clickable
// and keyboard accessible.

const W = 128, H = 200;          // logical pixels; the canvas is scaled up crisply
const GROUND = H - 14;
const BLOCK_H = 24;
const ROPE_TOP = 0, ROPE_LEN = 34;

const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const dark = () => window.matchMedia('(prefers-color-scheme: dark)').matches;

export function createScene({ canvas, overlay, floors, onSelect, onLanded }) {
  const ctx = canvas.getContext('2d');
  canvas.width = W; canvas.height = H;
  let placed = [];               // {floor, x, y, w, squash}
  let hanging = null;            // the block on the hook
  let falling = null;            // {floor, x, y, vy, w}
  let particles = [];
  let clouds = [{ x: 10, y: 30, s: 1 }, { x: 80, y: 64, s: 0.8 }, { x: 40, y: 110, s: 1.2 }, { x: 100, y: 150, s: 0.7 }];
  let t = 0, selected = null, auto = false, autoTimer = 0, raf = 0, last = 0;
  const stars = Array.from({ length: 30 }, (_, i) => [(i * 37) % W, (i * 53) % (GROUND - 30)]);

  const next = () => floors[placed.length + (falling ? 1 : 0)] || null;
  const topY = () => (placed.length ? placed[placed.length - 1].y : GROUND);
  const hookPos = () => {
    const a = Math.sin(t * 1.9) * 0.55;
    return { x: W / 2 + Math.sin(a) * ROPE_LEN * 1.6, y: ROPE_TOP + Math.cos(a) * ROPE_LEN, a };
  };

  function reset({ autoBuild }) {
    placed = []; falling = null; particles = []; selected = null; auto = autoBuild; autoTimer = 0.2;
    hanging = floors[0];
    renderButtons();
    if (reduceMotion() && autoBuild) {
      // No animation: build the tower at once.
      floors.forEach(f => land(f, W / 2 - f.w / 2, false));
      hanging = null;
    }
  }

  function drop() {
    if (!hanging || falling) return false;
    const h = hookPos();
    falling = { floor: hanging, x: h.x - hanging.w / 2, y: h.y + 3, vy: 0 };
    hanging = null;
    return true;
  }

  function land(floor, x, fx = true) {
    const below = placed[placed.length - 1];
    const centre = below ? below.x + below.w / 2 : W / 2;
    // Keep the tower tidy: a block can land a little off-centre, never off the edge.
    const off = Math.max(-5, Math.min(5, x + floor.w / 2 - centre));
    const nx = Math.round(centre + off - floor.w / 2);
    const y = topY() - floor.h;
    placed.push({ floor, x: nx, y, w: floor.w, squash: fx ? 1 : 0 });
    if (fx) for (let i = 0; i < 18; i++) {
      const left = i % 2 === 0;
      particles.push({ x: left ? nx : nx + floor.w, y: y + floor.h - 2 - Math.random() * floor.h, vx: (left ? -1 : 1) * (0.4 + Math.random() * 1.2), vy: -Math.random() * 1.4, life: 1, star: i % 3 === 0 });
    }
    selected = floor.key;
    renderButtons();
    onLanded?.(floor.key, placed.length === floors.length);
  }

  function step(dt) {
    t += dt;
    for (const c of clouds) { c.x += dt * 3 * c.s; if (c.x > W + 20) c.x = -30; }
    if (falling) {
      falling.vy += 260 * dt; falling.y += falling.vy * dt;
      // Ease sideways toward where it will settle, so landing never jumps.
      const below = placed[placed.length - 1];
      const centre = below ? below.x + below.w / 2 : W / 2;
      const off = Math.max(-5, Math.min(5, falling.x + falling.floor.w / 2 - centre));
      falling.x += (centre + off - falling.floor.w / 2 - falling.x) * Math.min(1, dt * 10);
      const target = topY() - falling.floor.h;
      if (falling.y >= target) { const f = falling; falling = null; land(f.floor, f.x); hanging = next(); }
    }
    for (const p of placed) p.squash = Math.max(0, p.squash - dt * 4);
    particles = particles.filter(p => (p.life -= dt * 1.2) > 0);
    for (const p of particles) { p.x += p.vx; p.y += p.vy; p.vy += 0.05; }
    if (auto && hanging && !falling) {
      autoTimer -= dt;
      // Drop when the swing passes near the middle, so the auto tower stays straight.
      if (autoTimer <= 0 && Math.abs(Math.sin(t * 1.9)) < 0.45) { drop(); autoTimer = 0.35; }
    }
  }

  // ---------- drawing ----------
  function px(x, y, w, h, c) { ctx.fillStyle = c; ctx.fillRect(Math.round(x), Math.round(y), w, h); }

  function sky() {
    const night = dark();
    const bands = night ? ['#141a33', '#18203d', '#1d2747', '#222e52', '#28365c'] : ['#6fc3ef', '#80cbf1', '#91d3f3', '#a3dbf5', '#b6e3f7'];
    const bh = Math.ceil(GROUND / bands.length);
    bands.forEach((c, i) => px(0, i * bh, W, bh, c));
    if (night) for (const [x, y] of stars) px(x, y, 1, 1, (Math.floor(t * 2 + x) % 5) ? '#cfd8ff' : '#5b6aa0');
    else { px(W - 24, 14, 10, 10, '#ffd75e'); px(W - 22, 12, 6, 14, '#ffd75e'); px(W - 26, 16, 14, 6, '#ffd75e'); }
    for (const c of clouds) cloud(c.x, c.y, night);
  }
  function cloud(x, y, night) {
    const a = night ? '#3a4670' : '#ffffff', b = night ? '#2e3960' : '#dcecf6';
    px(x + 4, y, 10, 3, a); px(x, y + 3, 22, 4, a); px(x + 12, y - 2, 8, 3, a); px(x + 1, y + 7, 20, 2, b);
  }
  function ground() {
    px(0, GROUND, W, 3, '#5fb544'); px(0, GROUND + 3, W, 11, dark() ? '#4a3a2c' : '#8a6a4a');
    for (let x = 0; x < W; x += 6) px(x + ((x / 6) % 2) * 2, GROUND + 6, 2, 2, dark() ? '#3b2e23' : '#76593d');
    // little trees, our own
    for (const tx of [12, 104]) { px(tx, GROUND - 10, 8, 8, '#3f9a49'); px(tx + 2, GROUND - 13, 4, 3, '#56b55e'); px(tx + 3, GROUND - 2, 2, 2, '#6b4a2e'); }
  }

  function block(f, x, y, opts = {}) {
    const { w, h } = f;
    const sq = opts.squash || 0;
    const sx = Math.round(sq * 2), sy = Math.round(sq * 2);
    x -= sx; y += sy; const ww = w + sx * 2, hh = h - sy;
    px(x, y, ww, hh, f.dark);                       // outline
    px(x + 1, y + 1, ww - 2, hh - 2, f.base);        // body
    px(x + 1, y + 1, ww - 2, 2, f.light);            // top light
    px(x + 1, y + hh - 3, ww - 2, 2, f.dark);        // bottom shade
    if (f.kind === 'roof') {
      px(x + 1, y + 1, ww - 2, 3, f.light);
      px(x + ww / 2 - 1, y - 9, 1, 9, '#3a2f2a');     // flag pole
      px(x + ww / 2, y - 9, 7, 4, '#ff5d73');          // flag
      px(x + ww / 2 + 1, y - 8, 2, 1, '#ffd3da');
    }
    const winY = y + Math.round(hh / 2) - 4;
    if (f.kind === 'base') {
      for (let i = 0; i < 4; i++) px(x + 5 + i * ((ww - 10) / 4), winY + 3, 5, 4, f.dark); // vents
      px(x + ww / 2 - 4, y + hh - 10, 8, 8, '#3a3a48');                                     // door
    } else {
      const n = 3, gap = (ww - n * 7) / (n + 1);
      for (let i = 0; i < n; i++) {
        const wx = x + gap + i * (7 + gap);
        px(wx, winY, 7, 9, f.dark);
        px(wx + 1, winY + 1, 5, 7, opts.lit ? '#ffe38a' : '#2c3557');
        px(wx + 1, winY + 1, 2, 2, opts.lit ? '#fff6cc' : '#6b7bb5');
        px(wx - 1, winY + 9, 9, 1, f.light);  // sill
      }
    }
    if (opts.selected) { ctx.strokeStyle = '#ffd75e'; ctx.lineWidth = 1; ctx.strokeRect(x - 1.5, y - 1.5, ww + 3, hh + 3); }
  }

  function crane() {
    const h = hookPos();
    ctx.strokeStyle = dark() ? '#c9cfe0' : '#2a2a3a'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(W / 2 + 0.5, ROPE_TOP); ctx.lineTo(h.x + 0.5, h.y); ctx.stroke();
    px(h.x - 2, h.y - 1, 5, 3, '#f2b632'); px(h.x - 1, h.y + 2, 3, 1, '#8a6a1f');
    if (hanging) block(hanging, h.x - hanging.w / 2, h.y + 3, {});
  }

  function draw() {
    ctx.clearRect(0, 0, W, H);
    sky(); ground();
    // camera: tower is at most ~5 floors, it fits without scrolling
    for (const p of placed) block(p.floor, p.x, p.y, { squash: p.squash, selected: p.floor.key === selected, lit: dark() });
    if (falling) block(falling.floor, falling.x, falling.y, {});
    crane();
    for (const p of particles) {
      const c = p.star ? '#fff3a6' : '#ffd75e';
      px(p.x, p.y, 1, 1, c);
      if (p.star && p.life > 0.5) { px(p.x - 1, p.y, 3, 1, c); px(p.x, p.y - 1, 1, 3, c); }
    }
  }

  function frame(ms) {
    const dt = Math.min(0.05, (ms - (last || ms)) / 1000); last = ms;
    step(dt); draw();
    raf = requestAnimationFrame(frame);
  }

  // ---------- clickable floors ----------
  function renderButtons() {
    overlay.innerHTML = '';
    for (const p of placed) {
      const b = document.createElement('button');
      b.className = 'floor-btn' + (p.floor.key === selected ? ' on' : '');
      b.style.left = (p.x / W * 100) + '%';
      b.style.top = (p.y / H * 100) + '%';
      b.style.width = (p.w / W * 100) + '%';
      b.style.height = (p.floor.h / H * 100) + '%';
      b.innerHTML = `<span>${p.floor.label}</span>`;
      b.title = `${p.floor.label}: click for the rules`;
      b.onclick = e => { e.stopPropagation(); selected = p.floor.key; renderButtons(); onSelect(p.floor.key); };
      overlay.appendChild(b);
    }
  }

  canvas.parentElement.addEventListener('click', () => { auto = false; drop(); });

  return {
    start() { if (!raf) raf = requestAnimationFrame(frame); },
    stop() { cancelAnimationFrame(raf); raf = 0; last = 0; },
    reset, drop,
    select(key) { selected = key; renderButtons(); },
    get done() { return placed.length === floors.length; },
    get count() { return placed.length; },
  };
}
