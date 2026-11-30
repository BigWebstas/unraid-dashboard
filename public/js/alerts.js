'use strict';
import { PRIO_RANK, PRIO_LABEL, el, bytes, isSsd, diskLimits, maintText, untilClock, noteDomId } from './dom.js?v=1.10.0';
import { stored, store } from './ui.js?v=1.10.0';

const NOTIFY_KEY = 'unraid-desktop-alerts';
let showSnoozed = false;
const ALERT_LIMIT = 5;
let showAll = stored('unraid-alerts-expanded', false) === true;
let activeTriageCat = null;
let knownAlerts = null;
let desktopAlerts = false;
try { desktopAlerts = localStorage.getItem(NOTIFY_KEY) === '1'; } catch { /* ignore */ }

export function initDesktopAlerts(btn, say) {
  if (!btn || !('Notification' in window)) return;
  const sync = () => {
    btn.hidden = false;
    const on = desktopAlerts && Notification.permission === 'granted';
    btn.textContent = on ? 'Desktop alerts: on' : 'Desktop alerts: off';
    btn.setAttribute('aria-pressed', String(on));
  };
  btn.addEventListener('click', async () => {
    if (desktopAlerts && Notification.permission === 'granted') {
      desktopAlerts = false;
      try { localStorage.setItem(NOTIFY_KEY, '0'); } catch { /* ignore */ }
      sync();
      return;
    }
    const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
    desktopAlerts = perm === 'granted';
    try { localStorage.setItem(NOTIFY_KEY, desktopAlerts ? '1' : '0'); } catch { /* ignore */ }
    if (!desktopAlerts) say('Browser blocked desktop notifications.', true);
    sync();
  });
  sync();
}

export function pushDesktopNotifications(alerts) {
  const activeAlerts = alerts.filter(a => !a.snoozed_until);
  const currentIds = new Set(activeAlerts.map(a => a.id));
  if (knownAlerts === null) {
    knownAlerts = currentIds;
    return;
  }
  if (desktopAlerts && 'Notification' in window && Notification.permission === 'granted') {
    for (const a of activeAlerts) {
      if (!knownAlerts.has(a.id)) {
        try { new Notification(`[${a.server_name}] ${a.title}`, { body: a.detail, tag: a.id }); } catch { /* ignore */ }
      }
    }
  }
  knownAlerts = currentIds;
}

export function renderFleetSummary(fleetBox, servers, alerts, limitsFor, jump, cortexSummary = null) {
  if (!servers || !servers.length) {
    fleetBox.hidden = true;
    return;
  }
  const online = servers.filter(s => s.reachable).length;
  let totalKb = 0, freeKb = 0, cRun = 0, cTotal = 0, cUpd = 0, peakCpu = null, peakMem = null;
  let hotTemp = 0, hotSrv = '', hotIsSsd = false;
  // Where each tile leads: the server that best explains its number.
  let fullest = null, fullestPct = -1, dockerSrv = null, dockerScore = -1, cpuSrv = null, cpuTop = -1, hotKey = null;
  for (const s of servers) {
    const d = s.sections || {};
    const kb = d.array?.capacity?.kilobytes;
    if (kb && Number(kb.total) && Number(kb.used) / Number(kb.total) > fullestPct) { fullestPct = Number(kb.used) / Number(kb.total); fullest = s.key; }
    if (d.docker) {
      const score = (d.docker.containers || []).reduce((n, c) => n + (/unhealthy|^dead/i.test(c.status || '') ? 100 : 0) + (c.isUpdateAvailable ? 1 : 0), 0);
      if (score > dockerScore) { dockerScore = score; dockerSrv = s.key; }
    }
    if (Number(d.metrics?.cpu?.percentTotal) > cpuTop) { cpuTop = Number(d.metrics.cpu.percentTotal); cpuSrv = s.key; }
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
      if ((dk.temp || 0) > hotTemp) { hotTemp = dk.temp; hotKey = s.key; hotSrv = s.name; hotIsSsd = isSsd(dk, false); }
    }
    for (const dk of d.array?.caches || []) {
      if ((dk.temp || 0) > hotTemp) { hotTemp = dk.temp; hotKey = s.key; hotSrv = `${s.name} cache`; hotIsSsd = isSsd(dk, true); }
    }
  }
  const activeAlerts = (alerts || []).filter(a => !a.snoozed_until);
  const critAlerts = activeAlerts.filter(a => a.severity === 'crit').length;
  const [hotWarn, hotCrit] = diskLimits(limitsFor(hotKey), hotIsSsd);

  const tile = (label, value, sub, cls, go) => {
    const t = el(go ? 'button' : 'div', `fleet-tile ${cls || ''}`,
      el('span', 'muted fleet-lbl', label),
      el('strong', 'num fleet-val', cls ? `${cls === 'bad' ? '✖' : '▲'} ${value}` : value),
      sub ? el('span', 'muted fleet-sub', sub) : null);
    if (go) { t.type = 'button'; t.dataset.fk = label; t.addEventListener('click', go); }
    return t;
  };
  const to = (key, section) => key ? () => jump(key, section) : null;
  const firstDown = servers.find(s => !s.reachable);

  const tiles = [
    tile('Servers', `${online}/${servers.length}`, online === servers.length ? 'all online' : `${servers.length - online} offline`, online < servers.length ? 'bad' : '', to((firstDown || servers[0]).key)),
    tile('Fleet array', totalKb ? `${bytes(freeKb)} free` : '–', totalKb ? `of ${bytes(totalKb)}` : 'pool-only', '', to(fullest, 'disks')),
    tile('Docker', `${cRun}/${cTotal}`, cUpd ? `${cUpd} update${cUpd === 1 ? '' : 's'} available` : 'running', '', to(dockerSrv, 'docker')),
    tile('Peak CPU / RAM', `${peakCpu !== null ? `${Math.round(peakCpu)}%` : '–'} / ${peakMem !== null ? `${Math.round(peakMem)}%` : '–'}`, 'across servers', '', to(cpuSrv)),
    tile('Hottest disk', hotTemp ? `${hotTemp}°C` : '–', hotSrv || '', hotTemp >= hotCrit ? 'bad' : hotTemp >= hotWarn ? 'warn' : '', to(hotKey, 'disks')),
    tile('Active alerts', String(activeAlerts.length), critAlerts ? `${critAlerts} critical` : activeAlerts.length ? 'warnings only' : 'all clear', critAlerts ? 'bad' : activeAlerts.length ? 'warn' : '',
      activeAlerts.length ? () => document.getElementById('alerts').scrollIntoView({ behavior: 'smooth', block: 'start' }) : null),
  ];
  if (cortexSummary?.enabled) {
    const hasCount = typeof cortexSummary.unacked === 'number';
    const u = hasCount ? cortexSummary.unacked : null;
    const e = hasCount ? (cortexSummary.errors || 0) : 0;
    tiles.push(tile(
      'Cortex issues',
      hasCount ? String(u) : '…',
      !hasCount ? 'loading' : e ? `${e} error+` : u ? 'warnings only' : 'all clear',
      e ? 'bad' : u ? 'warn' : '',
      () => {
        const sec = document.getElementById('cortex');
        if (!sec) return;
        sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
        sec.classList.remove('flash');
        void sec.offsetWidth;
        sec.classList.add('flash');
      }
    ));
  }

  fleetBox.hidden = false;
  fleetBox.replaceChildren(...tiles);
}

function renderTriageSummary(servers, ctx) {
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
  const head = el('div', 'triage-head', el('span', 'muted', `AI triage categories (${triaged.length} triaged · click a category to view & jump):`));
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
    const dismissCatBtn = el('button', 'small', `Dismiss all ${list.length} in ${activeTriageCat}`);
    dismissCatBtn.type = 'button';
    dismissCatBtn.addEventListener('click', () => ctx.ask(
      `Dismiss all ${list.length} triaged "${activeTriageCat}" notification${list.length === 1 ? '' : 's'}?`,
      async () => {
        for (const [sKey, ids] of byServer.entries()) {
          await ctx.postAction({ server: sKey, action: 'dismiss_selected', ids }, '', `Dismiss ${activeTriageCat}`);
        }
      }, { verb: `Dismiss ${list.length}` }));
    const closeBtn = el('button', 'small', 'Close');
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', () => { activeTriageCat = null; drawDrawer(); });

    const drawerHead = el('div', 'triage-drawer-head',
      el('strong', '', `${activeTriageCat} (${list.length})`),
      el('span', 'actions', dismissCatBtn, closeBtn));

    const ul = el('ul', 'triage-links', ...list.map(x => {
      const p = x.ai.priority || 'monitor';
      const link = el('a', 'triage-link', `${x.serverName}: ${x.subject || x.title || 'Notification'}`);
      link.href = `#${noteDomId(x.serverKey, x.id)}`;
      link.addEventListener('click', e => { e.preventDefault(); ctx.jumpToNotification(x.serverKey, x.id, activeTriageCat); });
      const dismissBtn = el('button', 'small', 'dismiss');
      dismissBtn.type = 'button';
      dismissBtn.addEventListener('click', () => {
        dismissBtn.disabled = true;
        ctx.postAction({ server: x.serverKey, id: x.id, action: 'dismiss' }, `${x.serverName}: `, 'Dismiss');
      });
      const li = el('li', p === 'critical' ? 'bad' : p === 'action_needed' ? 'warn' : p === 'noise' ? 'muted' : '',
        el('span', 'triage-item-text',
          el('span', `pill ai-${p}`, PRIO_LABEL[p] || p), ' ',
          link,
          x.ai.summary ? el('span', 'muted', ` — ${x.ai.summary}`) : null),
        dismissBtn);
      li.dataset.row = `${x.serverKey}:${x.id}`;
      return li;
    }));
    drawer.replaceChildren(drawerHead, ul);
  };

  for (const [cat, list] of cats) {
    const worst = list[0].ai.priority || 'monitor';
    const b = el('button', `small pill-btn ai-${worst}`, `${cat} (${list.length})`);
    b.type = 'button';
    b.dataset.cat = cat;
    b.setAttribute('aria-pressed', String(cat === activeTriageCat));
    b.addEventListener('click', () => { activeTriageCat = activeTriageCat === cat ? null : cat; drawDrawer(); });
    pills.append(b);
  }
  box.append(head, pills, drawer);
  drawDrawer();
  return box;
}

// The AI's text is shown, never acted on.
function fixDetails(a, ctx, again) {
  const key = `fix-${a.id}`;
  const body = el('div', 'fix-body',
    a.fix.steps.length ? el('ol', '', ...a.fix.steps.map(step => el('li', '', step))) : null,
    a.fix.caution ? el('p', 'warn', `▲ Caution: ${a.fix.caution}`) : null,
    el('p', 'muted fix-note', `Suggested by AI (${a.fix.provider}). Check each step before running it.`, again ? ' ' : null, again));
  const d = el('details', 'alert-fix', el('summary', '', el('span', 'pill ai-monitor', 'fix'), ' ', a.fix.summary || 'Suggested steps'), body);
  d.dataset.key = key;
  d.querySelector('summary').dataset.fk = 'fix';
  d.open = ctx.open.has(key);
  d.addEventListener('toggle', () => { if (d.isConnected) { if (d.open) ctx.open.add(key); else ctx.open.delete(key); } });
  return d;
}

export function renderAlerts(alertsBox, alerts, servers, ctx) {
  const activeAlerts = alerts.filter(a => !a.snoozed_until);
  const snoozedAlerts = alerts.filter(a => a.snoozed_until);
  const triageNode = renderTriageSummary(servers, ctx);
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

  const aiInfo = ctx.getAiInfo();
  const controls = el('span', 'alert-controls');
  const hasUnraidAlerts = alerts.some(a => a.kind === 'unraid_alert' || a.kind === 'unraid_warning');
  if (hasUnraidAlerts && aiInfo.enabled) {
    const prov = aiInfo.provider ? aiInfo.provider[0].toUpperCase() + aiInfo.provider.slice(1) : 'AI';
    const triageBtn = el('button', 'small', `AI triage (${prov})`);
    triageBtn.type = 'button';
    triageBtn.addEventListener('click', () => { triageBtn.disabled = true; ctx.actGlobal({ action: 'ai_triage' }, `AI triage (${prov})`); });
    controls.append(triageBtn);
  }
  if (hasUnraidAlerts) {
    const dismissAll = el('button', 'small', 'Dismiss all Unraid notifications');
    dismissAll.type = 'button';
    dismissAll.addEventListener('click', () => ctx.ask('Dismiss all unread Unraid notifications across every server? They move to each server\'s archive.',
      () => ctx.actGlobal({ action: 'dismiss_all_servers' }, 'Dismiss all notifications'), { verb: 'Dismiss all' }));
    controls.append(dismissAll);
  }
  if (snoozedAlerts.length) {
    const toggle = el('button', 'small', showSnoozed ? 'Hide snoozed' : `Show snoozed (${snoozedAlerts.length})`);
    toggle.type = 'button';
    toggle.dataset.fk = 'toggle-snoozed';
    toggle.addEventListener('click', () => { showSnoozed = !showSnoozed; renderAlerts(alertsBox, alerts, servers, ctx); });
    controls.append(toggle);
    if (showSnoozed) {
      const clear = el('button', 'small', 'Unsnooze all');
      clear.type = 'button';
      clear.addEventListener('click', () => ctx.actGlobal({ action: 'alert_unsnooze_all' }, 'Unsnooze all'));
      controls.append(clear);
    }
  }

  const head = el('div', 'alert-head',
    el('strong', crits ? 'bad' : warns ? 'warn' : 'muted', summaryParts.length ? `Alerts · ${summaryParts.join(' · ')}` : 'AI Notification Triage'),
    controls);

  // A long list pushes the servers off screen, so start with the most severe few.
  const long = activeAlerts.length > ALERT_LIMIT + 1;
  const top = long && !showAll ? activeAlerts.slice(0, ALERT_LIMIT) : activeAlerts;
  const shown = showSnoozed ? [...top, ...snoozedAlerts] : top;
  let more = null;
  if (long) {
    const hidden = activeAlerts.slice(top.length);
    const hiddenCrit = hidden.filter(a => a.severity === 'crit').length;
    const parts = [hiddenCrit && `${hiddenCrit} critical`, hidden.length - hiddenCrit && `${hidden.length - hiddenCrit} warning${hidden.length - hiddenCrit === 1 ? '' : 's'}`].filter(Boolean);
    more = el('button', 'small alert-more', showAll ? 'Show fewer alerts' : `Show all ${activeAlerts.length} alerts (${parts.join(', ')} hidden)`);
    more.type = 'button';
    more.dataset.fk = 'alerts-more';
    more.setAttribute('aria-expanded', String(showAll));
    more.addEventListener('click', () => {
      showAll = !showAll;
      store('unraid-alerts-expanded', showAll);
      renderAlerts(alertsBox, alerts, servers, ctx);
      alertsBox.querySelector('.alert-more')?.focus();
    });
  }
  const list = shown.length ? el('ul', 'alert-list', ...shown.map(a => {
    const snoozed = Boolean(a.snoozed_until);
    const pillText = a.in_maintenance ? `maint ${maintText(a.snoozed_until)}` : snoozed ? `snoozed til ${untilClock(a.snoozed_until)}` : a.severity;
    const pill = el('span', `pill ${snoozed ? 'snoozed' : a.severity}`, pillText);
    const btns = el('span', 'actions');
    if (a.kind === 'unraid_alert' || a.kind === 'unraid_warning') {
      const d = el('button', 'small', 'dismiss all');
      d.type = 'button';
      d.addEventListener('click', () => ctx.ask(`Dismiss all unread notifications on ${a.server_name}? They move to the server's archive.`,
        () => ctx.postAction({ server: a.server, action: 'dismiss_all' }, `${a.server_name}: `, 'Dismiss all'), { verb: 'Dismiss all' }));
      btns.append(d);
    }
    if (a.in_maintenance) {
      const em = el('button', 'small', 'end maint');
      em.type = 'button';
      em.addEventListener('click', () => ctx.postAction({ server: a.server, action: 'server_maintenance', minutes: 0 }, `${a.server_name}: `, 'End maintenance'));
      btns.append(em);
    } else if (snoozed) {
      const u = el('button', 'small', 'unsnooze');
      u.type = 'button';
      u.addEventListener('click', () => ctx.actGlobal({ action: 'alert_unsnooze', id: a.id }, 'Unsnooze'));
      btns.append(u);
    } else {
      for (const [label, mins] of [['snooze 1h', 60], ['24h', 1440]]) {
        const b = el('button', 'small', label);
        b.type = 'button';
        b.addEventListener('click', () => ctx.actGlobal({ action: 'alert_snooze', id: a.id, minutes: mins }, `Snooze ${a.title}`));
        btns.append(b);
      }
    }
    const go = el('button', 'alert-link', `${a.server_name}: ${a.title}`);
    go.type = 'button';
    go.title = 'Show on the server card';
    go.addEventListener('click', () => ctx.jumpToAlert(a));
    const li = el('li', snoozed ? 'muted' : (a.severity === 'crit' ? 'bad' : 'warn'),
      el('span', 'alert-text', pill, ' ', go, a.detail ? ` — ${a.detail}` : ''),
      btns);
    li.dataset.row = a.id;
    const aiNow = ctx.getAiInfo();
    const askAgain = label => {
      const b = el('button', 'small', label);
      b.type = 'button';
      b.addEventListener('click', () => ctx.actGlobal({ action: 'ai_suggest', id: a.id }, `Suggest fix for ${a.title}`));
      return b;
    };
    if (a.fix) li.append(fixDetails(a, ctx, aiNow.enabled && !ctx.readOnly ? askAgain('ask again') : null));
    else if (aiNow.enabled && !ctx.readOnly) btns.prepend(askAgain('suggest fix'));
    return li;
  })) : null;

  alertsBox.className = crits ? 'alerts-panel crit' : warns ? 'alerts-panel warn' : 'alerts-panel';
  alertsBox.replaceChildren(...[head, list, more, triageNode].filter(Boolean));
}
