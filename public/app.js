'use strict';
const csrf = document.querySelector('meta[name=csrf]').content;
const root = document.getElementById('servers');
const fleetBox = document.getElementById('fleet');
const alertsBox = document.getElementById('alerts');
const msg = document.getElementById('message');
const dialog = document.getElementById('confirm');
const notifyBtn = document.getElementById('notify-toggle');
const aiOpenBtn = document.getElementById('ai-open');
const webhookTestBtn = document.getElementById('webhook-test');
const refreshRateSel = document.getElementById('refresh-rate');
const fleetSearch = document.getElementById('fleet-search');
const fleetResults = document.getElementById('fleet-results');
const open = new Set(); // remembers expanded sections across refreshes
const dockerFilter = new Map(); // remembers container filter text per server
const noteFilter = new Map(); // remembers AI category/priority filter per server
let activeTriageCat = null; // selected category in top AI triage summary
const NOTIFY_KEY = 'unraid-desktop-alerts';
const RATE_KEY = 'unraid-refresh-ms';
const THEME_KEY = 'unraid-theme';
let showSnoozed = false;
let knownAlerts = null; // null until first load so initial active alerts don't flood desktop notifications
let desktopAlerts = false;
let thresholds = { disk_temp_warn: 45, disk_temp_crit: 55, cache_temp_warn: 55, cache_temp_crit: 65 };
let aiInfo = { enabled: false, auto_triage: false, provider: '', model: '' };
let lastServers = [];
let lastAlerts = [];
let refreshTimer = null;
let autoTriaging = false;
const autoTriageTried = new Map(); // noteKey -> timestamp ms, prevents retry loops on failures
let active = true, loading = false;

try { desktopAlerts = localStorage.getItem(NOTIFY_KEY) === '1'; } catch { /* storage unavailable */ }

// All server-supplied text goes through textContent, never innerHTML.
function el(tag, cls, ...kids) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  n.append(...kids.filter(k => k !== null && k !== undefined && k !== false));
  return n;
}
function bytes(kb) {
  let v = Number(kb);
  if (!Number.isFinite(v)) return '–';
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  return `${v.toFixed(v < 10 && i ? 1 : 0)} ${units[i]}`;
}
function since(iso) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (!Number.isFinite(s)) return '–';
  const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600);
  return d ? `${d}d ${h}h` : `${h}h ${Math.floor(s % 3600 / 60)}m`;
}
function untilClock(unixSec) {
  return new Date(unixSec * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
function meter(label, pct, detail) {
  const bar = el('meter');
  bar.min = 0; bar.max = 100; bar.high = 85; bar.optimum = 0; bar.low = 70;
  bar.value = pct || 0;
  return el('div', 'meter', el('span', '', label), bar, el('span', 'num', detail ?? `${Math.round(pct)}%`));
}
const PRIO_RANK = { critical: 0, action_needed: 1, monitor: 2, noise: 3 };
const PRIO_LABEL = { critical: 'critical', action_needed: 'action needed', monitor: 'monitor', noise: 'noise' };

function noteDomId(serverKey, noteId) {
  return `note-${serverKey}-${String(noteId).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
}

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

function section(key, title, badge, bad, body) {
  const d = el('details', '', el('summary', '', title, el('span', bad ? 'badge bad' : 'badge', badge)), body);
  d.dataset.key = key;
  d.open = open.has(key);
  d.addEventListener('toggle', () => d.open ? open.add(key) : open.delete(key));
  return d;
}
function table(head, rows) {
  const t = el('table', '', el('tr', '', ...head.map(h => el('th', '', h))));
  for (const r of rows) t.append(el('tr', r.bad ? 'bad' : r.warn ? 'warn' : '', ...r.cells.map(c => el('td', '', c))));
  return el('div', 'scroll', t);
}

function ask(question, onYes) {
  document.getElementById('confirm-text').textContent = question;
  document.getElementById('confirm-yes').onclick = () => { dialog.close(); onYes(); };
  dialog.showModal();
}

function syncNotifyButton() {
  if (!notifyBtn || !('Notification' in window)) return;
  notifyBtn.hidden = false;
  const granted = Notification.permission === 'granted';
  const on = desktopAlerts && granted;
  notifyBtn.textContent = on ? 'Desktop alerts: on' : 'Desktop alerts: off';
  notifyBtn.setAttribute('aria-pressed', String(on));
}

function pushDesktopNotifications(alerts) {
  const activeAlerts = alerts.filter(a => !a.snoozed_until);
  const currentIds = new Set(activeAlerts.map(a => a.id));
  if (knownAlerts === null) {
    knownAlerts = currentIds;
    return;
  }
  if (desktopAlerts && 'Notification' in window && Notification.permission === 'granted') {
    for (const a of activeAlerts) {
      if (!knownAlerts.has(a.id)) {
        try {
          new Notification(`[${a.server_name}] ${a.title}`, { body: a.detail, tag: a.id });
        } catch { /* ignore notification errors */ }
      }
    }
  }
  knownAlerts = currentIds;
}

function renderTriageSummary(servers) {
  const triaged = [];
  for (const s of servers || []) {
    for (const n of s.sections?.notifications?.list || []) {
      if (n.ai) triaged.push({ serverKey: s.key, serverName: s.name, ...n });
    }
  }
  if (!triaged.length) {
    activeTriageCat = null;
    return null;
  }
  const byCat = new Map();
  for (const item of triaged) {
    const cat = item.ai.category || 'other';
    if (!byCat.has(cat)) byCat.set(cat, []);
    byCat.get(cat).push(item);
  }
  for (const list of byCat.values()) {
    list.sort((a, b) => (PRIO_RANK[a.ai.priority] ?? 4) - (PRIO_RANK[b.ai.priority] ?? 4));
  }
  const cats = [...byCat.entries()].sort((a, b) => {
    const pa = PRIO_RANK[a[1][0].ai.priority] ?? 4;
    const pb = PRIO_RANK[b[1][0].ai.priority] ?? 4;
    return pa - pb || b[1].length - a[1].length || a[0].localeCompare(b[0]);
  });
  if (activeTriageCat && !byCat.has(activeTriageCat)) activeTriageCat = null;

  const box = el('div', 'triage-bar');
  const head = el('div', 'triage-head',
    el('span', 'muted', `AI triage categories (${triaged.length} triaged · click a category to view & jump):`));
  const pills = el('div', 'triage-pills');
  const drawer = el('div', 'triage-drawer');

  const drawDrawer = () => {
    for (const b of pills.querySelectorAll('button[data-cat]')) {
      b.setAttribute('aria-pressed', String(b.dataset.cat === activeTriageCat));
    }
    if (!activeTriageCat || !byCat.has(activeTriageCat)) {
      drawer.hidden = true;
      drawer.replaceChildren();
      return;
    }
    const list = byCat.get(activeTriageCat);
    drawer.hidden = false;
    const byServer = new Map();
    for (const x of list) {
      if (!byServer.has(x.serverKey)) byServer.set(x.serverKey, []);
      byServer.get(x.serverKey).push(x.id);
    }
    const drawerHead = el('div', 'triage-drawer-head',
      el('strong', '', `${activeTriageCat} (${list.length})`),
      el('span', 'actions', ...[
        (() => {
          const b = el('button', 'small', `Dismiss all ${list.length} in ${activeTriageCat}`);
          b.type = 'button';
          b.addEventListener('click', () => ask(
            `Dismiss all ${list.length} triaged "${activeTriageCat}" notification${list.length === 1 ? '' : 's'}?`,
            async () => {
              for (const [sKey, ids] of byServer.entries()) {
                await postAction({ server: sKey, action: 'dismiss_selected', ids }, '', `Dismiss ${activeTriageCat}`);
              }
            }));
          return b;
        })(),
        (() => {
          const b = el('button', 'small', 'Close');
          b.type = 'button';
          b.addEventListener('click', () => { activeTriageCat = null; drawDrawer(); });
          return b;
        })(),
      ]));

    const ul = el('ul', 'triage-links', ...list.map(x => {
      const p = x.ai.priority || 'monitor';
      const link = el('a', 'triage-link', `${x.serverName}: ${x.subject || x.title || 'Notification'}`);
      link.href = `#${noteDomId(x.serverKey, x.id)}`;
      link.addEventListener('click', e => {
        e.preventDefault();
        jumpToNotification(x.serverKey, x.id, activeTriageCat);
      });
      const dismissBtn = el('button', 'small', 'dismiss');
      dismissBtn.type = 'button';
      dismissBtn.addEventListener('click', () => {
        dismissBtn.disabled = true;
        postAction({ server: x.serverKey, id: x.id, action: 'dismiss' }, `${x.serverName}: `, 'Dismiss');
      });
      return el('li', p === 'critical' ? 'bad' : p === 'action_needed' ? 'warn' : p === 'noise' ? 'muted' : '',
        el('span', 'triage-item-text',
          el('span', `pill ai-${p}`, PRIO_LABEL[p] || p), ' ',
          link,
          x.ai.summary ? el('span', 'muted', ` — ${x.ai.summary}`) : null),
        dismissBtn);
    }));
    drawer.replaceChildren(drawerHead, ul);
  };

  for (const [cat, list] of cats) {
    const worst = list[0].ai.priority || 'monitor';
    const b = el('button', `small pill-btn ai-${worst}`, `${cat} (${list.length})`);
    b.type = 'button';
    b.dataset.cat = cat;
    b.setAttribute('aria-pressed', String(cat === activeTriageCat));
    b.addEventListener('click', () => {
      activeTriageCat = activeTriageCat === cat ? null : cat;
      drawDrawer();
    });
    pills.append(b);
  }
  box.append(head, pills, drawer);
  drawDrawer();
  return box;
}

function renderAlerts(alerts, servers) {
  const activeAlerts = alerts.filter(a => !a.snoozed_until);
  const snoozedAlerts = alerts.filter(a => a.snoozed_until);
  const triageNode = renderTriageSummary(servers);
  if (!alerts.length && !triageNode) {
    alertsBox.hidden = true;
    alertsBox.replaceChildren();
    return;
  }
  alertsBox.hidden = false;
  const crits = activeAlerts.filter(a => a.severity === 'crit').length;
  const warns = activeAlerts.length - crits;
  const summaryParts = [];
  if (crits) summaryParts.push(`${crits} critical`);
  if (warns) summaryParts.push(`${warns} warning${warns === 1 ? '' : 's'}`);
  if (!activeAlerts.length && snoozedAlerts.length) summaryParts.push('All alerts snoozed');
  if (snoozedAlerts.length) summaryParts.push(`${snoozedAlerts.length} snoozed`);

  const controls = el('span', 'alert-controls');
  const hasUnraidAlerts = alerts.some(a => a.kind === 'unraid_alert' || a.kind === 'unraid_warning');
  if (hasUnraidAlerts && aiInfo.enabled) {
    const prov = aiInfo.provider ? aiInfo.provider[0].toUpperCase() + aiInfo.provider.slice(1) : 'AI';
    const triageBtn = el('button', 'small', `AI triage (${prov})`);
    triageBtn.type = 'button';
    triageBtn.addEventListener('click', () => {
      triageBtn.disabled = true;
      actGlobal({ action: 'ai_triage' }, `AI triage (${prov})`);
    });
    controls.append(triageBtn);
  }
  if (hasUnraidAlerts) {
    const dismissAll = el('button', 'small', 'Dismiss all Unraid notifications');
    dismissAll.type = 'button';
    dismissAll.addEventListener('click', () => ask('Dismiss all unread Unraid notifications across every server? They move to each server\'s archive.',
      () => actGlobal({ action: 'dismiss_all_servers' }, 'Dismiss all notifications')));
    controls.append(dismissAll);
  }
  if (snoozedAlerts.length) {
    const toggle = el('button', 'small', showSnoozed ? 'Hide snoozed' : `Show snoozed (${snoozedAlerts.length})`);
    toggle.type = 'button';
    toggle.addEventListener('click', () => { showSnoozed = !showSnoozed; renderAlerts(alerts, servers); });
    controls.append(toggle);
    if (showSnoozed) {
      const clear = el('button', 'small', 'Unsnooze all');
      clear.type = 'button';
      clear.addEventListener('click', () => actGlobal({ action: 'alert_unsnooze_all' }, 'Unsnooze all'));
      controls.append(clear);
    }
  }

  const head = el('div', 'alert-head',
    el('strong', crits ? 'bad' : warns ? 'warn' : 'muted', summaryParts.length ? `Alerts · ${summaryParts.join(' · ')}` : 'AI Notification Triage'),
    controls);

  const shown = showSnoozed ? [...activeAlerts, ...snoozedAlerts] : activeAlerts;
  const list = shown.length ? el('ul', 'alert-list', ...shown.map(a => {
    const snoozed = Boolean(a.snoozed_until);
    const pill = el('span', `pill ${snoozed ? 'snoozed' : a.severity}`, snoozed ? `snoozed til ${untilClock(a.snoozed_until)}` : a.severity);
    const btns = el('span', 'actions');
    if (a.kind === 'unraid_alert' || a.kind === 'unraid_warning') {
      const d = el('button', 'small', 'dismiss all');
      d.type = 'button';
      d.addEventListener('click', () => ask(`Dismiss all unread notifications on ${a.server_name}? They move to the server's archive.`,
        () => postAction({ server: a.server, action: 'dismiss_all' }, `${a.server_name}: `, 'Dismiss all')));
      btns.append(d);
    }
    if (snoozed) {
      const u = el('button', 'small', 'unsnooze');
      u.type = 'button';
      u.addEventListener('click', () => actGlobal({ action: 'alert_unsnooze', id: a.id }, 'Unsnooze'));
      btns.append(u);
    } else {
      for (const [label, mins] of [['snooze 1h', 60], ['24h', 1440]]) {
        const b = el('button', 'small', label);
        b.type = 'button';
        b.addEventListener('click', () => actGlobal({ action: 'alert_snooze', id: a.id, minutes: mins }, `Snooze ${a.title}`));
        btns.append(b);
      }
    }
    return el('li', snoozed ? 'muted' : (a.severity === 'crit' ? 'bad' : 'warn'),
      el('span', 'alert-text', pill, ' ', el('strong', '', `${a.server_name}: ${a.title}`), a.detail ? ` — ${a.detail}` : ''),
      btns);
  })) : null;

  alertsBox.className = crits ? 'alerts-panel crit' : warns ? 'alerts-panel warn' : 'alerts-panel';
  alertsBox.replaceChildren(...[head, list, triageNode].filter(Boolean));
}

function parityControls(s, a) {
  const p = a.parityCheckStatus || {};
  const hasParity = Array.isArray(a.parities) && a.parities.length > 0;
  const btns = [];
  const addBtn = (label, action, prompt) => {
    const b = el('button', 'small', label);
    b.type = 'button';
    b.addEventListener('click', () => ask(prompt, () => act(s, { action }, label)));
    btns.push(b);
  };
  if (p.running) {
    if (p.paused) {
      addBtn('Resume parity', 'parity_resume', `Resume parity check on ${s.name}?`);
    } else {
      addBtn('Pause parity', 'parity_pause', `Pause running parity check on ${s.name}?`);
    }
    addBtn('Cancel parity', 'parity_cancel', `Cancel running parity check on ${s.name}?`);
  } else if (hasParity) {
    addBtn('Start parity check', 'parity_start', `Start a non-correcting parity check on ${s.name}?`);
    addBtn('Correcting check', 'parity_start_correct', `Start a CORRECTING parity check on ${s.name}?`);
  }
  return btns.length ? el('div', 'row-actions', ...btns) : null;
}

function durationText(sec) {
  const s = Number(sec);
  if (!Number.isFinite(s) || s <= 0) return '–';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}
function speedText(raw) {
  if (!raw || raw === '0') return '–';
  const n = Number(raw);
  if (!Number.isFinite(n)) return String(raw);
  const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
  let v = n, i = 0;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  return `${v.toFixed(v < 10 && i ? 1 : 0)} ${units[i]}`;
}
function safeHttpUrl(u) {
  return typeof u === 'string' && /^https?:\/\//i.test(u.trim()) ? u.trim() : null;
}

function arrayCard(s, a, parityHistory) {
  const out = [];
  const cap = a.capacity.kilobytes;
  const pct = 100 * Number(cap.used) / Number(cap.total) || 0;
  // Pool-only servers have no array capacity to show.
  if (Number(cap.total)) out.push(meter('Array', pct, `${bytes(cap.free)} free of ${bytes(cap.total)}`));
  const p = a.parityCheckStatus || {};
  const speed = p.speed && p.speed !== '0' ? ` @ ${speedText(p.speed)}` : '';
  const parity = p.running
    ? `Parity check ${p.paused ? 'paused' : 'running'}, ${p.progress ?? 0}%${speed}`
    : p.date ? `Last parity check ${new Date(p.date).toLocaleDateString()}: ${String(p.status).toLowerCase()}, ${p.errors ?? 0} errors`
    : 'No parity check recorded';
  out.push(el('p', p.errors > 0 ? 'bad' : 'muted', `${String(a.state).toLowerCase().replaceAll('_', ' ')} · ${parity}`));
  const pCtrl = parityControls(s, a);
  if (pCtrl) out.push(pCtrl);
  const disks = [
    ...a.parities.map(d => ({ ...d, _cache: false })),
    ...a.disks.map(d => ({ ...d, _cache: false })),
    ...a.caches.map(d => ({ ...d, _cache: true })),
  ];
  const tCrit = d => d._cache ? (thresholds.cache_temp_crit ?? 65) : (thresholds.disk_temp_crit ?? 55);
  const tWarn = d => d._cache ? (thresholds.cache_temp_warn ?? 55) : (thresholds.disk_temp_warn ?? 45);
  const isBad = d => d.numErrors > 0 || !['DISK_OK', 'DISK_NP', null].includes(d.status) || (d.temp && d.temp >= tCrit(d));
  const isWarn = d => !isBad(d) && d.temp && d.temp >= tWarn(d);
  const bad = disks.filter(isBad).length;
  const hottest = Math.max(0, ...disks.map(d => d.temp || 0));
  out.push(section(`${s.key}-disks`, 'Disks', bad ? `${bad} with problems` : `${disks.length}${hottest ? ` · max ${hottest}°C` : ''}`, bad > 0,
    table(['Disk', 'Temp', 'Errors', 'Used'], disks.map(d => ({
      bad: isBad(d),
      warn: isWarn(d),
      cells: [d.name, d.temp ? `${d.temp}°C` : 'spun down', String(d.numErrors ?? 0),
        Number(d.fsSize) ? `${Math.round(100 * d.fsUsed / d.fsSize)}%` : '–'],
    })))));
  if (Array.isArray(parityHistory) && parityHistory.length) {
    const anyErr = parityHistory.some(x => (x.errors || 0) > 0);
    out.push(section(`${s.key}-parity-hist`, 'Parity history', `${parityHistory.length} runs`, anyErr,
      table(['Date', 'Status', 'Duration', 'Speed', 'Errors'], parityHistory.slice(0, 10).map(h => ({
        bad: (h.errors || 0) > 0 || h.status === 'FAILED',
        cells: [
          h.date ? new Date(h.date).toLocaleDateString() : '–',
          String(h.status || '–').toLowerCase(),
          durationText(h.duration),
          speedText(h.speed),
          String(h.errors ?? 0),
        ],
      })))));
  }
  return out;
}

function smartCard(s, disks) {
  const isBad = d => d.smartStatus && !['OK', 'UNKNOWN'].includes(String(d.smartStatus).toUpperCase());
  const failed = disks.filter(isBad).length;
  const okCount = disks.filter(d => String(d.smartStatus || '').toUpperCase() === 'OK').length;
  return section(`${s.key}-smart`, 'SMART health', failed ? `${failed} failed` : `${okCount}/${disks.length} OK`, failed,
    table(['Device', 'Model', 'SMART', 'Temp', 'State'], disks.map(d => ({
      bad: isBad(d),
      cells: [
        d.device || '–',
        d.name || '–',
        d.smartStatus || '–',
        d.temperature ? `${Math.round(d.temperature)}°C` : '–',
        d.isSpinning ? 'active' : 'standby',
      ],
    }))));
}

function upsCard(s, devices) {
  const isBad = u => !String(u.status || '').toUpperCase().includes('ONLINE');
  const bad = devices.some(isBad);
  const first = devices[0];
  const badge = bad ? first.status : `${first.status} · ${first.battery?.chargeLevel ?? '?'}% · ${first.power?.loadPercentage ?? '?'}% load`;
  return section(`${s.key}-ups`, 'UPS', badge, bad,
    table(['UPS', 'Status', 'Battery', 'Runtime', 'Load'], devices.map(u => {
      const watts = u.power?.currentPower ? ` (${Math.round(u.power.currentPower)}W)` : '';
      return {
        bad: isBad(u),
        cells: [
          u.name || u.model || 'UPS',
          u.status || '–',
          u.battery?.chargeLevel !== undefined ? `${u.battery.chargeLevel}%` : '–',
          durationText(u.battery?.estimatedRuntime),
          u.power?.loadPercentage !== undefined ? `${u.power.loadPercentage}%${watts}` : '–',
        ],
      };
    })));
}

function actionButton(s, c, action, label) {
  const text = label || action;
  const b = el('button', 'small', text);
  b.type = 'button';
  const name = c.names[0].replace(/^\//, '');
  const prompt = action === 'remove_dead'
    ? `Permanently remove dead container ${name} on ${s.name}? The image is kept.`
    : action === 'update'
    ? `Pull the latest image and recreate ${name} on ${s.name}?`
    : `${text[0].toUpperCase() + text.slice(1)} ${name} on ${s.name}?`;
  b.addEventListener('click', () => ask(prompt,
    () => act(s, { id: c.id, action }, `${name}: ${text}`)));
  return b;
}

function vmActionButton(s, v, label, action) {
  const b = el('button', 'small', label);
  b.type = 'button';
  b.addEventListener('click', () => ask(`${label[0].toUpperCase() + label.slice(1)} VM ${v.name} on ${s.name}?`,
    () => act(s, { id: v.id, action }, `VM ${v.name}: ${label}`)));
  return b;
}

function renderFleetSummary(servers, alerts) {
  if (!servers || !servers.length) {
    fleetBox.hidden = true;
    return;
  }
  const online = servers.filter(s => s.reachable).length;
  let totalKb = 0, freeKb = 0, cRun = 0, cTotal = 0, cUpd = 0, peakCpu = null, peakMem = null;
    let hotTemp = 0, hotSrv = '', hotIsCache = false;
    for (const s of servers) {
      const d = s.sections || {};
      const cap = d.array?.capacity?.kilobytes;
      if (cap && Number(cap.total)) {
        totalKb += Number(cap.total);
        freeKb += Number(cap.free || 0);
      }
      for (const c of d.docker?.containers || []) {
        cTotal++;
        if (c.state === 'RUNNING') cRun++;
        if (c.isUpdateAvailable && !(c.state !== 'RUNNING' && /^dead\b/i.test((c.status || '').trim()))) cUpd++;
      }
      if (d.metrics?.cpu?.percentTotal !== undefined) {
        const v = Number(d.metrics.cpu.percentTotal);
        peakCpu = peakCpu === null ? v : Math.max(peakCpu, v);
      }
      if (d.metrics?.memory?.percentTotal !== undefined) {
        const v = Number(d.metrics.memory.percentTotal);
        peakMem = peakMem === null ? v : Math.max(peakMem, v);
      }
      for (const dk of [...(d.array?.parities || []), ...(d.array?.disks || [])]) {
        if ((dk.temp || 0) > hotTemp) { hotTemp = dk.temp; hotSrv = s.name; hotIsCache = false; }
      }
      for (const dk of d.array?.caches || []) {
        if ((dk.temp || 0) > hotTemp) { hotTemp = dk.temp; hotSrv = `${s.name} cache`; hotIsCache = true; }
      }
    }
    const activeAlerts = (alerts || []).filter(a => !a.snoozed_until);
    const critAlerts = activeAlerts.filter(a => a.severity === 'crit').length;
    const hotCrit = hotIsCache ? (thresholds.cache_temp_crit ?? 65) : (thresholds.disk_temp_crit ?? 55);
    const hotWarn = hotIsCache ? (thresholds.cache_temp_warn ?? 55) : (thresholds.disk_temp_warn ?? 45);

    const tile = (label, value, sub, cls) =>
      el('div', `fleet-tile ${cls || ''}`, el('span', 'muted fleet-lbl', label), el('strong', 'num fleet-val', value), sub ? el('span', 'muted fleet-sub', sub) : null);

    fleetBox.hidden = false;
    fleetBox.replaceChildren(
      tile('Servers', `${online}/${servers.length}`, online === servers.length ? 'all online' : `${servers.length - online} offline`, online < servers.length ? 'bad' : ''),
      tile('Fleet array', totalKb ? `${bytes(freeKb)} free` : '–', totalKb ? `of ${bytes(totalKb)}` : 'pool-only'),
      tile('Docker', `${cRun}/${cTotal}`, cUpd ? `${cUpd} update${cUpd === 1 ? '' : 's'} available` : 'running'),
      tile('Peak CPU / RAM', `${peakCpu !== null ? `${Math.round(peakCpu)}%` : '–'} / ${peakMem !== null ? `${Math.round(peakMem)}%` : '–'}`, 'across servers'),
      tile('Hottest disk', hotTemp ? `${hotTemp}°C` : '–', hotSrv || '', hotTemp >= hotCrit ? 'bad' : hotTemp >= hotWarn ? 'warn' : ''),
      tile('Active alerts', String(activeAlerts.length), critAlerts ? `${critAlerts} critical` : activeAlerts.length ? 'warnings only' : 'all clear', critAlerts ? 'bad' : activeAlerts.length ? 'warn' : '')
    );
}

function vmCard(s, domains) {
  const running = domains.filter(x => x.state === 'RUNNING').length;
  const crashed = domains.some(x => x.state === 'CRASHED');
  return section(`${s.key}-vms`, 'VMs', `${running}/${domains.length} running`, crashed,
    table(['VM', 'State', ''], domains.map(v => {
      const actions = [];
      if (v.id && !v.protected) {
        if (v.state === 'RUNNING') {
          actions.push(vmActionButton(s, v, 'pause', 'vm_pause'));
          actions.push(vmActionButton(s, v, 'reboot', 'vm_reboot'));
          actions.push(vmActionButton(s, v, 'stop', 'vm_stop'));
          actions.push(vmActionButton(s, v, 'reset', 'vm_reset'));
          actions.push(vmActionButton(s, v, 'force stop', 'vm_force_stop'));
        } else if (v.state === 'PAUSED') {
          actions.push(vmActionButton(s, v, 'resume', 'vm_resume'));
          actions.push(vmActionButton(s, v, 'reset', 'vm_reset'));
          actions.push(vmActionButton(s, v, 'force stop', 'vm_force_stop'));
        } else {
          actions.push(vmActionButton(s, v, 'start', 'vm_start'));
        }
      }
      return {
        bad: v.state === 'CRASHED',
        cells: [
          v.name,
          v.state.toLowerCase(),
          v.protected ? el('span', 'muted', 'protected') : el('span', 'actions', ...actions),
        ],
      };
    })));
}

function notificationCard(s, data) {
  const n = data.overview.unread;
  const urgent = n.alert + n.warning;
  const selected = new Set();
  let checkboxes = [];

  const sorted = [...data.list].sort((a, b) => {
    const ra = a.ai ? (PRIO_RANK[a.ai.priority] ?? 4) : 5;
    const rb = b.ai ? (PRIO_RANK[b.ai.priority] ?? 4) : 5;
    return ra - rb;
  });
  const triaged = sorted.filter(x => x.ai);
  const aiDismissIds = sorted.filter(x => x.ai?.recommended_action === 'dismiss').map(x => x.id);

  const dismissSelBtn = el('button', 'small', 'Dismiss selected');
  dismissSelBtn.type = 'button';
  dismissSelBtn.disabled = true;
  const selectAllBox = el('input');
  selectAllBox.type = 'checkbox';

  const syncBulk = () => {
    dismissSelBtn.disabled = selected.size === 0;
    dismissSelBtn.textContent = selected.size ? `Dismiss selected (${selected.size})` : 'Dismiss selected';
    selectAllBox.checked = checkboxes.length > 0 && selected.size === checkboxes.length;
    selectAllBox.indeterminate = selected.size > 0 && selected.size < checkboxes.length;
  };

  const listUl = el('ul', 'notes');
  const filterBar = el('div', 'triage-pills');

  const matchesFilter = (x, f) => {
    if (!f) return true;
    if (f.startsWith('cat:')) return (x.ai?.category || '') === f.slice(4);
    if (f.startsWith('prio:')) return (x.ai?.priority || '') === f.slice(5);
    return true;
  };

  const renderList = () => {
    const curFilter = noteFilter.get(s.key) || '';
    const visible = curFilter ? sorted.filter(x => matchesFilter(x, curFilter)) : sorted;
    // Drop selections that are no longer visible under the active filter.
    const visIds = new Set(visible.map(x => x.id));
    for (const id of [...selected]) { if (!visIds.has(id)) selected.delete(id); }
    checkboxes = [];

    for (const b of filterBar.querySelectorAll('button[data-filter]')) {
      b.setAttribute('aria-pressed', String((b.dataset.filter || '') === curFilter));
    }

    const items = visible.map(x => {
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = selected.has(x.id);
      cb.setAttribute('aria-label', `Select ${x.subject || x.title || 'notification'}`);
      cb.addEventListener('change', () => {
        if (cb.checked) selected.add(x.id); else selected.delete(x.id);
        syncBulk();
      });
      checkboxes.push({ cb, id: x.id });
      const b = el('button', 'small', 'dismiss');
      b.type = 'button';
      b.addEventListener('click', () => { b.disabled = true; act(s, { id: x.id, action: 'dismiss' }, 'Dismiss'); });

      const textCol = el('span', 'note-body',
        el('div', '', el('strong', '', x.subject || x.title), ' ', x.description || ''));
      if (x.ai) {
        const p = x.ai.priority || 'monitor';
        const cat = x.ai.category || 'other';
        const catBtn = el('button', 'pill ai-cat pill-inline', cat);
        catBtn.type = 'button';
        catBtn.title = `Filter by ${cat}`;
        catBtn.addEventListener('click', e => {
          e.preventDefault();
          noteFilter.set(s.key, noteFilter.get(s.key) === `cat:${cat}` ? '' : `cat:${cat}`);
          renderList();
        });
        const meta = el('div', 'ai-meta',
          el('span', `pill ai-${p}`, PRIO_LABEL[p] || p),
          catBtn,
          el('span', 'muted', x.ai.summary || ''),
          x.ai.reason ? el('span', 'muted', ` · ${x.ai.reason}`) : null);
        textCol.append(meta);
      }
      const rowCls = x.ai
        ? (x.ai.priority === 'critical' ? 'bad' : x.ai.priority === 'action_needed' ? 'warn' : x.ai.priority === 'noise' ? 'muted' : '')
        : (x.importance === 'INFO' ? '' : 'bad');
      const li = el('li', rowCls, el('label', 'note-check', cb, textCol), b);
      li.id = noteDomId(s.key, x.id);
      return li;
    });
    listUl.replaceChildren(...items);
    syncBulk();
  };

  selectAllBox.addEventListener('change', () => {
    for (const item of checkboxes) {
      item.cb.checked = selectAllBox.checked;
      if (selectAllBox.checked) selected.add(item.id); else selected.delete(item.id);
    }
    syncBulk();
  });
  dismissSelBtn.addEventListener('click', () => {
    const ids = [...selected];
    if (!ids.length) return;
    ask(`Dismiss ${ids.length} selected notification${ids.length === 1 ? '' : 's'} on ${s.name}?`,
      () => act(s, { action: 'dismiss_selected', ids }, `Dismiss ${ids.length} selected`));
  });

  const body = el('div');
  if (n.total) {
    const bar = el('div', 'row-actions');
    if (sorted.length) {
      bar.append(el('label', 'logs-opt', selectAllBox, 'Select all'), dismissSelBtn);
    }
    if (aiInfo.enabled) {
      const hasTriage = triaged.length > 0;
      const aiBtn = el('button', 'small', hasTriage ? 'Re-triage AI' : 'AI triage');
      aiBtn.type = 'button';
      aiBtn.addEventListener('click', () => {
        aiBtn.disabled = true;
        act(s, { action: 'ai_triage', force: hasTriage }, 'AI triage');
      });
      bar.append(aiBtn);
    }
    if (aiDismissIds.length) {
      const noiseBtn = el('button', 'small', `Dismiss ${aiDismissIds.length} AI-noise`);
      noiseBtn.type = 'button';
      noiseBtn.addEventListener('click', () => ask(
        `Dismiss ${aiDismissIds.length} notification${aiDismissIds.length === 1 ? '' : 's'} on ${s.name} marked safe to dismiss by AI?`,
        () => act(s, { action: 'dismiss_selected', ids: aiDismissIds }, `Dismiss ${aiDismissIds.length} AI-noise`)));
      bar.append(noiseBtn);
    }
    for (const [imp, count, label] of [['ALERT', n.alert, 'alerts'], ['WARNING', n.warning, 'warnings'], ['INFO', n.info, 'info']]) {
      if (count > 0 && count < n.total) {
        const btn = el('button', 'small', `Dismiss ${count} ${label}`);
        btn.type = 'button';
        btn.addEventListener('click', () => ask(`Dismiss all ${count} unread ${label} on ${s.name}?`,
          () => act(s, { action: 'dismiss_all', importance: imp }, `Dismiss ${label}`)));
        bar.append(btn);
      }
    }
    const all = el('button', 'small', `Dismiss all ${n.total}`);
    all.type = 'button';
    all.addEventListener('click', () => ask(`Dismiss all ${n.total} unread notifications on ${s.name}? They move to the server's archive.`,
      () => act(s, { action: 'dismiss_all' }, 'Dismiss all')));
    bar.append(all);
    body.append(bar);
  }
  if (triaged.length) {
    const addFilterBtn = (label, filterVal, cls) => {
      const b = el('button', `small pill-btn ${cls || ''}`, label);
      b.type = 'button';
      b.dataset.filter = filterVal;
      if (filterVal) b.dataset.noteFilter = `${s.key}:${filterVal}`;
      b.addEventListener('click', () => {
        noteFilter.set(s.key, noteFilter.get(s.key) === filterVal ? '' : filterVal);
        renderList();
      });
      filterBar.append(b);
    };
    addFilterBtn(`All (${sorted.length})`, '');
    const catCounts = new Map();
    for (const x of triaged) {
      const cat = x.ai.category || 'other';
      const entry = catCounts.get(cat) || { count: 0, worst: 9 };
      entry.count++;
      entry.worst = Math.min(entry.worst, PRIO_RANK[x.ai.priority] ?? 4);
      catCounts.set(cat, entry);
    }
    const rankToPrio = ['critical', 'action_needed', 'monitor', 'noise'];
    for (const [cat, info] of [...catCounts.entries()].sort((a, b) => a[1].worst - b[1].worst || b[1].count - a[1].count)) {
      addFilterBtn(`${cat} (${info.count})`, `cat:${cat}`, `ai-${rankToPrio[info.worst] || 'monitor'}`);
    }
    body.append(filterBar);
  }
  renderList();
  body.append(listUl);
  if (n.total > sorted.length) {
    body.append(el('p', 'muted', `Showing newest ${sorted.length} of ${n.total}.`));
  }
  return section(`${s.key}-alerts`, 'Notifications', n.total ? `${n.total} unread${urgent ? ` · ${urgent} warnings/alerts` : ''}` : 'none', urgent, body);
}

function dockerCard(s, dockerData) {
  const list = dockerData.containers || [];
  const lanConflicts = dockerData.portConflicts?.lanPorts || [];
  const contConflicts = dockerData.portConflicts?.containerPorts || [];
  const conflictItems = [
    ...lanConflicts.map(x => `${x.lanIpPort} (${(x.containers || []).map(c => c.name).join(', ')})`),
    ...contConflicts.map(x => `${x.privatePort}/${x.type} (${(x.containers || []).map(c => c.name).join(', ')})`),
  ];

  const rank = c => c.state === 'RUNNING' ? 1 : 0;
  const sorted = [...list].sort((a, b) => rank(a) - rank(b) || a.names[0].localeCompare(b.names[0]));
  const isDead = c => c.state !== 'RUNNING' && /^dead\b/i.test((c.status || '').trim());
  const isUnhealthy = c => /unhealthy/i.test(c.status);
  const isStoppedAuto = c => c.state !== 'RUNNING' && c.autoStart && !isDead(c);
  const unhealthy = c => isDead(c) || isUnhealthy(c) || isStoppedAuto(c);
  const running = list.filter(rank).length;
  const problems = list.filter(unhealthy).length;
  const updates = list.filter(c => c.isUpdateAvailable && !isDead(c)).length;
  const updatesActionable = list.filter(c => c.isUpdateAvailable && !isDead(c) && !c.protected).length;
  const stoppedActionable = list.filter(c => isStoppedAuto(c) && !c.protected).length;
  const unhealthyActionable = list.filter(c => isUnhealthy(c) && !c.protected).length;
  const deadActionable = list.filter(c => isDead(c) && !c.protected).length;

  const toolbar = el('div', 'docker-tools');
  const filter = el('input', 'filter-input');
  filter.type = 'search';
  filter.placeholder = 'Filter containers…';
  filter.value = dockerFilter.get(s.key) || '';
  toolbar.append(filter);

  const checkUpdBtn = el('button', 'small', 'Check updates');
  checkUpdBtn.type = 'button';
  checkUpdBtn.addEventListener('click', () => {
    checkUpdBtn.disabled = true;
    act(s, { action: 'docker_refresh_digests' }, 'Check for updates');
  });
  toolbar.append(checkUpdBtn);

  if (updatesActionable) {
    const b = el('button', 'small', `Update ${updatesActionable}`);
    b.type = 'button';
    b.addEventListener('click', () => ask(`Pull latest images and update ${updatesActionable} container${updatesActionable === 1 ? '' : 's'} on ${s.name}? Protected containers are skipped.`,
      () => act(s, { action: 'docker_update_all' }, 'Update containers')));
    toolbar.append(b);
  }
  if (stoppedActionable) {
    const b = el('button', 'small', `Start ${stoppedActionable} stopped`);
    b.type = 'button';
    b.addEventListener('click', () => ask(`Start ${stoppedActionable} stopped auto-start container${stoppedActionable === 1 ? '' : 's'} on ${s.name}?`,
      () => act(s, { action: 'docker_start_stopped' }, 'Start stopped containers')));
    toolbar.append(b);
  }
  if (unhealthyActionable) {
    const b = el('button', 'small', `Restart ${unhealthyActionable} unhealthy`);
    b.type = 'button';
    b.addEventListener('click', () => ask(`Restart ${unhealthyActionable} unhealthy container${unhealthyActionable === 1 ? '' : 's'} on ${s.name}?`,
      () => act(s, { action: 'docker_restart_unhealthy' }, 'Restart unhealthy containers')));
    toolbar.append(b);
  }
  if (deadActionable) {
    const b = el('button', 'small', `Remove ${deadActionable} dead`);
    b.type = 'button';
    b.addEventListener('click', () => ask(`Permanently remove ${deadActionable} dead container${deadActionable === 1 ? '' : 's'} on ${s.name}? Images are kept.`,
      () => act(s, { action: 'docker_remove_dead' }, 'Remove dead containers')));
    toolbar.append(b);
  }

  const conflictNode = conflictItems.length
    ? el('p', 'warn conflicts', `Port conflicts (${conflictItems.length}): ${conflictItems.join(' · ')}`)
    : null;

  const tableHost = el('div');
  const renderRows = () => {
    const q = (dockerFilter.get(s.key) || '').trim().toLowerCase();
    const shown = q ? sorted.filter(c => c.names[0].toLowerCase().includes(q) || (c.status || '').toLowerCase().includes(q)) : sorted;
    tableHost.replaceChildren(table(['Container', 'Status', ''], shown.map(c => {
      const cname = c.names[0].replace(/^\//, '');
      const url = safeHttpUrl(c.webUiUrl);
      const nameNode = url ? (() => {
        const a = el('a', 'web-link', cname);
        a.href = url; a.target = '_blank'; a.rel = 'noreferrer';
        return a;
      })() : cname;
      const autoPill = c.protected
        ? (c.autoStart ? el('span', 'pill ai-cat', 'auto') : null)
        : (() => {
            const ab = el('button', `pill pill-inline ${c.autoStart ? 'auto-on' : 'ai-cat'}`, c.autoStart ? 'auto' : 'manual');
            ab.type = 'button';
            ab.title = `Toggle auto-start (currently ${c.autoStart ? 'on' : 'off'})`;
            ab.addEventListener('click', () => ask(
              `Turn auto-start ${c.autoStart ? 'OFF' : 'ON'} for ${cname} on ${s.name}?`,
              () => act(s, { id: c.id, action: 'docker_autostart', autoStart: !c.autoStart }, `${cname}: auto-start ${c.autoStart ? 'off' : 'on'}`)));
            return ab;
          })();
      const nameCell = el('span', 'cname-cell',
        nameNode,
        c.isUpdateAvailable ? el('span', 'pill upd-badge', 'update') : null,
        autoPill);
      const infoBtn = el('button', 'small', 'info');
      infoBtn.type = 'button';
      infoBtn.addEventListener('click', () => openContainerDetails(s, c));
      const logBtn = el('button', 'small', 'logs');
      logBtn.type = 'button';
      logBtn.addEventListener('click', () => openLogs(s, c));
      const rowActions = isDead(c)
        ? [actionButton(s, c, 'remove_dead', 'remove')]
        : [
            ...(c.isUpdateAvailable ? [actionButton(s, c, 'update')] : []),
            ...(c.state === 'RUNNING' ? ['restart', 'stop'] : c.state === 'EXITED' ? ['start'] : []).map(a => actionButton(s, c, a)),
          ];
      return {
        bad: unhealthy(c),
        cells: [nameCell, c.status,
          c.protected
            ? el('span', 'actions', el('span', 'muted', 'protected'), infoBtn, logBtn)
            : el('span', 'actions', infoBtn, logBtn, ...rowActions)],
      };
    })));
  };
  filter.addEventListener('input', () => { dockerFilter.set(s.key, filter.value); renderRows(); });
  renderRows();

  const badgeParts = [`${running}/${list.length} running`];
  if (problems) badgeParts.push(`${problems} need attention`);
  if (updates) badgeParts.push(`${updates} update${updates === 1 ? '' : 's'}`);
  if (conflictItems.length) badgeParts.push(`${conflictItems.length} port conflict${conflictItems.length === 1 ? '' : 's'}`);

  return section(`${s.key}-docker`, 'Docker', badgeParts.join(' · '), problems || conflictItems.length,
    el('div', '', toolbar, conflictNode, tableHost));
}

function serverCard(s) {
  const d = s.sections;
  const link = el('a', '', s.name);
  link.href = s.url; link.rel = 'noreferrer'; link.target = '_blank';
  const syslogBtn = s.reachable ? (() => {
    const b = el('button', 'small server-head-btn', 'syslogs');
    b.type = 'button';
    b.addEventListener('click', () => openSyslogs(s));
    return b;
  })() : null;
  const card = el('article', '', el('h2', '', el('span', s.reachable ? 'dot up' : 'dot down'), link,
    el('span', 'muted', [d.info && `Unraid ${d.info.versions.core.unraid}`, d.info && `up ${since(d.info.os.uptime)}`, !s.reachable && 'offline'].filter(Boolean).join(' · ')),
    syslogBtn));
  if (d.metrics?.cpu) card.append(meter('CPU', d.metrics.cpu.percentTotal));
  if (d.metrics?.memory) card.append(meter('Memory', d.metrics.memory.percentTotal));
  if (d.upsDevices?.length) card.append(upsCard(s, d.upsDevices));
  if (d.array) card.append(...arrayCard(s, d.array, d.parityHistory));
  if (d.disks?.length) card.append(smartCard(s, d.disks));
  if (d.docker) card.append(dockerCard(s, d.docker));
  if (d.vms?.domains?.length) card.append(vmCard(s, d.vms.domains));
  if (d.shares) {
    card.append(section(`${s.key}-shares`, 'Shares', String(d.shares.length), false,
      table(['Share', 'Used', 'Free'], d.shares.map(x => ({ cells: [x.name, Number(x.used) ? bytes(x.used) : '–', bytes(x.free)] })))));
  }
  if (d.flash) {
    card.append(el('p', 'muted flash-line', `Boot flash: ${[d.flash.vendor, d.flash.product].filter(Boolean).join(' ') || d.flash.id}`));
  }
  if (d.plugins?.length) {
    card.append(section(`${s.key}-plugins`, 'Plugins', String(d.plugins.length), false,
      table(['Plugin', 'Version'], d.plugins.map(p => ({ cells: [p.name, p.version || '–'] })))));
  }
  if (d.notifications) card.append(notificationCard(s, d.notifications));
  if (!s.reachable && !s.errors.config) card.append(el('p', 'bad', 'Server unreachable'));
  else for (const [name, error] of Object.entries(s.errors)) card.append(el('p', 'bad', `${name}: ${error}`));
  return card;
}

function say(text, bad) {
  msg.textContent = text;
  msg.className = bad ? 'bad' : '';
  msg.hidden = !text;
}

async function request(url, options) {
  const r = await fetch(url, options);
  if (r.status === 401) { location.reload(); throw new Error('Signed out'); }
  const body = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if (!r.ok) throw new Error(body.error);
  return body;
}

let again = false;
async function maybeAutoTriage(servers) {
  if (!aiInfo.enabled || !aiInfo.auto_triage || autoTriaging) return;
  const now = Date.now();
  const untriaged = [];
  for (const s of servers || []) {
    for (const n of s.sections?.notifications?.list || []) {
      if (n.ai) continue;
      const k = `${s.key}|${n.id}`;
      const triedAt = autoTriageTried.get(k) || 0;
      if (now - triedAt >= 5 * 60 * 1000) untriaged.push(k);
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

async function load(afterAction) {
  if (loading) { again ||= afterAction === true; return; }
  loading = true;
  const flag = active ? '1' : '0';
  active = false;
  try {
    const data = await request(`api.php?active=${flag}`);
    if (data.thresholds) thresholds = data.thresholds;
    if (data.ai) aiInfo = data.ai;
    if (aiOpenBtn) aiOpenBtn.hidden = !aiInfo.enabled;
    if (webhookTestBtn) webhookTestBtn.hidden = !(data.webhooks > 0);
    const alerts = Array.isArray(data.alerts) ? data.alerts : [];
    lastServers = data.servers || [];
    lastAlerts = alerts;
    renderFleetSummary(lastServers, lastAlerts);
    renderAlerts(alerts, data.servers);
    pushDesktopNotifications(alerts);
    root.replaceChildren(...data.servers.map(serverCard));
    document.getElementById('updated').textContent = `Updated ${new Date(data.time * 1000).toLocaleTimeString()}`;
    maybeAutoTriage(data.servers);
  } catch (e) {
    document.getElementById('updated').textContent = `Refresh failed: ${e.message}`;
  } finally {
    loading = false;
    if (again) { again = false; load(); }
  }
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

function act(s, payload, label) {
  return postAction({ server: s.key, ...payload }, `${s.name}: `, label);
}

function actGlobal(payload, label) {
  return postAction(payload, '', label);
}

if (notifyBtn) {
  notifyBtn.addEventListener('click', async () => {
    if (!('Notification' in window)) return;
    if (desktopAlerts && Notification.permission === 'granted') {
      desktopAlerts = false;
      try { localStorage.setItem(NOTIFY_KEY, '0'); } catch { /* ignore */ }
      syncNotifyButton();
      return;
    }
    const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
    desktopAlerts = perm === 'granted';
    try { localStorage.setItem(NOTIFY_KEY, desktopAlerts ? '1' : '0'); } catch { /* ignore */ }
    if (!desktopAlerts) say('Browser blocked desktop notifications.', true);
    syncNotifyButton();
  });
  syncNotifyButton();
}

const logsDialog = document.getElementById('logs-dialog');
const logsTitle = document.getElementById('logs-title');
const logsMeta = document.getElementById('logs-meta');
const logsBody = document.getElementById('logs-body');
const logsFile = document.getElementById('logs-file');
const logsFilter = document.getElementById('logs-filter');
const logsTail = document.getElementById('logs-tail');
const logsTs = document.getElementById('logs-ts');
const logsTsWrap = document.getElementById('logs-ts-wrap');
const logsFollow = document.getElementById('logs-follow');
const logsDiagnose = document.getElementById('logs-diagnose');
const logsAi = document.getElementById('logs-ai');
const logsRefresh = document.getElementById('logs-refresh');
const logsCopy = document.getElementById('logs-copy');
let logCtx = null; // { kind: 'docker'|'syslog', serverKey, serverName, id, path, name, lines, cursor, timer, busy, follow }

function formatLogTs(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function visibleLogText() {
  if (!logCtx) return { text: '', shown: 0, total: 0 };
  const q = logsFilter.value.trim().toLowerCase();
  const showTs = logCtx.kind === 'docker' && logsTs.checked;
  const filtered = q ? logCtx.lines.filter(l => (l.message || '').toLowerCase().includes(q) || (l.timestamp || '').toLowerCase().includes(q)) : logCtx.lines;
  const text = filtered.map(l => showTs && l.timestamp ? `${formatLogTs(l.timestamp)}  ${l.message}` : (l.message || '')).join('\n');
  return { text, shown: filtered.length, total: logCtx.lines.length };
}

function renderLogs(stickBottom) {
  if (!logCtx) return;
  const atBottom = stickBottom || (logsBody.scrollHeight - logsBody.scrollTop - logsBody.clientHeight < 40);
  const { text, shown, total } = visibleLogText();
  logsBody.textContent = text || (total ? 'No lines match filter.' : 'No log lines returned.');
  const statusPart = logCtx.status ? `${logCtx.status} · ` : '';
  const countPart = shown === total ? `${total} lines` : `${shown} of ${total} lines`;
  logsMeta.textContent = `${statusPart}${countPart}`;
  if (atBottom) logsBody.scrollTop = logsBody.scrollHeight;
}

async function fetchLogs(incremental, isActive) {
  if (!logCtx || logCtx.busy) return;
  logCtx.busy = true;
  const ctx = logCtx;
  try {
    if (ctx.kind === 'syslog') {
      if (!ctx.path) return;
      const params = new URLSearchParams({
        view: 'syslog',
        server: ctx.serverKey,
        path: ctx.path,
        lines: logsTail.value,
        active: isActive ? '1' : '0',
      });
      const data = await request(`api.php?${params.toString()}`);
      if (logCtx !== ctx) return;
      ctx.status = `${data.name} (${data.totalLines} total)`;
      const rawLines = String(data.content || '').replace(/\r\n/g, '\n').split('\n');
      if (rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop();
      ctx.lines = rawLines.map(m => ({ timestamp: '', message: m }));
      renderLogs(!incremental);
      return;
    }
    const params = new URLSearchParams({
      view: 'logs',
      server: ctx.serverKey,
      id: ctx.id,
      tail: logsTail.value,
      active: isActive ? '1' : '0',
    });
    if (incremental && ctx.cursor) params.set('since', ctx.cursor);
    const data = await request(`api.php?${params.toString()}`);
    if (logCtx !== ctx) return;
    ctx.status = data.status || ctx.status;
    const incoming = Array.isArray(data.lines) ? data.lines : [];
    if (incremental && ctx.cursor) {
      if (incoming.length) {
        const last = ctx.lines[ctx.lines.length - 1];
        const fresh = last && incoming[0].timestamp === last.timestamp && incoming[0].message === last.message
          ? incoming.slice(1) : incoming;
        if (fresh.length) {
          const cap = Math.max(Number(logsTail.value) || 200, 1000);
          ctx.lines = [...ctx.lines, ...fresh].slice(-cap);
        }
      }
    } else {
      ctx.lines = incoming;
    }
    if (data.cursor) ctx.cursor = data.cursor;
    renderLogs(!incremental);
  } catch (e) {
    if (logCtx === ctx) {
      logsMeta.textContent = `Log error: ${e.message}`;
      if (!ctx.lines.length) logsBody.textContent = `Failed to load logs: ${e.message}`;
    }
  } finally {
    ctx.busy = false;
  }
}

function stopLogTimer() {
  if (logCtx?.timer) {
    clearInterval(logCtx.timer);
    logCtx.timer = null;
  }
}

function syncLogFollow() {
  const on = Boolean(logCtx?.follow);
  logsFollow.textContent = on ? 'Auto-refresh: on' : 'Auto-refresh: off';
  logsFollow.setAttribute('aria-pressed', String(on));
  stopLogTimer();
  if (on && logCtx) {
    logCtx.timer = setInterval(() => {
      if (!document.hidden && logsDialog.open) fetchLogs(logCtx.kind === 'docker', false);
    }, 3000);
  }
}

function resetLogAi() {
  logsAi.hidden = true;
  logsAi.className = 'logs-ai';
  logsAi.replaceChildren();
  logsDiagnose.hidden = !aiInfo.enabled;
  logsDiagnose.disabled = false;
  logsDiagnose.textContent = 'Diagnose with AI';
}

function openLogs(s, c) {
  stopLogTimer();
  const name = c.names[0].replace(/^\//, '');
  logCtx = { kind: 'docker', serverKey: s.key, serverName: s.name, id: c.id, path: '', name, status: c.status || '', lines: [], cursor: null, timer: null, busy: false, follow: false };
  logsFile.hidden = true;
  logsFile.replaceChildren();
  logsTsWrap.hidden = false;
  logsTitle.textContent = `${s.name} · ${name}`;
  logsMeta.textContent = 'Loading…';
  logsBody.textContent = 'Loading…';
  logsFilter.value = '';
  resetLogAi();
  syncLogFollow();
  logsDialog.showModal();
  fetchLogs(false, true);
}

async function openSyslogs(s) {
  stopLogTimer();
  logCtx = { kind: 'syslog', serverKey: s.key, serverName: s.name, id: '', path: '', name: 'System logs', status: '', lines: [], cursor: null, timer: null, busy: false, follow: false };
  logsFile.hidden = false;
  logsFile.replaceChildren(el('option', '', 'Loading files…'));
  logsTsWrap.hidden = true;
  logsTitle.textContent = `${s.name} · System logs`;
  logsMeta.textContent = 'Listing log files…';
  logsBody.textContent = 'Loading…';
  logsFilter.value = '';
  resetLogAi();
  syncLogFollow();
  logsDialog.showModal();
  const ctx = logCtx;
  try {
    const data = await request(`api.php?view=syslogs&server=${encodeURIComponent(s.key)}`);
    if (logCtx !== ctx) return;
    const files = Array.isArray(data.files) ? data.files : [];
    if (!files.length) {
      logsFile.hidden = true;
      logsMeta.textContent = 'No log files returned';
      logsBody.textContent = 'No log files available.';
      return;
    }
    files.sort((a, b) => (a.name === 'syslog' ? -1 : b.name === 'syslog' ? 1 : a.name.localeCompare(b.name)));
    logsFile.replaceChildren(...files.map(f => {
      const o = el('option', '', `${f.name} (${bytes((f.size || 0) / 1000)})`);
      o.value = f.path;
      return o;
    }));
    ctx.path = files[0].path;
    fetchLogs(false, true);
  } catch (e) {
    if (logCtx === ctx) {
      logsFile.hidden = true;
      logsMeta.textContent = e.message;
      logsBody.textContent = e.message;
    }
  }
}

logsFile.addEventListener('change', () => {
  if (!logCtx || logCtx.kind !== 'syslog') return;
  logCtx.path = logsFile.value;
  resetLogAi();
  fetchLogs(false, true);
});

logsDiagnose.addEventListener('click', async () => {
  if (!logCtx || !aiInfo.enabled) return;
  const ctx = logCtx;
  logsDiagnose.disabled = true;
  logsDiagnose.textContent = 'Diagnosing…';
  logsAi.hidden = false;
  logsAi.className = 'logs-ai';
  logsAi.replaceChildren(el('span', 'muted', `Analyzing recent logs with ${aiInfo.provider}…`));
  try {
    const payload = ctx.kind === 'docker'
      ? { action: 'ai_diagnose_logs', server: ctx.serverKey, id: ctx.id, tail: Number(logsTail.value) || 200 }
      : { action: 'ai_diagnose_syslog', server: ctx.serverKey, path: ctx.path, tail: Number(logsTail.value) || 200 };
    const r = await request('api.php', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify(payload),
    });
    if (logCtx !== ctx) return;
    logsAi.className = `logs-ai ${r.severity === 'crit' ? 'crit' : r.severity === 'warn' ? 'warn' : 'ok'}`;
    const kids = [
      el('div', 'logs-ai-head',
        el('span', `pill ${r.severity === 'crit' ? 'crit' : r.severity === 'warn' ? 'warn' : ''}`, r.severity || 'info'),
        el('strong', '', r.summary || 'Diagnosis complete'),
        el('span', 'muted', `(${r.provider})`)),
    ];
    if (r.root_cause) kids.push(el('p', 'logs-ai-cause', el('strong', '', 'Likely cause: '), r.root_cause));
    if (Array.isArray(r.steps) && r.steps.length) {
      kids.push(el('ul', 'logs-ai-steps', ...r.steps.map(st => el('li', '', st))));
    }
    logsAi.replaceChildren(...kids);
  } catch (e) {
    if (logCtx === ctx) {
      logsAi.className = 'logs-ai crit';
      logsAi.replaceChildren(el('span', 'bad', `AI diagnosis failed: ${e.message}`));
    }
  } finally {
    if (logCtx === ctx) {
      logsDiagnose.disabled = false;
      logsDiagnose.textContent = 'Diagnose with AI';
    }
  }
});

const auditDialog = document.getElementById('audit-dialog');
const auditMeta = document.getElementById('audit-meta');
const auditFilter = document.getElementById('audit-filter');
const auditBody = document.getElementById('audit-body');
let auditEntries = [];

function renderAudit() {
  const q = auditFilter.value.trim().toLowerCase();
  const rows = q ? auditEntries.filter(e => `${e.time} ${e.ip} ${e.event}`.toLowerCase().includes(q)) : auditEntries;
  auditMeta.textContent = rows.length === auditEntries.length ? `${rows.length} events` : `${rows.length} of ${auditEntries.length} events`;
  auditBody.replaceChildren(rows.length
    ? table(['Time', 'IP', 'Event'], rows.map(e => ({
        bad: /result=(?!ok\b)|login (bad|locked)|webhook_error/i.test(e.event),
        cells: [e.time ? new Date(e.time).toLocaleString() : '–', e.ip, e.event],
      })))
    : el('p', 'muted', 'No matching audit entries.'));
}

async function loadAudit() {
  auditMeta.textContent = 'Loading…';
  try {
    const data = await request('api.php?view=audit&limit=200');
    auditEntries = Array.isArray(data.entries) ? data.entries : [];
    renderAudit();
  } catch (e) {
    auditMeta.textContent = `Error: ${e.message}`;
  }
}

document.getElementById('audit-open').addEventListener('click', () => {
  auditFilter.value = '';
  auditDialog.showModal();
  loadAudit();
});
document.getElementById('audit-close').addEventListener('click', () => auditDialog.close());
auditDialog.addEventListener('click', e => { if (e.target === auditDialog) auditDialog.close(); });
document.getElementById('audit-refresh').addEventListener('click', loadAudit);
auditFilter.addEventListener('input', renderAudit);

document.getElementById('logs-close').addEventListener('click', () => logsDialog.close());
logsDialog.addEventListener('close', () => { stopLogTimer(); logCtx = null; });
logsDialog.addEventListener('click', e => { if (e.target === logsDialog) logsDialog.close(); });
logsFilter.addEventListener('input', () => renderLogs(false));
logsTs.addEventListener('change', () => renderLogs(false));
logsTail.addEventListener('change', () => { if (logCtx) { logCtx.cursor = null; fetchLogs(false, true); } });
logsRefresh.addEventListener('click', () => { if (logCtx) { logCtx.cursor = null; fetchLogs(false, true); } });
logsFollow.addEventListener('click', () => { if (!logCtx) return; logCtx.follow = !logCtx.follow; syncLogFollow(); if (logCtx.follow) fetchLogs(true, true); });
logsCopy.addEventListener('click', async () => {
  const { text } = visibleLogText();
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    logsCopy.textContent = 'Copied';
    setTimeout(() => { logsCopy.textContent = 'Copy'; }, 1200);
  } catch {
    say('Could not copy to clipboard.', true);
  }
});

// Container details drawer
const cdDialog = document.getElementById('container-dialog');
const cdTitle = document.getElementById('cd-title');
const cdMeta = document.getElementById('cd-meta');
const cdActions = document.getElementById('cd-actions');
const cdBody = document.getElementById('cd-body');

function bytesExact(b) {
  let v = Number(b);
  if (!Number.isFinite(v) || v < 0) return '–';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  return `${v.toFixed(v < 10 && i ? 1 : 0)} ${units[i]}`;
}

async function openContainerDetails(s, c) {
  const cname = c.names[0].replace(/^\//, '');
  cdTitle.textContent = `${s.name} · ${cname}`;
  cdMeta.textContent = 'Loading container details…';
  cdActions.replaceChildren();
  cdBody.textContent = 'Loading…';
  cdDialog.showModal();
  try {
    const data = await request(`api.php?view=container&server=${encodeURIComponent(s.key)}&id=${encodeURIComponent(c.id)}`);
    const ct = data.container;
    cdMeta.textContent = `${ct.state} · ${ct.status}${ct.isOrphaned ? ' · orphaned' : ''}`;

    const actNodes = [];
    const logsBtn = el('button', 'small', 'View logs');
    logsBtn.type = 'button';
    logsBtn.addEventListener('click', () => { cdDialog.close(); openLogs(s, c); });
    actNodes.push(logsBtn);
    const webUrl = safeHttpUrl(ct.webUiUrl);
    if (webUrl) {
      const a = el('a', 'small-link', 'Open WebUI');
      a.href = webUrl; a.target = '_blank'; a.rel = 'noreferrer';
      actNodes.push(a);
    }
    if (!ct.protected) {
      const autoBtn = el('button', 'small', ct.autoStart ? 'Turn auto-start OFF' : 'Turn auto-start ON');
      autoBtn.type = 'button';
      autoBtn.addEventListener('click', () => ask(
        `Turn auto-start ${ct.autoStart ? 'OFF' : 'ON'} for ${cname} on ${s.name}?`,
        () => { cdDialog.close(); act(s, { id: ct.id, action: 'docker_autostart', autoStart: !ct.autoStart }, `${cname}: auto-start`); }));
      actNodes.push(autoBtn);
    }
    cdActions.replaceChildren(...actNodes);

    const logWarn = Number(ct.sizeLog || 0) >= 100 * 1000 * 1000;
    const summaryRows = [
      { cells: ['Image', ct.image || '–'] },
      { cells: ['Command', ct.command || '–'] },
      { cells: ['Auto-start', ct.autoStart ? 'Enabled' : 'Disabled'] },
      { cells: ['RootFS / Writable', `${bytesExact(ct.sizeRootFs)} / ${bytesExact(ct.sizeRw)}`] },
      { bad: logWarn, cells: ['Log size', `${bytesExact(ct.sizeLog)}${logWarn ? ' (large!)' : ''}`] },
    ];
    if (ct.tailscaleEnabled || ct.tailscaleStatus) {
      const ts = ct.tailscaleStatus || {};
      const tsText = [ts.online ? 'online' : 'offline', ts.backendState, ts.keyExpired ? 'KEY EXPIRED' : (ts.keyExpiryDays ? `key expires in ${ts.keyExpiryDays}d` : '')].filter(Boolean).join(' · ');
      summaryRows.push({ bad: Boolean(ts.keyExpired), cells: ['Tailscale', tsText || 'enabled'] });
    }

    const parts = [table(['Field', 'Value'], summaryRows)];
    const ports = (ct.lanIpPorts && ct.lanIpPorts.length)
      ? ct.lanIpPorts.map(p => ({ cells: [p] }))
      : (ct.ports || []).map(p => ({ cells: [`${p.ip ? `${p.ip}:` : ''}${p.publicPort || '–'} -> ${p.privatePort || '–'}/${p.type}`] }));
    if (ports.length) {
      parts.push(el('h3', 'cd-sub', 'Ports'), table(['Mapping'], ports));
    }
    const mounts = Array.isArray(ct.mounts) ? ct.mounts : [];
    if (mounts.length) {
      parts.push(el('h3', 'cd-sub', 'Mounts'), table(['Source', 'Destination', 'Mode'], mounts.map(m => ({
        cells: [m.Source || m.source || '–', m.Destination || m.destination || '–', m.Mode || m.mode || (m.RW === false ? 'ro' : 'rw')],
      }))));
    }
    cdBody.replaceChildren(...parts);
  } catch (e) {
    cdMeta.textContent = e.message;
    cdBody.textContent = `Could not load details: ${e.message}`;
  }
}

document.getElementById('cd-close').addEventListener('click', () => cdDialog.close());
cdDialog.addEventListener('click', e => { if (e.target === cdDialog) cdDialog.close(); });

// AI Fleet Assistant modal (Brief + Ask Q&A)
const aiDialog = document.getElementById('ai-dialog');
const aiMeta = document.getElementById('ai-meta');
const aiBriefBtn = document.getElementById('ai-brief-btn');
const aiBriefBody = document.getElementById('ai-brief-body');
const aiAskForm = document.getElementById('ai-ask-form');
const aiQuestion = document.getElementById('ai-question');
const aiAskBtn = document.getElementById('ai-ask-btn');
const aiAskBody = document.getElementById('ai-ask-body');
let aiBriefLoaded = false;

async function runFleetBrief() {
  aiBriefBtn.disabled = true;
  aiBriefBtn.textContent = 'Generating…';
  aiBriefBody.replaceChildren(el('span', 'muted', `Analyzing ZUSE/CLU/TRON snapshot with ${aiInfo.provider}…`));
  try {
    const r = await request('api.php', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify({ action: 'ai_fleet_brief' }),
    });
    aiBriefLoaded = true;
    const sevCls = r.overall === 'critical' ? 'bad' : r.overall === 'attention' ? 'warn' : '';
    const kids = [
      el('div', 'logs-ai-head',
        el('span', `pill ${r.overall === 'critical' ? 'crit' : r.overall === 'attention' ? 'warn' : ''}`, r.overall || 'attention'),
        el('strong', sevCls, r.headline || 'Fleet brief ready')),
    ];
    if (Array.isArray(r.highlights) && r.highlights.length) {
      kids.push(el('ul', 'logs-ai-steps', ...r.highlights.map(h => el('li', '', h))));
    }
    if (Array.isArray(r.actions) && r.actions.length) {
      kids.push(table(['Server', 'Priority', 'Item', 'Recommendation'], r.actions.map(a => ({
        bad: a.priority === 'critical',
        warn: a.priority === 'warn',
        cells: [a.server || '–', a.priority || 'info', a.item || '–', a.recommendation || '–'],
      }))));
    }
    aiBriefBody.replaceChildren(...kids);
  } catch (e) {
    aiBriefBody.replaceChildren(el('span', 'bad', `Fleet brief failed: ${e.message}`));
  } finally {
    aiBriefBtn.disabled = false;
    aiBriefBtn.textContent = 'Refresh brief';
  }
}

async function runAskAi(question) {
  const q = question.trim();
  if (q.length < 2) return;
  aiAskBtn.disabled = true;
  aiAskBtn.textContent = 'Thinking…';
  aiAskBody.hidden = false;
  aiAskBody.replaceChildren(el('span', 'muted', `Asking ${aiInfo.provider}…`));
  try {
    const r = await request('api.php', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify({ action: 'ai_ask', question: q }),
    });
    const kids = [el('p', 'ai-answer', r.answer || 'No answer.')];
    if (Array.isArray(r.bullets) && r.bullets.length) {
      kids.push(el('ul', 'logs-ai-steps', ...r.bullets.map(b => el('li', '', b))));
    }
    aiAskBody.replaceChildren(...kids);
  } catch (e) {
    aiAskBody.replaceChildren(el('span', 'bad', `Ask failed: ${e.message}`));
  } finally {
    aiAskBtn.disabled = false;
    aiAskBtn.textContent = 'Ask';
  }
}

aiOpenBtn.addEventListener('click', () => {
  aiMeta.textContent = `${aiInfo.provider} · ${aiInfo.model}`;
  aiDialog.showModal();
  if (!aiBriefLoaded) runFleetBrief();
});
document.getElementById('ai-close').addEventListener('click', () => aiDialog.close());
aiDialog.addEventListener('click', e => { if (e.target === aiDialog) aiDialog.close(); });
aiBriefBtn.addEventListener('click', runFleetBrief);
aiAskForm.addEventListener('submit', e => { e.preventDefault(); runAskAi(aiQuestion.value); });
document.getElementById('ai-chips').addEventListener('click', e => {
  const b = e.target.closest('button[data-q]');
  if (!b) return;
  aiQuestion.value = b.dataset.q;
  runAskAi(b.dataset.q);
});

// Test webhooks button
webhookTestBtn.addEventListener('click', () => ask(
  'Send a test message to all configured webhooks?',
  () => actGlobal({ action: 'test_webhooks' }, 'Test webhooks')));

// Global fleet search (/ or Ctrl+K)
function searchFleet(raw) {
  const q = raw.trim().toLowerCase();
  if (!q) {
    fleetResults.hidden = true;
    fleetResults.replaceChildren();
    return;
  }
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
          root.replaceChildren(...lastServers.map(serverCard));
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
        push('Alert', s.name, n.subject || n.title || 'Notification', n.ai?.category || n.importance, () => {
          jumpToNotification(s.key, n.id, n.ai?.category || '');
        });
      }
    }
  }
  fleetResults.hidden = false;
  if (!hits.length) {
    fleetResults.replaceChildren(el('div', 'muted search-empty', 'No matches across ZUSE, CLU, or TRON.'));
    return;
  }
  fleetResults.replaceChildren(...hits.map(h => {
    const b = el('button', 'search-hit',
      el('span', 'pill ai-cat', h.kind), ' ',
      el('strong', '', `${h.srv}: ${h.label}`),
      h.sub ? el('span', 'muted', ` · ${h.sub}`) : null);
    b.type = 'button';
    b.addEventListener('click', () => {
      fleetResults.hidden = true;
      fleetSearch.value = '';
      h.jump();
    });
    return b;
  }));
}

fleetSearch.addEventListener('input', () => searchFleet(fleetSearch.value));
fleetSearch.addEventListener('keydown', e => { if (e.key === 'Escape') { fleetSearch.value = ''; fleetResults.hidden = true; fleetSearch.blur(); } });
document.addEventListener('click', e => { if (!e.target.closest('.search-wrap')) fleetResults.hidden = true; });
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    fleetSearch.focus();
    fleetSearch.select();
  } else if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) && !document.querySelector('dialog[open]')) {
    e.preventDefault();
    fleetSearch.focus();
  }
});

// Configurable auto-refresh interval
function applyRefreshRate(ms) {
  if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
  if (ms > 0) {
    refreshTimer = setInterval(() => { if (!document.hidden) load(); }, ms);
  }
}
try {
  const savedRate = localStorage.getItem(RATE_KEY);
  if (savedRate !== null && [...refreshRateSel.options].some(o => o.value === savedRate)) {
    refreshRateSel.value = savedRate;
  }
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

function downloadFile(filename, content, mime) {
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

document.getElementById('audit-export').addEventListener('click', () => {
  const q = auditFilter.value.trim().toLowerCase();
  const rows = q ? auditEntries.filter(e => `${e.time} ${e.ip} ${e.event}`.toLowerCase().includes(q)) : auditEntries;
  downloadFile('unraid-audit.json', JSON.stringify(rows, null, 2), 'application/json');
});

document.getElementById('confirm-no').addEventListener('click', () => dialog.close());
document.getElementById('refresh').addEventListener('click', () => { active = true; load(); });
for (const type of ['pointerdown', 'keydown']) document.addEventListener(type, () => { active = true; });
const chartApi = startCharts(document.getElementById('charts'), document.getElementById('range'), qs => request(`api.php?view=metrics&${qs}`));
document.getElementById('metrics-export').addEventListener('click', () => {
  const { csv, label, count } = chartApi.exportCsv();
  if (!count) { say('No chart samples to export yet.', true); return; }
  downloadFile(`unraid-metrics-${label}.csv`, csv, 'text/csv');
});
load();
