'use strict';
// Tron (1982 arcade) light-cycle wallpaper: AI cycles battle on a grid arena behind the page.
// Adapted from the Tron_Light_Cycle_Wallpaper project, reduced for use as a background: it runs at
// a capped frame rate, draws at 1x pixel density and has no score display.
// startWallpaper(canvas) returns { start(), stop() }; nothing is drawn or scheduled while stopped.
window.startWallpaper = function startWallpaper(cv, options = {}) {
  const CELL = options.cell || 16;          // px per grid cell
  const SPEED = options.speed || 12;        // cells per second
  const NPLAYERS = Math.min(4, Math.max(2, options.players || 4));
  const FPS = options.fps || 30;
  const ctx = cv.getContext('2d');
  const COLORS = ['#00e5ff', '#ff8a00', '#ffe600', '#ff2a2a']; // classic cyan / orange / yellow / red
  const DIRS = [[0, -1], [1, 0], [0, 1], [-1, 0]];

  let W = 0, H = 0, cols = 0, rows = 0, ox = 0, oy = 0, cell = CELL;
  let grid, bikes = [], particles = [], state = 'run', stateT = 0, acc = 0;
  let bg = null;
  let raf = 0, last = 0, running = false, resizeTimer = 0;

  function resize() {
    W = cv.width = Math.max(1, innerWidth);
    H = cv.height = Math.max(1, innerHeight);
    cell = CELL;
    cols = Math.max(8, Math.floor(W / cell) - 2);
    rows = Math.max(8, Math.floor(H / cell) - 2);
    ox = Math.floor((W - cols * cell) / 2);
    oy = Math.floor((H - rows * cell) / 2);
    buildBg();
    newRound();
  }

  function buildBg() {
    bg = document.createElement('canvas');
    bg.width = W; bg.height = H;
    const g = bg.getContext('2d');
    g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
    g.strokeStyle = 'rgba(40,110,255,0.35)'; g.lineWidth = 1;
    g.beginPath();
    for (let x = 0; x <= cols; x++) { g.moveTo(ox + x * cell, oy); g.lineTo(ox + x * cell, oy + rows * cell); }
    for (let y = 0; y <= rows; y++) { g.moveTo(ox, oy + y * cell); g.lineTo(ox + cols * cell, oy + y * cell); }
    g.stroke();
    // glowing arena wall
    g.shadowColor = '#4aa3ff'; g.shadowBlur = cell * 1.2;
    g.strokeStyle = '#8fd0ff'; g.lineWidth = Math.max(2, cell * 0.25);
    g.strokeRect(ox, oy, cols * cell, rows * cell);
    g.shadowBlur = 0;
  }

  function newRound() {
    grid = new Int8Array(cols * rows).fill(-1);
    particles = [];
    const spawns = [[0.15, 0.5, 1], [0.85, 0.5, 3], [0.5, 0.15, 2], [0.5, 0.85, 0]];
    bikes = [];
    for (let i = 0; i < NPLAYERS; i++) {
      const [fx, fy, d] = spawns[i];
      const jx = Math.floor((Math.random() - 0.5) * cols * 0.1), jy = Math.floor((Math.random() - 0.5) * rows * 0.1);
      const b = {
        id: i, x: Math.floor(cols * fx) + (d % 2 ? 0 : jx), y: Math.floor(rows * fy) + (d % 2 ? jy : 0),
        d, alive: true, trail: [], skill: 0.55 + Math.random() * 0.45, px: 0, py: 0,
      };
      bikes.push(b);
      b.trail.push([b.x, b.y]); grid[b.y * cols + b.x] = i; b.px = b.x; b.py = b.y;
    }
    state = 'run'; stateT = 0; acc = 0;
  }

  const free = (x, y) => x >= 0 && y >= 0 && x < cols && y < rows && grid[y * cols + x] === -1;
  function look(b, d, max = 60) {
    let n = 0, x = b.x, y = b.y;
    while (n < max) { x += DIRS[d][0]; y += DIRS[d][1]; if (!free(x, y)) break; n++; }
    return n;
  }

  function think(b) {
    const ahead = look(b, b.d), L = (b.d + 3) % 4, R = (b.d + 1) % 4;
    const danger = ahead < 2 + (1 - b.skill) * 2;
    const wander = Math.random() < 0.035 && ahead > 6;
    if (danger || wander) {
      const l = look(b, L), r = look(b, R);
      if (danger && l === 0 && r === 0) return;
      if (wander && (l < 4 && r < 4)) return;
      b.d = l === r ? (Math.random() < 0.5 ? L : R) : (l > r ? L : R); // prefer the side with more room
    }
  }

  function explode(b) {
    const cx = ox + (b.x + 0.5) * cell, cy = oy + (b.y + 0.5) * cell;
    for (let i = 0; i < 60; i++) {
      const a = Math.random() * 6.283, s = (Math.random() ** 2) * cell * 22 + cell * 2;
      particles.push({ x: cx, y: cy, vx: Math.cos(a) * s, vy: Math.sin(a) * s, life: 1, col: COLORS[b.id], sz: cell * (0.1 + Math.random() * 0.25) });
    }
  }

  function step() {
    for (const b of bikes) if (b.alive) think(b);
    const next = bikes.map(b => b.alive ? [b.x + DIRS[b.d][0], b.y + DIRS[b.d][1]] : null);
    const dead = new Set();
    bikes.forEach((b, i) => {
      if (!next[i]) return;
      const [nx, ny] = next[i];
      if (!free(nx, ny)) dead.add(i);
      bikes.forEach((o, j) => { if (j !== i && next[j] && next[j][0] === nx && next[j][1] === ny) dead.add(i); });
    });
    bikes.forEach((b, i) => {
      if (!b.alive) return;
      if (dead.has(i)) { b.alive = false; explode(b); b.derez = 0; return; }
      b.px = b.x; b.py = b.y; b.x = next[i][0]; b.y = next[i][1];
      grid[b.y * cols + b.x] = i; b.trail.push([b.x, b.y]);
    });
    if (bikes.filter(b => b.alive).length <= 1) { state = 'over'; stateT = 0; }
  }

  function frame(t) {
    raf = 0;
    if (!running) return;
    raf = requestAnimationFrame(frame);
    const elapsed = t - last;
    if (elapsed < 1000 / FPS - 2) return;
    last = t;
    const dt = Math.min(0.05, elapsed / 1000);
    stateT += dt;
    if (state === 'run') {
      acc += dt * SPEED;
      while (acc >= 1 && state === 'run') { acc -= 1; step(); }
    } else if (stateT > 3.2) {
      newRound();
    }
    // a crashed cycle's trail dissolves
    for (const b of bikes) {
      if (b.alive || b.derez === undefined) continue;
      b.derez += dt * (state === 'over' ? 14 : 0);
      while (b.derez >= 1 && b.trail.length) {
        b.derez -= 1;
        const [x, y] = b.trail.shift(); grid[y * cols + x] = -1;
        if (Math.random() < 0.35) particles.push({ x: ox + (x + 0.5) * cell, y: oy + (y + 0.5) * cell, vx: (Math.random() - 0.5) * 60, vy: (Math.random() - 0.5) * 60, life: 0.7, col: COLORS[b.id], sz: cell * 0.12 });
      }
    }
    for (const p of particles) { p.x += p.vx * dt; p.y += p.vy * dt; p.vx *= 0.97; p.vy *= 0.97; p.life -= dt * 0.9; }
    particles = particles.filter(p => p.life > 0);
    draw();
  }

  // The head glides between grid cells.
  function head(b) {
    const f = Math.min(1, acc);
    return [ox + (b.px + 0.5 + (b.x - b.px) * f) * cell, oy + (b.py + 0.5 + (b.y - b.py) * f) * cell];
  }

  function draw() {
    const c = cell;
    ctx.globalCompositeOperation = 'source-over';
    ctx.drawImage(bg, 0, 0);
    ctx.lineCap = 'butt'; ctx.lineJoin = 'miter';
    for (const b of bikes) {
      if (!b.trail.length) continue;
      const col = COLORS[b.id];
      const path = () => {
        ctx.beginPath();
        b.trail.forEach(([x, y], i) => {
          const px = ox + (x + 0.5) * c, py = oy + (y + 0.5) * c;
          if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        });
        if (b.alive) ctx.lineTo(...head(b));
      };
      ctx.shadowColor = col; ctx.shadowBlur = c * 1.4;
      ctx.strokeStyle = col; ctx.lineWidth = c * 0.5; ctx.globalAlpha = 0.85;
      path(); ctx.stroke();
      ctx.shadowBlur = 0; ctx.globalAlpha = 1;
      ctx.strokeStyle = '#fff'; ctx.lineWidth = c * 0.14; ctx.globalAlpha = 0.75;
      path(); ctx.stroke();
      ctx.globalAlpha = 1;
    }
    for (const b of bikes) if (b.alive) drawBike(b);
    ctx.globalCompositeOperation = 'lighter';
    for (const p of particles) {
      ctx.globalAlpha = Math.max(0, p.life);
      ctx.fillStyle = p.col; ctx.shadowColor = p.col; ctx.shadowBlur = c * 0.6;
      ctx.fillRect(p.x - p.sz / 2, p.y - p.sz / 2, p.sz, p.sz);
    }
    ctx.globalAlpha = 1; ctx.shadowBlur = 0; ctx.globalCompositeOperation = 'source-over';
  }

  function drawBike(b) {
    const c = cell, [hx, hy] = head(b), col = COLORS[b.id];
    ctx.save();
    ctx.translate(hx, hy); ctx.rotate(b.d * Math.PI / 2);
    ctx.shadowColor = col; ctx.shadowBlur = c * 1.6;
    ctx.fillStyle = col;
    ctx.beginPath(); // long pointed cycle facing up
    ctx.moveTo(0, -c * 1.1);
    ctx.lineTo(c * 0.55, -c * 0.1);
    ctx.lineTo(c * 0.45, c * 0.9);
    ctx.lineTo(-c * 0.45, c * 0.9);
    ctx.lineTo(-c * 0.55, -c * 0.1);
    ctx.closePath(); ctx.fill();
    ctx.shadowBlur = 0;
    ctx.fillStyle = '#000';
    ctx.fillRect(-c * 0.22, -c * 0.15, c * 0.44, c * 0.7);
    ctx.fillStyle = '#fff'; ctx.globalAlpha = 0.9;
    ctx.fillRect(-c * 0.08, -c * 0.8, c * 0.16, c * 0.35);
    ctx.restore();
  }

  const onResize = () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (running) resize(); }, 150); };
  addEventListener('resize', onResize);

  return {
    start() {
      if (running) return;
      running = true;
      resize();
      draw();
      last = performance.now();
      raf = requestAnimationFrame(frame);
    },
    stop() {
      running = false;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      ctx.clearRect(0, 0, cv.width, cv.height);
    },
  };
};
