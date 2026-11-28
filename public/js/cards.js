'use strict';
import { PRIO_RANK, PRIO_LABEL, el, bytes, since, untilClock, durationText, speedText, safeHttpUrl, meter, section, table, noteDomId } from './dom.js';

function parityControls(s, a, ctx) {
  const p = a.parityCheckStatus || {};
  const hasParity = Array.isArray(a.parities) && a.parities.length > 0;
  const btns = [];
  const addBtn = (label, action, prompt) => {
    const b = el('button', 'small', label);
    b.type = 'button';
    b.addEventListener('click', () => ctx.ask(prompt, () => ctx.act(s, { action }, label)));
    btns.push(b);
  };
  if (p.running) {
    if (p.paused) addBtn('Resume parity', 'parity_resume', `Resume parity check on ${s.name}?`);
    else addBtn('Pause parity', 'parity_pause', `Pause running parity check on ${s.name}?`);
    addBtn('Cancel parity', 'parity_cancel', `Cancel running parity check on ${s.name}?`);
  } else if (hasParity) {
    addBtn('Start parity check', 'parity_start', `Start a non-correcting parity check on ${s.name}?`);
    addBtn('Correcting check', 'parity_start_correct', `Start a CORRECTING parity check on ${s.name}?`);
  }
  return btns.length ? el('div', 'row-actions', ...btns) : null;
}

function arrayCard(s, a, parityHistory, ctx) {
  const out = [];
  const cap = a.capacity.kilobytes;
  const pct = 100 * Number(cap.used) / Number(cap.total) || 0;
  if (Number(cap.total)) out.push(meter('Array', pct, `${bytes(cap.free)} free of ${bytes(cap.total)}`));
  const p = a.parityCheckStatus || {};
  const speed = p.speed && p.speed !== '0' ? ` @ ${speedText(p.speed)}` : '';
  const parity = p.running
    ? `Parity check ${p.paused ? 'paused' : 'running'}, ${p.progress ?? 0}%${speed}`
    : p.date ? `Last parity check ${new Date(p.date).toLocaleDateString()}: ${String(p.status).toLowerCase()}, ${p.errors ?? 0} errors`
    : 'No parity check recorded';
  out.push(el('p', p.errors > 0 ? 'bad' : 'muted', `${String(a.state).toLowerCase().replaceAll('_', ' ')} · ${parity}`));
  const pCtrl = parityControls(s, a, ctx);
  if (pCtrl) out.push(pCtrl);

  const thresholds = ctx.getThresholds();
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
  out.push(section(ctx.open, `${s.key}-disks`, 'Disks', bad ? `${bad} with problems` : `${disks.length}${hottest ? ` · max ${hottest}°C` : ''}`, bad > 0,
    table(['Disk', 'Temp', 'Errors', 'Used'], disks.map(d => ({
      bad: isBad(d), warn: isWarn(d),
      cells: [d.name, d.temp ? `${d.temp}°C` : 'spun down', String(d.numErrors ?? 0), Number(d.fsSize) ? `${Math.round(100 * d.fsUsed / d.fsSize)}%` : '–'],
    })))));

  if (Array.isArray(parityHistory) && parityHistory.length) {
    const anyErr = parityHistory.some(x => (x.errors || 0) > 0);
    out.push(section(ctx.open, `${s.key}-parity-hist`, 'Parity history', `${parityHistory.length} runs`, anyErr,
      table(['Date', 'Status', 'Duration', 'Speed', 'Errors'], parityHistory.slice(0, 10).map(h => ({
        bad: (h.errors || 0) > 0 || h.status === 'FAILED',
        cells: [h.date ? new Date(h.date).toLocaleDateString() : '–', String(h.status || '–').toLowerCase(), durationText(h.duration), speedText(h.speed), String(h.errors ?? 0)],
      })))));
  }
  return out;
}

function smartCard(s, disks, ctx) {
  const isBad = d => d.smartStatus && !['OK', 'UNKNOWN'].includes(String(d.smartStatus).toUpperCase());
  const failed = disks.filter(isBad).length;
  const okCount = disks.filter(d => String(d.smartStatus || '').toUpperCase() === 'OK').length;
  return section(ctx.open, `${s.key}-smart`, 'SMART health', failed ? `${failed} failed` : `${okCount}/${disks.length} OK`, failed,
    table(['Device', 'Model', 'SMART', 'Temp', 'State'], disks.map(d => ({
      bad: isBad(d),
      cells: [d.device || '–', d.name || '–', d.smartStatus || '–', d.temperature ? `${Math.round(d.temperature)}°C` : '–', d.isSpinning ? 'active' : 'standby'],
    }))));
}

function upsCard(s, devices, ctx) {
  const isBad = u => !String(u.status || '').toUpperCase().includes('ONLINE');
  const bad = devices.some(isBad);
  const first = devices[0];
  const badge = bad ? first.status : `${first.status} · ${first.battery?.chargeLevel ?? '?'}% · ${first.power?.loadPercentage ?? '?'}% load`;
  return section(ctx.open, `${s.key}-ups`, 'UPS', badge, bad,
    table(['UPS', 'Status', 'Battery', 'Runtime', 'Load'], devices.map(u => {
      const watts = u.power?.currentPower ? ` (${Math.round(u.power.currentPower)}W)` : '';
      return {
        bad: isBad(u),
        cells: [u.name || u.model || 'UPS', u.status || '–', u.battery?.chargeLevel !== undefined ? `${u.battery.chargeLevel}%` : '–', durationText(u.battery?.estimatedRuntime), u.power?.loadPercentage !== undefined ? `${u.power.loadPercentage}%${watts}` : '–'],
      };
    })));
}

function actionButton(s, c, action, label, ctx) {
  const text = label || action;
  const b = el('button', 'small', text);
  b.type = 'button';
  const name = c.names[0].replace(/^\//, '');
  const prompt = action === 'remove_dead'
    ? `Permanently remove dead container ${name} on ${s.name}? The image is kept.`
    : action === 'update'
    ? `Pull the latest image and recreate ${name} on ${s.name}?`
    : `${text[0].toUpperCase() + text.slice(1)} ${name} on ${s.name}?`;
  b.addEventListener('click', () => ctx.ask(prompt, () => ctx.act(s, { id: c.id, action }, `${name}: ${text}`)));
  return b;
}

function vmCard(s, domains, ctx) {
  const running = domains.filter(x => x.state === 'RUNNING').length;
  const crashed = domains.some(x => x.state === 'CRASHED');
  const vmBtn = (v, label, action) => {
    const b = el('button', 'small', label);
    b.type = 'button';
    b.addEventListener('click', () => ctx.ask(`${label[0].toUpperCase() + label.slice(1)} VM ${v.name} on ${s.name}?`,
      () => ctx.act(s, { id: v.id, action }, `VM ${v.name}: ${label}`)));
    return b;
  };
  return section(ctx.open, `${s.key}-vms`, 'VMs', `${running}/${domains.length} running`, crashed,
    table(['VM', 'State', ''], domains.map(v => {
      const actions = [];
      if (v.id && !v.protected) {
        if (v.state === 'RUNNING') {
          actions.push(vmBtn(v, 'pause', 'vm_pause'), vmBtn(v, 'reboot', 'vm_reboot'), vmBtn(v, 'stop', 'vm_stop'), vmBtn(v, 'reset', 'vm_reset'), vmBtn(v, 'force stop', 'vm_force_stop'));
        } else if (v.state === 'PAUSED') {
          actions.push(vmBtn(v, 'resume', 'vm_resume'), vmBtn(v, 'reset', 'vm_reset'), vmBtn(v, 'force stop', 'vm_force_stop'));
        } else {
          actions.push(vmBtn(v, 'start', 'vm_start'));
        }
      }
      return {
        bad: v.state === 'CRASHED',
        cells: [v.name, v.state.toLowerCase(), v.protected ? el('span', 'muted', 'protected') : el('span', 'actions', ...actions)],
      };
    })));
}

function notificationCard(s, data, ctx) {
  const n = data.overview.unread;
  const urgent = n.alert + n.warning;
  const selected = new Set();
  let checkboxes = [];
  const aiInfo = ctx.getAiInfo();

  const sorted = [...data.list].sort((a, b) => (a.ai ? (PRIO_RANK[a.ai.priority] ?? 4) : 5) - (b.ai ? (PRIO_RANK[b.ai.priority] ?? 4) : 5));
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
  const matchesFilter = (x, f) => !f || (f.startsWith('cat:') ? (x.ai?.category || '') === f.slice(4) : f.startsWith('prio:') ? (x.ai?.priority || '') === f.slice(5) : true);

  const renderList = () => {
    const curFilter = ctx.noteFilter.get(s.key) || '';
    const visible = curFilter ? sorted.filter(x => matchesFilter(x, curFilter)) : sorted;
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
      cb.addEventListener('change', () => { if (cb.checked) selected.add(x.id); else selected.delete(x.id); syncBulk(); });
      checkboxes.push({ cb, id: x.id });
      const b = el('button', 'small', 'dismiss');
      b.type = 'button';
      b.addEventListener('click', () => { b.disabled = true; ctx.act(s, { id: x.id, action: 'dismiss' }, 'Dismiss'); });

      const textCol = el('span', 'note-body', el('div', '', el('strong', '', x.subject || x.title), ' ', x.description || ''));
      if (x.ai) {
        const p = x.ai.priority || 'monitor';
        const cat = x.ai.category || 'other';
        const catBtn = el('button', 'pill ai-cat pill-inline', cat);
        catBtn.type = 'button';
        catBtn.title = `Filter by ${cat}`;
        catBtn.addEventListener('click', e => {
          e.preventDefault();
          ctx.noteFilter.set(s.key, ctx.noteFilter.get(s.key) === `cat:${cat}` ? '' : `cat:${cat}`);
          renderList();
        });
        textCol.append(el('div', 'ai-meta',
          el('span', `pill ai-${p}`, PRIO_LABEL[p] || p),
          catBtn,
          el('span', 'muted', x.ai.summary || ''),
          x.ai.reason ? el('span', 'muted', ` · ${x.ai.reason}`) : null));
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
    for (const item of checkboxes) { item.cb.checked = selectAllBox.checked; if (selectAllBox.checked) selected.add(item.id); else selected.delete(item.id); }
    syncBulk();
  });
  dismissSelBtn.addEventListener('click', () => {
    const ids = [...selected];
    if (!ids.length) return;
    ctx.ask(`Dismiss ${ids.length} selected notification${ids.length === 1 ? '' : 's'} on ${s.name}?`,
      () => ctx.act(s, { action: 'dismiss_selected', ids }, `Dismiss ${ids.length} selected`));
  });

  const body = el('div');
  if (n.total) {
    const bar = el('div', 'row-actions');
    if (sorted.length) bar.append(el('label', 'logs-opt', selectAllBox, 'Select all'), dismissSelBtn);
    if (aiInfo.enabled) {
      const hasTriage = triaged.length > 0;
      const aiBtn = el('button', 'small', hasTriage ? 'Re-triage AI' : 'AI triage');
      aiBtn.type = 'button';
      aiBtn.addEventListener('click', () => { aiBtn.disabled = true; ctx.act(s, { action: 'ai_triage', force: hasTriage }, 'AI triage'); });
      bar.append(aiBtn);
    }
    if (aiDismissIds.length) {
      const noiseBtn = el('button', 'small', `Dismiss ${aiDismissIds.length} AI-noise`);
      noiseBtn.type = 'button';
      noiseBtn.addEventListener('click', () => ctx.ask(
        `Dismiss ${aiDismissIds.length} notification${aiDismissIds.length === 1 ? '' : 's'} on ${s.name} marked safe to dismiss by AI?`,
        () => ctx.act(s, { action: 'dismiss_selected', ids: aiDismissIds }, `Dismiss ${aiDismissIds.length} AI-noise`)));
      bar.append(noiseBtn);
    }
    for (const [imp, count, label] of [['ALERT', n.alert, 'alerts'], ['WARNING', n.warning, 'warnings'], ['INFO', n.info, 'info']]) {
      if (count > 0 && count < n.total) {
        const btn = el('button', 'small', `Dismiss ${count} ${label}`);
        btn.type = 'button';
        btn.addEventListener('click', () => ctx.ask(`Dismiss all ${count} unread ${label} on ${s.name}?`,
          () => ctx.act(s, { action: 'dismiss_all', importance: imp }, `Dismiss ${label}`)));
        bar.append(btn);
      }
    }
    const all = el('button', 'small', `Dismiss all ${n.total}`);
    all.type = 'button';
    all.addEventListener('click', () => ctx.ask(`Dismiss all ${n.total} unread notifications on ${s.name}? They move to the server's archive.`,
      () => ctx.act(s, { action: 'dismiss_all' }, 'Dismiss all')));
    bar.append(all);
    body.append(bar);
  }
  if (triaged.length) {
    const addFilterBtn = (label, filterVal, cls) => {
      const b = el('button', `small pill-btn ${cls || ''}`, label);
      b.type = 'button';
      b.dataset.filter = filterVal;
      if (filterVal) b.dataset.noteFilter = `${s.key}:${filterVal}`;
      b.addEventListener('click', () => { ctx.noteFilter.set(s.key, ctx.noteFilter.get(s.key) === filterVal ? '' : filterVal); renderList(); });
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
  if (n.total > sorted.length) body.append(el('p', 'muted', `Showing newest ${sorted.length} of ${n.total}.`));
  return section(ctx.open, `${s.key}-alerts`, 'Notifications', n.total ? `${n.total} unread${urgent ? ` · ${urgent} warnings/alerts` : ''}` : 'none', urgent, body);
}

function dockerCard(s, dockerData, ctx) {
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
  filter.value = ctx.dockerFilter.get(s.key) || '';
  toolbar.append(filter);

  const checkUpdBtn = el('button', 'small', 'Check updates');
  checkUpdBtn.type = 'button';
  checkUpdBtn.addEventListener('click', () => { checkUpdBtn.disabled = true; ctx.act(s, { action: 'docker_refresh_digests' }, 'Check for updates'); });
  toolbar.append(checkUpdBtn);

  if (updatesActionable) {
    const b = el('button', 'small', `Update ${updatesActionable}`);
    b.type = 'button';
    b.addEventListener('click', () => ctx.ask(`Pull latest images and update ${updatesActionable} container${updatesActionable === 1 ? '' : 's'} on ${s.name}? Protected containers are skipped.`,
      () => ctx.act(s, { action: 'docker_update_all' }, 'Update containers')));
    toolbar.append(b);
  }
  if (stoppedActionable) {
    const b = el('button', 'small', `Start ${stoppedActionable} stopped`);
    b.type = 'button';
    b.addEventListener('click', () => ctx.ask(`Start ${stoppedActionable} stopped auto-start container${stoppedActionable === 1 ? '' : 's'} on ${s.name}?`,
      () => ctx.act(s, { action: 'docker_start_stopped' }, 'Start stopped containers')));
    toolbar.append(b);
  }
  if (unhealthyActionable) {
    const b = el('button', 'small', `Restart ${unhealthyActionable} unhealthy`);
    b.type = 'button';
    b.addEventListener('click', () => ctx.ask(`Restart ${unhealthyActionable} unhealthy container${unhealthyActionable === 1 ? '' : 's'} on ${s.name}?`,
      () => ctx.act(s, { action: 'docker_restart_unhealthy' }, 'Restart unhealthy containers')));
    toolbar.append(b);
  }
  if (deadActionable) {
    const b = el('button', 'small', `Remove ${deadActionable} dead`);
    b.type = 'button';
    b.addEventListener('click', () => ctx.ask(`Permanently remove ${deadActionable} dead container${deadActionable === 1 ? '' : 's'} on ${s.name}? Images are kept.`,
      () => ctx.act(s, { action: 'docker_remove_dead' }, 'Remove dead containers')));
    toolbar.append(b);
  }

  const conflictNode = conflictItems.length ? el('p', 'warn conflicts', `Port conflicts (${conflictItems.length}): ${conflictItems.join(' · ')}`) : null;
  const tableHost = el('div');

  const renderRows = () => {
    const q = (ctx.dockerFilter.get(s.key) || '').trim().toLowerCase();
    const shown = q ? sorted.filter(c => c.names[0].toLowerCase().includes(q) || (c.status || '').toLowerCase().includes(q)) : sorted;
    tableHost.replaceChildren(table(['Container', 'Status', ''], shown.map(c => {
      const cname = c.names[0].replace(/^\//, '');
      const url = safeHttpUrl(c.webUiUrl);
      const nameNode = url ? (() => { const a = el('a', 'web-link', cname); a.href = url; a.target = '_blank'; a.rel = 'noreferrer'; return a; })() : cname;
      const autoPill = c.protected
        ? (c.autoStart ? el('span', 'pill ai-cat', 'auto') : null)
        : (() => {
            const ab = el('button', `pill pill-inline ${c.autoStart ? 'auto-on' : 'ai-cat'}`, c.autoStart ? 'auto' : 'manual');
            ab.type = 'button';
            ab.title = `Toggle auto-start (currently ${c.autoStart ? 'on' : 'off'})`;
            ab.addEventListener('click', () => ctx.ask(
              `Turn auto-start ${c.autoStart ? 'OFF' : 'ON'} for ${cname} on ${s.name}?`,
              () => ctx.act(s, { id: c.id, action: 'docker_autostart', autoStart: !c.autoStart }, `${cname}: auto-start ${c.autoStart ? 'off' : 'on'}`)));
            return ab;
          })();
      const nameCell = el('span', 'cname-cell', nameNode, c.isUpdateAvailable ? el('span', 'pill upd-badge', 'update') : null, autoPill);
      const infoBtn = el('button', 'small', 'info');
      infoBtn.type = 'button';
      infoBtn.addEventListener('click', () => ctx.openContainerDetails(s, c));
      const logBtn = el('button', 'small', 'logs');
      logBtn.type = 'button';
      logBtn.addEventListener('click', () => ctx.openLogs(s, c));
      const rowActions = isDead(c)
        ? [actionButton(s, c, 'remove_dead', 'remove', ctx)]
        : [
            ...(c.isUpdateAvailable ? [actionButton(s, c, 'update', 'update', ctx)] : []),
            ...(c.state === 'RUNNING' ? ['restart', 'stop'] : c.state === 'EXITED' ? ['start'] : []).map(a => actionButton(s, c, a, a, ctx)),
          ];
      return {
        bad: unhealthy(c),
        cells: [nameCell, c.status,
          c.protected ? el('span', 'actions', el('span', 'muted', 'protected'), infoBtn, logBtn) : el('span', 'actions', infoBtn, logBtn, ...rowActions)],
      };
    })));
  };
  filter.addEventListener('input', () => { ctx.dockerFilter.set(s.key, filter.value); renderRows(); });
  renderRows();

  const badgeParts = [`${running}/${list.length} running`];
  if (problems) badgeParts.push(`${problems} need attention`);
  if (updates) badgeParts.push(`${updates} update${updates === 1 ? '' : 's'}`);
  if (conflictItems.length) badgeParts.push(`${conflictItems.length} port conflict${conflictItems.length === 1 ? '' : 's'}`);

  return section(ctx.open, `${s.key}-docker`, 'Docker', badgeParts.join(' · '), problems || conflictItems.length, el('div', '', toolbar, conflictNode, tableHost));
}

export function serverCard(s, ctx) {
  const d = s.sections;
  const link = el('a', '', s.name);
  link.href = s.url; link.rel = 'noreferrer'; link.target = '_blank';
  const maintUntil = ctx.getMaintenance()[s.key] || 0;
  const inMaint = maintUntil > Date.now() / 1000;

  const maintBtn = (() => {
    const b = el('button', `small server-head-btn ${inMaint ? 'warn' : ''}`, inMaint ? `maint til ${untilClock(maintUntil)}` : 'maint');
    b.type = 'button';
    b.title = inMaint ? 'Click to end maintenance mode' : 'Silence alerts & webhooks for this server';
    b.addEventListener('click', () => {
      if (inMaint) {
        ctx.ask(`End maintenance mode on ${s.name}?`, () => ctx.act(s, { action: 'server_maintenance', minutes: 0 }, 'End maintenance'));
      } else {
        ctx.ask(`Enable 2-hour maintenance mode on ${s.name}? Alerts and webhooks for ${s.name} will be silenced.`,
          () => ctx.act(s, { action: 'server_maintenance', minutes: 120 }, 'Maintenance mode (2h)'));
      }
    });
    return b;
  })();

  const syslogBtn = s.reachable ? (() => {
    const b = el('button', 'small server-head-btn', 'syslogs');
    b.type = 'button';
    b.addEventListener('click', () => ctx.openSyslogs(s));
    return b;
  })() : null;

  const card = el('article', inMaint ? 'in-maint' : '', el('h2', '', el('span', s.reachable ? 'dot up' : 'dot down'), link,
    el('span', 'muted', [d.info && `Unraid ${d.info.versions.core.unraid}`, d.info && `up ${since(d.info.os.uptime)}`, !s.reachable && 'offline'].filter(Boolean).join(' · ')),
    maintBtn, syslogBtn));
  if (d.metrics?.cpu) card.append(meter('CPU', d.metrics.cpu.percentTotal));
  if (d.metrics?.memory) card.append(meter('Memory', d.metrics.memory.percentTotal));
  if (d.upsDevices?.length) card.append(upsCard(s, d.upsDevices, ctx));
  if (d.array) card.append(...arrayCard(s, d.array, d.parityHistory, ctx));
  if (d.disks?.length) card.append(smartCard(s, d.disks, ctx));
  if (d.docker) card.append(dockerCard(s, d.docker, ctx));
  if (d.vms?.domains?.length) card.append(vmCard(s, d.vms.domains, ctx));
  if (d.shares) {
    card.append(section(ctx.open, `${s.key}-shares`, 'Shares', String(d.shares.length), false,
      table(['Share', 'Used', 'Free'], d.shares.map(x => ({ cells: [x.name, Number(x.used) ? bytes(x.used) : '–', bytes(x.free)] })))));
  }
  if (d.flash) card.append(el('p', 'muted flash-line', `Boot flash: ${[d.flash.vendor, d.flash.product].filter(Boolean).join(' ') || d.flash.id}`));
  if (d.plugins?.length) {
    card.append(section(ctx.open, `${s.key}-plugins`, 'Plugins', String(d.plugins.length), false,
      table(['Plugin', 'Version'], d.plugins.map(p => ({ cells: [p.name, p.version || '–'] })))));
  }
  if (d.notifications) card.append(notificationCard(s, d.notifications, ctx));
  if (!s.reachable && !s.errors.config) card.append(el('p', 'bad', 'Server unreachable'));
  else for (const [name, error] of Object.entries(s.errors)) card.append(el('p', 'bad', `${name}: ${error}`));
  return card;
}
