'use strict';
import { el, bytes, noteDomId, downloadFile, request } from './js/dom.js?v=1.6.0';
import { initModals } from './js/modals.js?v=1.6.0';
import { initDesktopAlerts, pushDesktopNotifications, renderFleetSummary, renderAlerts } from './js/alerts.js?v=1.6.0';
import { serverCard, pinnedStrip } from './js/cards.js?v=1.6.0';
import { stored, store, persistedSet, toast, wirePopup, rowMenuOpen, keepUiState, applyBusy, markBusy } from './js/ui.js?v=1.6.0';

const csrf = document.querySelector('meta[name=csrf]')?.content || '';
const isReadOnly = document.body.dataset.readonly === '1';
// Strip ?token=... from the address bar immediately so it does not linger in browser history.
if (location.search.includes('token=')) {
  const u = new URL(location.href);
  u.searchParams.delete('token');
  try { history.replaceState(null, '', u.pathname + u.search + u.hash); } catch { /* ignore */ }
}
const root = document.getElementById('servers');
const pinsBox = document.getElementById('pins');
const fleetBox = document.getElementById('fleet');
const alertsBox = document.getElementById('alerts');
const staleBox = document.getElementById('stale');
const aiOpenBtn = document.getElementById('ai-open');
const webhookTestBtn = document.getElementById('webhook-test');
const refreshRateSel = document.getElementById('refresh-rate');
const fleetSearch = document.getElementById('fleet-search');
const fleetResults = document.getElementById('fleet-results');

const open = persistedSet('unraid-open-sections');
const dockerFilter = new Map();
const noteFilter = new Map();
const noteSelected = new Map();
const pins = persistedSet('unraid-pins');
const RATE_KEY = 'unraid-refresh-ms';
const THEME_KEY = 'unraid-theme';

let thresholds = { disk_temp_warn: 45, disk_temp_crit: 55, cache_temp_warn: 55, cache_temp_crit: 65, disk_temp_rise: 8, cpu_temp_warn: 80, cpu_temp_crit: 90, array_warn: 85, array_crit: 95 };
let serverThresholds = {};
let problemsOnly = stored('unraid-problems-only', false) === true;
let failures = 0, dataTime = 0, renderPending = false;
let aiInfo = { enabled: false, auto_triage: false, auto_suggest: false, provider: '', model: '' };
let maintenance = {};
let lastServers = [];
let lastAlerts = [];
let refreshTimer = null;
let autoTriaging = false;
let suggesting = false;
const suggestTried = new Map();
const autoTriageTried = new Map();
let active = true, loading = false, again = false;

function say(text, bad) {
  if (text) toast(text, { bad });
}

async function postAction(payload, prefix, label) {
  const note = toast(`${prefix}${label} requested…`, { sticky: true });
  const release = markBusy();
  try {
    const r = await request('api.php', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify(payload),
    });
    note.update(r.message);
  } catch (e) {
    note.update(`${prefix}${label} failed: ${e.message}`, true);
  } finally {
    release();
  }
  load(true);
}

const act = (s, payload, label) => postAction({ server: s.key, ...payload }, `${s.name}: `, label);
const actGlobal = (payload, label) => postAction(payload, '', label);

function jumpToNotification(serverKey, noteId, category) {
  const detailsKey = `${serverKey}-alerts`;
  open.add(detailsKey);
  if (problemsOnly && !document.getElementById(noteDomId(serverKey, noteId))) setProblemsOnly(false);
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
    flash(row);
  }, 30);
}

// Rebuild the summary, alerts and server cards without disturbing what the user is doing.
function renderAll() {
  // A refresh would close an open row menu, so wait until it is dismissed.
  if (rowMenuOpen()) { renderPending = true; return; }
  renderPending = false;
  keepUiState([fleetBox, alertsBox, pinsBox, root], () => {
    renderFleetSummary(fleetBox, lastServers, lastAlerts, limitsFor, jumpTo);
    renderAlerts(alertsBox, lastAlerts, lastServers, sharedCtx);
    root.replaceChildren(...lastServers.map(s => serverCard(s, sharedCtx)));
    const tiles = pinnedStrip(lastServers, pins, sharedCtx);
    pinsBox.hidden = !tiles.length;
    pinsBox.replaceChildren(...tiles);
  });
  applyBusy();
}
const limitsFor = key => ({ ...thresholds, ...(serverThresholds[key] || {}) });
function togglePin(id) {
  if (pins.has(id)) pins.delete(id); else pins.add(id);
  // The menu that asked for this is closing; render once it has.
  setTimeout(renderAll, 0);
}
const flushRender = () => setTimeout(() => { if (renderPending) renderAll(); }, 0);

function flash(node) {
  node.classList.remove('flash');
  void node.offsetWidth;
  node.classList.add('flash');
}

// Open a server card, or one of its sections, and bring it into view. `row` names a table row that must be visible.
function jumpTo(serverKey, section, row) {
  const find = () => {
    const card = document.getElementById(`server-${serverKey}`);
    if (!card || !section) return card;
    return card.querySelector(`details[data-key="${serverKey}-${section}"], [data-anchor="${section}"]`);
  };
  if (section) open.add(`${serverKey}-${section}`);
  // The target may be filtered out of the problems-only view.
  const hasRow = () => row === undefined || [...(find()?.querySelectorAll('tr[data-row]') || [])].some(r => r.dataset.row === String(row));
  if (problemsOnly && !(find() && hasRow())) setProblemsOnly(false);
  const node = find() || document.getElementById(`server-${serverKey}`);
  if (!node) return;
  if (node.tagName === 'DETAILS') node.open = true;
  node.scrollIntoView({ behavior: 'smooth', block: node.tagName === 'ARTICLE' ? 'start' : 'center' });
  flash(node);
}

const ALERT_SECTION = { reboot: 'availability', parity_overdue: 'parity-hist', disk_errors_rising: 'disks', disk_temp_unusual: 'disks', array_state: 'array', array_cap: 'array', parity_errors: 'array', disk_health: 'disks', disk_temp: 'disks', disk_smart: 'smart', disk_smart_lost: 'smart', ups: 'ups', port_conflict: 'docker', docker: 'docker', vm: 'vms', unraid_alert: 'alerts', unraid_warning: 'alerts' };
function jumpToAlert(a) {
  if (a.kind === 'docker') {
    dockerFilter.set(a.server, a.id.split(':').slice(2).join(':'));
    renderAll();
  }
  jumpTo(a.server, ALERT_SECTION[a.kind]);
}

const modals = initModals({ csrf, say, act, postAction, getAiInfo: () => aiInfo });

const sharedCtx = {
  open,
  dockerFilter,
  noteFilter,
  noteSelected,
  readOnly: isReadOnly,
  problemsOnly: () => problemsOnly,
  flushRender,
  jumpToAlert,
  ask: modals.ask,
  openLogs: modals.openLogs,
  openSyslogs: modals.openSyslogs,
  openContainerDetails: modals.openContainerDetails,
  act,
  actGlobal,
  postAction,
  jumpToNotification,
  getAiInfo: () => aiInfo,
  getThresholds: key => limitsFor(key),
  pins,
  togglePin,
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
  const note = toast(`Auto-triaging ${untriaged.length} new notification${untriaged.length === 1 ? '' : 's'} (${prov})…`, { sticky: true });
  try {
    const r = await request('api.php', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify({ action: 'ai_triage', auto: true }),
    });
    note.update(r.message);
    load(true);
  } catch (e) {
    note.update(`Auto AI triage (${prov}) failed: ${e.message}`, true);
  } finally {
    autoTriaging = false;
  }
}

// Quietly ask for fixes to alerts that have none; the server caches and rate-limits them.
async function maybeSuggestFixes(alerts) {
  if (isReadOnly || !aiInfo.enabled || !aiInfo.auto_suggest || suggesting) return;
  const now = Date.now();
  const missing = alerts.filter(a => !a.fix && !a.snoozed_until && now - (suggestTried.get(a.id) || 0) >= 15 * 60 * 1000);
  if (!missing.length) return;
  for (const a of missing) suggestTried.set(a.id, now);
  suggesting = true;
  try {
    const r = await request('api.php', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify({ action: 'ai_suggest', auto: true }),
    });
    if (r.added) load(false);
  } catch (e) {
    toast(`AI suggestions failed: ${e.message}`, { bad: true });
  } finally {
    suggesting = false;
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
    serverThresholds = data.server_thresholds || {};
    if (data.ai) aiInfo = data.ai;
    maintenance = data.maintenance && typeof data.maintenance === 'object' ? data.maintenance : {};
    if (aiOpenBtn) aiOpenBtn.hidden = !aiInfo.enabled || isReadOnly;
    if (webhookTestBtn) webhookTestBtn.hidden = !(data.webhooks > 0) || isReadOnly;
    const alerts = Array.isArray(data.alerts) ? data.alerts : [];
    lastServers = data.servers || [];
    lastAlerts = alerts;
    chartApi.setThresholds(thresholds, serverThresholds);
    renderAll();
    pushDesktopNotifications(alerts);
    failures = 0;
    dataTime = data.time * 1000;
    showStale();
    const stamp = new Date(data.time * 1000).toLocaleTimeString();
    // A just-fetched cached copy is current; only an old first paint is followed by a live fetch.
    const refreshing = Boolean(opts.cached && data.cached && (Date.now() / 1000 - data.time) > 12);
    document.getElementById('updated').textContent = refreshing ? `Cached ${stamp} · refreshing…` : `Updated ${stamp}`;
    maybeAutoTriage(lastServers);
    maybeSuggestFixes(alerts);
    triggerLiveFollowup = refreshing;
  } catch (e) {
    document.getElementById('updated').textContent = `Refresh failed: ${e.message}`;
    failures++;
    showStale();
  } finally {
    loading = false;
    if (again) { again = false; load(true); }
    else if (triggerLiveFollowup) { load(false, { force: true }); }
  }
}

// After two failed refreshes, dim the cards and say how old they are.
function showStale() {
  const stale = failures >= 2;
  document.body.classList.toggle('stale', stale);
  staleBox.hidden = !stale;
  if (!stale) return;
  const sec = Math.max(0, Math.round((Date.now() - dataTime) / 1000));
  const age = sec < 90 ? `${sec}s` : sec < 5400 ? `${Math.round(sec / 60)}m` : `${Math.round(sec / 3600)}h`;
  const text = dataTime ? `▲ Cannot refresh. The data below is ${age} old.` : '▲ Cannot load server data.';
  if (staleBox.firstChild.textContent !== text) staleBox.firstChild.textContent = text;
}
setInterval(() => { if (failures >= 2) showStale(); }, 1000);
document.getElementById('stale-retry').addEventListener('click', () => { active = true; load(false, { force: true }); });

// Problems-only view
const problemsBtn = document.getElementById('problems-toggle');
function setProblemsOnly(on) {
  problemsOnly = on;
  store('unraid-problems-only', on);
  problemsBtn.setAttribute('aria-pressed', String(on));
  renderAll();
}
problemsBtn.setAttribute('aria-pressed', String(problemsOnly));
problemsBtn.addEventListener('click', () => setProblemsOnly(!problemsOnly));

// Collapsible graphs
const graphsBtn = document.getElementById('graphs-toggle');
function setGraphs(shown) {
  document.getElementById('charts-wrap').classList.toggle('collapsed', !shown);
  graphsBtn.textContent = shown ? 'Hide graphs' : 'Show graphs';
  graphsBtn.setAttribute('aria-expanded', String(shown));
}
setGraphs(stored('unraid-graphs', true) !== false);
graphsBtn.addEventListener('click', () => {
  const shown = graphsBtn.getAttribute('aria-expanded') !== 'true';
  store('unraid-graphs', shown);
  setGraphs(shown);
});

wirePopup(document.getElementById('more-open'), document.getElementById('more-menu'));

// Global fleet search (/ or Ctrl+K)
let activeHit = -1;
function closeSearch() {
  fleetResults.hidden = true;
  fleetSearch.setAttribute('aria-expanded', 'false');
  fleetSearch.removeAttribute('aria-activedescendant');
  activeHit = -1;
}
function selectHit(i) {
  const hits = [...fleetResults.querySelectorAll('.search-hit')];
  if (!hits.length) return;
  activeHit = (i + hits.length) % hits.length;
  hits.forEach((h, n) => h.setAttribute('aria-selected', String(n === activeHit)));
  fleetSearch.setAttribute('aria-activedescendant', hits[activeHit].id);
  hits[activeHit].scrollIntoView({ block: 'nearest' });
}

function searchFleet(raw) {
  const q = raw.trim().toLowerCase();
  if (!q) { closeSearch(); fleetResults.replaceChildren(); return; }
  const hits = [];
  const push = (kind, srv, label, sub, jump) => { if (hits.length < 24) hits.push({ kind, srv, label, sub, jump }); };
  for (const s of lastServers) {
    const d = s.sections || {};
    for (const c of d.docker?.containers || []) {
      const name = c.names[0].replace(/^\//, '');
      if (name.toLowerCase().includes(q) || (c.status || '').toLowerCase().includes(q) || (c.image || '').toLowerCase().includes(q)) {
        push('Docker', s.name, name, c.status, () => {
          dockerFilter.set(s.key, name);
          if (problemsOnly) setProblemsOnly(false); else renderAll();
          jumpTo(s.key, 'docker');
        });
      }
    }
    for (const v of d.vms?.domains || []) {
      if ((v.name || '').toLowerCase().includes(q)) push('VM', s.name, v.name, v.state, () => jumpTo(s.key, 'vms', v.id || v.name));
    }
    for (const sh of d.shares || []) {
      if ((sh.name || '').toLowerCase().includes(q)) push('Share', s.name, sh.name, `${bytes(sh.free)} free`, () => jumpTo(s.key, 'shares', sh.name));
    }
    for (const dk of [...(d.array?.parities || []), ...(d.array?.disks || []), ...(d.array?.caches || [])]) {
      if ((dk.name || '').toLowerCase().includes(q)) push('Disk', s.name, dk.name, dk.temp ? `${dk.temp}°C` : 'spun down', () => jumpTo(s.key, 'disks', dk.name));
    }
    for (const n of d.notifications?.list || []) {
      const text = `${n.subject || ''} ${n.title || ''} ${n.description || ''} ${n.ai?.category || ''}`.toLowerCase();
      if (text.includes(q)) {
        push('Alert', s.name, n.subject || n.title || 'Notification', n.ai?.category || n.importance, () => jumpToNotification(s.key, n.id, n.ai?.category || ''));
      }
    }
  }
  fleetResults.hidden = false;
  fleetSearch.setAttribute('aria-expanded', 'true');
  activeHit = -1;
  if (!hits.length) {
    fleetSearch.removeAttribute('aria-activedescendant');
    fleetResults.replaceChildren(el('div', 'muted search-empty', 'No matches across servers.'));
    return;
  }
  fleetResults.replaceChildren(...hits.map((h, i) => {
    const b = el('button', 'search-hit', el('span', 'pill ai-cat', h.kind), ' ', el('strong', '', `${h.srv}: ${h.label}`), h.sub ? el('span', 'muted', ` · ${h.sub}`) : null);
    b.type = 'button';
    b.id = `search-hit-${i}`;
    b.tabIndex = -1;
    b.setAttribute('role', 'option');
    b.addEventListener('click', () => { closeSearch(); fleetSearch.value = ''; fleetSearch.blur(); h.jump(); });
    return b;
  }));
  selectHit(0);
}

fleetSearch.addEventListener('input', () => searchFleet(fleetSearch.value));
fleetSearch.addEventListener('focus', () => { if (fleetSearch.value) searchFleet(fleetSearch.value); });
fleetSearch.addEventListener('keydown', e => {
  if (e.key === 'Escape') { e.preventDefault(); fleetSearch.value = ''; closeSearch(); fleetSearch.blur(); return; }
  if (fleetResults.hidden) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); selectHit(activeHit + (e.key === 'ArrowDown' ? 1 : -1)); }
  else if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); fleetResults.querySelectorAll('.search-hit')[activeHit]?.click(); }
  else if (e.key === 'Tab') closeSearch();
});
document.addEventListener('click', e => { if (!e.target.closest('.search-wrap')) closeSearch(); });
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

webhookTestBtn.addEventListener('click', () => modals.ask('Send a test message to all configured webhooks?', () => actGlobal({ action: 'test_webhooks' }, 'Test webhooks'), { verb: 'Send test' }));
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
