'use strict';
import { el, debounce, highlightText, safeHttpUrl, skeletonLines, request } from './dom.js?v=1.18.0';

const CRIT_SEVS = new Set(['emerg', 'emergency', 'alert', 'crit', 'critical', 'err', 'error']);

function sevLevel(sev) {
  const s = String(sev || '').toLowerCase();
  if (CRIT_SEVS.has(s)) return 'bad';
  if (s === 'warn' || s === 'warning') return 'warn';
  return 'muted';
}

function sevLabel(sev) {
  const s = String(sev || 'err').toLowerCase();
  if (s === 'warning') return 'warn';
  if (s === 'critical') return 'crit';
  if (s === 'error') return 'err';
  return s;
}

function relTime(iso) {
  if (!iso) return '–';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return String(iso);
  const sec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.round(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.round(sec / 3600)}h ago`;
  return `${Math.round(sec / 86400)}d ago`;
}

function fmtTime(iso) {
  if (!iso) return '–';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function fmtLogTs(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function serverHostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}

export function initCortexNavigator(host, ctx) {
  let enabled = false;
  let canAck = false;
  let publicUrl = '';
  let includeAck = false;
  let sevFilter = 'all'; // 'all' | 'err' | 'warn'
  let hostFilter = '';
  let textFilter = '';
  let signatures = [];
  let meta = { filtered_count: 0, candidate_window_truncated: false };
  let selectedHash = '';
  let loading = false;
  let loadedOnce = false;
  let lastFetchAt = 0;
  let loadError = '';
  let actionBusy = false;

  // Per-signature UI caches (recent logs + cross-host correlation + AI diagnosis).
  const logsCache = new Map(); // hash -> { loading, error, logs }
  const logsOpen = new Set();  // hashes with Recent logs panel expanded
  const corrCache = new Map(); // hash -> { loading, error, data }
  const corrOpen = new Set();  // hashes with Correlate panel expanded
  const aiCache = new Map();   // hash -> { loading, error, result }

  // Shell elements (created once when Cortex is enabled).
  let built = false;
  let summaryBadge, bulkAckBtn, showAckBtn, refreshBtn, openLink;
  let filterInput, hostSelect, sevGroup, bodyWrap;

  function findServerForHost(hostname) {
    if (!hostname) return null;
    const raw = String(hostname).trim().toLowerCase();
    const short = raw.split('.')[0];
    return (ctx.getServers?.() || []).find(s =>
      String(s.key ?? '').toLowerCase() === short
      || String(s.name ?? '').toLowerCase() === short
      || serverHostOf(s.url) === raw
    ) || null;
  }

  function findContainerForApp(server, appName) {
    if (!server || !appName) return null;
    const app = appName.trim().toLowerCase();
    const containers = server.sections?.docker?.containers || [];
    return containers.find(c => {
      const n = (c.names?.[0] || '').replace(/^\//, '').toLowerCase();
      return n === app || n.includes(app) || app.includes(n);
    }) || null;
  }

  function displayHost(hostname) {
    const srv = findServerForHost(hostname);
    if (!srv) return hostname || 'unknown';
    if (srv.name.toLowerCase() === (hostname || '').trim().toLowerCase()) return srv.name;
    return `${srv.name} (${hostname})`;
  }

  function emitSummary() {
    if (!ctx.onSummaryChange) return;
    if (!enabled) { ctx.onSummaryChange(null); return; }
    if (!loadedOnce) return;
    const unacked = signatures.filter(s => !s.acknowledged_at);
    const errors = unacked.filter(s => sevLevel(s.severity) === 'bad').length;
    ctx.onSummaryChange({ enabled: true, unacked: unacked.length, errors });
  }

  function buildShell() {
    if (built) return;
    built = true;

    summaryBadge = el('span', 'muted cortex-summary');
    summaryBadge.addEventListener('click', () => {
      if (loadError) ctx.say(`Cortex: ${loadError}`, true);
    });
    bulkAckBtn = el('button', 'small', 'Ack all matching');
    bulkAckBtn.type = 'button';
    bulkAckBtn.id = 'cortex-ack-bulk';
    bulkAckBtn.hidden = true;
    bulkAckBtn.addEventListener('click', () => {
      const targets = filteredList().filter(s => !s.acknowledged_at);
      if (targets.length < 2 || actionBusy || ctx.readOnly) return;
      const cap = targets.slice(0, 100);
      const filterDesc = [hostFilter && `host ${displayHost(hostFilter)}`, sevFilter !== 'all' && `severity ${sevFilter}`, textFilter && `filter "${textFilter}"`].filter(Boolean).join(', ');
      const prompt = `Acknowledge ${cap.length} unacknowledged Cortex issue${cap.length === 1 ? '' : 's'}${filterDesc ? ` (${filterDesc})` : ''}?`;
      ctx.ask(prompt, () => runBulkAck(cap.map(x => x.signature_hash), filterDesc ? `Bulk ack (${filterDesc})` : 'Bulk ack from Unraid dashboard'), { verb: `Acknowledge ${cap.length}` });
    });

    showAckBtn = el('button', 'small', 'Show acknowledged');
    showAckBtn.type = 'button';
    showAckBtn.id = 'cortex-show-ack';
    showAckBtn.setAttribute('aria-pressed', 'false');
    showAckBtn.addEventListener('click', () => {
      includeAck = !includeAck;
      showAckBtn.setAttribute('aria-pressed', String(includeAck));
      showAckBtn.textContent = includeAck ? 'Hide acknowledged' : 'Show acknowledged';
      loadIssues(true, false, true);
    });

    refreshBtn = el('button', 'small', 'Refresh');
    refreshBtn.type = 'button';
    refreshBtn.id = 'cortex-refresh';
    refreshBtn.addEventListener('click', () => loadIssues(true, false, true));

    openLink = el('a', 'small-link', 'Open Cortex');
    openLink.target = '_blank';
    openLink.rel = 'noreferrer';
    openLink.hidden = true;

    const header = el('div', 'bar',
      el('div', 'cortex-head-left', el('h2', 'section-title', 'Cortex issues'), summaryBadge),
      el('div', 'bar-right', bulkAckBtn, showAckBtn, refreshBtn, openLink));

    filterInput = el('input', 'filter-input');
    filterInput.type = 'search';
    filterInput.id = 'cortex-filter';
    filterInput.placeholder = 'Filter by host, app, message, or hash…';
    filterInput.setAttribute('aria-label', 'Filter Cortex issues');
    const onFilter = debounce(() => { textFilter = filterInput.value.trim(); renderBody(); }, 75);
    filterInput.addEventListener('input', onFilter);

    hostSelect = el('select', 'cortex-select', el('option', '', 'All hosts'));
    hostSelect.firstChild.value = '';
    hostSelect.id = 'cortex-host-filter';
    hostSelect.setAttribute('aria-label', 'Filter Cortex issues by host');
    hostSelect.addEventListener('change', () => { hostFilter = hostSelect.value; renderBody(); });

    sevGroup = el('div', 'cortex-sev-pills');
    sevGroup.setAttribute('role', 'group');
    sevGroup.setAttribute('aria-label', 'Filter by severity');
    for (const [val, label] of [['all', 'All'], ['err', 'Error+'], ['warn', 'Warning']]) {
      const b = el('button', 'small', label);
      b.type = 'button';
      b.dataset.sev = val;
      b.setAttribute('aria-pressed', String(val === sevFilter));
      b.addEventListener('click', () => {
        sevFilter = val;
        for (const btn of sevGroup.querySelectorAll('button')) {
          btn.setAttribute('aria-pressed', String(btn.dataset.sev === sevFilter));
        }
        renderBody();
      });
      sevGroup.append(b);
    }

    const toolbar = el('div', 'cortex-tools', filterInput, hostSelect, sevGroup);
    bodyWrap = el('div', 'cortex-body');
    const card = el('div', 'cortex-card', toolbar, bodyWrap);

    host.addEventListener('keydown', e => {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target?.tagName)) return;
      if (e.key === '[' || e.key === 'k') { e.preventDefault(); step(-1); }
      else if (e.key === ']' || e.key === 'j') { e.preventDefault(); step(1); }
    });

    host.replaceChildren(header, card);
  }

  function filteredList() {
    const q = textFilter.toLowerCase();
    return signatures.filter(s => {
      if (!includeAck && s.acknowledged_at) return false;
      if (hostFilter && s.sample_hostname !== hostFilter) return false;
      if (sevFilter === 'err' && sevLevel(s.severity) !== 'bad') return false;
      if (sevFilter === 'warn' && sevLevel(s.severity) !== 'warn') return false;
      if (q) {
        const srv = findServerForHost(s.sample_hostname);
        const hay = `${s.sample_hostname} ${srv?.name || ''} ${s.sample_app_name || ''} ${s.template} ${s.sample_message} ${s.signature_hash}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function syncHosts() {
    const hosts = [...new Set(signatures.map(s => s.sample_hostname).filter(Boolean))].sort((a, b) => displayHost(a).localeCompare(displayHost(b)));
    if (hostFilter && !hosts.includes(hostFilter)) hostFilter = '';
    const opts = [el('option', '', 'All hosts'), ...hosts.map(h => {
      const o = el('option', '', displayHost(h));
      o.value = h;
      return o;
    })];
    opts[0].value = '';
    hostSelect.replaceChildren(...opts);
    hostSelect.value = hostFilter;
  }

  function step(delta) {
    const list = filteredList();
    if (!list.length) return;
    const idx = Math.max(0, list.findIndex(x => x.signature_hash === selectedHash));
    const next = Math.max(0, Math.min(list.length - 1, idx + delta));
    if (list[next].signature_hash !== selectedHash) {
      selectedHash = list[next].signature_hash;
      renderBody();
      host.querySelector('.cortex-item[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    }
  }

  async function runAck(sig, isAck, noteText, triggerBtn) {
    if (actionBusy || ctx.readOnly) return;
    actionBusy = true;
    triggerBtn.disabled = true;
    triggerBtn.setAttribute('aria-busy', 'true');
    const action = isAck ? 'cortex_ack' : 'cortex_unack';
    const listBefore = filteredList();
    const curIdx = listBefore.findIndex(x => x.signature_hash === sig.signature_hash);
    const nextCandidate = listBefore[curIdx + 1]?.signature_hash || listBefore[curIdx - 1]?.signature_hash || '';
    try {
      const r = await request('api.php', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': ctx.csrf },
        body: JSON.stringify({ action, signature_hash: sig.signature_hash, note: noteText }),
      });
      ctx.say(r.message);
      if (isAck && !includeAck) {
        signatures = signatures.filter(x => x.signature_hash !== sig.signature_hash);
        selectedHash = nextCandidate;
      } else {
        const match = signatures.find(x => x.signature_hash === sig.signature_hash);
        if (match) match.acknowledged_at = isAck ? new Date().toISOString() : null;
      }
      syncHosts();
      emitSummary();
      renderSummary();
      renderBody();
      loadIssues(false, true, true);
    } catch (e) {
      ctx.say(`Cortex ${isAck ? 'ack' : 'unack'} failed: ${e.message}`, true);
      triggerBtn.disabled = false;
      triggerBtn.removeAttribute('aria-busy');
    } finally {
      actionBusy = false;
    }
  }

  async function runBulkAck(hashes, noteText) {
    if (actionBusy || ctx.readOnly || !hashes.length) return;
    actionBusy = true;
    bulkAckBtn.disabled = true;
    bulkAckBtn.setAttribute('aria-busy', 'true');
    try {
      const r = await request('api.php', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': ctx.csrf },
        body: JSON.stringify({ action: 'cortex_ack_bulk', hashes, note: noteText }),
      });
      ctx.say(r.message);
      const done = new Set(hashes);
      if (!includeAck) {
        signatures = signatures.filter(x => !done.has(x.signature_hash));
        if (done.has(selectedHash)) selectedHash = '';
      } else {
        const nowIso = new Date().toISOString();
        for (const s of signatures) { if (done.has(s.signature_hash)) s.acknowledged_at = nowIso; }
      }
      syncHosts();
      emitSummary();
      renderSummary();
      renderBody();
      loadIssues(false, true, true);
    } catch (e) {
      ctx.say(`Bulk acknowledge failed: ${e.message}`, true);
    } finally {
      actionBusy = false;
      bulkAckBtn.disabled = false;
      bulkAckBtn.removeAttribute('aria-busy');
    }
  }

  async function loadRecentLogs(sig) {
    const hash = sig.signature_hash;
    logsOpen.add(hash);
    if (logsCache.get(hash)?.logs || logsCache.get(hash)?.loading) {
      renderBody();
      return;
    }
    logsCache.set(hash, { loading: true, error: '', logs: null });
    renderBody();
    try {
      const qs = new URLSearchParams({ view: 'cortex_logs', n: '25' });
      if (sig.sample_hostname) qs.set('host', sig.sample_hostname);
      if (sig.sample_app_name) qs.set('app', sig.sample_app_name);
      const data = await request(`api.php?${qs.toString()}`);
      if (data.error) throw new Error(data.error);
      logsCache.set(hash, { loading: false, error: '', logs: Array.isArray(data.logs) ? data.logs : [] });
    } catch (e) {
      logsCache.set(hash, { loading: false, error: e.message, logs: null });
    }
    renderBody();
  }

  async function loadCorrelate(sig) {
    const hash = sig.signature_hash;
    corrOpen.add(hash);
    if (corrCache.get(hash)?.data || corrCache.get(hash)?.loading) {
      renderBody();
      return;
    }
    corrCache.set(hash, { loading: true, error: '', data: null });
    renderBody();
    try {
      const ref = sig.last_seen_at || new Date().toISOString();
      const qs = new URLSearchParams({ view: 'cortex_correlate', ref, window: '5' });
      const data = await request(`api.php?${qs.toString()}`);
      if (data.error) throw new Error(data.error);
      corrCache.set(hash, { loading: false, error: '', data });
    } catch (e) {
      corrCache.set(hash, { loading: false, error: e.message, data: null });
    }
    renderBody();
  }

  async function runDiagnose(sig) {
    const hash = sig.signature_hash;
    if (aiCache.get(hash)?.loading) return;
    aiCache.set(hash, { loading: true, error: '', result: null });
    renderBody();
    try {
      const r = await request('api.php', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': ctx.csrf },
        body: JSON.stringify({
          action: 'cortex_diagnose',
          hostname: sig.sample_hostname || '',
          app_name: sig.sample_app_name || '',
          severity: sig.severity || 'err',
          template: sig.template || '',
          sample_message: sig.sample_message || '',
        }),
      });
      aiCache.set(hash, { loading: false, error: '', result: r });
    } catch (e) {
      aiCache.set(hash, { loading: false, error: e.message, result: null });
    }
    renderBody();
  }

  function renderSummary() {
    const unacked = signatures.filter(s => !s.acknowledged_at);
    const errs = unacked.filter(s => sevLevel(s.severity) === 'bad').length;
    const parts = [];
    if (!loadedOnce && loading) {
      summaryBadge.textContent = 'Loading…';
      summaryBadge.className = 'muted cortex-summary';
      summaryBadge.removeAttribute('title');
      bulkAckBtn.hidden = true;
      return;
    }
    if (loadError && !signatures.length) {
      summaryBadge.textContent = 'Unavailable';
      summaryBadge.className = 'bad cortex-summary has-error';
      summaryBadge.title = loadError;
      bulkAckBtn.hidden = true;
      return;
    }
    parts.push(unacked.length ? `${unacked.length} unacknowledged` : 'All clear');
    if (errs) parts.push(`${errs} error+`);
    if (meta.filtered_count > 0) parts.push(`${meta.filtered_count} noise filtered`);
    if (meta.candidate_window_truncated) parts.push('window capped');
    if (loadError) parts.push('refresh failed');
    summaryBadge.textContent = `· ${parts.join(' · ')}`;
    summaryBadge.className = `cortex-summary ${errs ? 'bad' : (unacked.length || loadError) ? 'warn' : 'muted'}${loadError ? ' has-error' : ''}`;
    if (loadError) summaryBadge.title = loadError;
    else summaryBadge.removeAttribute('title');

    const matchingUnacked = filteredList().filter(s => !s.acknowledged_at);
    const showBulk = canAck && !ctx.readOnly && matchingUnacked.length >= 2;
    bulkAckBtn.hidden = !showBulk;
    if (showBulk) {
      const n = Math.min(matchingUnacked.length, 100);
      bulkAckBtn.textContent = (textFilter || hostFilter || sevFilter !== 'all')
        ? `Ack ${n} matching`
        : `Ack all ${n}`;
    }
  }

  function renderBody() {
    if (!built) return;
    renderSummary();
    if (!loadedOnce && loading) {
      bodyWrap.replaceChildren(skeletonLines(5));
      return;
    }
    if (loadError && !signatures.length) {
      const retry = el('button', 'small', 'Retry');
      retry.type = 'button';
      retry.addEventListener('click', () => loadIssues(true, false, true));
      bodyWrap.replaceChildren(el('div', 'cortex-empty',
        el('p', 'bad', `✖ ${loadError}`), retry));
      return;
    }

    const list = filteredList();
    if (!list.length) {
      const hasFilter = Boolean(textFilter || hostFilter || sevFilter !== 'all');
      const kids = [el('p', 'muted', hasFilter
        ? 'No Cortex issues match the current filter.'
        : includeAck ? 'No Cortex error signatures recorded.' : 'All clear — no unacknowledged Cortex issues.')];
      if (hasFilter) {
        const clear = el('button', 'small', 'Clear filters');
        clear.type = 'button';
        clear.addEventListener('click', () => {
          textFilter = '';
          hostFilter = '';
          sevFilter = 'all';
          filterInput.value = '';
          hostSelect.value = '';
          for (const btn of sevGroup.querySelectorAll('button')) {
            btn.setAttribute('aria-pressed', String(btn.dataset.sev === 'all'));
          }
          renderBody();
        });
        kids.push(clear);
      }
      bodyWrap.replaceChildren(el('div', 'cortex-empty', ...kids));
      return;
    }

    let activeIdx = list.findIndex(x => x.signature_hash === selectedHash);
    if (activeIdx < 0) {
      activeIdx = 0;
      selectedHash = list[0].signature_hash;
    }
    const cur = list[activeIdx];

    // Left rail: issue list
    const listBox = el('div', 'cortex-list');
    listBox.setAttribute('role', 'listbox');
    listBox.setAttribute('aria-label', 'Unacknowledged Cortex issues');
    for (const s of list) {
      const selected = s.signature_hash === cur.signature_hash;
      const lvl = sevLevel(s.severity);
      const preview = s.template || s.sample_message || s.signature_hash;
      const hostDisp = displayHost(s.sample_hostname);
      const item = el('button', `cortex-item${s.acknowledged_at ? ' is-acked' : ''}`,
        el('div', 'cortex-item-top',
          el('span', `pill ${lvl}`, sevLabel(s.severity)),
          s.acknowledged_at ? el('span', 'pill ai-cat', 'acked') : null,
          el('strong', 'cortex-item-host', highlightText(hostDisp, textFilter)),
          s.sample_app_name ? el('span', 'muted cortex-item-app', ' · ', highlightText(s.sample_app_name, textFilter)) : null,
          el('span', 'muted num cortex-item-age', relTime(s.last_seen_at))),
        el('div', 'cortex-item-msg', highlightText(preview, textFilter)),
        el('div', 'cortex-item-counts muted num',
          s.count_last_1h > 0 ? `${s.count_last_1h}/1h · ` : '',
          `${s.total_count} total`));
      item.type = 'button';
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(selected));
      item.dataset.hash = s.signature_hash;
      item.addEventListener('click', () => {
        if (selectedHash !== s.signature_hash) {
          selectedHash = s.signature_hash;
          renderBody();
        }
      });
      listBox.append(item);
    }

    // Right pane: focused navigator & detail inspector
    const prevBtn = el('button', 'small', '← Prev');
    prevBtn.type = 'button';
    prevBtn.id = 'cortex-prev';
    prevBtn.disabled = activeIdx <= 0;
    prevBtn.addEventListener('click', () => step(-1));

    const nextBtn = el('button', 'small', 'Next →');
    nextBtn.type = 'button';
    nextBtn.id = 'cortex-next';
    nextBtn.disabled = activeIdx >= list.length - 1;
    nextBtn.addEventListener('click', () => step(1));

    const navBar = el('div', 'cortex-nav-bar',
      prevBtn,
      el('span', 'num muted cortex-pos', `Issue ${activeIdx + 1} of ${list.length}`),
      nextBtn);

    const matchedServer = findServerForHost(cur.sample_hostname);
    const hostLabel = displayHost(cur.sample_hostname);
    const hostNode = matchedServer
      ? (() => {
          const b = el('button', 'alert-link', hostLabel);
          b.type = 'button';
          b.title = `Jump to ${matchedServer.name} server card`;
          b.addEventListener('click', () => ctx.jumpTo(matchedServer.key));
          return b;
        })()
      : el('strong', '', hostLabel);

    const matchedContainer = findContainerForApp(matchedServer, cur.sample_app_name);
    const appNode = cur.sample_app_name
      ? (matchedContainer && ctx.jumpToContainer
          ? (() => {
              const cname = (matchedContainer.names?.[0] || '').replace(/^\//, '');
              const b = el('button', 'alert-link', cur.sample_app_name);
              b.type = 'button';
              b.title = `Jump to container ${cname} on ${matchedServer.name}`;
              b.addEventListener('click', () => ctx.jumpToContainer(matchedServer.key, cname));
              return el('span', 'muted', '· ', b);
            })()
          : el('span', 'muted', `· ${cur.sample_app_name}`))
      : null;

    const copyBtn = el('button', 'small', 'Copy hash');
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(cur.signature_hash);
        copyBtn.textContent = '✓ Copied';
        copyBtn.classList.add('copied');
        setTimeout(() => { copyBtn.textContent = 'Copy hash'; copyBtn.classList.remove('copied'); }, 1400);
      } catch {
        ctx.say('Could not copy hash.', true);
      }
    });

    const curLvl = sevLevel(cur.severity);
    const detailHead = el('div', 'cortex-detail-head',
      el('span', `pill ${curLvl}`, cur.severity || 'err'),
      cur.acknowledged_at ? el('span', 'pill ai-cat', `acked ${relTime(cur.acknowledged_at)}`) : null,
      hostNode,
      appNode,
      el('span', 'cortex-hash-wrap',
        el('code', 'cortex-hash', cur.signature_hash.slice(0, 12)),
        copyBtn));

    const stats = el('div', 'cortex-stats',
      el('div', 'cortex-stat', el('span', 'muted', 'Last 1h'), el('strong', 'num', String(cur.count_last_1h))),
      el('div', 'cortex-stat', el('span', 'muted', 'Total'), el('strong', 'num', String(cur.total_count))),
      el('div', 'cortex-stat', el('span', 'muted', 'First seen'), el('span', 'num', fmtTime(cur.first_seen_at))),
      el('div', 'cortex-stat', el('span', 'muted', 'Last seen'), el('span', 'num', fmtTime(cur.last_seen_at))));

    const blocks = [];
    if (cur.template) {
      blocks.push(el('div', 'cortex-block',
        el('span', 'muted cortex-lbl', 'Normalized signature'),
        el('pre', 'cortex-pre', cur.template)));
    }
    if (cur.sample_message && cur.sample_message !== cur.template) {
      blocks.push(el('div', 'cortex-block',
        el('span', 'muted cortex-lbl', 'Sample message'),
        el('pre', 'cortex-pre', cur.sample_message)));
    }

    // Inline inspection tools: Recent logs + Diagnose with AI
    const isLogsOpen = logsOpen.has(cur.signature_hash);
    const logState = logsCache.get(cur.signature_hash);
    const logsBtn = el('button', 'small', isLogsOpen ? 'Hide recent logs' : 'Recent logs');
    logsBtn.type = 'button';
    logsBtn.id = 'cortex-logs-btn';
    logsBtn.setAttribute('aria-expanded', String(isLogsOpen));
    if (logState?.loading) { logsBtn.setAttribute('aria-busy', 'true'); logsBtn.disabled = true; }
    logsBtn.addEventListener('click', () => {
      if (logsOpen.has(cur.signature_hash)) {
        logsOpen.delete(cur.signature_hash);
        renderBody();
      } else {
        loadRecentLogs(cur);
      }
    });

    const isCorrOpen = corrOpen.has(cur.signature_hash);
    const corrState = corrCache.get(cur.signature_hash);
    const corrBtn = el('button', 'small', isCorrOpen ? 'Hide correlate' : 'Correlate ±5m');
    corrBtn.type = 'button';
    corrBtn.id = 'cortex-corr-btn';
    corrBtn.setAttribute('aria-expanded', String(isCorrOpen));
    if (corrState?.loading) { corrBtn.setAttribute('aria-busy', 'true'); corrBtn.disabled = true; }
    corrBtn.addEventListener('click', () => {
      if (corrOpen.has(cur.signature_hash)) {
        corrOpen.delete(cur.signature_hash);
        renderBody();
      } else {
        loadCorrelate(cur);
      }
    });

    const inspectTools = el('div', 'row-actions', logsBtn, corrBtn);
    const aiInfo = ctx.getAiInfo?.();
    const aiState = aiCache.get(cur.signature_hash);
    if (aiInfo?.enabled && !ctx.readOnly) {
      const aiBtn = el('button', 'small', aiState?.loading ? 'Diagnosing…' : aiState?.result ? 'Re-diagnose AI' : 'Diagnose with AI');
      aiBtn.type = 'button';
      aiBtn.id = 'cortex-ai-btn';
      if (aiState?.loading) { aiBtn.setAttribute('aria-busy', 'true'); aiBtn.disabled = true; }
      aiBtn.addEventListener('click', () => { aiCache.delete(cur.signature_hash); runDiagnose(cur); });
      inspectTools.append(aiBtn);
    }

    // Inline AI diagnosis panel
    let aiPanel = null;
    if (aiState) {
      if (aiState.loading) {
        aiPanel = el('div', 'logs-ai', el('span', 'muted', `Analyzing Cortex issue with ${aiInfo?.provider || 'AI'}…`), skeletonLines(2));
      } else if (aiState.error) {
        aiPanel = el('div', 'logs-ai crit', el('span', 'bad', `AI diagnosis failed: ${aiState.error}`));
      } else if (aiState.result) {
        const r = aiState.result;
        const sev = r.severity === 'crit' ? 'crit' : r.severity === 'warn' ? 'warn' : 'ok';
        const kids = [
          el('div', 'logs-ai-head',
            el('span', `pill ${sev === 'ok' ? '' : sev}`, r.severity || 'info'),
            el('strong', '', r.summary || 'Diagnosis complete'),
            r.provider ? el('span', 'muted', `(${r.provider})`) : null),
        ];
        if (r.root_cause) kids.push(el('p', 'logs-ai-cause', el('strong', '', 'Likely cause: '), r.root_cause));
        if (Array.isArray(r.steps) && r.steps.length) kids.push(el('ul', 'logs-ai-steps', ...r.steps.map(st => el('li', '', st))));
        aiPanel = el('div', `logs-ai ${sev}`, ...kids);
      }
    }

    // Inline Recent Logs panel
    let logsPanel = null;
    if (isLogsOpen) {
      if (logState?.loading) {
        logsPanel = el('div', 'cortex-block', el('span', 'muted cortex-lbl', 'Recent matching logs'), skeletonLines(3));
      } else if (logState?.error) {
        logsPanel = el('div', 'cortex-block', el('span', 'bad', `✖ ${logState.error}`));
      } else {
        const rows = logState?.logs || [];
        const text = rows.length
          ? rows.map(l => `${fmtLogTs(l.timestamp)} [${l.severity || 'info'}] ${l.message}`).join('\n')
          : 'No recent matching log entries returned by Cortex.';
        logsPanel = el('div', 'cortex-block',
          el('span', 'muted cortex-lbl', `Recent matching logs (${rows.length})`),
          el('pre', 'cortex-pre cortex-logs-pre', text));
      }
    }

    // Inline Correlate ±5m panel
    let corrPanel = null;
    if (isCorrOpen) {
      if (corrState?.loading) {
        corrPanel = el('div', 'cortex-block', el('span', 'muted cortex-lbl', 'Correlated events (±5m across hosts)'), skeletonLines(3));
      } else if (corrState?.error) {
        corrPanel = el('div', 'cortex-block', el('span', 'bad', `✖ ${corrState.error}`));
      } else if (corrState?.data) {
        const d = corrState.data;
        const hostGroups = (d.hosts || []).map(hg => {
          const srv = findServerForHost(hg.hostname);
          const lbl = displayHost(hg.hostname);
          const hTitle = srv
            ? (() => {
                const b = el('button', 'alert-link', lbl);
                b.type = 'button';
                b.addEventListener('click', () => ctx.jumpTo(srv.key));
                return b;
              })()
            : el('strong', '', lbl);
          const evText = (hg.events || []).slice(0, 8).map(ev =>
            `${fmtLogTs(ev.timestamp)} [${ev.severity || 'info'}]${ev.app_name ? ` ${ev.app_name}:` : ''} ${ev.message}`
          ).join('\n');
          return el('div', 'cortex-corr-host',
            el('div', 'cortex-corr-head', hTitle, el('span', 'muted num', `${hg.event_count} event${hg.event_count === 1 ? '' : 's'}`)),
            el('pre', 'cortex-pre cortex-logs-pre', evText || 'No events.'));
        });
        corrPanel = el('div', 'cortex-block',
          el('span', 'muted cortex-lbl', `Correlated ±${d.window_minutes}m · ${d.total_events} events across ${d.hosts_count} host${d.hosts_count === 1 ? '' : 's'}${d.truncated ? ' (truncated)' : ''}`),
          hostGroups.length ? el('div', 'cortex-corr-list', ...hostGroups) : el('p', 'muted', 'No correlated events found in this window.'));
      }
    }

    const actions = el('div', 'cortex-actions');
    if (canAck && !ctx.readOnly) {
      const isAcked = Boolean(cur.acknowledged_at);
      const noteInput = el('input', 'filter-input cortex-note-input');
      noteInput.type = 'text';
      noteInput.maxLength = 400;
      noteInput.placeholder = isAcked ? 'Reason to unacknowledge (optional)…' : 'Ack note (optional)…';
      noteInput.setAttribute('aria-label', noteInput.placeholder);
      const btnLabel = isAcked ? 'Unacknowledge' : (list.length > 1 ? 'Acknowledge & next' : 'Acknowledge');
      const ackBtn = el('button', isAcked ? 'small' : 'small primary', btnLabel);
      ackBtn.type = 'button';
      ackBtn.id = 'cortex-ack-btn';
      ackBtn.addEventListener('click', () => runAck(cur, !isAcked, noteInput.value, ackBtn));
      noteInput.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); ackBtn.click(); }
      });
      actions.append(ackBtn, noteInput);
    } else {
      actions.append(el('span', 'muted cortex-ro', ctx.readOnly
        ? 'Read-only embed mode.'
        : 'Set cortex.admin_token in config.php to acknowledge issues here.'));
    }

    const detail = el('div', 'cortex-detail', navBar, detailHead, stats, ...blocks, inspectTools, aiPanel, logsPanel, corrPanel, actions);
    bodyWrap.replaceChildren(el('div', 'cortex-grid', listBox, detail));
  }

  async function loadIssues(manual = false, silent = false, force = false) {
    if (!enabled || loading) return;
    loading = true;
    if (manual && refreshBtn) { refreshBtn.setAttribute('aria-busy', 'true'); refreshBtn.disabled = true; }
    if (!loadedOnce && !silent) renderBody();
    let followupLive = false;
    const requestedCached = !force && !loadedOnce && !includeAck;
    try {
      const qs = new URLSearchParams({ view: 'cortex' });
      if (includeAck) qs.set('include_ack', '1');
      if (manual) qs.set('active', '1');
      if (force) qs.set('force', '1');
      else if (requestedCached) qs.set('cached', '1');
      const data = await request(`api.php?${qs.toString()}`);
      if (data.error) throw new Error(data.error);
      signatures = Array.isArray(data.signatures) ? data.signatures : [];
      meta = {
        filtered_count: Number(data.filtered_count || 0),
        candidate_window_truncated: Boolean(data.candidate_window_truncated),
      };
      canAck = Boolean(data.can_ack);
      publicUrl = data.public_url || publicUrl;
      const safe = safeHttpUrl(publicUrl);
      if (openLink) {
        openLink.hidden = !safe;
        if (safe) openLink.href = safe;
      }
      loadError = '';
      loadedOnce = true;
      lastFetchAt = Date.now();
      syncHosts();
      emitSummary();
      renderBody();
      // If initial paint came from a stale cached snapshot, refresh live in the background.
      const isStale = data.stale === true
        || (data.stale === undefined && data.time && (Date.now() / 1000 - data.time) > 90);
      if (requestedCached && data.cached && isStale) {
        followupLive = true;
      }
    } catch (e) {
      loadError = e?.message || 'Could not reach Cortex';
      loadedOnce = true;
      if (manual && signatures.length) ctx.say(`Cortex refresh failed: ${loadError}`, true);
      renderBody();
    } finally {
      loading = false;
      if (manual && refreshBtn) { refreshBtn.removeAttribute('aria-busy'); refreshBtn.disabled = false; }
      if (followupLive) loadIssues(false, true, true);
    }
  }

  return {
    configure(info) {
      const on = Boolean(info?.enabled);
      canAck = Boolean(info?.can_ack);
      publicUrl = info?.public_url || '';
      if (!on) {
        enabled = false;
        host.hidden = true;
        ctx.onSummaryChange?.(null);
        return;
      }
      const wasOff = !enabled;
      enabled = true;
      buildShell();
      host.hidden = false;
      const safe = safeHttpUrl(publicUrl);
      if (openLink) {
        openLink.hidden = !safe;
        if (safe) openLink.href = safe;
      }
      if (wasOff || Date.now() - lastFetchAt >= 60000) {
        loadIssues(false, !wasOff, false);
      } else {
        // Re-render host labels in case server list just loaded.
        syncHosts();
        renderBody();
      }
    },
    refresh(manual = false) {
      if (enabled) loadIssues(manual, false, true);
    },
    getIssues() {
      return enabled ? signatures.filter(s => includeAck || !s.acknowledged_at) : [];
    },
    selectIssue(hash) {
      if (!enabled || !hash) return;
      selectedHash = hash;
      // Clear any active Cortex filter if the chosen issue would be hidden by it.
      if (!filteredList().some(x => x.signature_hash === hash)) {
        textFilter = '';
        hostFilter = '';
        sevFilter = 'all';
        if (filterInput) filterInput.value = '';
        if (hostSelect) hostSelect.value = '';
        if (sevGroup) {
          for (const btn of sevGroup.querySelectorAll('button')) {
            btn.setAttribute('aria-pressed', String(btn.dataset.sev === 'all'));
          }
        }
      }
      renderBody();
      host.scrollIntoView({ behavior: 'smooth', block: 'start' });
      host.classList.remove('flash');
      void host.offsetWidth;
      host.classList.add('flash');
      host.querySelector('.cortex-item[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    },
  };
}
