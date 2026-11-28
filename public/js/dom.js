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

export function meter(label, pct, detail) {
  const bar = el('meter');
  bar.min = 0; bar.max = 100; bar.high = 85; bar.optimum = 0; bar.low = 70;
  bar.value = pct || 0;
  return el('div', 'meter', el('span', '', label), bar, el('span', 'num', detail ?? `${Math.round(pct)}%`));
}

export function section(openSet, key, title, badge, bad, body) {
  const d = el('details', '', el('summary', '', title, el('span', bad ? 'badge bad' : 'badge', badge)), body);
  d.dataset.key = key;
  d.open = openSet.has(key);
  d.addEventListener('toggle', () => d.open ? openSet.add(key) : openSet.delete(key));
  return d;
}

export function table(head, rows) {
  const t = el('table', '', el('tr', '', ...head.map(h => el('th', '', h))));
  for (const r of rows) t.append(el('tr', r.bad ? 'bad' : r.warn ? 'warn' : '', ...r.cells.map(c => el('td', '', c))));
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
