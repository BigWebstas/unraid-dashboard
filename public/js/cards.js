'use strict';
import { PRIO_RANK, PRIO_LABEL, el, bytes, bytesExact, since, maintText, durationText, speedText, safeHttpUrl, meter, usage, parityBar, flag, tempText, isSsd, diskLimits, section, table, noteDomId, debounce } from './dom.js?v=1.17.0';
import { rowMenu } from './ui.js?v=1.17.0';

const sec = (ctx, s, name, title, badge, bad, body) => section(ctx.open, `${s.key}-${name}`, title, badge, bad, body, ctx.problemsOnly());
const cap1 = t => t[0].toUpperCase() + t.slice(1);
const fill = (ctx, s, pct) => usage(pct, ctx.getThresholds(s.key).array_warn ?? 85, ctx.getThresholds(s.key).array_crit ?? 95);

const failedRun = h => (h.errors || 0) > 0 || h.status === 'FAILED';

// Failed runs that still matter: the latest completed check and anything after it. A completed
// check since then supersedes older results, which stay marked in the table.
export function currentParityProblems(history) {
  const newest = [...history].sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));
  const done = newest.findIndex(h => h.status === 'COMPLETED');
  return (done < 0 ? newest : newest.slice(0, done + 1)).filter(failedRun);
}

function parityControls(s, a, ctx) {
  const p = a.parityCheckStatus || {};
  const hasParity = Array.isArray(a.parities) && a.parities.length > 0;
  const btns = [];
  const addBtn = (label, action, prompt, danger) => {
    const b = el('button', 'small', label);
    b.type = 'button';
    b.addEventListener('click', () => ctx.ask(prompt, () => ctx.act(s, { action }, label), { verb: label, danger }));
    btns.push(b);
  };
  if (p.running) {
    if (p.paused) addBtn('Resume parity', 'parity_resume', `Resume parity check on ${s.name}?`);
    else addBtn('Pause parity', 'parity_pause', `Pause running parity check on ${s.name}?`);
    addBtn('Cancel parity', 'parity_cancel', `Cancel running parity check on ${s.name}? Progress is lost.`, true);
  } else if (hasParity) {
    addBtn('Start parity check', 'parity_start', `Start a non-correcting parity check on ${s.name}?`);
    addBtn('Correcting check', 'parity_start_correct', `Start a CORRECTING parity check on ${s.name}? It writes to the parity disk.`, true);
  }
  return btns.length ? el('div', 'row-actions', ...btns) : null;
}

// Starting or stopping the array; stopping takes Docker, VMs and every share offline.
function arrayControls(s, a, ctx) {
  if (ctx.readOnly || !['STARTED', 'STOPPED'].includes(a.state)) return null;
  const b = el('button', a.state === 'STARTED' ? 'small danger' : 'small', a.state === 'STARTED' ? 'Stop array' : 'Start array');
  b.type = 'button';
  if (a.state === 'STARTED') {
    // A section that did not load is not the same as nothing running, so no count is claimed.
    const running = (list, state) => Array.isArray(list) ? list.filter(x => x.state === state).length : null;
    const containers = running(s.sections.docker?.containers, 'RUNNING');
    const vms = running(s.sections.vms?.domains, 'RUNNING');
    const count = (n, noun) => n === null ? `Running ${noun}s` : `${n} running ${noun}${n === 1 ? '' : 's'}`;
    b.addEventListener('click', () => ctx.ask(
      `Stop the array on ${s.name}? ${count(containers, 'container')} and ${count(vms, 'VM').toLowerCase()} will be stopped, and every share goes offline until the array is started again. Alerts will report the array as stopped unless you turn on maintenance mode first.`,
      () => ctx.act(s, { action: 'array_stop' }, 'Stop array'), { verb: 'Stop array', danger: true, type: s.name }));
  } else {
    b.addEventListener('click', () => ctx.ask(`Start the array on ${s.name}?`, () => ctx.act(s, { action: 'array_start' }, 'Start array'), { verb: 'Start array' }));
  }
  return el('div', 'row-actions', b);
}

function arrayCard(s, a, parityHistory, ctx) {
  const out = [];
  const cap = a.capacity.kilobytes;
  const pct = 100 * Number(cap.used) / Number(cap.total) || 0;
  if (Number(cap.total)) {
    const m = meter('Array', pct, `${bytes(cap.free)} free of ${bytes(cap.total)}`, ctx.getThresholds(s.key).array_warn ?? 85, ctx.getThresholds(s.key).array_crit ?? 95, `${s.key}:array`);
    m.dataset.anchor = 'array';
    out.push(m);
  }
  const p = a.parityCheckStatus || {};
  const speed = p.speed && p.speed !== '0' ? ` @ ${speedText(p.speed)}` : '';
  const parity = p.running
    ? `Parity check ${p.paused ? 'paused' : 'running'}, ${p.progress ?? 0}%${speed}`
    : p.date ? `Last parity check ${new Date(p.date).toLocaleDateString()}: ${String(p.status).toLowerCase()}, ${p.errors ?? 0} errors`
    : 'No parity check recorded';
  out.push(el('p', p.errors > 0 ? 'bad' : 'muted', `${String(a.state).toLowerCase().replaceAll('_', ' ')} · ${parity}`));
  if (p.running) out.push(parityBar(p.progress ?? 0, Boolean(p.paused)));
  const pCtrl = parityControls(s, a, ctx);
  if (pCtrl) out.push(pCtrl);
  const aCtrl = arrayControls(s, a, ctx);
  if (aCtrl) out.push(aCtrl);

  const thresholds = ctx.getThresholds(s.key);
  const disks = [
    ...a.parities.map(d => ({ ...d, _ssd: isSsd(d, false) })),
    ...a.disks.map(d => ({ ...d, _ssd: isSsd(d, false) })),
    ...a.caches.map(d => ({ ...d, _ssd: isSsd(d, true) })),
  ];
  const tWarn = d => diskLimits(thresholds, d._ssd)[0];
  const tCrit = d => diskLimits(thresholds, d._ssd)[1];
  const isBad = d => d.numErrors > 0 || !['DISK_OK', 'DISK_NP', null].includes(d.status) || (d.temp && d.temp >= tCrit(d));
  const trend = d => s.history?.disks?.[d.name] || {};
  const unusual = d => thresholds.disk_temp_rise !== 0 && trend(d).rise >= (thresholds.disk_temp_rise ?? 8);
  const isWarn = d => !isBad(d) && ((d.temp && d.temp >= tWarn(d)) || trend(d).newErrors > 0 || unusual(d));
  const bad = disks.filter(isBad).length;
  const hottest = Math.max(0, ...disks.map(d => d.temp || 0));
  const only = ctx.problemsOnly();
  const shownDisks = only ? disks.filter(d => isBad(d) || isWarn(d)) : disks;
  if (shownDisks.length) {
    const diskTbl = table(['Disk', 'Temp', '14 days', 'Errors', 'Used'], shownDisks.map(d => {
      const t = trend(d);
      const [lo, hi] = (t.range || []).map(Math.round);
      const range = !t.range ? '–' : lo === hi ? `${lo}°` : `${lo}–${hi}°`;
      const metaTip = [
        typeof d.isSpinning === 'boolean' ? (d.isSpinning ? 'Spinning' : 'Standby') : '',
        d.fsType ? `FS: ${d.fsType}` : '',
        d.transport ? `Bus: ${d.transport}` : '',
        d.numReads != null ? `Reads: ${Number(d.numReads).toLocaleString()}` : '',
        d.numWrites != null ? `Writes: ${Number(d.numWrites).toLocaleString()}` : '',
        d.warning ? `Unraid limits: ${d.warning}%/${d.critical ?? '–'}%` : '',
      ].filter(Boolean).join(' · ');
      const spinDot = typeof d.isSpinning === 'boolean'
        ? el('span', `spin-dot${d.isSpinning ? '' : ' standby'}`, d.isSpinning ? '●' : '○')
        : null;
      const nameSpan = el('span', '', spinDot, d.name);
      if (metaTip) nameSpan.title = metaTip;
      return {
        key: d.name, bad: isBad(d), warn: isWarn(d),
        cells: [nameSpan, d.temp ? tempText(d.temp, tWarn(d), tCrit(d)) : 'spun down',
          el('span', unusual(d) ? 'num warn' : 'num muted', el('span', 'temp', range), unusual(d) ? ' ' : null, unusual(d) ? el('span', 'temp', `▲ +${Math.round(t.rise)}°`) : null),
          t.newErrors > 0 ? `${d.numErrors ?? 0} (+${t.newErrors} today)` : String(d.numErrors ?? 0),
          Number(d.fsSize) ? fill(ctx, s, 100 * d.fsUsed / d.fsSize) : '–'],
      };
    }));
    const clearable = shownDisks.filter(d => d.id && (Number(d.numErrors) > 0 || Number(d.numReads) > 0 || Number(d.numWrites) > 0));
    let statsBar = null;
    if (!ctx.readOnly && clearable.length) {
      const sel = el('select', '', ...clearable.map(d => {
        const o = el('option', '', `${d.name}${Number(d.numErrors) > 0 ? ` (${d.numErrors} err)` : ''}`);
        o.value = d.id;
        return o;
      }));
      sel.setAttribute('aria-label', `Select disk on ${s.name} to clear statistics`);
      const clrBtn = el('button', 'small', 'Clear disk stats');
      clrBtn.type = 'button';
      clrBtn.addEventListener('click', () => {
        const chosen = clearable.find(d => d.id === sel.value) || clearable[0];
        if (!chosen) return;
        ctx.ask(`Reset read/write and error counters for ${chosen.name} on ${s.name}?`,
          () => ctx.act(s, { id: chosen.id, action: 'disk_clear_stats' }, `Clear stats (${chosen.name})`), { verb: 'Clear stats' });
      });
      statsBar = el('div', 'disk-stats-bar', sel, clrBtn);
    }
    out.push(sec(ctx, s, 'disks', 'Disks', bad ? `${bad} with problems` : `${disks.length}${hottest ? ` · max ${hottest}°C` : ''}`, bad > 0,
      statsBar ? el('div', '', diskTbl, statsBar) : diskTbl));
  }

  const history = Array.isArray(parityHistory) ? parityHistory : [];
  const problems = currentParityProblems(history);
  const runs = only ? problems : history;
  if (runs.length) {
    out.push(sec(ctx, s, 'parity-hist', 'Parity history', `${history.length} runs`, problems.length > 0,
      table(['Date', 'Status', 'Duration', 'Speed', 'Errors'], runs.slice(0, 10).map(h => ({
        key: String(h.date), bad: failedRun(h),
        cells: [h.date ? new Date(h.date).toLocaleDateString() : '–', String(h.status || '–').toLowerCase(), durationText(h.duration), speedText(h.speed), String(h.errors ?? 0)],
      })))));
  }
  return out;
}

// Unraid's own SMART warnings arrive as notifications; match them by wording.
const smartNote = n => {
  const text = `${n.subject || ''} ${n.title || ''} ${n.description || ''}`;
  return /\bSMART\b/.test(text) || /reallocated|pending sector|uncorrect|crc error|command timeout/i.test(text);
};

function smartCard(s, disks, notes, ctx) {
  const isBad = d => d.smartStatus && !['OK', 'UNKNOWN'].includes(String(d.smartStatus).toUpperCase());
  const isLost = d => Boolean(d.smartLostSince);
  const failed = disks.filter(isBad).length;
  const lost = disks.filter(isLost).length;
  const okCount = disks.filter(d => String(d.smartStatus || '').toUpperCase() === 'OK').length;
  const related = notes.filter(smartNote);
  const urgent = related.filter(n => n.importance !== 'INFO');
  const t = ctx.getThresholds(s.key);
  // Cached SMART results may predate the type field, so the name is the fallback.
  const temp = d => d.temperature
    ? tempText(d.temperature, ...diskLimits(t, isSsd(d, /nvme|ssd/i.test(`${d.device || ''} ${d.name || ''}`))))
    : '–';
  const only = ctx.problemsOnly();
  const shown = only ? disks.filter(d => isBad(d) || isLost(d)) : disks;
  const shownNotes = only ? urgent : related;
  if (!shown.length && !shownNotes.length) return null;

  const parts = [];
  if (shown.length) {
    parts.push(table(['Device', 'Model', 'SMART', 'Temp'], shown.map(d => ({
      key: d.device || d.name, bad: isBad(d), warn: isLost(d),
      cells: [d.device || '–', d.name || '–', isLost(d) ? `${d.smartStatus} (was OK)` : d.smartStatus || '–', temp(d)],
    }))));
  }
  if (shownNotes.length) {
    parts.push(el('ul', 'smart-notes', ...shownNotes.map(n => {
      const link = el('button', 'alert-link', n.subject || n.title || 'Notification');
      link.type = 'button';
      link.addEventListener('click', () => ctx.jumpToNotification(s.key, n.id, ''));
      const level = n.importance === 'ALERT' ? 'bad' : n.importance === 'WARNING' ? 'warn' : '';
      const li = el('li', level, level ? flag(level) : null, link, n.description ? el('span', 'muted', ` — ${n.description}`) : null);
      li.dataset.row = n.id;
      return li;
    })));
  }

  const badge = [
    failed && `${failed} failed`,
    lost && `${lost} lost status`,
    urgent.length && `${urgent.length} SMART notification${urgent.length === 1 ? '' : 's'}`,
  ].filter(Boolean).join(' · ');
  return sec(ctx, s, 'smart', 'SMART health', badge || `${okCount}/${disks.length} OK`, Boolean(badge), el('div', '', ...parts));
}

function upsCard(s, devices, ctx) {
  const badHealth = u => {
    const h = String(u.battery?.health || '').trim().toLowerCase();
    return h !== '' && !['good', 'ok', 'unknown'].includes(h);
  };
  const isBad = u => !String(u.status || '').toUpperCase().includes('ONLINE') || badHealth(u);
  const bad = devices.some(isBad);
  const first = devices[0];
  const badge = bad
    ? (badHealth(first) ? `${first.status} · battery ${first.battery.health}` : first.status)
    : `${first.status} · ${first.battery?.chargeLevel ?? '?'}% · ${first.power?.loadPercentage ?? '?'}% load`;
  if (ctx.problemsOnly() && !bad) return null;
  return sec(ctx, s, 'ups', 'UPS', badge, bad,
    table(['UPS', 'Status', 'Battery', 'Runtime', 'Load'], devices.map(u => {
      const watts = u.power?.currentPower ? ` (${Math.round(u.power.currentPower)}W)` : '';
      const voltParts = [
        u.power?.inputVoltage != null ? `in ${Math.round(u.power.inputVoltage)}V` : '',
        u.power?.outputVoltage != null ? `out ${Math.round(u.power.outputVoltage)}V` : '',
      ].filter(Boolean);
      const loadNode = el('span', '', u.power?.loadPercentage !== undefined ? `${u.power.loadPercentage}%${watts}` : '–');
      if (voltParts.length) loadNode.title = `Line voltage: ${voltParts.join(' / ')}`;
      const statusNode = badHealth(u)
        ? el('span', '', `${u.status || '–'} `, el('span', 'pill warn', u.battery.health))
        : (u.status || '–');
      return {
        bad: isBad(u),
        cells: [u.name || u.model || 'UPS', statusNode, u.battery?.chargeLevel !== undefined ? `${u.battery.chargeLevel}%` : '–', durationText(u.battery?.estimatedRuntime), loadNode],
      };
    })));
}

function unassignedDisksCard(s, disks, ctx) {
  if (!disks?.length || ctx.problemsOnly()) return null;
  return sec(ctx, s, 'unassigned', 'Unassigned disks', String(disks.length), false,
    table(['Device', 'Model', 'Size', 'Bus'], disks.map(d => {
      const model = el('span', '', d.name || '–');
      const tip = [d.firmwareRevision && `FW ${d.firmwareRevision}`, d.smartStatus && `SMART ${d.smartStatus}`, d.temperature && `${d.temperature}°C`].filter(Boolean).join(' · ');
      if (tip) model.title = tip;
      return {
        key: d.device || d.name,
        cells: [d.device || '–', model, d.size ? bytesExact(d.size) : '–', d.interfaceType || d.type || '–'],
      };
    })));
}

function dockerNetworksCard(s, networks, ctx) {
  if (!networks?.length || ctx.problemsOnly()) return null;
  return sec(ctx, s, 'docker-nets', 'Docker networks', String(networks.length), false,
    table(['Network', 'Driver', 'Subnet', 'Containers'], networks.map(n => {
      const cfg = Array.isArray(n.ipam?.Config) ? n.ipam.Config : (Array.isArray(n.ipam?.config) ? n.ipam.config : []);
      const subnet = cfg.map(c => c.Subnet || c.subnet).filter(Boolean).join(', ') || '–';
      const cMap = n.containers && typeof n.containers === 'object' ? Object.values(n.containers) : [];
      const cNames = cMap.map(c => c?.Name || c?.name || '').filter(Boolean);
      const cCell = el('span', 'num', String(cMap.length));
      if (cNames.length) cCell.title = cNames.join(', ');
      return {
        key: n.id || n.name,
        cells: [n.name || '–', n.driver || '–', subnet, cCell],
      };
    })));
}

function servicesCard(s, services, ctx) {
  if (!services?.length) return null;
  const offline = services.filter(x => x.online === false);
  const shown = ctx.problemsOnly() ? offline : services;
  if (!shown.length) return null;
  const badge = offline.length ? `${offline.length} offline` : `${services.length} online`;
  return sec(ctx, s, 'services', 'Services', badge, offline.length > 0,
    table(['Service', 'Status', 'Version', 'Uptime'], shown.map(sv => ({
      key: sv.id || sv.name,
      bad: sv.online === false,
      cells: [sv.name || '–', sv.online === false ? 'offline' : 'online', sv.version || '–', sv.uptime?.timestamp ? since(sv.uptime.timestamp) : '–'],
    }))));
}

function sensorsCard(s, sensors, ctx) {
  if (!sensors?.length) return null;
  const isBad = x => x.critical != null && x.temp >= x.critical;
  const isWarn = x => !isBad(x) && x.warning != null && x.temp >= x.warning;
  const shown = ctx.problemsOnly() ? sensors.filter(x => isBad(x) || isWarn(x)) : sensors;
  if (!shown.length) return null;
  const bad = sensors.filter(isBad).length;
  const hottest = Math.max(...sensors.map(x => Number(x.temp) || 0));
  return sec(ctx, s, 'sensors', 'Sensors', bad ? `${bad} overheating` : `${sensors.length} · max ${Math.round(hottest)}°C`, bad > 0,
    table(['Sensor', 'Type', 'Temp'], shown.map(x => ({
      key: x.name,
      bad: isBad(x),
      warn: isWarn(x),
      cells: [x.location ? `${x.name} (${x.location})` : x.name, String(x.type || 'other').toLowerCase(), tempText(x.temp, x.warning || 0, x.critical || 0)],
    }))));
}

function rcloneCard(s, remotes, ctx) {
  if (!remotes?.length || ctx.problemsOnly()) return null;
  return sec(ctx, s, 'rclone', 'Rclone remotes', String(remotes.length), false,
    table(['Remote', 'Type'], remotes.map(r => ({
      key: r.name,
      cells: [r.name || '–', r.type || '–'],
    }))));
}

const DANGER = new Set(['remove', 'remove_dead', 'vm_force_stop', 'vm_reset']);

function actionButton(s, c, action, label, ctx) {
  const text = label || action;
  const btn = el('button', DANGER.has(action) ? 'small danger' : 'small', text);
  btn.type = 'button';
  const name = c.names[0].replace(/^\//, '');
  const prompt = action === 'remove_dead'
    ? `Permanently remove dead container ${name} on ${s.name}? The image is kept.`
    : action === 'remove'
    ? `Permanently remove container ${name} on ${s.name}? Its image and mapped folders are kept, but anything stored only inside the container is lost.`
    : action === 'update'
    ? `Pull the latest image and recreate ${name} on ${s.name}?`
    : `${cap1(text)} ${name} on ${s.name}?`;
  const verb = action.startsWith('remove') ? 'Remove container' : `${cap1(text)} container`;
  btn.addEventListener('click', () => ctx.ask(prompt, () => ctx.act(s, { id: c.id, action }, `${name}: ${text}`), { verb, danger: DANGER.has(action) }));
  return btn;
}

function vmCard(s, domains, ctx) {
  const running = domains.filter(x => x.state === 'RUNNING').length;
  const crashed = domains.some(x => x.state === 'CRASHED');
  const vmBtn = (v, label, action) => {
    const danger = DANGER.has(action);
    const b = el('button', danger ? 'small danger' : 'small', label);
    b.type = 'button';
    const warning = action === 'vm_force_stop' || action === 'vm_reset' ? ' Unsaved data in the VM may be lost.' : '';
    b.addEventListener('click', () => ctx.ask(`${cap1(label)} VM ${v.name} on ${s.name}?${warning}`,
      () => ctx.act(s, { id: v.id, action }, `VM ${v.name}: ${label}`), { verb: `${cap1(label)} VM`, danger }));
    return b;
  };
  const shown = ctx.problemsOnly() ? domains.filter(v => v.state === 'CRASHED') : domains;
  if (!shown.length) return null;
  return sec(ctx, s, 'vms', 'VMs', `${running}/${domains.length} running`, crashed,
    table(['VM', 'State', ''], shown.map(v => {
      let main = [], more = [];
      if (v.id && !v.protected) {
        if (v.state === 'RUNNING') {
          main = [vmBtn(v, 'stop', 'vm_stop')];
          more = [vmBtn(v, 'pause', 'vm_pause'), vmBtn(v, 'reboot', 'vm_reboot'), vmBtn(v, 'reset', 'vm_reset'), vmBtn(v, 'force stop', 'vm_force_stop')];
        } else if (v.state === 'PAUSED') {
          main = [vmBtn(v, 'resume', 'vm_resume')];
          more = [vmBtn(v, 'reset', 'vm_reset'), vmBtn(v, 'force stop', 'vm_force_stop')];
        } else {
          main = [vmBtn(v, 'start', 'vm_start')];
        }
      }
      return {
        key: v.id || v.name,
        bad: v.state === 'CRASHED',
        cells: [v.name, v.state.toLowerCase(), v.protected ? el('span', 'muted', 'protected')
          : el('span', 'actions', ...main, more.length ? rowMenu(`More actions for VM ${v.name}`, more, ctx.flushRender) : null)],
      };
    })));
}

function notificationCard(s, data, ctx) {
  const n = data.overview.unread;
  const urgent = n.alert + n.warning;
  // Kept outside the card so ticks survive a refresh.
  if (!ctx.noteSelected.has(s.key)) ctx.noteSelected.set(s.key, new Set());
  const selected = ctx.noteSelected.get(s.key);
  let checkboxes = [];
  const aiInfo = ctx.getAiInfo();

  const sorted = [...data.list].sort((a, b) => (a.ai ? (PRIO_RANK[a.ai.priority] ?? 4) : 5) - (b.ai ? (PRIO_RANK[b.ai.priority] ?? 4) : 5));
  const triaged = sorted.filter(x => x.ai);
  const aiDismissIds = sorted.filter(x => x.ai?.recommended_action === 'dismiss').map(x => x.id);

  const dismissSelBtn = el('button', 'small', 'Dismiss selected');
  dismissSelBtn.type = 'button';
  dismissSelBtn.dataset.fk = 'dismiss-selected';
  dismissSelBtn.disabled = true;
  const selectAllBox = el('input');
  selectAllBox.type = 'checkbox';
  selectAllBox.setAttribute('aria-label', 'Select all notifications');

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
    const urgentNote = x => x.ai ? ['critical', 'action_needed'].includes(x.ai.priority) : x.importance !== 'INFO';
    const visible = sorted.filter(x => (!curFilter || matchesFilter(x, curFilter)) && (!ctx.problemsOnly() || urgentNote(x)));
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
      if (!x.ai && x.importance !== 'INFO') textCol.prepend(el('span', 'pill note-imp', String(x.importance || 'warning').toLowerCase()));
      const li = el('li', rowCls, el('label', 'note-check', cb, textCol), b);
      li.id = noteDomId(s.key, x.id);
      li.dataset.row = x.id;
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
      () => { selected.clear(); ctx.act(s, { action: 'dismiss_selected', ids }, `Dismiss ${ids.length} selected`); }, { verb: `Dismiss ${ids.length}` });
  });

  const body = el('div');
  const archTotal = data.overview?.archive?.total || 0;
  const archBtn = ctx.openArchivedNotifications ? (() => {
    const ab = el('button', 'small', archTotal ? `Archive (${archTotal})` : 'Archive');
    ab.type = 'button';
    ab.addEventListener('click', () => ctx.openArchivedNotifications(s));
    return ab;
  })() : null;
  if (n.total || archBtn) {
    const bar = el('div', 'row-actions');
    if (n.total && sorted.length) bar.append(el('label', 'logs-opt', selectAllBox, 'Select all'), dismissSelBtn);
    if (n.total && aiInfo.enabled) {
      const hasTriage = triaged.length > 0;
      const aiBtn = el('button', 'small', hasTriage ? 'Re-triage AI' : 'AI triage');
      aiBtn.type = 'button';
      aiBtn.addEventListener('click', () => { aiBtn.disabled = true; ctx.act(s, { action: 'ai_triage', force: hasTriage }, 'AI triage'); });
      bar.append(aiBtn);
    }
    if (n.total && aiDismissIds.length) {
      const noiseBtn = el('button', 'small', `Dismiss ${aiDismissIds.length} AI-noise`);
      noiseBtn.type = 'button';
      noiseBtn.addEventListener('click', () => ctx.ask(
        `Dismiss ${aiDismissIds.length} notification${aiDismissIds.length === 1 ? '' : 's'} on ${s.name} marked safe to dismiss by AI?`,
        () => ctx.act(s, { action: 'dismiss_selected', ids: aiDismissIds }, `Dismiss ${aiDismissIds.length} AI-noise`), { verb: `Dismiss ${aiDismissIds.length}` }));
      bar.append(noiseBtn);
    }
    if (n.total) {
      for (const [imp, count, label] of [['ALERT', n.alert, 'alerts'], ['WARNING', n.warning, 'warnings'], ['INFO', n.info, 'info']]) {
        if (count > 0 && count < n.total) {
          const btn = el('button', 'small', `Dismiss ${count} ${label}`);
          btn.type = 'button';
          btn.addEventListener('click', () => ctx.ask(`Dismiss all ${count} unread ${label} on ${s.name}?`,
            () => ctx.act(s, { action: 'dismiss_all', importance: imp }, `Dismiss ${label}`), { verb: `Dismiss ${count}` }));
          bar.append(btn);
        }
      }
      const all = el('button', 'small', `Dismiss all ${n.total}`);
      all.type = 'button';
      all.addEventListener('click', () => ctx.ask(`Dismiss all ${n.total} unread notifications on ${s.name}? They move to the server's archive.`,
        () => ctx.act(s, { action: 'dismiss_all' }, 'Dismiss all'), { verb: `Dismiss all ${n.total}` }));
      bar.append(all);
    }
    if (archBtn) bar.append(archBtn);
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
  if (ctx.problemsOnly() && !listUl.childElementCount) return null;
  return sec(ctx, s, 'alerts', 'Notifications', n.total ? `${n.total} unread${urgent ? ` · ${urgent} warnings/alerts` : ''}` : 'none', urgent, body);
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
      () => ctx.act(s, { action: 'docker_update_all' }, 'Update containers'), { verb: `Update ${updatesActionable} container${updatesActionable === 1 ? '' : 's'}` }));
    toolbar.append(b);
  }
  if (stoppedActionable) {
    const b = el('button', 'small', `Start ${stoppedActionable} stopped`);
    b.type = 'button';
    b.addEventListener('click', () => ctx.ask(`Start ${stoppedActionable} stopped auto-start container${stoppedActionable === 1 ? '' : 's'} on ${s.name}?`,
      () => ctx.act(s, { action: 'docker_start_stopped' }, 'Start stopped containers'), { verb: `Start ${stoppedActionable} container${stoppedActionable === 1 ? '' : 's'}` }));
    toolbar.append(b);
  }
  if (unhealthyActionable) {
    const b = el('button', 'small', `Restart ${unhealthyActionable} unhealthy`);
    b.type = 'button';
    b.addEventListener('click', () => ctx.ask(`Restart ${unhealthyActionable} unhealthy container${unhealthyActionable === 1 ? '' : 's'} on ${s.name}?`,
      () => ctx.act(s, { action: 'docker_restart_unhealthy' }, 'Restart unhealthy containers'), { verb: `Restart ${unhealthyActionable} container${unhealthyActionable === 1 ? '' : 's'}` }));
    toolbar.append(b);
  }
  if (deadActionable) {
    const b = el('button', 'small danger', `Remove ${deadActionable} dead`);
    b.type = 'button';
    b.addEventListener('click', () => ctx.ask(`Permanently remove ${deadActionable} dead container${deadActionable === 1 ? '' : 's'} on ${s.name}? Images are kept.`,
      () => ctx.act(s, { action: 'docker_remove_dead' }, 'Remove dead containers'), { verb: `Remove ${deadActionable} container${deadActionable === 1 ? '' : 's'}`, danger: true }));
    toolbar.append(b);
  }

  const conflictNode = conflictItems.length ? el('p', 'warn conflicts', `Port conflicts (${conflictItems.length}): ${conflictItems.join(' · ')}`) : null;
  const tableHost = el('div');

  const renderRows = () => {
    const q = (ctx.dockerFilter.get(s.key) || '').trim().toLowerCase();
    const pool = ctx.problemsOnly() ? sorted.filter(unhealthy) : sorted;
    const shown = q ? pool.filter(c => c.names[0].toLowerCase().includes(q) || (c.status || '').toLowerCase().includes(q)) : pool;
    tableHost.replaceChildren(table(['Container', 'Status', ''], shown.map(c => {
      const cname = c.names[0].replace(/^\//, '');
      const url = safeHttpUrl(c.webUiUrl);
      const nameNode = url ? (() => { const a = el('a', 'web-link', cname); a.href = url; a.target = '_blank'; a.rel = 'noreferrer'; return a; })() : cname;
      const autoExtra = [
        typeof c.autoStartOrder === 'number' ? `order #${c.autoStartOrder + 1}` : '',
        c.autoStartWait ? `wait ${c.autoStartWait}s` : '',
      ].filter(Boolean).join(', ');
      const autoPill = c.protected
        ? (c.autoStart ? (() => { const sp = el('span', 'pill ai-cat', 'auto'); if (autoExtra) sp.title = `Auto-start (${autoExtra})`; return sp; })() : null)
        : (() => {
            const ab = el('button', `pill pill-inline ${c.autoStart ? 'auto-on' : 'ai-cat'}`, c.autoStart ? 'auto' : 'manual');
            ab.type = 'button';
            ab.title = `Toggle auto-start (currently ${c.autoStart ? 'on' : 'off'}${autoExtra ? ` · ${autoExtra}` : ''})`;
            ab.addEventListener('click', () => ctx.ask(
              `Turn auto-start ${c.autoStart ? 'OFF' : 'ON'} for ${cname} on ${s.name}?`,
              () => ctx.act(s, { id: c.id, action: 'docker_autostart', autoStart: !c.autoStart }, `${cname}: auto-start ${c.autoStart ? 'off' : 'on'}`),
              { verb: `Turn auto-start ${c.autoStart ? 'off' : 'on'}` }));
            ab.dataset.fk = 'autostart';
            return ab;
          })();
      const nameCell = el('span', 'cname-cell', nameNode,
        c.isUpdateAvailable ? el('span', 'pill upd-badge', 'update') : null,
        c.isRebuildReady ? el('span', 'pill warn', 'rebuild') : null,
        c.isOrphaned ? el('span', 'pill ai-cat', 'orphan') : null,
        autoPill);
      const infoBtn = el('button', 'small', 'info');
      infoBtn.type = 'button';
      infoBtn.addEventListener('click', () => ctx.openContainerDetails(s, c));
      const logBtn = el('button', 'small', 'logs');
      logBtn.type = 'button';
      logBtn.addEventListener('click', () => ctx.openLogs(s, c));
      const pinId = `${s.key}/${cname}`;
      const pinBtn = el('button', 'small', ctx.pins.has(pinId) ? 'unpin' : 'pin');
      pinBtn.type = 'button';
      pinBtn.addEventListener('click', () => ctx.togglePin(pinId));
      // One primary action stays visible; the rest go in the row menu.
      const verbs = isDead(c) ? ['remove_dead'] : [
        ...(c.isUpdateAvailable ? ['update'] : []),
        ...(c.state === 'RUNNING' ? ['restart', 'stop', 'pause'] : c.state === 'PAUSED' ? ['unpause', 'stop'] : c.state === 'EXITED' ? ['start', 'remove'] : []),
      ];
      const buttons = c.protected ? [] : verbs.map(a => actionButton(s, c, a, a === 'remove_dead' ? 'remove' : a, ctx));
      const [primary, ...rest] = buttons;
      return {
        key: c.id,
        bad: unhealthy(c),
        cells: [nameCell, c.status,
          el('span', 'actions', c.protected ? el('span', 'muted', 'protected') : null, logBtn, primary,
            rowMenu(`More actions for ${cname}`, [infoBtn, pinBtn, ...rest], ctx.flushRender))],
      };
    })));
    if (!shown.length) tableHost.replaceChildren(el('p', 'muted', 'No matching containers.'));
  };
  const debouncedRenderRows = debounce(renderRows, 65);
  filter.addEventListener('input', () => { ctx.dockerFilter.set(s.key, filter.value); debouncedRenderRows(); });
  renderRows();

  const badgeParts = [`${running}/${list.length} running`];
  if (problems) badgeParts.push(`${problems} need attention`);
  if (updates) badgeParts.push(`${updates} update${updates === 1 ? '' : 's'}`);
  if (conflictItems.length) badgeParts.push(`${conflictItems.length} port conflict${conflictItems.length === 1 ? '' : 's'}`);

  if (ctx.problemsOnly() && !problems && !conflictItems.length) return null;
  return sec(ctx, s, 'docker', 'Docker', badgeParts.join(' · '), problems || conflictItems.length, el('div', '', toolbar, conflictNode, tableHost));
}

const day = t => new Date(t * 1000).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const span = sec => sec >= 86400 ? `${(sec / 86400).toFixed(1)} days` : durationText(Math.max(sec, 60));

function availabilityCard(s, a, ctx) {
  const open = a.events.find(e => e.type === 'outage' && e.to === null);
  const bad = Boolean(open || a.rebootedAt);
  if (ctx.problemsOnly() && !bad) return null;
  const badge = open ? `offline since ${day(open.at)}` : a.rebootedAt ? `restarted ${day(a.rebootedAt)}`
    : a.uptimePct === null ? 'collecting data' : `${a.uptimePct}% over 30 days`;
  const rows = a.events.map(e => ({
    key: `${e.type}-${e.at}`, bad: e.type === 'outage' && e.to === null,
    cells: [e.type === 'reboot' ? 'Restart' : 'Offline', day(e.at),
      e.type === 'reboot' ? '–' : e.to === null ? 'ongoing' : `${e.unverified ? 'at least ' : ''}${span(e.to - e.at)}`],
  }));
  const body = el('div', '',
    rows.length ? table(['Event', 'When', 'Duration'], rows) : el('p', 'muted', 'No outages or restarts recorded.'),
    el('p', 'muted flash-line', `Watching since ${day(a.since)}. Time with nothing polling is not counted.`));
  return sec(ctx, s, 'availability', 'Availability', badge, bad, body);
}

function capacityCard(s, volumes, ctx) {
  if (!volumes.length) return null;
  const soon = v => v.daysLeft !== null && v.daysLeft <= 30;
  const shown = ctx.problemsOnly() ? volumes.filter(soon) : volumes;
  if (!shown.length) return null;
  const full = v => v.daysLeft === null ? null : v.daysLeft < 60 ? `${v.daysLeft} days` : v.daysLeft < 730 ? `${Math.round(v.daysLeft / 30)} months` : `${(v.daysLeft / 365).toFixed(1)} years`;
  const first = [...volumes].filter(v => v.daysLeft !== null).sort((a, b) => a.daysLeft - b.daysLeft)[0];
  const ready = volumes.some(v => v.perDay !== null);
  const badge = first ? `${first.name} full in about ${full(first)}` : ready ? 'not filling up' : 'collecting data (needs 7 days)';
  return sec(ctx, s, 'capacity', 'Capacity trend', badge, volumes.some(soon),
    table(['Volume', 'Used', 'Per 30 days', 'Full in'], shown.map(v => {
      const growth = v.perDay === null ? '–' : `${v.perDay < 0 ? '−' : '+'}${bytes(Math.abs(v.perDay) * 30)}`;
      return {
        key: `${v.kind}:${v.name}`, warn: soon(v),
        cells: [v.kind === 'share' ? `${v.name} (share)` : v.name, bytes(v.used), growth,
          // Shares draw on shared free space, so they have no fill date of their own.
          v.kind === 'share' ? '–' : full(v) ?? (v.perDay === null ? `${v.readings} reading${v.readings === 1 ? '' : 's'}` : 'not filling')],
      };
    })));
}

export function containerName(c) {
  return c.names[0].replace(/^\//, '');
}

export function pinnedStrip(servers, pins, ctx) {
  return [...pins].map(id => {
    const [key, ...rest] = id.split('/');
    const name = rest.join('/');
    const s = servers.find(x => x.key === key);
    if (!s) return null;
    const c = s.sections?.docker?.containers?.find(x => containerName(x) === name);
    const running = c?.state === 'RUNNING';
    const healthy = running && !/unhealthy/i.test(c.status);
    const unpin = el('button', 'small', 'unpin');
    unpin.type = 'button';
    unpin.setAttribute('aria-label', `Unpin ${name} on ${s.name}`);
    unpin.addEventListener('click', () => ctx.togglePin(id));
    const buttons = el('span', 'actions');
    if (c) {
      const url = safeHttpUrl(c.webUiUrl);
      if (url) {
        const a = el('a', 'small-link', 'open');
        a.href = url; a.target = '_blank'; a.rel = 'noreferrer';
        buttons.append(a);
      }
      const verb = /^dead\b/i.test((c.status || '').trim()) ? null : running ? 'restart' : c.state === 'EXITED' ? 'start' : null;
      if (verb && !c.protected) buttons.append(actionButton(s, c, verb, verb, ctx));
      const logs = el('button', 'small', 'logs');
      logs.type = 'button';
      logs.addEventListener('click', () => ctx.openLogs(s, c));
      buttons.append(logs);
    }
    buttons.append(unpin);
    const tile = el('div', 'pin',
      el('div', 'pin-name', healthy ? el('span', 'flag ok', '●') : flag('bad'), el('strong', '', name), el('span', 'muted', s.name)),
      el('span', 'muted', c ? c.status : 'not available'), buttons);
    tile.dataset.server = key;
    tile.dataset.row = `pin:${id}`;
    return tile;
  }).filter(Boolean);
}

export function serverCard(s, ctx) {
  const d = s.sections;
  const link = el('a', '', s.name);
  link.href = s.url; link.rel = 'noreferrer'; link.target = '_blank';
  const maintUntil = ctx.getMaintenance()[s.key] || 0;
  const inMaint = maintUntil > Date.now() / 1000;

  const maintBtn = (() => {
    if (inMaint) {
      const b = el('button', 'small server-head-btn warn', `maint ${maintText(maintUntil)}`);
      b.type = 'button';
      b.dataset.fk = 'maint';
      b.title = 'Click to end maintenance mode';
      b.addEventListener('click', () => ctx.ask(`End maintenance mode on ${s.name}?`,
        () => ctx.act(s, { action: 'server_maintenance', minutes: 0 }, 'End maintenance'), { verb: 'End maintenance' }));
      return b;
    }
    const choices = [['30 minutes', 30], ['2 hours', 120], ['8 hours', 480], ['Until turned off', -1]].map(([label, minutes]) => {
      const b = el('button', 'small', label);
      b.type = 'button';
      const length = minutes === -1 ? 'until you turn it off' : `for ${label}`;
      b.addEventListener('click', () => ctx.ask(`Silence alerts and webhooks for ${s.name} ${length}?`,
        () => ctx.act(s, { action: 'server_maintenance', minutes }, `Maintenance mode (${label.toLowerCase()})`), { verb: 'Silence alerts' }));
      return b;
    });
    return rowMenu(`Maintenance mode for ${s.name}`, choices, ctx.flushRender, 'maint');
  })();

  const syslogBtn = s.reachable ? (() => {
    const b = el('button', 'small server-head-btn', 'syslogs');
    b.type = 'button';
    b.addEventListener('click', () => ctx.openSyslogs(s));
    return b;
  })() : null;

  const sysBtn = s.reachable && ctx.openServerSystem ? (() => {
    const b = el('button', 'small server-head-btn', 'system');
    b.type = 'button';
    b.addEventListener('click', () => ctx.openServerSystem(s));
    return b;
  })() : null;

  const dot = el('span', s.reachable ? 'dot up' : 'dot down', s.reachable ? '✓' : '✕');
  dot.setAttribute('role', 'img');
  dot.setAttribute('aria-label', s.reachable ? 'online' : 'offline');
  dot.title = s.reachable ? 'Online' : 'Offline';
  const card = el('article', inMaint ? 'in-maint' : '', el('h2', '', dot, link,
    el('span', 'muted', [d.info && `Unraid ${d.info.versions.core.unraid}`, d.info && `up ${since(d.info.os.uptime)}`, !s.reachable && 'offline'].filter(Boolean).join(' · ')),
    maintBtn, sysBtn, syslogBtn));
  card.id = `server-${s.key}`;
  card.dataset.server = s.key;
  const add = (...nodes) => card.append(...nodes.filter(Boolean));
  const only = ctx.problemsOnly();
  const hygienePills = [];
  if (d.vars?.safeMode) hygienePills.push(el('span', 'pill warn', 'Safe Mode'));
  if (d.vars?.configValid === false) hygienePills.push(el('span', 'pill bad', 'Config error'));
  if (d.vars?.useTelnet) hygienePills.push(el('span', 'pill warn', 'Telnet on'));
  if (typeof s.clock_skew_sec === 'number' && Math.abs(s.clock_skew_sec) >= 120) {
    hygienePills.push(el('span', 'pill warn', `Clock skew ${(Math.abs(s.clock_skew_sec) / 60).toFixed(1)}m`));
  }
  if (d.cloud?.error) hygienePills.push(el('span', 'pill warn', 'Connect error'));
  if (hygienePills.length) add(el('div', 'hygiene-line', ...hygienePills));
  // CPU and memory link to the server's Glances page when one is configured.
  const glances = safeHttpUrl(s.glances_url);
  const glancesLabel = text => {
    if (!glances) return text;
    const a = el('a', 'meter-link', text);
    a.href = glances; a.target = '_blank'; a.rel = 'noreferrer';
    a.title = `Open Glances for ${s.name}`;
    return a;
  };
  if (d.metrics?.cpu) {
    const pct = d.metrics.cpu.percentTotal;
    const limits = ctx.getThresholds(s.key);
    const detail = s.cpu_temp === undefined ? undefined
      : el('span', '', `${Math.round(pct)}% · `, tempText(s.cpu_temp, limits.cpu_temp_warn ?? 80, limits.cpu_temp_crit ?? 90));
    add(meter(glancesLabel('CPU'), pct, detail, undefined, undefined, `${s.key}:cpu`));
  }
  if (d.metrics?.memory) {
    add(meter(glancesLabel('Memory'), d.metrics.memory.percentTotal, undefined, undefined, undefined, `${s.key}:mem`));
    if (Number(d.metrics.memory.swapTotal) > 0 && d.metrics.memory.percentSwapTotal !== undefined) {
      add(meter('Swap', d.metrics.memory.percentSwapTotal, `${Math.round(d.metrics.memory.percentSwapTotal)}% (${bytesExact(d.metrics.memory.swapUsed)} / ${bytesExact(d.metrics.memory.swapTotal)})`, 60, 85, `${s.key}:swap`));
    }
  }
  if (d.upsDevices?.length) add(upsCard(s, d.upsDevices, ctx));
  if (d.array) add(...arrayCard(s, d.array, d.parityHistory, ctx));
  add(smartCard(s, d.disks || [], d.notifications?.list || [], ctx));
  add(unassignedDisksCard(s, d.assignableDisks || [], ctx));
  add(sensorsCard(s, s.sensors || [], ctx));
  if (d.docker) add(dockerCard(s, d.docker, ctx));
  add(dockerNetworksCard(s, d.dockerNetworks?.networks || [], ctx));
  if (d.vms?.domains?.length) add(vmCard(s, d.vms.domains, ctx));
  if (d.shares) {
    const pct = x => Number(x.used) ? 100 * Number(x.used) / (Number(x.used) + Number(x.free)) : null;
    const shares = only ? d.shares.filter(x => pct(x) >= (ctx.getThresholds(s.key).array_warn ?? 85)) : d.shares;
    if (shares.length || !only) {
      add(sec(ctx, s, 'shares', 'Shares', String(d.shares.length), false,
        table(['Share', 'Used', 'Free', 'Fill'], shares.map(x => {
          const shareTip = [
            x.comment || '',
            x.allocator ? `Allocator: ${x.allocator}` : '',
            x.floor ? `Floor: ${x.floor}` : '',
            x.include?.length ? `Include: ${x.include.join(', ')}` : '',
            x.exclude?.length ? `Exclude: ${x.exclude.join(', ')}` : '',
            x.luksStatus ? `LUKS: ${x.luksStatus}` : '',
          ].filter(Boolean).join(' · ');
          const nameNode = el('span', 'cname-cell', x.name,
            x.cache ? el('span', 'pill ai-cat', 'cache') : null,
            x.luksStatus && String(x.luksStatus).toLowerCase() !== 'none' && String(x.luksStatus) !== '0' ? el('span', 'pill ai-cat', 'LUKS') : null);
          if (shareTip) nameNode.title = shareTip;
          return { key: x.name, cells: [nameNode, Number(x.used) ? bytes(x.used) : '–', bytes(x.free), pct(x) === null ? '–' : fill(ctx, s, pct(x))] };
        }))));
    }
  }
  const bootDevs = d.bootInfo?.bootDevices || [];
  if (bootDevs.length > 1 && !only) {
    add(el('p', 'muted flash-line', `Boot devices (${bootDevs.length}): ${bootDevs.map(b => `${b.name || b.device}${b.fsType ? ` (${b.fsType})` : ''}`).join(' · ')}`));
  } else if (d.flash && !only) {
    add(el('p', 'muted flash-line', `Boot flash: ${[d.flash.vendor, d.flash.product].filter(Boolean).join(' ') || d.flash.id}`));
  }
  add(servicesCard(s, d.services || [], ctx));
  add(rcloneCard(s, d.rclone?.remotes || [], ctx));
  if (s.history) {
    add(capacityCard(s, s.history.capacity || [], ctx));
    add(availabilityCard(s, s.history.availability, ctx));
  }
  if (d.notifications) add(notificationCard(s, d.notifications, ctx));
  if (only && s.reachable && !card.querySelector('details')) add(el('p', 'muted', 'No problem disks, containers, VMs, shares or notifications.'));
  if (!s.reachable && !s.errors.config) add(el('p', 'bad', '✖ Server unreachable'));
  else for (const [name, error] of Object.entries(s.errors)) add(el('p', 'bad', `✖ ${name}: ${error}`));
  return card;
}
