'use strict';
import { el, bytes, bytesExact, safeHttpUrl, table, downloadFile, request, debounce, skeletonLines } from './dom.js?v=1.18.0';

export function initModals(ctx) {
  // Confirm dialog
  const dialog = document.getElementById('confirm');
  document.getElementById('confirm-no').addEventListener('click', () => dialog.close());
  const typeBox = document.getElementById('confirm-type');
  // `type` names something to type before the button works, for actions that take a server offline.
  function ask(question, onYes, { verb = 'Confirm', danger = false, type = '' } = {}) {
    document.getElementById('confirm-text').textContent = question;
    const yes = document.getElementById('confirm-yes');
    yes.textContent = verb;
    yes.className = danger ? 'danger solid' : 'primary';
    yes.onclick = () => { dialog.close(); onYes(); };
    typeBox.hidden = !type;
    typeBox.value = '';
    yes.disabled = Boolean(type);
    typeBox.placeholder = `Type ${type} to confirm`;
    typeBox.setAttribute('aria-label', `Type ${type} to confirm`);
    typeBox.oninput = () => { yes.disabled = typeBox.value.trim().toLowerCase() !== String(type).toLowerCase(); };
    typeBox.onkeydown = e => { if (e.key === 'Enter' && !yes.disabled) yes.click(); };
    dialog.showModal();
    if (type) typeBox.focus();
  }

  // Container & system logs modal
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
  let logCtx = null;

  const formatLogTs = iso => {
    if (!iso) return '';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  };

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
    const cur = logCtx;
    try {
      if (cur.kind === 'syslog') {
        if (!cur.path) return;
        const params = new URLSearchParams({ view: 'syslog', server: cur.serverKey, path: cur.path, lines: logsTail.value, active: isActive ? '1' : '0' });
        const data = await request(`api.php?${params.toString()}`);
        if (logCtx !== cur) return;
        cur.status = `${data.name} (${data.totalLines} total)`;
        const rawLines = String(data.content || '').replace(/\r\n/g, '\n').split('\n');
        if (rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop();
        cur.lines = rawLines.map(m => ({ timestamp: '', message: m }));
        renderLogs(!incremental);
        return;
      }
      const params = new URLSearchParams({ view: 'logs', server: cur.serverKey, id: cur.id, tail: logsTail.value, active: isActive ? '1' : '0' });
      if (incremental && cur.cursor) params.set('since', cur.cursor);
      const data = await request(`api.php?${params.toString()}`);
      if (logCtx !== cur) return;
      cur.status = data.status || cur.status;
      const incoming = Array.isArray(data.lines) ? data.lines : [];
      if (incremental && cur.cursor) {
        if (incoming.length) {
          const last = cur.lines[cur.lines.length - 1];
          const fresh = last && incoming[0].timestamp === last.timestamp && incoming[0].message === last.message ? incoming.slice(1) : incoming;
          if (fresh.length) {
            const cap = Math.max(Number(logsTail.value) || 200, 1000);
            cur.lines = [...cur.lines, ...fresh].slice(-cap);
          }
        }
      } else {
        cur.lines = incoming;
      }
      if (data.cursor) cur.cursor = data.cursor;
      renderLogs(!incremental);
    } catch (e) {
      if (logCtx === cur) {
        logsMeta.textContent = `Log error: ${e.message}`;
        if (!cur.lines.length) logsBody.textContent = `Failed to load logs: ${e.message}`;
      }
    } finally {
      cur.busy = false;
    }
  }

  function stopLogTimer() {
    if (logCtx?.timer) { clearInterval(logCtx.timer); logCtx.timer = null; }
  }

  function syncLogFollow() {
    const on = Boolean(logCtx?.follow);
    logsFollow.textContent = on ? 'Auto-refresh: on' : 'Auto-refresh: off';
    logsFollow.setAttribute('aria-pressed', String(on));
    stopLogTimer();
    if (on && logCtx) {
      logCtx.timer = setInterval(() => { if (!document.hidden && logsDialog.open) fetchLogs(logCtx.kind === 'docker', false); }, 3000);
    }
  }

  function resetLogAi() {
    logsAi.hidden = true;
    logsAi.className = 'logs-ai';
    logsAi.replaceChildren();
    logsDiagnose.hidden = !ctx.getAiInfo().enabled;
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
    const cur = logCtx;
    try {
      const data = await request(`api.php?view=syslogs&server=${encodeURIComponent(s.key)}`);
      if (logCtx !== cur) return;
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
      cur.path = files[0].path;
      fetchLogs(false, true);
    } catch (e) {
      if (logCtx === cur) {
        logsFile.hidden = true;
        logsMeta.textContent = e.message;
        logsBody.textContent = e.message;
      }
    }
  }

  logsFile.addEventListener('change', () => { if (logCtx?.kind === 'syslog') { logCtx.path = logsFile.value; resetLogAi(); fetchLogs(false, true); } });
  document.getElementById('logs-close').addEventListener('click', () => logsDialog.close());
  logsDialog.addEventListener('close', () => { stopLogTimer(); logCtx = null; });
  logsDialog.addEventListener('click', e => { if (e.target === logsDialog) logsDialog.close(); });
  logsFilter.addEventListener('input', debounce(() => renderLogs(false), 80));
  logsTs.addEventListener('change', () => renderLogs(false));
  logsTail.addEventListener('change', () => { if (logCtx) { logCtx.cursor = null; fetchLogs(false, true); } });
  logsRefresh.addEventListener('click', () => { if (logCtx) { logCtx.cursor = null; fetchLogs(false, true); } });
  logsFollow.addEventListener('click', () => { if (!logCtx) return; logCtx.follow = !logCtx.follow; syncLogFollow(); if (logCtx.follow) fetchLogs(logCtx.kind === 'docker', true); });
  let copyTimer = 0;
  logsCopy.addEventListener('click', async () => {
    const { text } = visibleLogText();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      clearTimeout(copyTimer);
      logsCopy.textContent = '✓ Copied';
      logsCopy.classList.add('copied');
      copyTimer = setTimeout(() => { logsCopy.textContent = 'Copy'; logsCopy.classList.remove('copied'); }, 1400);
    } catch { ctx.say('Could not copy to clipboard.', true); }
  });

  logsDiagnose.addEventListener('click', async () => {
    const aiInfo = ctx.getAiInfo();
    if (!logCtx || !aiInfo.enabled) return;
    const cur = logCtx;
    logsDiagnose.disabled = true;
    logsDiagnose.setAttribute('aria-busy', 'true');
    logsDiagnose.textContent = 'Diagnosing…';
    logsAi.hidden = false;
    logsAi.className = 'logs-ai';
    logsAi.replaceChildren(el('span', 'muted', `Analyzing recent logs with ${aiInfo.provider}…`), skeletonLines(2));
    try {
      const payload = cur.kind === 'docker'
        ? { action: 'ai_diagnose_logs', server: cur.serverKey, id: cur.id, tail: Number(logsTail.value) || 200 }
        : { action: 'ai_diagnose_syslog', server: cur.serverKey, path: cur.path, tail: Number(logsTail.value) || 200 };
      const r = await request('api.php', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': ctx.csrf },
        body: JSON.stringify(payload),
      });
      if (logCtx !== cur) return;
      logsAi.className = `logs-ai ${r.severity === 'crit' ? 'crit' : r.severity === 'warn' ? 'warn' : 'ok'}`;
      const kids = [
        el('div', 'logs-ai-head',
          el('span', `pill ${r.severity === 'crit' ? 'crit' : r.severity === 'warn' ? 'warn' : ''}`, r.severity || 'info'),
          el('strong', '', r.summary || 'Diagnosis complete'),
          el('span', 'muted', `(${r.provider})`)),
      ];
      if (r.root_cause) kids.push(el('p', 'logs-ai-cause', el('strong', '', 'Likely cause: '), r.root_cause));
      if (Array.isArray(r.steps) && r.steps.length) kids.push(el('ul', 'logs-ai-steps', ...r.steps.map(st => el('li', '', st))));
      logsAi.replaceChildren(...kids);
    } catch (e) {
      if (logCtx === cur) {
        logsAi.className = 'logs-ai crit';
        logsAi.replaceChildren(el('span', 'bad', `AI diagnosis failed: ${e.message}`));
      }
    } finally {
      if (logCtx === cur) {
        logsDiagnose.disabled = false;
        logsDiagnose.removeAttribute('aria-busy');
        logsDiagnose.textContent = 'Diagnose with AI';
      }
    }
  });

  // Container details modal
  const cdDialog = document.getElementById('container-dialog');
  const cdTitle = document.getElementById('cd-title');
  const cdMeta = document.getElementById('cd-meta');
  const cdActions = document.getElementById('cd-actions');
  const cdBody = document.getElementById('cd-body');

  async function openContainerDetails(s, c) {
    const cname = c.names[0].replace(/^\//, '');
    cdTitle.textContent = `${s.name} · ${cname}`;
    cdMeta.textContent = 'Loading container details…';
    cdActions.replaceChildren();
    cdBody.replaceChildren(skeletonLines(5));
    cdDialog.showModal();
    try {
      const data = await request(`api.php?view=container&server=${encodeURIComponent(s.key)}&id=${encodeURIComponent(c.id)}`);
      const ct = data.container;
      cdMeta.textContent = `${ct.state} · ${ct.status}${ct.isOrphaned ? ' · orphaned' : ''}${ct.isRebuildReady ? ' · rebuild ready' : ''}`;
      const actNodes = [];
      const logsBtn = el('button', 'small', 'View logs');
      logsBtn.type = 'button';
      logsBtn.addEventListener('click', () => { cdDialog.close(); openLogs(s, c); });
      actNodes.push(logsBtn);
      for (const [label, raw] of [['Open WebUI', ct.webUiUrl], ['Project', ct.projectUrl], ['Support', ct.supportUrl]]) {
        const u = safeHttpUrl(raw);
        if (u) {
          const a = el('a', 'small-link', label);
          a.href = u; a.target = '_blank'; a.rel = 'noreferrer';
          actNodes.push(a);
        }
      }
      if (!ct.protected && !ctx.readOnly) {
        const autoBtn = el('button', 'small', ct.autoStart ? 'Turn auto-start OFF' : 'Turn auto-start ON');
        autoBtn.type = 'button';
        autoBtn.addEventListener('click', () => ask(
          `Turn auto-start ${ct.autoStart ? 'OFF' : 'ON'} for ${cname} on ${s.name}?`,
          () => { cdDialog.close(); ctx.act(s, { id: ct.id, action: 'docker_autostart', autoStart: !ct.autoStart }, `${cname}: auto-start`); },
          { verb: `Turn auto-start ${ct.autoStart ? 'off' : 'on'}` }));
        actNodes.push(autoBtn);
      }
      cdActions.replaceChildren(...actNodes);

      const logWarn = Number(ct.sizeLog || 0) >= 100 * 1000 * 1000;
      const autoExtra = [
        typeof ct.autoStartOrder === 'number' ? `order #${ct.autoStartOrder + 1}` : '',
        ct.autoStartWait ? `wait ${ct.autoStartWait}s` : '',
      ].filter(Boolean).join(', ');
      const summaryRows = [
        { cells: ['Image', ct.image || '–'] },
        { cells: ['Command', ct.command || '–'] },
        { cells: ['Auto-start', (ct.autoStart ? 'Enabled' : 'Disabled') + (autoExtra ? ` (${autoExtra})` : '')] },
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
      if (ports.length) parts.push(el('h3', 'cd-sub', 'Ports'), table(['Mapping'], ports));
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

  // System & hardware modal (CPU, motherboard, memory layout, GPUs/PCI/USB, license, vars, cloud, rclone, network)
  const sysDialog = document.getElementById('sys-dialog');
  const sysTitle = document.getElementById('sys-title');
  const sysMeta = document.getElementById('sys-meta');
  const sysBody = document.getElementById('sys-body');

  function openServerSystem(s) {
    const d = s.sections || {};
    const hw = d.hardware || {};
    const info = d.info || {};
    const reg = d.registration || null;
    const vars = d.vars || null;
    const cloud = d.cloud || null;
    const rclone = d.rclone || null;
    const bootDevs = d.bootInfo?.bootDevices || [];
    const ifaces = d.netIfaces?.networkInterfaces || [];

    sysTitle.textContent = `${s.name} · System & hardware`;
    const core = hw.versions?.core || info.versions?.core || {};
    sysMeta.textContent = [core.unraid && `Unraid ${core.unraid}`, core.kernel && `Kernel ${core.kernel}`, info.os?.fqdn].filter(Boolean).join(' · ') || 'System details';

    const parts = [];
    const overviewRows = [];
    if (hw.cpu?.brand || hw.cpu?.manufacturer) {
      const c = hw.cpu;
      const spec = [
        c.cores ? `${c.cores}c/${c.threads || c.cores}t` : '',
        c.speed ? `${c.speed} GHz${c.speedmax ? ` (max ${c.speedmax} GHz)` : ''}` : '',
        c.socket || '',
      ].filter(Boolean).join(' · ');
      overviewRows.push({ cells: ['CPU', `${[c.manufacturer, c.brand].filter(Boolean).join(' ')}${spec ? ` (${spec})` : ''}`] });
    }
    if (hw.baseboard?.manufacturer || hw.baseboard?.model) {
      const b = hw.baseboard;
      const cap = [b.memSlots ? `${b.memSlots} slots` : '', b.memMax ? `max ${bytesExact(b.memMax)}` : ''].filter(Boolean).join(', ');
      overviewRows.push({ cells: ['Motherboard', `${[b.manufacturer, b.model].filter(Boolean).join(' ')}${cap ? ` (${cap})` : ''}`] });
    }
    if (typeof info.os?.uefi === 'boolean') overviewRows.push({ cells: ['Boot mode', info.os.uefi ? 'UEFI' : 'Legacy BIOS'] });
    const pkgs = hw.versions?.packages || {};
    const verText = [
      core.api && `API ${core.api}`,
      pkgs.docker && `Docker ${pkgs.docker}`,
      pkgs.nginx && `nginx ${pkgs.nginx}`,
      pkgs.php && `PHP ${pkgs.php}`,
      pkgs.openssl && `OpenSSL ${pkgs.openssl}`,
    ].filter(Boolean).join(' · ');
    if (verText) overviewRows.push({ cells: ['Packages', verText] });
    if (reg) {
      const regText = [
        reg.type,
        reg.state,
        reg.expiration ? `expires ${reg.expiration}` : '',
        reg.updateExpiration ? `updates until ${reg.updateExpiration}` : '',
      ].filter(Boolean).join(' · ');
      overviewRows.push({ cells: ['License', regText || '–'] });
    }
    if (typeof s.clock_skew_sec === 'number') {
      const abs = Math.abs(s.clock_skew_sec);
      const skewStr = abs < 5 ? 'in sync' : `${abs >= 60 ? `${(abs / 60).toFixed(1)}m` : `${abs}s`} ${s.clock_skew_sec > 0 ? 'ahead' : 'behind'}`;
      const ntp = [vars?.timeZone, vars?.useNtp === false ? 'NTP off' : (vars?.ntpServer1 ? `NTP: ${vars.ntpServer1}` : '')].filter(Boolean).join(' · ');
      overviewRows.push({ warn: abs >= 120, cells: ['Clock & NTP', `${skewStr}${ntp ? ` · ${ntp}` : ''}`] });
    } else if (vars?.timeZone) {
      overviewRows.push({ cells: ['Timezone / NTP', [vars.timeZone, vars.useNtp === false ? 'NTP off' : vars.ntpServer1].filter(Boolean).join(' · ')] });
    }
    if (vars) {
      const flags = [
        vars.safeMode ? 'SAFE MODE' : '',
        vars.configValid === false ? `CONFIG ERROR (${vars.configError || 'invalid'})` : '',
        vars.useTelnet ? 'Telnet ON' : 'Telnet off',
        vars.useSsh ? 'SSH on' : 'SSH off',
        vars.shareMoverSchedule ? `Mover: ${vars.shareMoverSchedule}` : '',
        vars.spindownDelay ? `Spindown: ${vars.spindownDelay}` : '',
      ].filter(Boolean).join(' · ');
      overviewRows.push({ bad: vars.configValid === false, warn: Boolean(vars.safeMode || vars.useTelnet), cells: ['Config & access', flags] });
    }
    if (cloud) {
      const cText = cloud.error
        ? `Error: ${cloud.error}`
        : [cloud.cloud?.status && `cloud ${cloud.cloud.status}`, cloud.relay?.status && `relay ${cloud.relay.status}`, cloud.minigraphql?.status && `mothership ${cloud.minigraphql.status}`].filter(Boolean).join(' · ') || 'configured';
      overviewRows.push({ warn: Boolean(cloud.error), cells: ['Unraid Connect', cText] });
    }
    if (overviewRows.length) parts.push(el('h3', 'cd-sub', 'Overview'), table(['Field', 'Value'], overviewRows));

    const dimms = Array.isArray(hw.memory?.layout) ? hw.memory.layout.filter(m => Number(m.size) > 0) : [];
    if (dimms.length) {
      parts.push(el('h3', 'cd-sub', `Memory DIMMs (${dimms.length})`), table(['Bank', 'Size', 'Type', 'Speed', 'Vendor'], dimms.map(m => ({
        cells: [m.bank || '–', bytesExact(m.size), [m.type, m.formFactor].filter(Boolean).join(' ') || '–', m.clockSpeed ? `${m.clockSpeed} MHz` : '–', m.manufacturer || '–'],
      }))));
    }

    const gpus = Array.isArray(hw.devices?.gpu) ? hw.devices.gpu : [];
    if (gpus.length) {
      parts.push(el('h3', 'cd-sub', `GPUs (${gpus.length})`), table(['Vendor', 'Device', 'VFIO'], gpus.map(g => ({
        cells: [g.vendorname || g.type || '–', g.class || g.type || '–', g.blacklisted ? 'blacklisted (VFIO)' : 'host'],
      }))));
    }

    if (ifaces.length) {
      parts.push(el('h3', 'cd-sub', `Network interfaces (${ifaces.length})`), table(['Name', 'State', 'Speed', 'IP / Gateway', 'MTU'], ifaces.map(n => {
        const ip = n.ipAddress || n.ipv4Addresses?.[0]?.address || n.ipv6Addresses?.[0]?.address || '–';
        const spd = n.speed ? (n.speed >= 1000 ? `${n.speed / 1000}G` : `${n.speed}M`) + (n.duplex ? ` ${n.duplex}` : '') : '–';
        return {
          cells: [n.name + (n.vlanId ? ` (VLAN ${n.vlanId})` : ''), n.operstate || n.status || '–', spd, n.gateway ? `${ip} (gw ${n.gateway})` : ip, n.mtu ? String(n.mtu) : '–'],
        };
      })));
    }

    const upsDevs = Array.isArray(d.upsDevices) ? d.upsDevices : [];
    if (upsDevs.length) {
      parts.push(el('h3', 'cd-sub', `UPS (${upsDevs.length})`), table(['UPS', 'Status', 'Battery', 'Voltage (In/Out)', 'Load'], upsDevs.map(u => {
        const volt = [u.power?.inputVoltage != null ? `${Math.round(u.power.inputVoltage)}V` : '–', u.power?.outputVoltage != null ? `${Math.round(u.power.outputVoltage)}V` : '–'].join(' / ');
        const bat = [u.battery?.chargeLevel != null ? `${u.battery.chargeLevel}%` : '–', u.battery?.health || ''].filter(Boolean).join(' · ');
        const ld = u.power?.loadPercentage != null ? `${u.power.loadPercentage}%${u.power?.currentPower ? ` (${Math.round(u.power.currentPower)}W)` : ''}` : '–';
        return { cells: [u.name || u.model || 'UPS', u.status || '–', bat, volt, ld] };
      })));
    }

    if (bootDevs.length) {
      parts.push(el('h3', 'cd-sub', `Boot devices (${bootDevs.length})`), table(['Name', 'Device', 'Status', 'FS / Bus', 'Temp'], bootDevs.map(b => ({
        bad: b.status && !['DISK_OK', 'DISK_NP'].includes(b.status),
        cells: [b.name || '–', b.device || '–', b.status || '–', [b.fsType, b.transport].filter(Boolean).join(' / ') || '–', b.temp ? `${b.temp}°C` : '–'],
      }))));
    }

    const remotes = Array.isArray(rclone?.remotes) ? rclone.remotes : [];
    if (remotes.length) {
      parts.push(el('h3', 'cd-sub', `Rclone remotes (${remotes.length})`), table(['Remote', 'Type'], remotes.map(r => ({
        cells: [r.name || '–', r.type || '–'],
      }))));
    }

    const pci = Array.isArray(hw.devices?.pci) ? hw.devices.pci : [];
    if (pci.length) {
      parts.push(el('h3', 'cd-sub', `PCI devices (${pci.length})`), table(['Class / Type', 'Vendor', 'Product', 'VFIO'], pci.slice(0, 40).map(p => ({
        cells: [p.type || '–', p.vendorname || '–', p.productname || '–', p.blacklisted && p.blacklisted !== 'false' ? String(p.blacklisted) : '–'],
      }))));
    }

    const usb = Array.isArray(hw.devices?.usb) ? hw.devices.usb : [];
    if (usb.length) {
      parts.push(el('h3', 'cd-sub', `USB devices (${usb.length})`), table(['Bus:Dev', 'Name'], usb.slice(0, 40).map(u => ({
        cells: [[u.bus, u.device].filter(Boolean).join(':') || '–', u.name || '–'],
      }))));
    }

    sysBody.replaceChildren(...(parts.length ? parts : [el('p', 'muted', 'No additional hardware or system data reported by this server.')]));
    sysDialog.showModal();
  }
  document.getElementById('sys-close').addEventListener('click', () => sysDialog.close());
  sysDialog.addEventListener('click', e => { if (e.target === sysDialog) sysDialog.close(); });

  // Archived notifications modal
  const archiveDialog = document.getElementById('archive-dialog');
  const archiveTitle = document.getElementById('archive-title');
  const archiveMeta = document.getElementById('archive-meta');
  const archiveBody = document.getElementById('archive-body');
  const archiveRestoreAll = document.getElementById('archive-restore-all');
  const archiveDeleteAll = document.getElementById('archive-delete-all');
  let archiveServer = null;

  async function loadArchivedNotifications() {
    if (!archiveServer) return;
    const s = archiveServer;
    archiveMeta.textContent = 'Loading…';
    archiveRestoreAll.hidden = true;
    archiveDeleteAll.hidden = true;
    archiveBody.replaceChildren(skeletonLines(4));
    try {
      const data = await request(`api.php?view=archived_notifications&server=${encodeURIComponent(s.key)}&limit=50`);
      const list = Array.isArray(data.list) ? data.list : [];
      const total = data.overview?.total ?? list.length;
      archiveMeta.textContent = total ? `${total} archived (showing ${list.length})` : 'Archive is empty';
      const canAct = !ctx.readOnly && list.length > 0;
      archiveRestoreAll.hidden = !canAct;
      archiveDeleteAll.hidden = !canAct;
      if (!list.length) {
        archiveBody.replaceChildren(el('p', 'muted', 'No archived notifications on this server.'));
        return;
      }
      const ul = el('ul', 'notes', ...list.map(x => {
        const imp = String(x.importance || 'INFO');
        const rowCls = imp === 'ALERT' ? 'bad' : imp === 'WARNING' ? 'warn' : '';
        const stamp = x.timestamp ? new Date(x.timestamp).toLocaleString() : '';
        const textCol = el('span', 'note-body',
          el('div', '',
            imp !== 'INFO' ? el('span', 'pill note-imp', imp.toLowerCase()) : null,
            el('strong', '', x.subject || x.title || 'Notification'),
            x.description ? ` ${x.description}` : ''),
          stamp ? el('div', 'muted', stamp) : null);
        let btn = null;
        if (!ctx.readOnly && x.id) {
          btn = el('button', 'small', 'restore');
          btn.type = 'button';
          btn.addEventListener('click', async () => {
            btn.disabled = true;
            await ctx.act(s, { action: 'unarchive_notification', id: x.id }, 'Restore notification');
            loadArchivedNotifications();
          });
        }
        return el('li', rowCls, textCol, btn);
      }));
      archiveBody.replaceChildren(ul);
    } catch (e) {
      archiveMeta.textContent = e.message;
      archiveBody.replaceChildren(el('p', 'bad', `✖ ${e.message}`));
    }
  }

  function openArchivedNotifications(s) {
    archiveServer = s;
    archiveTitle.textContent = `${s.name} · Archived notifications`;
    archiveDialog.showModal();
    loadArchivedNotifications();
  }
  document.getElementById('archive-close').addEventListener('click', () => archiveDialog.close());
  archiveDialog.addEventListener('click', e => { if (e.target === archiveDialog) archiveDialog.close(); });
  document.getElementById('archive-refresh').addEventListener('click', loadArchivedNotifications);
  archiveRestoreAll.addEventListener('click', () => {
    if (!archiveServer) return;
    const s = archiveServer;
    ask(`Restore all archived notifications on ${s.name} back to unread?`, async () => {
      await ctx.act(s, { action: 'unarchive_all' }, 'Restore archived notifications');
      loadArchivedNotifications();
    }, { verb: 'Restore all' });
  });
  archiveDeleteAll.addEventListener('click', () => {
    if (!archiveServer) return;
    const s = archiveServer;
    ask(`Permanently delete ALL archived notifications on ${s.name}? This cannot be undone.`, async () => {
      await ctx.act(s, { action: 'delete_archived_notifications' }, 'Delete archived notifications');
      loadArchivedNotifications();
    }, { verb: 'Delete all', danger: true });
  });

  // Audit log modal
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
    } catch (e) { auditMeta.textContent = `Error: ${e.message}`; }
  }

  document.getElementById('audit-open').addEventListener('click', () => { auditFilter.value = ''; auditDialog.showModal(); loadAudit(); });
  document.getElementById('audit-close').addEventListener('click', () => auditDialog.close());
  auditDialog.addEventListener('click', e => { if (e.target === auditDialog) auditDialog.close(); });
  document.getElementById('audit-refresh').addEventListener('click', loadAudit);
  auditFilter.addEventListener('input', debounce(renderAudit, 80));
  document.getElementById('audit-export').addEventListener('click', () => {
    const q = auditFilter.value.trim().toLowerCase();
    const rows = q ? auditEntries.filter(e => `${e.time} ${e.ip} ${e.event}`.toLowerCase().includes(q)) : auditEntries;
    downloadFile('unraid-audit.json', JSON.stringify(rows, null, 2), 'application/json');
  });

  // AI Fleet Assistant modal
  const aiDialog = document.getElementById('ai-dialog');
  const aiMeta = document.getElementById('ai-meta');
  const aiBriefBtn = document.getElementById('ai-brief-btn');
  const aiBriefBody = document.getElementById('ai-brief-body');
  const aiAskForm = document.getElementById('ai-ask-form');
  const aiQuestion = document.getElementById('ai-question');
  const aiAskBtn = document.getElementById('ai-ask-btn');
  const aiAskBody = document.getElementById('ai-ask-body');
  let aiBriefLoaded = false;

  function renderBrief(r) {
    const sevCls = r.overall === 'critical' ? 'bad' : r.overall === 'attention' ? 'warn' : '';
    const stamp = r.generated_at ? ` · ${new Date(r.generated_at * 1000).toLocaleString()}` : '';
    const kids = [
      el('div', 'logs-ai-head',
        el('span', `pill ${r.overall === 'critical' ? 'crit' : r.overall === 'attention' ? 'warn' : ''}`, r.overall || 'attention'),
        el('strong', sevCls, r.headline || 'Fleet brief ready'),
        stamp ? el('span', 'muted', stamp) : null),
    ];
    if (Array.isArray(r.highlights) && r.highlights.length) kids.push(el('ul', 'logs-ai-steps', ...r.highlights.map(h => el('li', '', h))));
    if (Array.isArray(r.actions) && r.actions.length) {
      kids.push(table(['Server', 'Priority', 'Item', 'Recommendation'], r.actions.map(a => ({
        bad: a.priority === 'critical', warn: a.priority === 'warn',
        cells: [a.server || '–', a.priority || 'info', a.item || '–', a.recommendation || '–'],
      }))));
    }
    aiBriefBody.replaceChildren(...kids);
  }

  async function runFleetBrief() {
    const aiInfo = ctx.getAiInfo();
    aiBriefBtn.disabled = true;
    aiBriefBtn.setAttribute('aria-busy', 'true');
    aiBriefBtn.textContent = 'Generating…';
    aiBriefBody.replaceChildren(el('span', 'muted', `Analyzing fleet snapshot with ${aiInfo.provider}…`), skeletonLines(3));
    try {
      const r = await request('api.php', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': ctx.csrf },
        body: JSON.stringify({ action: 'ai_fleet_brief' }),
      });
      aiBriefLoaded = true;
      renderBrief(r);
    } catch (e) {
      aiBriefBody.replaceChildren(el('span', 'bad', `Fleet brief failed: ${e.message}`));
    } finally {
      aiBriefBtn.disabled = false;
      aiBriefBtn.removeAttribute('aria-busy');
      aiBriefBtn.textContent = 'Refresh brief';
    }
  }

  async function loadCachedOrRunBrief() {
    aiBriefBody.replaceChildren(el('span', 'muted', 'Loading latest fleet brief…'), skeletonLines(3));
    try {
      const data = await request('api.php?view=brief');
      if (data.brief) {
        aiBriefLoaded = true;
        renderBrief(data.brief);
        return;
      }
    } catch { /* fall through to live brief */ }
    runFleetBrief();
  }

  async function runAskAi(question) {
    const q = question.trim();
    if (q.length < 2) return;
    const aiInfo = ctx.getAiInfo();
    aiAskBtn.disabled = true;
    aiAskBtn.setAttribute('aria-busy', 'true');
    aiAskBtn.textContent = 'Thinking…';
    aiAskBody.hidden = false;
    aiAskBody.replaceChildren(el('span', 'muted', `Asking ${aiInfo.provider}…`), skeletonLines(3));
    try {
      const r = await request('api.php', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': ctx.csrf },
        body: JSON.stringify({ action: 'ai_ask', question: q }),
      });
      const kids = [el('p', 'ai-answer', r.answer || 'No answer.')];
      if (Array.isArray(r.bullets) && r.bullets.length) kids.push(el('ul', 'logs-ai-steps', ...r.bullets.map(b => el('li', '', b))));
      aiAskBody.replaceChildren(...kids);
    } catch (e) {
      aiAskBody.replaceChildren(el('span', 'bad', `Ask failed: ${e.message}`));
    } finally {
      aiAskBtn.disabled = false;
      aiAskBtn.removeAttribute('aria-busy');
      aiAskBtn.textContent = 'Ask';
    }
  }

  document.getElementById('ai-open').addEventListener('click', () => {
    const aiInfo = ctx.getAiInfo();
    aiMeta.textContent = `${aiInfo.provider} · ${aiInfo.model}`;
    aiDialog.showModal();
    if (!aiBriefLoaded) loadCachedOrRunBrief();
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

  // Config & API Scope Health modal
  const healthDialog = document.getElementById('health-dialog');
  const healthMeta = document.getElementById('health-meta');
  const healthBody = document.getElementById('health-body');

  async function loadHealth() {
    healthMeta.textContent = 'Probing server API scopes…';
    healthBody.replaceChildren(skeletonLines(6));
    try {
      const h = await request('api.php?view=health');
      healthMeta.textContent = `PHP ${h.php_version} (${h.os_family}) · HTTPS ${h.require_https ? 'required' : 'off'}`;
      const a = h.alerts || {};
      const cfgTable = table(['Setting', 'Value'], [
        { cells: ['Data dir / CA bundle', `${h.data_dir_writable ? 'writable' : 'NOT WRITABLE'} · CA bundle ${h.ca_bundle_present ? 'present' : 'system default'}`], bad: !h.data_dir_writable },
        { cells: ['Session timeouts', `${h.idle_minutes}m idle · ${h.max_hours}h max`] },
        { cells: ['CPU / Memory thresholds', `CPU ${a.cpu_warn}% / ${a.cpu_crit}% · RAM ${a.mem_warn}% / ${a.mem_crit}%`] },
        { cells: ['CPU temp thresholds', `${a.cpu_temp_warn}°C / ${a.cpu_temp_crit}°C`] },
        { cells: ['Parity age / Unusual disk heat', `${a.parity_max_age_days || 'off'}${a.parity_max_age_days ? ' days' : ''} · ${a.disk_temp_rise ? `+${a.disk_temp_rise}°C` : 'off'}`] },
        { cells: ['Per-server overrides', Object.entries(h.overrides || {}).map(([n, o]) => `${n}: ${Object.entries(o).map(([k, v]) => `${k} ${v}`).join(', ')}`).join(' · ') || 'none'] },
        { cells: ['Status summary feed', h.summary_enabled ? 'enabled' : 'disabled'] },
        { cells: ['HDD / SSD temp thresholds', `HDD ${a.disk_temp_warn}°C / ${a.disk_temp_crit}°C · SSD ${a.cache_temp_warn}°C / ${a.cache_temp_crit}°C`] },
        { cells: ['Array / Webhook cooldown', `Array ${a.array_warn}% / ${a.array_crit}% · Cooldown ${a.cooldown_minutes}m`] },
        { cells: ['Webhooks / Quiet hours', `${a.webhooks_count} configured · quiet ${a.quiet_hours || 'off'}${a.in_quiet_hours ? ' (active now)' : ''} · AI filter ${a.ai_filter_webhooks ? 'on' : 'off'}`] },
        { cells: ['AI triage & assistant', h.ai?.enabled ? `${h.ai.provider} (${h.ai.model}) · auto-triage ${h.ai.auto_triage ? 'on' : 'off'} · auto fixes ${h.ai.auto_suggest ? 'on' : 'off'} · logs sent with fixes ${h.ai.include_logs ? 'on' : 'off'}` : 'disabled'] },
        { cells: ['Cortex issues navigator', h.cortex?.enabled ? `enabled (${h.cortex.can_ack ? 'ack enabled' : 'read-only'})` : 'disabled'] },
        { cells: ['Active Directory / LDAP', h.ldap?.enabled
          ? (h.ldap.extension_loaded
              ? `enabled (${h.ldap.group_restricted ? `group restricted${h.ldap.nested_groups ? ', nested' : ''}` : 'any valid AD user'}${h.ldap.start_tls ? ' · StartTLS' : ''})`
              : 'enabled — PHP ldap extension NOT LOADED (enable extension=ldap in php.ini)')
          : `disabled (PHP ldap ext ${h.ldap?.extension_loaded ? 'loaded' : 'not loaded'})`], bad: Boolean(h.ldap?.enabled && !h.ldap?.extension_loaded) },
        { cells: ['Iframe token auth', h.embed?.enabled ? `enabled (${h.embed.read_only ? 'read-only' : 'full control'}) · origins: ${(h.embed.frame_ancestors || []).join(', ') || 'none (framing blocked)'}` : 'disabled'] },
      ]);

      const scopeNames = ['info', 'array', 'docker', 'vms', 'shares', 'notifications', 'logs', 'ups', 'flash'];
      const scopeTable = table(['Server', 'Protected', ...scopeNames], (h.servers || []).map(s => {
        const prot = [...(s.protected || []), ...(s.protected_vms || []).map(v => `vm:${v}`)].join(', ') || '–';
        return {
          cells: [
            s.name,
            prot,
            ...scopeNames.map(sc => {
              const st = s.scopes?.[sc] || (s.has_api_key ? '–' : 'no key');
              const cls = st === 'ok' ? 'auto-on' : st === 'forbidden' ? 'warn' : st === 'offline' || st === 'error' ? 'bad' : 'muted';
              return el('span', cls, st);
            }),
          ],
        };
      }));

      healthBody.replaceChildren(
        el('h3', 'cd-sub', 'Dashboard configuration'), cfgTable,
        el('h3', 'cd-sub', 'Per-server API read scopes'), scopeTable
      );
    } catch (e) {
      healthMeta.textContent = e.message;
      healthBody.textContent = `Could not load health check: ${e.message}`;
    }
  }

  document.getElementById('health-open').addEventListener('click', () => { healthDialog.showModal(); loadHealth(); });
  document.getElementById('health-close').addEventListener('click', () => healthDialog.close());
  document.getElementById('health-refresh').addEventListener('click', loadHealth);
  healthDialog.addEventListener('click', e => { if (e.target === healthDialog) healthDialog.close(); });

  return { ask, openLogs, openSyslogs, openContainerDetails, openServerSystem, openArchivedNotifications };
}
