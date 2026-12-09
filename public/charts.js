'use strict';
// Live CPU, memory, power, network, temperature and container graphs backed by server-side history.
function startCharts(host, rangeHost, fetchMetrics, fetchContainers, categoryHost) {
  const EVERY = 5000;
  const CONTAINERS_EVERY = 30000;
  const TOP = 8;
  const W = 600, H = 170, L = 62, R = 8, T = 8, B = 20;
  let windowSec = 300;
  let samples = []; // { t, v: { key: { cpu, mem, cpu_temp, disk_temp, rx, tx, power, cpu_user, cpu_sys, mem_cache, net_drops, net_errors, link_util } } }
  let cores = {};   // { key: { t, load: [percent per thread] } }, latest poll only
  let ifaces = {};  // { key: { t, list: [{ name, state, util, drops, errors }] } }, latest poll only
  let containers = null; // latest answer of the containers view
  let gpus = {};    // { key: { t, list: [{ name, util, mem, temp, fan }] } }, latest poll only
  let names = [];   // [[key, name]] in config order, which fixes each server's color
  let liveBusy = false;
  let rangeSeq = 0;
  let limits = {};
  let overrides = {};
  let chartsVisible = true;
  let inViewport = true;
  let dirty = false;
  let lastLiveAt = 0;
  let sharedCursor = null;
  let hoverOwner = null;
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
  const watts = v => v === null || v === undefined ? '–' : `${v < 10 && v ? v.toFixed(1) : Math.round(v)} W`;
  const has = v => v !== null && v !== undefined;
  const perMinute = v => has(v) ? `${v < 10 && v % 1 ? v.toFixed(1) : Math.round(v).toLocaleString()}/min` : '–';
  const count = v => has(v) ? Math.round(v).toLocaleString() : '–';
  const share = v => has(v) ? `${v < 10 && v ? v.toFixed(v < 0.1 ? 2 : 1) : Math.round(v)}%` : '–';
  const bytes = v => {
    if (!has(v)) return '–';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
    return `${v.toFixed(v < 10 && i ? 1 : 0)} ${units[i]}`;
  };
  const hiddenAll = () => names.length && names.every(([k]) => hidden.has(k));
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

  // Graphs are grouped by what they measure; each group has its own grid and can be shown alone.
  const CATEGORIES = [['usage', 'Usage'], ['temperature', 'Temperatures'], ['network', 'Network'], ['containers', 'Containers']];
  const groups = Object.fromEntries(CATEGORIES.map(([id, title]) => {
    const grid = node('div', 'chart-grid');
    const section = node('section', 'chart-group', node('h3', 'group-title', title), grid);
    section.dataset.category = id;
    section.setAttribute('aria-label', title);
    host.append(section);
    return [id, { section, grid }];
  }));
  let into = host;
  const inGroup = (id, make) => { into = groups[id].grid; return make(); };
  // The first tab shows the server cards; the others show graphs, and All shows both.
  let view = 'servers';
  try { view = localStorage.getItem('unraid-graph-view') || 'servers'; } catch { /* ignore */ }
  if (view !== 'all' && view !== 'servers' && !groups[view]) view = 'servers';

  let charts = [];
  const syncHoverAll = () => { for (const c of charts) c.drawHover(); };
  // Touch devices don't reliably fire pointerleave; tapping outside a plot dismisses the crosshair.
  document.addEventListener('pointerdown', e => {
    if (sharedCursor !== null && !e.target.closest?.('.plot')) {
      sharedCursor = null;
      hoverOwner = null;
      syncHoverAll();
    }
  });

  const nearest = visible => sharedCursor === null ? null : visible.reduce((a, b) => !a || Math.abs(b.t - sharedCursor) < Math.abs(a.t - sharedCursor) ? b : a, null);

  // Pointer and keyboard control of the time cursor shared by every graph.
  function bindCursor(plot, current) {
    let moveRaf = 0;
    let pendingClientX = null;
    const applyPointer = clientX => {
      const box = plot.getBoundingClientRect();
      if (!box.width) return;
      const px = (clientX - box.left) * W / box.width;
      sharedCursor = current().endT - current().win * (1 - (px - L) / (W - L - R));
      hoverOwner = plot;
      syncHoverAll();
    };
    plot.addEventListener('pointermove', e => {
      pendingClientX = e.clientX;
      if (moveRaf) return;
      moveRaf = requestAnimationFrame(() => {
        moveRaf = 0;
        if (pendingClientX !== null) applyPointer(pendingClientX);
      });
    });
    plot.addEventListener('pointerdown', e => {
      pendingClientX = e.clientX;
      applyPointer(e.clientX);
    });
    const clearHover = () => {
      pendingClientX = null;
      if (moveRaf) { cancelAnimationFrame(moveRaf); moveRaf = 0; }
      if (hoverOwner === plot) {
        sharedCursor = null;
        hoverOwner = null;
        syncHoverAll();
      }
    };
    plot.addEventListener('pointerleave', clearHover);
    plot.addEventListener('blur', clearHover);
    plot.addEventListener('keydown', e => {
      const visible = current().visible;
      if (!visible.length || !['ArrowLeft', 'ArrowRight', 'Escape'].includes(e.key)) return;
      e.preventDefault();
      let i = sharedCursor === null ? visible.length : visible.findIndex(s => s.t >= sharedCursor);
      if (i < 0) i = visible.length - 1;
      i = Math.max(0, Math.min(visible.length - 1, i + (e.key === 'ArrowLeft' ? -1 : 1)));
      if (e.key === 'Escape') {
        sharedCursor = null;
        hoverOwner = null;
      } else {
        sharedCursor = visible[i].t;
        hoverOwner = plot;
      }
      syncHoverAll();
    });
  }

  // One line per server in its own color.
  const serverSeries = value => () => names.map(([key, name], i) => ({ id: key, server: key, name, cls: `s${i % 6 + 1}`, read: s => value(s.v?.[key]) }));
  // Only include servers that report at least one sample for optional metrics (e.g. UPS wattage, swap).
  const optionalServerSeries = value => () => names
    .map(([key, name], i) => ({ id: key, server: key, name, cls: `s${i % 6 + 1}`, read: s => value(s.v?.[key]) }))
    .filter(x => samples.some(s => has(x.read(s))));
  // One line per graphics card: its server's color, dashed for that server's further cards.
  const gpuSeries = field => () => names.flatMap(([key, name], i) => (gpus[key]?.list || []).map((g, n) => ({
    id: `${key}#${n}`, server: key, name: `${name} ${g.name}`, cls: `s${i % 6 + 1}${n ? ' alt' : ''}`, read: s => s.v?.[key]?.[`gpu${n}_${field}`] ?? null,
  })));

  function chart(title, value, format, fixedMax, minCeiling, thresholdLines, seriesOf = serverSeries(value)) {
    const legend = node('ul', 'legend');
    const dataLayer = svg('g', { class: 'chart-data' });
    const hoverLayer = svg('g', { class: 'chart-hover' });
    const plot = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${title}. Arrow keys step through samples.`, tabindex: '0' });
    plot.append(dataLayer, hoverLayer);
    const tip = node('div', 'tip');
    tip.hidden = true;
    const table = node('div', 'scroll');
    const details = node('details', '', node('summary', '', 'Data table'), table);
    const status = node('p', 'muted', 'Collecting samples…');
    const figure = node('figure', 'chart', node('figcaption', '', title), legend, node('div', 'plot', plot, tip), status, details);
    into.append(figure);

    const items = new Map();
    const shownSeries = () => seriesOf().filter(x => !hidden.has(x.server));
    let state = { visible: [], max: fixedMax || 100, endT: Date.now(), win: windowMs(), y: () => H - B };
    let lastHoverKey = '';

    // Legend buttons are reused between redraws so keyboard focus stays put.
    function legendItem({ id, server: key, name, cls }, last) {
      let it = items.get(id);
      if (!it) {
        const label = node('span', ''), val = node('strong', 'num');
        const btn = node('button', 'legend-btn', node('span', `key ${cls}`), label, val);
        btn.type = 'button';
        btn.addEventListener('click', () => {
          if (hidden.has(key)) hidden.delete(key); else hidden.add(key);
          try { localStorage.setItem('unraid-hidden-series', JSON.stringify([...hidden])); } catch { /* ignore */ }
          redraw(true);
        });
        it = { li: node('li', '', btn), btn, label, val };
        items.set(id, it);
        legend.append(it.li);
      }
      it.label.textContent = `${name} `;
      it.val.textContent = format(last);
      it.btn.setAttribute('aria-pressed', String(!hidden.has(key)));
      const server = names.find(([k]) => k === key)?.[1] ?? name;
      it.btn.title = hidden.has(key) ? `Show ${server} on all graphs` : `Hide ${server} on all graphs`;
    }

    const end = () => samples.length ? samples[samples.length - 1].t : Date.now();
    const xAt = (t, endT, win) => L + (W - L - R) * (1 - (endT - t) / win);

    function draw() {
      const win = windowMs(), gap = gapMs(), endT = end();
      const visible = samples.filter(s => endT - s.t <= win);
      const series = seriesOf();
      // A graph with nothing that could ever be plotted, such as GPUs without a source, is left out.
      figure.hidden = names.length > 0 && !series.length;
      const values = visible.flatMap(s => shownSeries().map(x => x.read(s))).filter(v => v !== null && v !== undefined);
      const lines = thresholdLines ? thresholdLines() : [];
      // Temperature graphs with threshold lines leave just enough headroom to show them.
      const max = fixedMax || (lines.length ? Math.ceil((Math.max(minCeiling, ...values, ...lines.map(l => l.v)) + 4) / 10) * 10 : niceMax(Math.max(0, ...values), minCeiling || 1000));
      const y = v => T + (H - T - B) * (1 - Math.min(Math.max(v, 0), max) / max);
      state = { visible, max, endT, win, y };

      const frag = document.createDocumentFragment();
      for (const f of [0, .25, .5, .75, 1]) {
        frag.append(svg('line', { x1: L, x2: W - R, y1: y(max * f), y2: y(max * f), class: 'grid' }));
        const label = svg('text', { x: L - 6, y: y(max * f) + 4, 'text-anchor': 'end' });
        label.textContent = format(max * f);
        frag.append(label);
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
        const label = svg('text', { x: xAt(endT - m * 60000, endT, win), y: H - 5, 'text-anchor': anchor });
        label.textContent = fmtMin(m);
        frag.append(label);
      }
      for (const l of lines) {
        frag.append(svg('line', { x1: L, x2: W - R, y1: y(l.v), y2: y(l.v), class: `limit ${l.level}` }));
        const label = svg('text', { x: L + 4, y: y(l.v) - 3, class: `limit-label ${l.level}` });
        label.textContent = `${l.labels.join(' / ')} ${l.v}°`;
        frag.append(label);
      }
      for (const [id, li] of items) {
        if (!series.some(x => x.id === id)) { li.li.remove(); items.delete(id); }
      }
      series.forEach(x => {
        legendItem(x, visible.length ? x.read(visible[visible.length - 1]) : null);
        if (hidden.has(x.server)) return;
        let d = '', before = 0, runLen = 0, lastPt = null;
        const dots = [];
        for (const s of visible) {
          const v = x.read(s);
          if (v === null || v === undefined) {
            if (runLen === 1 && lastPt) dots.push(lastPt);
            before = 0; runLen = 0; lastPt = null;
            continue;
          }
          const px = xAt(s.t, endT, win), py = y(v);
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
        if (d) frag.append(svg('path', { d, class: `line ${x.cls}` }));
        for (const [cx, cy] of dots) frag.append(svg('circle', { cx: cx.toFixed(1), cy: cy.toFixed(1), r: 2.5, class: `mark ${x.cls}` }));
      });
      dataLayer.replaceChildren(frag);
      status.textContent = series.length && !shownSeries().length ? 'All servers are hidden. Select one in the legend.' : 'Collecting samples…';
      status.hidden = values.length > 0;
      lastHoverKey = '';
      drawHover();
      if (details.open) fill(visible);
    }

    function drawHover() {
      const { visible, endT, win, y } = state;
      const s = nearest(visible);
      const isOwner = hoverOwner === plot;
      const hoverKey = s ? `${s.t}|${isOwner ? 1 : 0}|${shownSeries().map(x => x.id).join(',')}` : 'none';
      if (hoverKey === lastHoverKey) return;
      lastHoverKey = hoverKey;

      hoverLayer.replaceChildren();
      if (!s) {
        tip.hidden = true;
        // Restore latest values in legend when cursor leaves.
        const latest = visible.length ? visible[visible.length - 1] : null;
        for (const x of seriesOf()) {
          const it = items.get(x.id);
          if (it) it.val.textContent = format(latest ? x.read(latest) : null);
        }
        return;
      }

      const cx = xAt(s.t, endT, win);
      const frag = document.createDocumentFragment();
      frag.append(svg('line', { x1: cx, x2: cx, y1: T, y2: H - B, class: isOwner ? 'cross' : 'cross synced' }));
      const shown = shownSeries();
      for (const x of shown) {
        const v = x.read(s);
        if (v !== null && v !== undefined) {
          frag.append(svg('circle', { cx, cy: y(v), r: isOwner ? 4 : 3, class: `mark ${x.cls}` }));
        }
      }
      hoverLayer.append(frag);

      // Update legend values on every chart so synced charts display the hovered timestamp's numbers cleanly.
      for (const x of seriesOf()) {
        const it = items.get(x.id);
        if (it) it.val.textContent = format(x.read(s));
      }

      if (isOwner) {
        tip.hidden = false;
        tip.replaceChildren(node('div', 'muted', clock(s.t)), ...shown.map(x =>
          node('div', '', node('span', `key ${x.cls}`), `${x.name} `, node('strong', 'num', format(x.read(s))))));
        tip.classList.toggle('left', cx > W / 2);
      } else {
        tip.hidden = true;
      }
    }

    function fill(visible) {
      const series = seriesOf();
      table.replaceChildren(node('table', '',
        node('tr', '', node('th', '', 'Time'), ...series.map(x => node('th', '', x.name))),
        ...visible.slice(-12).reverse().map(s => node('tr', '', node('td', '', clock(s.t)), ...series.map(x => node('td', 'num', format(x.read(s))))))));
    }

    bindCursor(plot, () => state);
    details.addEventListener('toggle', () => details.open && fill(state.visible));
    return { draw, drawHover };
  }

  // Parts of a whole for each server: one small stacked-area graph per server, shades of one hue.
  function stacked(title, parts) {
    const legend = node('ul', 'legend', ...parts.map((p, i) => node('li', '', node('span', `key part p${i + 1}`), p.label)));
    const body = node('div', 'multiples');
    const table = node('div', 'scroll');
    const details = node('details', '', node('summary', '', 'Data table'), table);
    const status = node('p', 'muted', 'Collecting samples…');
    into.append(node('figure', 'chart stacked', node('figcaption', '', title), legend, body, status, details));

    const HH = 64, TOP = 4, BASE = HH - 4;
    const rows = new Map();
    let state = { visible: [], endT: Date.now(), win: windowMs() };
    const xAt = (t, endT, win) => L + (W - L - R) * (1 - (endT - t) / win);
    const y = v => BASE - (BASE - TOP) * Math.min(Math.max(v, 0), 100) / 100;
    // Cumulative upper edge of every part, or null when the sample lacks this breakdown.
    const stack = sv => {
      if (!sv) return null;
      let sum = 0;
      const tops = [];
      for (const p of parts) {
        const v = p.value(sv);
        if (!has(v)) return null;
        sum += v;
        tops.push(sum);
      }
      return tops;
    };
    const summary = sv => stack(sv) ? parts.map(p => `${p.label} ${percent(p.value(sv))}`).join(' · ') : '–';

    function row(key) {
      let r = rows.get(key);
      if (!r) {
        const label = node('span', ''), val = node('strong', 'num');
        const data = svg('g', { class: 'chart-data' }), hover = svg('g', { class: 'chart-hover' });
        const plot = svg('svg', { viewBox: `0 0 ${W} ${HH}`, role: 'img', tabindex: '0' });
        plot.append(data, hover);
        const box = node('div', 'multiple', node('div', 'multiple-head', label, val), node('div', 'plot', plot));
        r = { box, label, val, plot, data, hover };
        bindCursor(plot, () => state);
        rows.set(key, r);
        body.append(box);
      }
      return r;
    }

    function draw() {
      const win = windowMs(), gap = gapMs(), endT = samples.length ? samples[samples.length - 1].t : Date.now();
      const visible = samples.filter(s => endT - s.t <= win);
      state = { visible, endT, win };
      for (const [key, r] of rows) {
        if (!names.some(([k]) => k === key)) { r.box.remove(); rows.delete(key); }
      }
      let any = false;
      for (const [key, name] of names) {
        const r = row(key);
        r.box.hidden = hidden.has(key);
        if (r.box.hidden) continue;
        r.label.textContent = name;
        r.plot.setAttribute('aria-label', `${title}, ${name}. Arrow keys step through samples.`);
        const runs = [];
        let run = null, before = 0;
        for (const s of visible) {
          const tops = stack(s.v?.[key]);
          if (!tops) { run = null; continue; }
          if (!run || s.t - before >= gap) runs.push(run = []);
          run.push([xAt(s.t, endT, win), tops]);
          before = s.t;
        }
        any ||= runs.length > 0;
        const frag = document.createDocumentFragment();
        for (const f of [0, 50, 100]) {
          frag.append(svg('line', { x1: L, x2: W - R, y1: y(f), y2: y(f), class: 'grid' }));
          if (f === 50) continue;
          const label = svg('text', { x: L - 6, y: y(f) + 4, 'text-anchor': 'end' });
          label.textContent = percent(f);
          frag.append(label);
        }
        for (const pts of runs) {
          // A lone sample is widened so it still shows.
          const line = pts.length > 1 ? pts : [pts[0], [pts[0][0] + 2, pts[0][1]]];
          parts.forEach((p, i) => {
            const upper = line.map(([px, tops]) => `${px.toFixed(1)},${y(tops[i]).toFixed(1)}`);
            const lower = line.map(([px, tops]) => `${px.toFixed(1)},${y(i ? tops[i - 1] : 0).toFixed(1)}`).reverse();
            frag.append(svg('path', { d: `M${upper.join('L')}L${lower.join('L')}Z`, class: `area p${i + 1}` }));
          });
        }
        r.data.replaceChildren(frag);
      }
      status.textContent = names.length && names.every(([k]) => hidden.has(k)) ? 'All servers are hidden. Select one in a graph legend above.' : 'Collecting samples…';
      status.hidden = any;
      drawHover();
      if (details.open) fill();
    }

    function drawHover() {
      const { visible, endT, win } = state;
      const s = nearest(visible);
      const latest = visible[visible.length - 1];
      for (const [key, r] of rows) {
        const text = summary((s || latest)?.v?.[key]);
        r.val.textContent = s ? `${clock(s.t)} · ${text}` : text;
        r.hover.replaceChildren();
        if (!s) continue;
        const cx = xAt(s.t, endT, win);
        r.hover.append(svg('line', { x1: cx, x2: cx, y1: TOP, y2: BASE, class: hoverOwner === r.plot ? 'cross' : 'cross synced' }));
      }
    }

    function fill() {
      table.replaceChildren(node('table', '',
        node('tr', '', node('th', '', 'Time'), ...names.map(([, n]) => node('th', '', n))),
        ...state.visible.slice(-12).reverse().map(s => node('tr', '', node('td', '', clock(s.t)), ...names.map(([k]) => node('td', 'num', summary(s.v?.[k])))))));
    }
    details.addEventListener('toggle', () => details.open && fill());
    return { draw, drawHover };
  }

  // Latest load of every CPU thread, one row of cells per server; darker means busier.
  function coreMap() {
    const body = node('div', 'cores');
    const status = node('p', 'muted', 'Collecting samples…');
    into.append(node('figure', 'chart core-map', node('figcaption', '', 'Per-core load (now)'), body, status));
    function draw() {
      // Readings older than the scheduled poll interval allows are left out rather than shown as current.
      const newest = samples.length ? samples[samples.length - 1].t : Date.now();
      const rows = names.filter(([key]) => !hidden.has(key) && cores[key]?.load?.length && newest - cores[key].t < 150000);
      body.replaceChildren(...rows.map(([key, name]) => {
        const load = cores[key].load;
        const busiest = Math.max(...load);
        const grid = node('div', 'core-grid', ...load.map((v, i) => {
          const cell = node('span', 'core');
          cell.style.setProperty('--load', `${Math.min(Math.max(v, 0), 100)}%`);
          cell.title = `${name} thread ${i}: ${v}%`;
          return cell;
        }));
        grid.setAttribute('role', 'img');
        grid.setAttribute('aria-label', `${name} load per thread: ${load.map((v, i) => `${i}: ${v}%`).join(', ')}`);
        return node('div', 'core-row', node('div', 'multiple-head', node('span', '', name), node('strong', 'num', `${load.length} threads · busiest ${busiest}%`)), grid);
      }));
      status.textContent = names.length && names.every(([k]) => hidden.has(k)) ? 'All servers are hidden. Select one in a graph legend above.' : 'Collecting samples…';
      status.hidden = rows.length > 0;
    }
    return { draw, drawHover: () => {} };
  }

  // Current state of each uplink, with the error counters accumulated since the server started.
  function interfaceTable() {
    const body = node('div', 'scroll');
    const status = node('p', 'muted', 'Collecting samples…');
    into.append(node('figure', 'chart interfaces', node('figcaption', '', 'Network interfaces (now)'), body, status));
    function draw() {
      const newest = samples.length ? samples[samples.length - 1].t : Date.now();
      const fmtSpeed = mbps => !mbps ? '' : mbps >= 1000 ? `${mbps % 1000 === 0 ? mbps / 1000 : (mbps / 1000).toFixed(1)}G` : `${mbps}M`;
      const rows = names.flatMap(([key, name], i) => hidden.has(key) || !ifaces[key] || newest - ifaces[key].t >= 150000 ? []
        : ifaces[key].list.map(f => {
          const spd = fmtSpeed(f.speed);
          const stateText = [f.state || '–', spd].filter(Boolean).join(' · ');
          const tr = node('tr', '', node('td', '', node('span', `key s${i % 6 + 1}`), name), node('td', '', f.name), node('td', '', stateText),
            node('td', 'num', share(f.util)), node('td', 'num', count(f.drops)), node('td', 'num', count(f.errors)));
          const tip = [f.ip && `IP ${f.ip}`, spd && `Speed ${spd}${f.duplex ? ` ${f.duplex}` : ''}`, f.mtu && `MTU ${f.mtu}`].filter(Boolean).join(' · ');
          if (tip) tr.title = tip;
          return tr;
        }));
      body.replaceChildren(...(rows.length ? [node('table', '',
        node('tr', '', ...['Server', 'Interface', 'State', 'Use', 'Dropped', 'Errors'].map(h => node('th', '', h))), ...rows)] : []));
      status.textContent = hiddenAll() ? 'All servers are hidden. Select one in a graph legend above.' : 'Collecting samples…';
      status.hidden = rows.length > 0;
    }
    return { draw, drawHover: () => {} };
  }

  // Current readings of every graphics card, including fan speed, which is not graphed.
  function gpuTable() {
    const body = node('div', 'scroll');
    const status = node('p', 'muted', 'Collecting samples…');
    const figure = node('figure', 'chart gpus', node('figcaption', '', 'GPUs (now)'), body, status);
    into.append(figure);
    function draw() {
      figure.hidden = !names.some(([key]) => gpus[key]);
      const newest = samples.length ? samples[samples.length - 1].t : Date.now();
      const rows = names.flatMap(([key, name], i) => hidden.has(key) || !gpus[key] || newest - gpus[key].t >= 150000 ? []
        : gpus[key].list.map((g, n) => node('tr', '', node('td', '', node('span', `key s${i % 6 + 1}${n ? ' alt' : ''}`), `${name} ${g.name}`),
          node('td', 'num', percent(g.util)), node('td', 'num', percent(g.mem)), node('td', 'num', celsius(g.temp)), node('td', 'num', percent(g.fan)))));
      body.replaceChildren(...(rows.length ? [node('table', '', node('tr', '', ...['Card', 'Use', 'Memory', 'Temp', 'Fan'].map(h => node('th', '', h))), ...rows)] : []));
      status.textContent = hiddenAll() ? 'All servers are hidden. Select one in a graph legend above.' : 'No recent GPU readings.';
      status.hidden = rows.length > 0;
    }
    return { draw, drawHover: () => {} };
  }

  // The busiest containers of each server: a current value beside its recent history.
  function containerCard() {
    const measures = [
      { id: 'cpu', label: 'CPU', column: 1, format: share },
      { id: 'mem', label: 'Memory', column: 2, format: bytes },
    ];
    let measure = measures[0];
    try { measure = measures.find(m => m.id === localStorage.getItem('unraid-container-measure')) || measure; } catch { /* ignore */ }
    const buttons = measures.map(m => {
      const b = node('button', 'small', m.label);
      b.type = 'button';
      b.addEventListener('click', () => {
        measure = m;
        try { localStorage.setItem('unraid-container-measure', m.id); } catch { /* ignore */ }
        draw();
      });
      return [b, m];
    });
    const toggle = node('div', 'measure', ...buttons.map(([b]) => b));
    toggle.setAttribute('role', 'group');
    toggle.setAttribute('aria-label', 'Rank containers by');
    const note = node('p', 'muted');
    const body = node('div', 'container-groups');
    const table = node('div', 'scroll');
    const details = node('details', '', node('summary', '', 'All running containers'), table);
    const status = node('p', 'muted', 'Collecting samples…');
    into.append(node('figure', 'chart containers', node('figcaption', '', 'Top containers'), toggle, note, body, status, details));

    const SW = 200, SH = 22;
    // History line for one container; the pointer reads out the value at that time.
    function spark(points, from, to, max, series, readout, latest) {
      const plot = svg('svg', { viewBox: `0 0 ${SW} ${SH}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' });
      const x = t => SW * Math.min(Math.max((t - from) / (to - from || 1), 0), 1);
      const y = v => SH - 2 - (SH - 4) * Math.min(v / max, 1);
      const gap = to - from > 3600000 ? 900000 : 180000;
      let d = '', before = 0;
      for (const p of points) {
        const v = p[measure.column];
        if (!has(v)) { before = 0; continue; }
        const joined = before && p[0] - before < gap;
        // A lone reading is drawn as a short dash so it still shows.
        d += `${joined ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(v).toFixed(1)}${joined ? '' : 'h0.1'}`;
        before = p[0];
      }
      if (d) plot.append(svg('path', { d, class: `line ${series}`, 'vector-effect': 'non-scaling-stroke' }));
      plot.addEventListener('pointermove', e => {
        const box = plot.getBoundingClientRect();
        if (!box.width || !points.length) return;
        const t = from + (to - from) * (e.clientX - box.left) / box.width;
        const p = points.reduce((a, b) => Math.abs(b[0] - t) < Math.abs(a[0] - t) ? b : a);
        readout.textContent = `${clock(p[0])} · ${measure.format(p[measure.column])}`;
      });
      plot.addEventListener('pointerleave', () => { readout.textContent = latest; });
      return plot;
    }

    function draw() {
      for (const [b, m] of buttons) b.setAttribute('aria-pressed', String(m === measure));
      const span = containers?.window || Math.min(Math.max(windowSec, 300), 86400);
      note.textContent = `${measure.id === 'cpu' ? 'CPU is a share of one thread, so it can pass 100%.' : 'Memory in use by each container.'} History covers the last ${span >= 3600 ? `${Math.round(span / 3600)}h` : `${Math.round(span / 60)}m`}; lines share one scale per server.`;
      const groups = (containers?.servers || []).filter(s => !hidden.has(s.key));
      body.replaceChildren(...groups.map(s => {
        const i = Math.max(0, names.findIndex(([k]) => k === s.key));
        const top = [...s.list].sort((a, b) => (b[measure.id] ?? 0) - (a[measure.id] ?? 0)).slice(0, TOP);
        const series = top.map(c => s.series[c.name] || []);
        const max = Math.max(measure.id === 'cpu' ? 1 : 1e6, ...top.map(c => c[measure.id] ?? 0), ...series.flatMap(p => p.map(q => q[measure.column] ?? 0)));
        const rows = top.map((c, n) => {
          const latest = measure.format(c[measure.id]);
          const value = node('strong', 'num', latest);
          const label = node('span', 'container-name', c.name);
          const row = node('div', 'container-row', label,
            spark(series[n], containers.now - span * 1000, containers.now, max, `s${i % 6 + 1}`, value, latest), value);
          row.title = `${c.name}: CPU ${share(c.cpu)}, memory ${bytes(c.mem)} (${share(c.mem_pct)}), network ${bytes(c.rx)} in / ${bytes(c.tx)} out`;
          return row;
        });
        return node('div', 'container-group', node('div', 'multiple-head', node('span', '', node('span', `key s${i % 6 + 1}`), s.name),
          node('strong', 'num', `${s.list.length} running · scale ${measure.format(max)}`)), ...rows);
      }));
      status.textContent = hiddenAll() ? 'All servers are hidden. Select one in a graph legend above.' : containers ? 'No container readings yet.' : 'Collecting samples…';
      status.hidden = groups.length > 0;
      if (details.open) fill();
    }

    function fill() {
      const all = (containers?.servers || []).filter(s => !hidden.has(s.key))
        .flatMap(s => s.list.map(c => ({ ...c, server: s.name })))
        .sort((a, b) => (b[measure.id] ?? 0) - (a[measure.id] ?? 0));
      table.replaceChildren(node('table', '',
        node('tr', '', ...['Server', 'Container', 'CPU', 'Memory', 'Net in', 'Net out', 'Disk read', 'Disk written'].map(h => node('th', '', h))),
        ...all.map(c => node('tr', '', node('td', '', c.server), node('td', '', c.name), node('td', 'num', share(c.cpu)),
          ...[c.mem, c.rx, c.tx, c.read, c.write].map(v => node('td', 'num', bytes(v)))))));
    }
    details.addEventListener('toggle', () => details.open && fill());
    return { draw, drawHover: () => {} };
  }

  let containerChart = null;
  charts = [
    inGroup('usage', () => chart('CPU usage', v => v?.cpu ?? null, percent, 100)),
    inGroup('usage', () => stacked('CPU time: user and system', [
      { label: 'User', value: v => v.cpu_user },
      { label: 'System', value: v => v.cpu_sys },
    ])),
    inGroup('usage', coreMap),
    inGroup('usage', () => chart('CPU power', v => v?.power ?? null, watts, 0, 20)),
    inGroup('usage', () => chart('UPS power', null, watts, 0, 50, null, optionalServerSeries(v => v?.ups_power ?? null))),
    inGroup('usage', () => chart('Memory usage', v => v?.mem ?? null, percent, 100)),
    inGroup('usage', () => stacked('Memory breakdown', [
      { label: 'In use', value: v => v.mem },
      { label: 'Reclaimable cache', value: v => v.mem_cache },
    ])),
    inGroup('usage', () => chart('Swap usage', null, percent, 100, 0, null, optionalServerSeries(v => v?.swap ?? null))),
    inGroup('usage', () => chart('GPU usage', null, percent, 100, 0, null, gpuSeries('util'))),
    inGroup('usage', () => chart('GPU memory', null, percent, 100, 0, null, gpuSeries('mem'))),
    inGroup('usage', gpuTable),
    inGroup('temperature', () => chart('Hottest disk temp', v => v?.disk_temp ?? null, celsius, 0, 60, diskLines)),
    inGroup('temperature', () => chart('CPU temperature', v => v?.cpu_temp ?? null, celsius, 0, 80, cpuLines)),
    inGroup('temperature', () => chart('GPU temperature', null, celsius, 0, 80, null, gpuSeries('temp'))),
    inGroup('network', () => chart('Network RX (in)', v => v?.rx ?? null, rate, 0, 1000)),
    inGroup('network', () => chart('Network TX (out)', v => v?.tx ?? null, rate, 0, 1000)),
    inGroup('network', () => chart('Dropped packets', v => v?.net_drops ?? null, perMinute, 0, 10)),
    inGroup('network', () => chart('Network errors', v => v?.net_errors ?? null, perMinute, 0, 10)),
    inGroup('network', () => chart('Busiest link use', v => v?.link_util ?? null, share, 0, 1)),
    inGroup('network', interfaceTable),
    inGroup('containers', () => (containerChart = containerCard())),
  ];

  function redraw(force = false) {
    if (!force && (!chartsVisible || !inViewport)) {
      dirty = true;
      return;
    }
    dirty = false;
    for (const c of charts) c.draw();
  }

  if (typeof IntersectionObserver !== 'undefined') {
    const io = new IntersectionObserver(entries => {
      const seen = entries.some(e => e.isIntersecting);
      inViewport = seen;
      if (seen && dirty && chartsVisible) redraw(true);
    }, { rootMargin: '120px' });
    io.observe(host);
  }

  // Sliding active pill behind the segmented time-range buttons.
  const thumbs = new Map();
  function syncThumb(segmented) {
    if (!segmented) return;
    const active = segmented.querySelector('button[aria-pressed="true"]');
    if (!active || !active.offsetWidth) return;
    let thumb = thumbs.get(segmented);
    if (!thumb) {
      thumb = node('span', 'seg-thumb');
      thumb.setAttribute('aria-hidden', 'true');
      segmented.prepend(thumb);
      thumbs.set(segmented, thumb);
    }
    thumb.style.width = `${active.offsetWidth}px`;
    thumb.style.transform = `translateX(${active.offsetLeft}px)`;
  }
  const syncRangeThumb = () => { syncThumb(rangeHost); syncThumb(categoryHost); };

  // Show every group under its heading, or just one.
  function applyView() {
    host.dataset.view = view;
    document.body.dataset.view = view;
    for (const [id, g] of Object.entries(groups)) g.section.hidden = view !== 'all' && view !== id;
    for (const b of categoryHost?.querySelectorAll('button[data-category]') || []) {
      b.setAttribute('aria-pressed', String(b.dataset.category === view));
    }
    syncRangeThumb();
  }
  applyView();
  if (categoryHost) {
    categoryHost.addEventListener('click', e => {
      const btn = e.target.closest('button[data-category]');
      if (!btn || btn.dataset.category === view) return;
      const wasServers = view === 'servers';
      view = btn.dataset.category;
      try { localStorage.setItem('unraid-graph-view', view); } catch { /* ignore */ }
      applyView();
      // Graphs are not polled while only the servers show, so catch up when they come back.
      if (wasServers && view !== 'servers') { pollLive(true); loadContainers(false); }
    });
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(syncRangeThumb).observe(categoryHost);
    requestAnimationFrame(syncRangeThumb);
  }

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
      syncRangeThumb();
      loadRange();
      containers = null;
      containerChart.draw();
      loadContainers(true);
    });
    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(syncRangeThumb).observe(rangeHost);
    }
    requestAnimationFrame(syncRangeThumb);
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
    host.classList.add('charts-loading');
    try {
      const data = await fetchMetrics(`window=${reqWindow}&cached=1`);
      if (seq !== rangeSeq) return;
      if (Array.isArray(data.names) && data.names.length) names = data.names;
      samples = Array.isArray(data.samples) ? data.samples : [];
      cores = data.cores || {};
      ifaces = data.ifaces || {};
      gpus = data.gpus || {};
      redraw(true);
    } catch {
      // Fall back to next live poll.
    } finally {
      if (seq === rangeSeq) host.classList.remove('charts-loading');
    }
  }

  // Incremental live poll every 5s; merges into current range and ignores responses from an earlier range.
  async function pollLive(force) {
    if (liveBusy || (!force && (document.hidden || !chartsVisible || view === 'servers'))) return;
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
      cores = data.cores || {};
      ifaces = data.ifaces || {};
      gpus = data.gpus || {};
      lastLiveAt = Date.now();
      redraw(force);
    } catch {
      // Next poll tries again; a gap shows in the line.
    } finally {
      liveBusy = false;
    }
  }

  // Container readings come from their own request, since collecting them takes a few seconds.
  let containerSeq = 0;
  let containersBusy = false;
  async function loadContainers(force, cached) {
    if (!fetchContainers || (!force && (containersBusy || document.hidden || !chartsVisible || view === 'servers'))) return;
    const seq = ++containerSeq;
    containersBusy = true;
    try {
      const data = await fetchContainers(`window=${windowSec}${cached ? '&cached=1' : ''}`);
      if (seq !== containerSeq) return;
      containers = data;
      if (chartsVisible) containerChart.draw();
      else dirty = true;
    } catch {
      // The next poll tries again.
    } finally {
      if (seq === containerSeq) containersBusy = false;
    }
  }

  redraw(true);
  loadContainers(true, true).then(() => loadContainers(false));
  setInterval(() => loadContainers(false), CONTAINERS_EVERY);
  // Instant initial paint from server-side metrics-history.php, followed by live 5s updates.
  loadRange().then(() => pollLive(true));
  setInterval(() => pollLive(false), EVERY);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && chartsVisible && view !== 'servers' && Date.now() - lastLiveAt >= EVERY) {
      pollLive(false);
    }
  });

  return {
    setVisible(shown) {
      const wasHidden = !chartsVisible;
      chartsVisible = Boolean(shown);
      if (chartsVisible) {
        requestAnimationFrame(syncRangeThumb);
        if (dirty) redraw(true);
        if (wasHidden && Date.now() - lastLiveAt > EVERY) pollLive(false);
        if (wasHidden) loadContainers(false);
      }
    },
    setThresholds(t, byServer = {}) {
      if (JSON.stringify([t, byServer]) === JSON.stringify([limits, overrides])) return;
      limits = { ...t };
      overrides = { ...byServer };
      redraw(true);
    },
    exportCsv() {
      const win = windowMs();
      const endT = samples.length ? samples[samples.length - 1].t : Date.now();
      const visible = samples.filter(s => endT - s.t <= win);
      const cards = Math.max(0, ...Object.values(gpus).map(g => g.list.length));
      const gpuCols = [...Array(cards).keys()].flatMap(n => [`gpu${n}_util`, `gpu${n}_mem`, `gpu${n}_temp`]);
      const rows = ['timestamp,server,cpu_pct,mem_pct,swap_pct,rx_bps,tx_bps,disk_temp_c,cpu_temp_c,cpu_power_w,ups_power_w,cpu_user_pct,cpu_system_pct,mem_cache_pct,net_drops_per_min,net_errors_per_min,link_use_pct' + gpuCols.map(k => `,${k}`).join('')];
      const esc = v => (v === null || v === undefined ? '' : String(v));
      for (const s of visible) {
        const iso = new Date(s.t).toISOString();
        for (const [k, name] of names) {
          const v = s.v?.[k];
          if (!v) continue;
          rows.push([iso, `"${String(name).replace(/"/g, '""')}"`, esc(v.cpu), esc(v.mem), esc(v.swap), esc(v.rx), esc(v.tx), esc(v.disk_temp), esc(v.cpu_temp), esc(v.power), esc(v.ups_power), esc(v.cpu_user), esc(v.cpu_sys), esc(v.mem_cache), esc(v.net_drops), esc(v.net_errors), esc(v.link_util), ...gpuCols.map(k => esc(v[k]))].join(','));
        }
      }
      return { csv: rows.join('\n') + '\n', label: windowSec > 86400 ? `${Math.round(windowSec / 86400)}d` : windowSec >= 3600 ? `${Math.round(windowSec / 3600)}h` : `${Math.round(windowSec / 60)}m`, count: rows.length - 1 };
    },
  };
}
