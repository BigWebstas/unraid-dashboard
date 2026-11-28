'use strict';
import { el, bytes, noteDomId, downloadFile, request } from './js/dom.js';
import { initModals } from './js/modals.js';
import { initDesktopAlerts, pushDesktopNotifications, renderFleetSummary, renderAlerts } from './js/alerts.js';
import { serverCard } from './js/cards.js';

const csrf = document.querySelector('meta[name=csrf]')?.content || '';
const isReadOnly = document.body.dataset.readonly === '1';
// Strip ?token=... from the address bar immediately so it does not linger in browser history.
if (location.search.includes('token=')) {
  const u = new URL(location.href);
  u.searchParams.delete('token');
  try { history.replaceState(null, '', u.pathname + u.search + u.hash); } catch { /* ignore */ }
}
const root = document.getElementById('servers');
const fleetBox = document.getElementById('fleet');
const alertsBox = document.getElementById('alerts');
const msg = document.getElementById('message');
const aiOpenBtn = document.getElementById('ai-open');
const webhookTestBtn = document.getElementById('webhook-test');
const refreshRateSel = document.getElementById('refresh-rate');
const fleetSearch = document.getElementById('fleet-search');
const fleetResults = document.getElementById('fleet-results');

const open = new Set();
const dockerFilter = new Map();
const noteFilter = new Map();
const RATE_KEY = 'unraid-refresh-ms';
const THEME_KEY = 'unraid-theme';

let thresholds = { disk_temp_warn: 45, disk_temp_crit: 55, cache_temp_warn: 55, cache_temp_crit: 65 };
let aiInfo = { enabled: false, auto_triage: false, provider: '', model: '' };
let maintenance = {};
let lastServers = [];
let lastAlerts = [];
let refreshTimer = null;
let autoTriaging = false;
const autoTriageTried = new Map();
let active = true, loading = false, again = false;

function say(text, bad) {
  msg.textContent = text;
  msg.className = bad ? 'bad' : '';
  msg.hidden = !text;
}

async function postAction(payload, prefix, label) {
  say(`${prefix}${label} requested…`);
  try {
    const r = await request('api.php', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify(payload),
    });
    say(r.message);
  } catch (e) {
    say(`${prefix}${label} failed: ${e.message}`, true);
  }
  load(true);
}

const act = (s, payload, label) => postAction({ server: s.key, ...payload }, `${s.name}: `, label);
const actGlobal = (payload, label) => postAction(payload, '', label);

function jumpToNotification(serverKey, noteId, category) {
  const detailsKey = `${serverKey}-alerts`;
  open.add(detailsKey);
  const details = document.querySelector(`details[data-key="${detailsKey}"]`);
  if (details) details.open = true;
  const targetFilter = category ? `cat:${category}` : '';
  if (targetFilter && noteFilter.get(serverKey) !== targetFilter) {
    const pill = document.querySelector(`[data-note-filter="${serverKey}:${targetFilter}"]`);
    if (pill) pill.click();
  }
  setTimeout(() => {
    const row = document.getElementById(noteDomId(serverKey, noteId));
    if (!row) return;
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    row.classList.remove('flash');
    void row.offsetWidth;
    row.classList.add('flash');
  }, 30);
}

const modals = initModals({ csrf, say, act, postAction, getAiInfo: () => aiInfo });

const sharedCtx = {
  open,
  dockerFilter,
  noteFilter,
  ask: modals.ask,
  openLogs: modals.openLogs,
  openSyslogs: modals.openSyslogs,
  openContainerDetails: modals.openContainerDetails,
  act,
  actGlobal,
  postAction,
  jumpToNotification,
  getAiInfo: () => aiInfo,
  getThresholds: () => thresholds,
  getMaintenance: () => maintenance,
};

async function maybeAutoTriage(servers) {
  if (isReadOnly || !aiInfo.enabled || !aiInfo.auto_triage || autoTriaging) return;
  const now = Date.now();
  const untriaged = [];
  for (const s of servers || []) {
    for (const n of s.sections?.notifications?.list || []) {
      if (n.ai) continue;
      const k = `${s.key}|${n.id}`;
      if (now - (autoTriageTried.get(k) || 0) >= 5 * 60 * 1000) untriaged.push(k);
    }
  }
  if (!untriaged.length) return;
  for (const k of untriaged) autoTriageTried.set(k, now);
  autoTriaging = true;
  const prov = aiInfo.provider ? aiInfo.provider[0].toUpperCase() + aiInfo.provider.slice(1) : 'AI';
  say(`Auto-triaging ${untriaged.length} new notification${untriaged.length === 1 ? '' : 's'} (${prov})…`);
  try {
    const r = await request('api.php', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify({ action: 'ai_triage', auto: true }),
    });
    say(r.message);
    load(true);
  } catch (e) {
    say(`Auto AI triage (${prov}) failed: ${e.message}`, true);
  } finally {
    autoTriaging = false;
  }
}

async function load(afterAction, opts = {}) {
  if (loading) { again ||= afterAction === true; return; }
  loading = true;
  const flag = active ? '1' : '0';
  active = false;
  const params = new URLSearchParams({ active: flag });
  if (opts.cached) params.set('cached', '1');
  if (opts.force || afterAction === true) params.set('force', '1');
  let triggerLiveFollowup = false;
  try {
    const data = await request(`api.php?${params.toString()}`);
    if (data.thresholds) thresholds = data.thresholds;
    if (data.ai) aiInfo = data.ai;
    maintenance = data.maintenance && typeof data.maintenance === 'object' ? data.maintenance : {};
    if (aiOpenBtn) aiOpenBtn.hidden = !aiInfo.enabled || isReadOnly;
    if (webhookTestBtn) webhookTestBtn.hidden = !(data.webhooks > 0) || isReadOnly;
    const alerts = Array.isArray(data.alerts) ? data.alerts : [];
    lastServers = data.servers || [];
    lastAlerts = alerts;
    renderFleetSummary(fleetBox, lastServers, lastAlerts, thresholds);
    renderAlerts(alertsBox, alerts, lastServers, sharedCtx);
    pushDesktopNotifications(alerts);
    root.replaceChildren(...lastServers.map(s => serverCard(s, sharedCtx)));
    const stamp = new Date(data.time * 1000).toLocaleTimeString();
    document.getElementById('updated').textContent = data.cached ? `Cached ${stamp} · refreshing…` : `Updated ${stamp}`;
    maybeAutoTriage(lastServers);
    if (opts.cached && data.cached && (Date.now() / 1000 - data.time) > 12) {
      triggerLiveFollowup = true;
    }
  } catch (e) {
    document.getElementById('updated').textContent = `Refresh failed: ${e.message}`;
  } finally {
    loading = false;
    if (again) { again = false; load(true); }
    else if (triggerLiveFollowup) { load(false, { force: true }); }
  }
}

// Global fleet search (/ or Ctrl+K)
function searchFleet(raw) {
  const q = raw.trim().toLowerCase();
  if (!q) { fleetResults.hidden = true; fleetResults.replaceChildren(); return; }
  const hits = [];
  const push = (kind, srv, label, sub, jump) => { if (hits.length < 24) hits.push({ kind, srv, label, sub, jump }); };
  for (const s of lastServers) {
    const d = s.sections || {};
    for (const c of d.docker?.containers || []) {
      const name = c.names[0].replace(/^\//, '');
      if (name.toLowerCase().includes(q) || (c.status || '').toLowerCase().includes(q) || (c.image || '').toLowerCase().includes(q)) {
        push('Docker', s.name, name, c.status, () => {
          dockerFilter.set(s.key, name);
          open.add(`${s.key}-docker`);
          root.replaceChildren(...lastServers.map(srv => serverCard(srv, sharedCtx)));
          document.querySelector(`details[data-key="${s.key}-docker"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        });
      }
    }
    for (const v of d.vms?.domains || []) {
      if ((v.name || '').toLowerCase().includes(q)) {
        push('VM', s.name, v.name, v.state, () => {
          open.add(`${s.key}-vms`);
          const det = document.querySelector(`details[data-key="${s.key}-vms"]`);
          if (det) { det.open = true; det.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
        });
      }
    }
    for (const sh of d.shares || []) {
      if ((sh.name || '').toLowerCase().includes(q)) {
        push('Share', s.name, sh.name, `${bytes(sh.free)} free`, () => {
          open.add(`${s.key}-shares`);
          const det = document.querySelector(`details[data-key="${s.key}-shares"]`);
          if (det) { det.open = true; det.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
        });
      }
    }
    for (const dk of [...(d.array?.parities || []), ...(d.array?.disks || []), ...(d.array?.caches || [])]) {
      if ((dk.name || '').toLowerCase().includes(q)) {
        push('Disk', s.name, dk.name, dk.temp ? `${dk.temp}°C` : 'spun down', () => {
          open.add(`${s.key}-disks`);
          const det = document.querySelector(`details[data-key="${s.key}-disks"]`);
          if (det) { det.open = true; det.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
        });
      }
    }
    for (const n of d.notifications?.list || []) {
      const text = `${n.subject || ''} ${n.title || ''} ${n.description || ''} ${n.ai?.category || ''}`.toLowerCase();
      if (text.includes(q)) {
        push('Alert', s.name, n.subject || n.title || 'Notification', n.ai?.category || n.importance, () => jumpToNotification(s.key, n.id, n.ai?.category || ''));
      }
    }
  }
  fleetResults.hidden = false;
  if (!hits.length) {
    fleetResults.replaceChildren(el('div', 'muted search-empty', 'No matches across servers.'));
    return;
  }
  fleetResults.replaceChildren(...hits.map(h => {
    const b = el('button', 'search-hit', el('span', 'pill ai-cat', h.kind), ' ', el('strong', '', `${h.srv}: ${h.label}`), h.sub ? el('span', 'muted', ` · ${h.sub}`) : null);
    b.type = 'button';
    b.addEventListener('click', () => { fleetResults.hidden = true; fleetSearch.value = ''; h.jump(); });
    return b;
  }));
}

fleetSearch.addEventListener('input', () => searchFleet(fleetSearch.value));
fleetSearch.addEventListener('keydown', e => { if (e.key === 'Escape') { fleetSearch.value = ''; fleetResults.hidden = true; fleetSearch.blur(); } });
document.addEventListener('click', e => { if (!e.target.closest('.search-wrap')) fleetResults.hidden = true; });
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); fleetSearch.focus(); fleetSearch.select(); }
  else if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) && !document.querySelector('dialog[open]')) { e.preventDefault(); fleetSearch.focus(); }
});

// Auto-refresh interval
function applyRefreshRate(ms) {
  if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
  if (ms > 0) refreshTimer = setInterval(() => { if (!document.hidden) load(); }, ms);
}
try {
  const savedRate = localStorage.getItem(RATE_KEY);
  if (savedRate !== null && [...refreshRateSel.options].some(o => o.value === savedRate)) refreshRateSel.value = savedRate;
} catch { /* ignore */ }
refreshRateSel.addEventListener('change', () => {
  const ms = Number(refreshRateSel.value);
  try { localStorage.setItem(RATE_KEY, String(ms)); } catch { /* ignore */ }
  applyRefreshRate(ms);
});
applyRefreshRate(Number(refreshRateSel.value));

// Theme toggle (auto / dark / light)
const themeBtn = document.getElementById('theme-toggle');
function applyTheme(mode) {
  const m = ['auto', 'dark', 'light'].includes(mode) ? mode : 'auto';
  if (m === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.dataset.theme = m;
  if (themeBtn) themeBtn.textContent = `Theme: ${m}`;
}
let currentTheme = 'auto';
try { currentTheme = localStorage.getItem(THEME_KEY) || 'auto'; } catch { /* ignore */ }
applyTheme(currentTheme);
if (themeBtn) {
  themeBtn.addEventListener('click', () => {
    const order = ['auto', 'dark', 'light'];
    currentTheme = order[(order.indexOf(currentTheme) + 1) % order.length];
    try { localStorage.setItem(THEME_KEY, currentTheme); } catch { /* ignore */ }
    applyTheme(currentTheme);
  });
}

webhookTestBtn.addEventListener('click', () => modals.ask('Send a test message to all configured webhooks?', () => actGlobal({ action: 'test_webhooks' }, 'Test webhooks')));
initDesktopAlerts(document.getElementById('notify-toggle'), say);
document.getElementById('refresh').addEventListener('click', () => { active = true; load(false, { force: true }); });
for (const type of ['pointerdown', 'keydown']) document.addEventListener(type, () => { active = true; });

const chartApi = window.startCharts(document.getElementById('charts'), document.getElementById('range'), qs => request(`api.php?view=metrics&${qs}`));
document.getElementById('metrics-export').addEventListener('click', () => {
  const { csv, label, count } = chartApi.exportCsv();
  if (!count) { say('No chart samples to export yet.', true); return; }
  downloadFile(`unraid-metrics-${label}.csv`, csv, 'text/csv');
});
load(false, { cached: true });
