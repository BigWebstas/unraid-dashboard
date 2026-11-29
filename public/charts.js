'use strict';
// Live CPU, memory, network (RX/TX) and temperature graphs backed by server-side ring buffer history.
function startCharts(host, rangeHost, fetchMetrics) {
  const EVERY = 5000;
  const W = 600, H = 170, L = 62, R = 8, T = 8, B = 20;
  let windowSec = 300;
  let samples = []; // { t, v: { key: { cpu, mem, cpu_temp, disk_temp, rx, tx } } }
  let names = [];   // [[key, name]] in config order, which fixes each server's color
  let liveBusy = false;
  let rangeSeq = 0;
  let limits = {};
  let overrides = {};
  let hidden = new Set();
  try { hidden = new Set(JSON.parse(localStorage.getItem('unraid-hidden-series') || '[]')); } catch { /* ignore */ }
  // Threshold lines for the temperature graphs; equal values share one line.
  const limitLines = spec => () => {
    const byValue = new Map();
    // Shared limits first, then any a visible server overrides, labelled with its name.
    const entries = spec.map(([key, label, level]) => [Number(limits[key]), label, level]);
    for (const [server, name] of names) {
      if (hidden.has(server)) continue;
      for (const [key, label, level] of spec) {
        const own = Number(overrides[server]?.[key]);
        if (own && own !== Number(limits[key])) entries.push([own, `${name} ${label}`, level]);
      }
    }
    for (const [v, label, level] of entries) {
      if (!v) continue;
      const line = byValue.get(v) || { v, labels: [], level };
      line.labels.push(label);
      if (level === 'crit') line.level = 'crit';
      byValue.set(v, line);
    }
    return [...byValue.values()];
  };
  const diskLines = limitLines([['disk_temp_warn', 'HDD warn', 'warn'], ['disk_temp_crit', 'HDD crit', 'crit'], ['cache_temp_warn', 'SSD warn', 'warn'], ['cache_temp_crit', 'SSD crit', 'crit']]);
  const cpuLines = limitLines([['cpu_temp_warn', 'CPU warn', 'warn'], ['cpu_temp_crit', 'CPU crit', 'crit']]);

  const node = (tag, cls, ...kids) => { const n = document.createElement(tag); if (cls) n.className = cls; n.append(...kids); return n; };
  const svg = (tag, attrs = {}) => {
    const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    return n;
  };
  const rate = v => {
    if (v === null || v === undefined) return '–';
    const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
    let i = 0;
    while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
    return `${v.toFixed(v < 10 && i ? 1 : 0)} ${units[i]}`;
  };
  const percent = v => v === null || v === undefined ? '–' : `${Math.round(v)}%`;
  const celsius = v => v === null || v === undefined ? '–' : `${Math.round(v)}°C`;
  const clock = t => windowSec >= 7200
    ? new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const niceMax = (v, floor) => {
    const target = Math.max(floor, v);
    const p = 10 ** Math.floor(Math.log10(target));
    return [1, 2, 4, 5, 10].map(m => m * p).find(m => m >= target) || target;
  };
  // 90s gap for 5m/15m connects 1-minute scheduled-task history smoothly; 15m gap for 24h connects 5m buckets.
  const gapMs = () => windowSec > 86400 ? 150 * 60 * 1000 : windowSec <= 900 ? 90000 : windowSec <= 3600 ? 150000 : 15 * 60 * 1000;
  const windowMs = () => windowSec * 1000;

  function chart(title, value, format, fixedMax, minCeiling, thresholdLines) {
    const legend = node('ul', 'legend');
    const plot = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${title}. Arrow keys step through samples.`, tabindex: '0' });
    const tip = node('div', 'tip');
    tip.hidden = true;
    const table = node('div', 'scroll');
    const details = node('details', '', node('summary', '', 'Data table'), table);
    const status = node('p', 'muted', 'Collecting samples…');
    host.append(node('figure', 'chart', node('figcaption', '', title), legend, node('div', 'plot', plot, tip), status, details));
    let cursor = null;
    const items = new Map();
    const shownNames = () => names.map(([key, name], i) => [key, name, i]).filter(([key]) => !hidden.has(key));
    // Legend buttons are reused between redraws so keyboard focus stays put.
    function legendItem(key, name, i, last) {
      let it = items.get(key);
      if (!it) {
        const label = node('span', ''), val = node('strong', 'num');
        const btn = node('button', 'legend-btn', node('span', `key s${i % 6 + 1}`), label, val);
        btn.type = 'button';
        btn.addEventListener('click', () => {
          if (hidden.has(key)) hidden.delete(key); else hidden.add(key);
          try { localStorage.setItem('unraid-hidden-series', JSON.stringify([...hidden])); } catch { /* ignore */ }
          redraw();
        });
        it = { li: node('li', '', btn), btn, label, val };
        items.set(key, it);
        legend.append(it.li);
      }
      it.label.textContent = `${name} `;
      it.val.textContent = format(last);
      it.btn.setAttribute('aria-pressed', String(!hidden.has(key)));
      it.btn.title = hidden.has(key) ? `Show ${name} on all graphs` : `Hide ${name} on all graphs`;
    }
    const end = () => samples.length ? samples[samples.length - 1].t : Date.now();
    const x = t => L + (W - L - R) * (1 - (end() - t) / windowMs());

    function draw() {
      const win = windowMs(), gap = gapMs();
      const visible = samples.filter(s => end() - s.t <= win);
      const values = visible.flatMap(s => shownNames().map(([k]) => value(s.v?.[k]))).filter(v => v !== null && v !== undefined);
      const lines = thresholdLines ? thresholdLines() : [];
      // Temperature graphs with threshold lines leave just enough headroom to show them.
      const max = fixedMax || (lines.length ? Math.ceil((Math.max(minCeiling, ...values, ...lines.map(l => l.v)) + 4) / 10) * 10 : niceMax(Math.max(0, ...values), minCeiling || 1000));
      const y = v => T + (H - T - B) * (1 - Math.min(Math.max(v, 0), max) / max);
      plot.replaceChildren();
      for (const f of [0, .25, .5, .75, 1]) {
        plot.append(svg('line', { x1: L, x2: W - R, y1: y(max * f), y2: y(max * f), class: 'grid' }));
        const label = svg('text', { x: L - 6, y: y(max * f) + 4, 'text-anchor': 'end' });
        label.textContent = format(max * f);
        plot.append(label);
      }
      const mins = windowSec / 60;
      const half = mins / 2;
      const fmtMin = m => {
        if (m === 0) return 'now';
        if (m >= 2880) return `-${Math.round(m / 1440)}d`;
        if (m >= 120) {
          const hrs = m / 60;
          return `-${Number.isInteger(hrs) ? hrs : hrs.toFixed(1)}h`;
        }
        return `-${Number.isInteger(m) ? m : m.toFixed(1)}m`;
      };
      for (const [m, anchor] of [[mins, 'start'], [half, 'middle'], [0, 'end']]) {
        const label = svg('text', { x: x(end() - m * 60000), y: H - 5, 'text-anchor': anchor });
        label.textContent = fmtMin(m);
        plot.append(label);
      }
      for (const l of lines) {
        plot.append(svg('line', { x1: L, x2: W - R, y1: y(l.v), y2: y(l.v), class: `limit ${l.level}` }));
        const label = svg('text', { x: L + 4, y: y(l.v) - 3, class: `limit-label ${l.level}` });
        label.textContent = `${l.labels.join(' / ')} ${l.v}°`;
        plot.append(label);
      }
      for (const [key, li] of items) {
        if (!names.some(([k]) => k === key)) { li.li.remove(); items.delete(key); }
      }
      names.forEach(([key, name], i) => {
        const last = visible.length ? value(visible[visible.length - 1].v?.[key]) : null;
        legendItem(key, name, i, last);
        if (hidden.has(key)) return;
        let d = '', before = 0, runLen = 0, lastPt = null;
        const dots = [];
        for (const s of visible) {
          const v = value(s.v?.[key]);
          if (v === null || v === undefined) {
            if (runLen === 1 && lastPt) dots.push(lastPt);
            before = 0; runLen = 0; lastPt = null;
            continue;
          }
          const px = x(s.t), py = y(v);
          const connected = before && s.t - before < gap;
          if (!connected) {
            if (runLen === 1 && lastPt) dots.push(lastPt);
            runLen = 1;
          } else {
            runLen++;
          }
          d += `${connected ? 'L' : 'M'}${px.toFixed(1)},${py.toFixed(1)}`;
          before = s.t;
          lastPt = [px, py];
        }
        if (runLen === 1 && lastPt) dots.push(lastPt);
        if (d) plot.append(svg('path', { d, class: `line s${i % 6 + 1}` }));
        for (const [cx, cy] of dots) plot.append(svg('circle', { cx: cx.toFixed(1), cy: cy.toFixed(1), r: 2.5, class: `mark s${i % 6 + 1}` }));
      });
      status.textContent = names.length && !shownNames().length ? 'All servers are hidden. Select one in the legend.' : 'Collecting samples…';
      status.hidden = values.length > 0;
      hover(visible, max, y);
      if (details.open) fill(visible);
    }

    function hover(visible, max, y) {
      const s = cursor === null ? null : visible.reduce((a, b) => !a || Math.abs(b.t - cursor) < Math.abs(a.t - cursor) ? b : a, null);
      tip.hidden = !s;
      if (!s) return;
      plot.append(svg('line', { x1: x(s.t), x2: x(s.t), y1: T, y2: H - B, class: 'cross' }));
      tip.replaceChildren(node('div', 'muted', clock(s.t)), ...shownNames().map(([key, name, i]) => {
        const v = value(s.v?.[key]);
        if (v !== null && v !== undefined) plot.append(svg('circle', { cx: x(s.t), cy: y(v), r: 4, class: `mark s${i % 6 + 1}` }));
        return node('div', '', node('span', `key s${i % 6 + 1}`), `${name} `, node('strong', 'num', format(v)));
      }));
      tip.classList.toggle('left', x(s.t) > W / 2);
    }

    function fill(visible) {
      table.replaceChildren(node('table', '',
        node('tr', '', node('th', '', 'Time'), ...names.map(([, n]) => node('th', '', n))),
        ...visible.slice(-12).reverse().map(s => node('tr', '', node('td', '', clock(s.t)), ...names.map(([k]) => node('td', 'num', format(value(s.v?.[k]))))))));
    }

    const point = e => {
      const box = plot.getBoundingClientRect();
      const px = (e.clientX - box.left) * W / box.width;
      cursor = end() - windowMs() * (1 - (px - L) / (W - L - R));
      draw();
    };
    plot.addEventListener('pointermove', point);
    plot.addEventListener('pointerdown', point);
    plot.addEventListener('pointerleave', () => { cursor = null; draw(); });
    plot.addEventListener('blur', () => { cursor = null; draw(); });
    plot.addEventListener('keydown', e => {
      const visible = samples.filter(s => end() - s.t <= windowMs());
      if (!visible.length || !['ArrowLeft', 'ArrowRight', 'Escape'].includes(e.key)) return;
      e.preventDefault();
      let i = cursor === null ? visible.length : visible.findIndex(s => s.t >= cursor);
      if (i < 0) i = visible.length - 1;
      i = Math.max(0, Math.min(visible.length - 1, i + (e.key === 'ArrowLeft' ? -1 : 1)));
      cursor = e.key === 'Escape' ? null : visible[i].t;
      draw();
    });
    details.addEventListener('toggle', () => details.open && draw());
    return draw;
  }

  const charts = [
    chart('CPU usage', v => v?.cpu ?? null, percent, 100),
    chart('Memory usage', v => v?.mem ?? null, percent, 100),
    chart('Network RX (in)', v => v?.rx ?? null, rate, 0, 1000),
    chart('Network TX (out)', v => v?.tx ?? null, rate, 0, 1000),
    chart('Hottest disk temp', v => v?.disk_temp ?? null, celsius, 0, 60, diskLines),
    chart('CPU temperature', v => v?.cpu_temp ?? null, celsius, 0, 80, cpuLines),
  ];
  const redraw = () => charts.forEach(draw => draw());

  if (rangeHost) {
    rangeHost.addEventListener('click', e => {
      const btn = e.target.closest('button[data-window]');
      if (!btn) return;
      const next = Number(btn.dataset.window);
      if (!next || next === windowSec) return;
      windowSec = next;
      for (const b of rangeHost.querySelectorAll('button[data-window]')) {
        b.setAttribute('aria-pressed', String(Number(b.dataset.window) === windowSec));
      }
      loadRange();
    });
  }

  function mergeSamples(incoming, nowMs) {
    if (!incoming.length) return;
    const cutoff = (nowMs || Date.now()) - Math.max(windowSec, 3600) * 1000;
    const merged = [...samples.filter(s => s.t >= cutoff), ...incoming];
    const byT = new Map();
    for (const s of merged) byT.set(s.t, s);
    samples = [...byT.values()].sort((a, b) => a.t - b.t);
  }

  // Instant cached history load for initial paint and range switches; never blocked by live polling.
  async function loadRange() {
    const seq = ++rangeSeq;
    const reqWindow = windowSec;
    try {
      const data = await fetchMetrics(`window=${reqWindow}&cached=1`);
      if (seq !== rangeSeq) return;
      if (Array.isArray(data.names) && data.names.length) names = data.names;
      samples = Array.isArray(data.samples) ? data.samples : [];
      redraw();
    } catch {
      // Fall back to next live poll.
    }
  }

  // Incremental live poll every 5s; merges into current range and ignores responses from an earlier range.
  async function pollLive(force) {
    if (liveBusy || (document.hidden && !force)) return;
    liveBusy = true;
    const seq = rangeSeq;
    const reqWindow = windowSec;
    try {
      const lastT = samples.length ? samples[samples.length - 1].t : 0;
      const qs = lastT ? `since=${lastT}` : `window=${reqWindow}`;
      const data = await fetchMetrics(qs);
      if (seq !== rangeSeq) return;
      if (Array.isArray(data.names) && data.names.length) names = data.names;
      const incoming = Array.isArray(data.samples) ? data.samples : [];
      if (lastT) mergeSamples(incoming, data.now);
      else samples = incoming;
      redraw();
    } catch {
      // Next poll tries again; a gap shows in the line.
    } finally {
      liveBusy = false;
    }
  }

  redraw();
  // Instant initial paint from server-side metrics-history.php, followed by live 5s updates.
  loadRange().then(() => pollLive(true));
  setInterval(() => pollLive(false), EVERY);

  return {
    setThresholds(t, byServer = {}) {
      if (JSON.stringify([t, byServer]) === JSON.stringify([limits, overrides])) return;
      limits = { ...t };
      overrides = { ...byServer };
      redraw();
    },
    exportCsv() {
      const win = windowMs();
      const endT = samples.length ? samples[samples.length - 1].t : Date.now();
      const visible = samples.filter(s => endT - s.t <= win);
      const rows = ['timestamp,server,cpu_pct,mem_pct,rx_bps,tx_bps,disk_temp_c,cpu_temp_c'];
      const esc = v => (v === null || v === undefined ? '' : String(v));
      for (const s of visible) {
        const iso = new Date(s.t).toISOString();
        for (const [k, name] of names) {
          const v = s.v?.[k];
          if (!v) continue;
          rows.push([iso, `"${String(name).replace(/"/g, '""')}"`, esc(v.cpu), esc(v.mem), esc(v.rx), esc(v.tx), esc(v.disk_temp), esc(v.cpu_temp)].join(','));
        }
      }
      return { csv: rows.join('\n') + '\n', label: windowSec > 86400 ? `${Math.round(windowSec / 86400)}d` : windowSec >= 3600 ? `${Math.round(windowSec / 3600)}h` : `${Math.round(windowSec / 60)}m`, count: rows.length - 1 };
    },
  };
}
