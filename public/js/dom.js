'use strict';

export const PRIO_RANK = { critical: 0, action_needed: 1, monitor: 2, noise: 3 };
export const PRIO_LABEL = { critical: 'critical', action_needed: 'action needed', monitor: 'monitor', noise: 'noise' };

// All server-supplied text goes through textContent, never innerHTML.
export function el(tag, cls, ...kids) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  n.append(...kids.filter(k => k !== null && k !== undefined && k !== false));
  return n;
}

export function bytes(kb) {
  let v = Number(kb);
  if (!Number.isFinite(v)) return '–';
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  return `${v.toFixed(v < 10 && i ? 1 : 0)} ${units[i]}`;
}

export function bytesExact(b) {
  let v = Number(b);
  if (!Number.isFinite(v) || v < 0) return '–';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  return `${v.toFixed(v < 10 && i ? 1 : 0)} ${units[i]}`;
}

export function since(iso) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (!Number.isFinite(s)) return '–';
  const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600);
  return d ? `${d}d ${h}h` : `${h}h ${Math.floor(s % 3600 / 60)}m`;
}

export function untilClock(unixSec) {
  return new Date(unixSec * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// Maintenance set far in the future means "until turned off".
export function maintText(until) {
  return until - Date.now() / 1000 > 365 * 86400 ? 'until turned off' : `til ${untilClock(until)}`;
}

export function durationText(sec) {
  const s = Number(sec);
  if (!Number.isFinite(s) || s <= 0) return '–';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}

export function speedText(raw) {
  if (!raw || raw === '0') return '–';
  const n = Number(raw);
  if (!Number.isFinite(n)) return String(raw);
  const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
  let v = n, i = 0;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  return `${v.toFixed(v < 10 && i ? 1 : 0)} ${units[i]}`;
}

export function safeHttpUrl(u) {
  return typeof u === 'string' && /^https?:\/\//i.test(u.trim()) ? u.trim() : null;
}

export function noteDomId(serverKey, noteId) {
  return `note-${serverKey}-${String(noteId).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
}

export function debounce(fn, ms = 80) {
  let t = 0;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => { t = 0; fn(...args); }, ms);
  };
}

// Highlight matching substrings with <mark> safely via text nodes (never innerHTML).
export function highlightText(text, query) {
  const s = String(text ?? '');
  const q = String(query ?? '').trim();
  if (!q) return document.createTextNode(s);
  const frag = document.createDocumentFragment();
  const lower = s.toLowerCase();
  const needle = q.toLowerCase();
  let pos = 0;
  while (pos < s.length) {
    const idx = lower.indexOf(needle, pos);
    if (idx === -1) { frag.append(s.slice(pos)); break; }
    if (idx > pos) frag.append(s.slice(pos, idx));
    frag.append(el('mark', '', s.slice(idx, idx + needle.length)));
    pos = idx + needle.length;
  }
  return frag;
}

export function skeletonLines(count = 4) {
  const widths = [92, 78, 86, 64, 88, 72];
  return el('div', 'skeleton-stack', ...Array.from({ length: count }, (_, i) => {
    const line = el('div', 'skeleton-line');
    line.style.width = `${widths[i % widths.length]}%`;
    return line;
  }));
}

export function skeletonFleet(count = 6) {
  return Array.from({ length: count }, () => el('div', 'fleet-tile skeleton-tile',
    el('span', 'skeleton-line sk-sm'),
    el('span', 'skeleton-line sk-lg'),
    el('span', 'skeleton-line sk-md')));
}

export function skeletonCard() {
  return el('article', 'card-skeleton',
    el('div', 'skeleton-line sk-head'),
    el('div', 'skeleton-line sk-bar'),
    el('div', 'skeleton-line sk-bar'),
    el('div', 'skeleton-line sk-md'),
    el('div', 'skeleton-line sk-sm'));
}

function bar(pct, low = 70, high = 85) {
  const v = Math.max(0, Math.min(100, Number(pct) || 0));
  const hi = Math.max(low, high);
  const level = v >= hi ? 'level-bad' : v >= low ? 'level-warn' : 'level-ok';
  const m = el('meter', level);
  m.min = 0; m.max = 100; m.optimum = 0; m.low = low; m.high = hi;
  m.value = v;
  return m;
}

export function meter(label, pct, detail, warn, crit, meterKey) {
  const m = bar(pct, warn, crit);
  if (meterKey) m.dataset.meterKey = meterKey;
  return el('div', 'meter', el('span', '', label), m, el('span', 'num', detail ?? `${Math.round(pct)}%`));
}

// Compact fill bar for a table cell.
export function usage(pct, warn, crit) {
  const m = bar(pct, warn, crit);
  m.setAttribute('aria-label', `${Math.round(pct)}% used`);
  return el('span', 'usage', m, el('span', `num ${pct >= crit ? 'bad' : pct >= warn ? 'warn' : ''}`, `${Math.round(pct)}%`));
}

// Animated progress bar for an active parity check.
export function parityBar(pct, paused) {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  const fill = el('span', paused ? 'parity-fill paused' : 'parity-fill');
  fill.style.width = `${clamped}%`;
  const track = el('div', 'parity-progress', fill);
  track.setAttribute('role', 'progressbar');
  track.setAttribute('aria-valuemin', '0');
  track.setAttribute('aria-valuemax', '100');
  track.setAttribute('aria-valuenow', String(Math.round(clamped)));
  track.setAttribute('aria-label', `Parity check ${Math.round(clamped)}%`);
  return track;
}

// Severity shown as a shape as well as a color.
export function flag(level) {
  const f = el('span', `flag ${level}`, level === 'bad' ? '✖' : '▲');
  f.setAttribute('role', 'img');
  f.setAttribute('aria-label', level === 'bad' ? 'Problem' : 'Warning');
  f.title = level === 'bad' ? 'Problem' : 'Warning';
  return f;
}

// Solid state or spinning? Array and pool drives report `rotational`, SMART drives a `type`.
export function isSsd(disk, fallback) {
  if (typeof disk.rotational === 'boolean') return !disk.rotational;
  if (disk.type) return /ssd|nvme/i.test(disk.type);
  return fallback;
}

export function diskLimits(t, ssd) {
  return ssd ? [t.cache_temp_warn ?? 55, t.cache_temp_crit ?? 65] : [t.disk_temp_warn ?? 45, t.disk_temp_crit ?? 55];
}

// A limit of 0 turns that level off.
export function tempText(temp, warn, crit) {
  const t = Math.round(temp);
  const level = crit && temp >= crit ? 'bad' : warn && temp >= warn ? 'warn' : '';
  return el('span', `num temp ${level || 'ok'}`, level ? `${level === 'bad' ? '✖' : '▲'} ${t}°C` : `${t}°C`);
}

// forced: show open without remembering it (used by the problems-only view).
export function section(openSet, key, title, badge, bad, body, forced) {
  const d = el('details', '', el('summary', '', title, el('span', bad ? 'badge bad' : 'badge', bad ? `▲ ${badge}` : badge)), body);
  d.dataset.key = key;
  d.querySelector('summary').dataset.fk = title;
  d.open = forced || openSet.has(key);
  if (!forced) d.addEventListener('toggle', () => { if (d.isConnected) { if (d.open) openSet.add(key); else openSet.delete(key); } });
  return d;
}

export function table(head, rows) {
  const t = el('table', '', el('tr', '', ...head.map(h => el('th', '', h))));
  for (const r of rows) {
    const level = r.bad ? 'bad' : r.warn ? 'warn' : '';
    const tr = el('tr', level, ...r.cells.map((c, i) => el('td', '', i === 0 && level ? el('span', 'flagged', flag(level), el('span', '', c)) : c)));
    if (r.key) tr.dataset.row = r.key;
    t.append(tr);
  }
  return el('div', 'scroll', t);
}

export function downloadFile(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const embedToken = document.querySelector('meta[name=auth-token]')?.content || '';

export async function request(url, options = {}) {
  const headers = new Headers(options.headers || {});
  if (embedToken) headers.set('X-Auth-Token', embedToken);
  const r = await fetch(url, { ...options, headers });
  if (r.status === 401) {
    if (!embedToken) location.reload();
    throw new Error(embedToken ? 'Invalid embed token' : 'Signed out');
  }
  const body = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if (!r.ok) throw new Error(body.error);
  return body;
}
