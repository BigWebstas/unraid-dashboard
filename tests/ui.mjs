// Browser tests for the dashboard UI, against the mock API: node tests/ui.mjs
// Needs Node 22+, PHP with curl, and Chrome or Chromium (set CHROME to override). No npm packages.
// Set UI_SCREENSHOT=path.png to save what the page looked like when a run fails.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TMP = mkdtempSync(join(tmpdir(), 'unraid-ui-'));
const TOKEN = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
const [WEB, MOCK, MOCK2, STATS] = [8890, 8891, 8892, 8893];
const wait = ms => new Promise(r => setTimeout(r, ms));
const children = [];
function run(cmd, args, env = {}) {
  const child = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: 'ignore' });
  child.on('error', e => { console.error(`Cannot start ${cmd}: ${e.message}`); });
  children.push(child);
  return child;
}

// MOCK2 leaves its VMs unprotected so the VM controls can be exercised.
writeFileSync(join(TMP, 'config.php'), `<?php return [
  'username'=>'admin', 'password_hash'=>'unused', 'totp_secret'=>'JBSWY3DPEHPK3PXP',
  'data_dir'=>'${TMP}/data', 'require_https'=>false,
  'alerts'=>['webhooks'=>[['type'=>'generic','url'=>'http://127.0.0.1:${MOCK}/webhook']]],
  'ai'=>['provider'=>'gemini','api_key'=>'test-gemini-key','base_url'=>'http://127.0.0.1:${MOCK}/gemini','suggest_after'=>0],
  'embed'=>['token'=>'${TOKEN}','read_only'=>false,'frame_ancestors'=>[]],
  'cortex'=>['url'=>'http://127.0.0.1:${MOCK}','api_token'=>'test-cortex-api-token','admin_token'=>'test-cortex-admin-token','public_url'=>'https://cortex.example.test'],
  'servers'=>[
    'a'=>['name'=>'MOCK','url'=>'http://127.0.0.1:${MOCK}','ws_url'=>'http://127.0.0.1:${STATS}','glances_url'=>'http://127.0.0.1:${MOCK}','api_key'=>'test-key','protected'=>['cortex'],'protected_vms'=>['pfsense']],
    'c'=>['name'=>'MOCK2','url'=>'http://127.0.0.1:${MOCK2}','api_key'=>'test-key','protected'=>[],'protected_vms'=>[],'alerts'=>['cpu_temp_warn'=>60]],
    'b'=>['name'=>'DOWN','url'=>'http://127.0.0.1:1','api_key'=>'test-key','protected'=>[],'protected_vms'=>[]],
  ],
];`);

// Pretend each reachable server's lost drive reported OK an hour ago.
mkdirSync(join(TMP, 'data'));
const hourAgo = Math.floor(Date.now() / 1000) - 3600;
writeFileSync(join(TMP, 'data', 'smart-state.php'), `<?php exit; ?>\n${JSON.stringify({ servers: { a: { 'SER-LOST': { unknown_since: hourAgo } }, c: { 'SER-LOST': { unknown_since: hourAgo } } } })}`);

// Ten days of history on MOCK: an array filling up, and a disk that used to run cooler.
const dayName = back => new Date(Date.now() - back * 86400000).toLocaleDateString('en-CA', { timeZone: 'UTC' });
const past = [...Array(10).keys()].map(i => i + 1);
const seed = (file, data) => writeFileSync(join(TMP, 'data', file), `<?php exit; ?>\n${JSON.stringify(data)}`);
seed('capacity.php', { at: 0, servers: { a: { 'array:Array': Object.fromEntries(past.map(d => [dayName(d), [24000000000 - d * 100000000, 32500000000]])) } } });
seed('disk-trends.php', { servers: { a: { disk1: { errors: 0, rises: [], days: Object.fromEntries(past.map(d => [dayName(d), [20, 22]])) } } } });

async function until(probe, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    let v;
    try { v = await probe(); } catch { v = false; }
    if (v || Date.now() > end) return v;
    await wait(100);
  }
}

function findChrome() {
  const names = [process.env.CHROME, 'google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser'].filter(Boolean);
  const found = names.find(n => spawnSync(n, ['--version']).status === 0);
  if (!found) throw new Error('No Chrome or Chromium found; set CHROME to its path.');
  return found;
}

let failures = 0, checks = 0, ws, cmd;
const errors = [];
function ok(name, passed, info) {
  checks++;
  if (!passed) failures++;
  console.log(`${passed ? 'ok  ' : 'FAIL'} ${name}${passed || info === undefined ? '' : `: ${JSON.stringify(info)}`}`);
}

// Runs in the page before its scripts: no auto-refresh, and fetch can be counted or intercepted.
const PAGE_HOOKS = `
  localStorage.setItem('unraid-refresh-ms', '0');
  localStorage.setItem('unraid-wallpaper', 'off');
  // Most tests want every graph on the page; the first tab is checked on its own near the end.
  if (!sessionStorage.getItem('__ui_seeded')) { localStorage.setItem('unraid-graph-view', 'all'); sessionStorage.setItem('__ui_seeded', '1'); }
  window.__pending = 0; window.__loads = 0;
  const real = window.fetch;
  window.fetch = async (url, opts) => {
    const status = !/view=/.test(String(url));
    if (status) window.__pending++;
    try {
      const faked = window.__intercept?.(String(url), opts);
      return await (faked || real(url, opts));
    } finally {
      if (status) { window.__pending--; window.__loads++; }
    }
  };`;

async function connect() {
  const profile = join(TMP, 'chrome');
  const args = ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', 'about:blank'];
  // CI runners block Chrome's own sandbox; the only page loaded is our local one.
  if (process.env.CI) args.unshift('--no-sandbox');
  run(findChrome(), args);
  const portFile = join(profile, 'DevToolsActivePort');
  await until(() => existsSync(portFile) && readFileSync(portFile, 'utf8').includes('\n'), 20000);
  const port = readFileSync(portFile, 'utf8').split('\n')[0];
  const page = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(t => t.type === 'page'), 10000);
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = m => {
    const d = JSON.parse(m.data);
    if (d.id) { pending.get(d.id)(d); pending.delete(d.id); }
    if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text);
    if (d.method === 'Log.entryAdded' && d.params.entry.level === 'error') errors.push(`${d.params.entry.text} ${d.params.entry.url || ''}`);
  };
  cmd = (method, params = {}) => new Promise(resolve => { const i = ++id; pending.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params })); });
}

async function js(expression) {
  const r = await cmd('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.result.exceptionDetails) throw new Error(`${r.result.exceptionDetails.exception.description}\n  in: ${expression}`);
  return r.result.result.value;
}
const eventually = (expression, ms) => until(() => js(expression), ms);
const settled = () => until(async () => {
  if (!await js(`window.__pending === 0 && /^Updated/.test(document.getElementById('updated')?.textContent || '')`)) return false;
  await wait(400);
  return js('window.__pending === 0');
}, 20000);

async function viewport(width, height, mobile = false) {
  await cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
}
async function load() {
  await cmd('Page.navigate', { url: `http://127.0.0.1:${WEB}/?token=${TOKEN}` });
  await wait(300);
  if (!await settled()) throw new Error('Dashboard did not finish loading');
}
// Real mouse events, so popover light-dismiss and focus behave as they do for a person.
async function click(node) {
  if (!await eventually(`!!(${node})`)) throw new Error(`Nothing to click: ${node}`);
  await js(`(${node}).scrollIntoView({ block: 'center' })`);
  await wait(100);
  const [x, y] = await js(`(() => { const r = (${node}).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  for (const type of ['mousePressed', 'mouseReleased']) await cmd('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  await wait(200);
}
async function key(name, vk, text) {
  await cmd('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: name, code: name, windowsVirtualKeyCode: vk, text });
  await cmd('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: name, windowsVirtualKeyCode: vk });
  await wait(200);
}
const type = text => cmd('Input.insertText', { text });
// Start a refresh without moving focus or closing menus, and wait for it to finish.
async function refresh() {
  const before = await js('window.__loads');
  await js(`document.getElementById('refresh').dispatchEvent(new MouseEvent('click'))`);
  await eventually(`window.__loads > ${before} && window.__pending === 0`);
  await wait(300);
}

const Q = sel => `document.querySelector('${sel.replaceAll("'", "\\'")}')`;
const byText = (sel, text) => `[...document.querySelectorAll('${sel}')].find(n => n.textContent.includes('${text}'))`;
const menuFor = (server, name) => `[...document.querySelectorAll('[data-server=${server}] .menu-trigger')].find(b => b.getAttribute('aria-label').endsWith(' ${name}'))`;
const wideTables = () => js(`[...document.querySelectorAll('details[open] .scroll')].filter(n => n.scrollWidth > n.clientWidth + 1).map(n => n.closest('details').dataset.key + ' ' + n.scrollWidth + '/' + n.clientWidth)`);

async function tests() {
  await viewport(1280, 900);
  await load();
  ok('cards render', await js(`document.querySelectorAll('#servers article').length`) === 3);

  // Open sections are remembered
  await click(Q('details[data-key="a-docker"] > summary'));
  await click(Q('details[data-key="a-alerts"] > summary'));
  await load();
  ok('open sections persist', await js(`${Q('details[data-key="a-docker"]')}.open && ${Q('details[data-key="a-alerts"]')}.open`));

  // A refresh keeps what the user is doing
  const box = Q('[data-server=a] .note-check input');
  const filter = Q('[data-server=a] .docker-tools input');
  await click(box);
  await click(filter);
  await type('plex');
  await js(`${filter}.setSelectionRange(2, 2); window.__old = ${Q('#server-a')}`);
  await refresh();
  ok('card rebuilt', await js(`window.__old !== ${Q('#server-a')}`));
  ok('ticked notification survives refresh', await js(`${box}.checked`));
  ok('filter focus and caret survive refresh', await js(`document.activeElement === ${filter} && ${filter}.value === 'plex' && ${filter}.selectionStart === 2`));
  await js(`${filter}.value = ''; ${filter}.dispatchEvent(new Event('input'))`);

  // Row menus
  const plex = menuFor('a', 'plex');
  await click(plex);
  ok('row menu opens', await js(`!!document.querySelector('.rowmenu:popover-open')`));
  await js(`window.__old = ${Q('#server-a')}`);
  await refresh();
  ok('refresh waits while a row menu is open', await js(`window.__old === ${Q('#server-a')} && !!document.querySelector('.rowmenu:popover-open')`));
  await key('Escape', 27);
  ok('held refresh applies when the menu closes', await eventually(`window.__old !== ${Q('#server-a')}`));
  ok('protected container offers no controls', await js(`[...document.querySelectorAll('[data-server=a] tr[data-row="a:1"] button')].every(b => !/^(start|stop|restart|update)$/.test(b.textContent))`));

  // Confirmations, busy state and toasts
  await click(plex);
  await click(byText('.rowmenu:popover-open button', 'stop'));
  ok('confirm button names the action', await js(`${Q('#confirm-yes')}.textContent`) === 'Stop container');
  await js(`window.__intercept = (url, opts) => {
    if (opts?.method !== 'POST') return;
    window.__intercept = null;
    return new Promise(resolve => { window.__release = () => resolve(new Response('{"message":"plex: stop done"}')); });
  }`);
  await click(Q('#confirm-yes'));
  ok('originating button shows busy', await js(`${plex}.getAttribute('aria-busy')`) === 'true');
  await refresh();
  ok('busy state survives refresh', await js(`${plex}.getAttribute('aria-busy')`) === 'true');
  await js('window.__release()');
  ok('busy state released', await eventually(`!${plex}.hasAttribute('aria-busy') && !${plex}.disabled`));
  ok('success toast shown', await eventually(`document.getElementById('toasts').textContent.includes('stop done')`));
  ok('success toast fades', await eventually(`!document.querySelector('.toast')`, 9000));
  await js(`window.__intercept = (url, opts) => opts?.method === 'POST' ? Promise.resolve(new Response('{"error":"boom"}', { status: 500 })) : undefined`);
  await click(Q('[data-server=a] .notes li > button'));
  await wait(6000);
  ok('error toast stays', await js(`!!document.querySelector('.toast.bad')?.textContent.includes('boom')`));
  await click(Q('.toast button'));
  await js('window.__intercept = null');

  // VM controls
  await click(Q('details[data-key="c-vms"] > summary'));
  const vm = menuFor('c', 'pfsense');
  await click(vm);
  ok('running VM keeps stop visible, rest in menu', await js(`(() => {
    const row = ${vm}.closest('tr');
    const visible = [...row.querySelectorAll('.actions > button')].map(b => b.textContent);
    const menu = [...row.querySelectorAll('.rowmenu button')].map(b => b.textContent);
    return visible.join() === 'stop' && menu.join() === 'pause,reboot,reset,force stop';
  })()`));
  await click(byText('.rowmenu:popover-open button', 'force stop'));
  ok('destructive confirm is marked', await js(`${Q('#confirm-yes')}.classList.contains('danger') && ${Q('#confirm-yes')}.textContent === 'Force stop VM'`));
  await click(Q('#confirm-no'));

  // Header menu
  await click(Q('#more-open'));
  ok('wallpaper starts off in the tests', await js(`${Q('#wallpaper')}.hidden && ${Q('#wallpaper-toggle')}.textContent === 'Wallpaper: off'`));
  await click(Q('#theme-toggle'));
  await click(Q('#wallpaper-toggle'));
  const wallpaperDrawn = `(() => { const c = document.querySelector('#wallpaper'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; for (let i = 0; i < d.length; i += 4 * 97) if (d[i] || d[i + 1] || d[i + 2]) return true; return false; })()`;
  ok('wallpaper turns on in the dark theme', await eventually(`!document.querySelector('#wallpaper').hidden && document.body.classList.contains('wallpaper-on') && document.querySelector('#wallpaper').width > 0 && ${wallpaperDrawn} && localStorage.getItem('unraid-wallpaper') === 'on' && document.querySelector('#wallpaper-toggle').textContent === 'Wallpaper: on'`));
  ok('wallpaper sits behind the page and ignores the pointer', await js(`(() => { const s = getComputedStyle(document.querySelector('#wallpaper')); return s.position === 'fixed' && s.pointerEvents === 'none' && Number(s.zIndex) < 0; })()`));
  await click(Q('#wallpaper-toggle'));
  ok('wallpaper turns off again', await js(`document.querySelector('#wallpaper').hidden && !document.body.classList.contains('wallpaper-on') && localStorage.getItem('unraid-wallpaper') === 'off'`));
  ok('theme toggle keeps menu open', await js(`${Q('#more-menu')}.matches(':popover-open') && ${Q('#theme-toggle')}.textContent === 'Theme: dark'`));
  await click(Q('#audit-open'));
  ok('menu item opens its dialog and closes the menu', await js(`${Q('#audit-dialog')}.open && !${Q('#more-menu')}.matches(':popover-open')`));
  await click(Q('#audit-close'));

  // Graphs
  const chartsHidden = `getComputedStyle(${Q('#charts')}).display === 'none'`;
  await click(Q('#graphs-toggle'));
  ok('graphs hide', await js(chartsHidden));
  await load();
  ok('hidden graphs stay hidden', await js(chartsHidden));
  await click(Q('#graphs-toggle'));
  const limitsOn = title => `[...document.querySelectorAll('.chart')].find(c => c.querySelector('figcaption').textContent === '${title}').querySelectorAll('.limit').length`;
  ok('disk temperature limit lines', await eventually(`${limitsOn('Hottest disk temp')} === 3`));
  ok('CPU temperature limit lines include the server override', await eventually(`${limitsOn('CPU temperature')} === 3`));
  ok('override line is labelled', await js(`[...document.querySelectorAll('.limit-label')].some(n => n.textContent.startsWith('MOCK2 CPU warn'))`));
  await click(Q('.legend-btn'));
  ok('legend hides a server on every graph', await js(`[...document.querySelectorAll('.chart:not(.stacked):not(.core-map):not(.interfaces):not(.containers):not(.gpus)')].every(c => c.querySelector('.legend-btn').getAttribute('aria-pressed') === 'false')`));
  await js('window.__legend = document.activeElement');
  await wait(6000); // one live redraw
  ok('legend focus survives redraw', await js(`document.activeElement === window.__legend && window.__legend.matches('.legend-btn')`));
  ok('legend also hides the server in the breakdown graphs', await js(`[...document.querySelectorAll('.chart.stacked')].every(c => c.querySelector('.multiple').hidden)`));
  await click(Q('.legend-btn'));
  ok('CPU power graph', await eventually(`[...document.querySelectorAll('.chart')].find(c => c.querySelector('figcaption').textContent === 'CPU power')?.textContent.includes('86 W')`));
  ok('UPS power graph', await eventually(`[...document.querySelectorAll('.chart')].find(c => c.querySelector('figcaption').textContent === 'UPS power')?.textContent.includes('240 W')`));
  ok('Swap usage graph', await eventually(`[...document.querySelectorAll('.chart')].find(c => c.querySelector('figcaption').textContent === 'Swap usage')?.textContent.includes('13%')`));
  ok('per-core cells', await eventually(`document.querySelector('.core-row')?.querySelectorAll('.core').length === 4`));
  ok('user and system breakdown', await eventually(`document.querySelector('.chart.stacked .multiple-head strong')?.textContent.includes('User 13% · System 6%') && document.querySelectorAll('.chart.stacked path.area').length > 0`));
  ok('memory breakdown', await eventually(`[...document.querySelectorAll('.chart.stacked')][1].textContent.includes('In use 61% · Reclaimable cache 29%')`));
  ok('dropped packets graph', await js(`[...document.querySelectorAll('.chart figcaption')].some(n => n.textContent === 'Dropped packets')`));
  ok('interface table', await eventually(`(() => { const t = document.querySelector('.chart.interfaces').textContent; return t.includes('br0.3') && t.includes('1G') && t.includes('4.3%') && t.includes('1,234') && !t.includes('docker0'); })()`));
  const gpuChart = title => `[...document.querySelectorAll('.chart')].find(c => c.querySelector('figcaption').textContent === '${title}')`;
  ok('a graph line per GPU, the second dashed', await eventually(`(() => { const c = ${gpuChart('GPU usage')}; return !c.hidden && c.querySelectorAll('.legend-btn').length === 2 && c.querySelectorAll('.key.alt').length === 1 && c.querySelector('.legend').textContent.includes('MOCK Quadro P620 12%'); })()`));
  ok('GPU table', await eventually(`(() => { const t = document.querySelector('.chart.gpus').textContent; return t.includes('Quadro M2000') && t.includes('73%') && t.includes('69°C') && t.includes('59%'); })()`));
  // Stopping the array is behind a typed confirmation; nothing is sent until it matches.
  const stopBtn = `[...document.querySelectorAll('#server-c button')].find(b => b.textContent === 'Stop array')`;
  ok('array can be stopped from its card', await js(`Boolean(${stopBtn}) && ${stopBtn}.classList.contains('danger')`));
  await js(`${stopBtn}.click()`);
  ok('stopping needs the server name typed', await js(`document.querySelector('#confirm').open && !document.querySelector('#confirm-type').hidden && document.querySelector('#confirm-yes').disabled && document.querySelector('#confirm-text').textContent.includes('every share goes offline')`));
  await js(`(() => { const i = document.querySelector('#confirm-type'); i.value = 'mock'; i.dispatchEvent(new Event('input')); })()`);
  ok('wrong name keeps the button off', await js(`document.querySelector('#confirm-yes').disabled`));
  await js(`(() => { const i = document.querySelector('#confirm-type'); i.value = 'mock2'; i.dispatchEvent(new Event('input')); })()`);
  ok('typed name turns the button on', await js(`!document.querySelector('#confirm-yes').disabled`));
  await click(Q('#confirm-no'));
  ok('plain confirmations have no typing box', await js(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent === 'Start parity check'); if (!b) return true; b.click(); const r = document.querySelector('#confirm-type').hidden && !document.querySelector('#confirm-yes').disabled; document.querySelector('#confirm-no').click(); return r; })()`));

  // CPU and memory name their server's Glances page, where one is configured.
  const glancesLinks = key => `[...document.querySelectorAll('#server-${key} .meter > span:first-child a')].map(a => a.textContent + '>' + a.getAttribute('href') + ' ' + a.target).join('|')`;
  ok('CPU and memory link to Glances', await eventually(`${glancesLinks('a')} === 'CPU>http://127.0.0.1:8891 _blank|Memory>http://127.0.0.1:8891 _blank'`));
  ok('no Glances link without an address', await js(`${glancesLinks('c')} === '' && document.querySelectorAll('#server-c .meter > span:first-child').length >= 2`));

  // Graph categories: all under headings, or one group alone, remembered between visits.
  const groupsShown = `[...document.querySelectorAll('#charts .chart-group')].filter(g => !g.hidden).map(g => g.dataset.category).join()`;
  const captions = cat => `[...document.querySelectorAll('#charts .chart-group[data-category="${cat}"] figcaption')].map(n => n.textContent).join('|')`;
  ok('all graphs are grouped under headings', await js(`${groupsShown} === 'usage,temperature,network,containers' && [...document.querySelectorAll('.group-title')].every(h => getComputedStyle(h).display !== 'none')`));
  ok('temperature group holds the temperature graphs', await js(`${captions('temperature')} === 'Hottest disk temp|CPU temperature|GPU temperature'`));
  ok('network group holds throughput and transmission graphs', await js(`${captions('network')} === 'Network RX (in)|Network TX (out)|Dropped packets|Network errors|Busiest link use|Network interfaces (now)'`));
  ok('usage group holds CPU, memory and GPU graphs', await js(`${captions('usage')}.includes('CPU usage') && ${captions('usage')}.includes('Memory breakdown') && ${captions('usage')}.includes('GPU usage') && !${captions('usage')}.includes('temp')`));
  await click(Q('#category button[data-category="temperature"]'));
  ok('one category alone', await js(`${groupsShown} === 'temperature' && document.querySelector('#category button[aria-pressed="true"]').dataset.category === 'temperature' && [...document.querySelectorAll('.group-title')].every(h => getComputedStyle(h).display === 'none')`));
  ok('category choice is remembered', await js(`localStorage.getItem('unraid-graph-view') === 'temperature'`));
  await click(Q('#category button[data-category="all"]'));
  ok('all categories again', await js(`${groupsShown} === 'usage,temperature,network,containers'`));

  const containerNames = `[...document.querySelectorAll('.container-row .container-name')].map(n => n.textContent).join()`;
  ok('busiest containers by CPU', await eventually(`${containerNames} === 'plex,cortex' && document.querySelector('.container-row strong').textContent === '251%' && document.querySelectorAll('.container-row path.line').length === 2`));
  await click(Q('.measure button:last-child'));
  ok('containers ranked by memory', await js(`document.querySelector('.container-row strong').textContent === '2.7 GB' && document.querySelector('.measure button:last-child').getAttribute('aria-pressed') === 'true'`));
  await click(Q('.legend-btn'));
  ok('hidden server leaves the container and interface lists', await js(`!document.querySelector('.container-row') && !document.querySelector('.chart.interfaces').textContent.includes('MOCKbr0')`));
  await click(Q('.legend-btn'));

  const parityHist = `[...document.querySelectorAll('details')].find(d => d.querySelector('summary')?.textContent.startsWith('Parity history'))`;
  ok('old parity errors do not flag the section', await eventually(`(() => { const d = ${parityHist}; return !d.querySelector('summary .badge.bad') && d.querySelectorAll('tr.bad').length === 1; })()`));
  const parityRule = await js(`import('./js/cards.js?v=1.18.0').then(m => {
    const run = (day, status, errors = 0) => ({ date: '2026-01-' + day + 'T00:00:00Z', status, errors });
    const count = h => m.currentParityProblems(h).length;
    return [
      count([run('03', 'COMPLETED'), run('02', 'CANCELLED', 358), run('01', 'COMPLETED', 40)]),
      count([run('01', 'COMPLETED'), run('02', 'COMPLETED', 40)]),
      count([run('03', 'CANCELLED', 5), run('02', 'COMPLETED'), run('01', 'FAILED')]),
      count([run('02', 'CANCELLED'), run('01', 'FAILED')]),
      count([]),
    ].join();
  })`);
  ok('parity problems since the last completed check', parityRule === '0,1,1,1,0', parityRule);

  // Extended Unraid API sections & modals
  ok('swap meter rendered on server card', await js(`[...document.querySelectorAll('#server-a .meter > span:first-child')].some(s => s.textContent === 'Swap')`));
  ok('unassigned disks section rendered', await js(`document.querySelector('#server-a details[data-key="a-unassigned"]')?.textContent.includes('WDC_SPARE')`));
  ok('docker networks section rendered', await js(`document.querySelector('#server-a details[data-key="a-docker-nets"]')?.textContent.includes('macvlan')`));
  ok('services section rendered', await js(`document.querySelector('#server-a details[data-key="a-services"]')?.textContent.includes('unraid-api')`));
  ok('rclone section rendered', await js(`document.querySelector('#server-a details[data-key="a-rclone"]')?.textContent.includes('b2-backup')`));
  ok('sensors section rendered', await eventually(`document.querySelector('#server-a details[data-key="a-sensors"]')?.textContent.includes('PCH')`));
  ok('disk spin dot and clear stats bar present', await js(`!!document.querySelector('#server-a details[data-key="a-disks"] .spin-dot') && !!document.querySelector('#server-a details[data-key="a-disks"] .disk-stats-bar button')`));
  ok('orphan pill shown on orphaned container', await js(`document.querySelector('#server-a tr[data-row="a:2"]')?.textContent.includes('orphan')`));
  await click(byText('#server-a h2 button', 'system'));
  ok('system modal shows hardware, DIMMs, license, and rclone', await eventually(`(() => {
    const t = document.querySelector('#sys-dialog')?.textContent || '';
    return document.querySelector('#sys-dialog').open && t.includes('Xeon E-2288G') && t.includes('DIMMA1') && t.includes('PRO') && t.includes('b2-backup');
  })()`));
  await click(Q('#sys-close'));
  await click(byText('#server-a details[data-key="a-alerts"] button', 'Archive'));
  ok('archived notifications modal lists archived entries', await eventually(`document.querySelector('#archive-dialog').open && document.querySelector('#archive-body')?.textContent.includes('Parity check finished')`));
  await click(Q('#archive-close'));

  // Removal is offered for stopped containers only, behind a confirmation.
  const removeState = await js(`(() => {
    const rows = [...document.querySelectorAll('#server-a details[data-key="a-docker"] tr[data-row]')];
    const has = id => [...(rows.find(r => r.dataset.row === id)?.querySelectorAll('button') || [])].some(b => b.textContent === 'remove');
    return [has('a:1'), has('a:2'), has('a:3'), has('a:4')].join();
  })()`);
  ok('remove offered on stopped and dead containers only', removeState === 'false,true,false,true', removeState);
  await js(`[...document.querySelector('#server-a tr[data-row="a:2"]').querySelectorAll('button')].find(b => b.textContent === 'remove').click()`);
  ok('removing asks first and says what is kept', await js(`document.querySelector('#confirm').open && document.querySelector('#confirm-text').textContent.includes('mapped folders are kept') && document.querySelector('#confirm-yes').classList.contains('danger')`));
  await click(Q('#confirm-no'));

  // Jumping from the summary and alerts
  await js(`localStorage.removeItem('unraid-open-sections')`);
  await load();
  await click(byText('button.fleet-tile', 'Hottest'));
  ok('summary tile opens disks', await eventually(`!!document.querySelector('details[data-key$="-disks"][open]')`));
  await click(Q('.alert-more'));
  await click(byText('.alert-link', 'SMART status lost'));
  ok('alert opens its section', await eventually(`!!document.querySelector('details[data-key$="-smart"][open]')`));
  ok('usage bars drawn', await js(`document.querySelectorAll('.usage meter').length > 0`));
  const tempIn = (section, row) => `document.querySelector('details[data-key="a-${section}"] tr[data-row="${row}"] .temp').className`;
  ok('SSD judged by SSD limit', (await js(tempIn('smart', '/dev/sdc'))).includes('ok'));
  ok('HDD pool judged by HDD limit', (await js(tempIn('disks', 'hdd_pool'))).includes('warn'));
  ok('CPU temperature on server card', await js(`document.querySelector('#server-a .meter .temp')?.textContent === '69°C'`));

  const smart = 'details[data-key="a-smart"]';
  ok('lost SMART status is shown', await js(`document.querySelector('${smart} tr[data-row="/dev/sdb"]').textContent.includes('UNKNOWN (was OK)')`));
  ok('never-OK drive is not flagged', await js(`document.querySelector('${smart} tr[data-row="/dev/sdd"]').className === ''`));
  ok('SMART table has no spin state column', await js(`[...document.querySelectorAll('${smart} th')].map(n => n.textContent).join() === 'Device,Model,SMART,Temp'`));
  ok('Unraid SMART notification listed', await js(`[...document.querySelectorAll('${smart} .smart-notes li')].map(n => n.dataset.row).join() === 'n:2'`));
  await click(Q('.smart-notes .alert-link'));
  ok('SMART notification jumps to the notification', await eventually(`document.querySelector('details[data-key="a-alerts"]').open || document.querySelector('details[data-key="c-alerts"]').open`));
  await click(Q('.alert-more'));

  // Suggested fixes
  const fix = `document.querySelector('.alert-list .alert-fix')`;
  ok('alerts show suggested fixes', await eventually(`!!${fix} && ${fix}.textContent.includes('fix for')`, 15000));
  ok('every listed alert has one', await eventually(`[...document.querySelectorAll('.alert-list > li')].every(li => li.querySelector('.alert-fix'))`, 15000));
  await click(`${fix}.querySelector('summary')`);
  ok('fix steps and caution shown', await js(`${fix}.open && ${fix}.querySelectorAll('ol li').length === 2 && ${fix}.textContent.includes('Caution')`));
  ok('AI text is not treated as markup', await js(`!document.querySelector('.alert-fix img')`));
  await refresh();
  ok('open fix stays open across refresh', await js(`${fix}.open`));
  await click(byText('.alert-fix button', 'ask again'));
  ok('ask again works', await eventually(`document.getElementById('toasts').textContent.includes('AI suggested fixes for 1 alert')`));

  // Long alert list
  const alertRows = `document.querySelectorAll('.alert-list > li').length`;
  ok('long alert list starts short', await js(alertRows) === 5);
  await click(Q('.alert-more'));
  const total = await js(alertRows);
  ok('show all reveals every alert', total > 5, total);
  await load();
  ok('expanded alert list is remembered', await js(alertRows) === total);
  await click(Q('.alert-more'));
  ok('alert list collapses again', await js(alertRows) === 5);

  // Problems only
  await click(Q('#problems-toggle'));
  ok('problems view hides healthy rows', await js(`(() => {
    const a = document.getElementById('server-a');
    const rows = [...a.querySelectorAll('details[data-key="a-disks"] tr[data-row]')];
    return !a.querySelector('details[data-key="a-services"]') && !a.querySelector('details[data-key="a-plugins"]') && rows.length > 0 && rows.every(r => r.className);
  })()`));

  // Search by keyboard, jumping to something the problems view hides
  const selected = `document.querySelector('.search-hit[aria-selected=true]')?.id`;
  await click(Q('#fleet-search'));
  await type('disk1');
  ok('first search hit selected', await eventually(`${selected} === 'search-hit-0'`));
  ok('search highlights matching text', await js(`document.querySelector('#fleet-results mark')?.textContent.toLowerCase() === 'disk1'`));
  await key('ArrowDown', 40);
  ok('arrow key moves selection', await js(selected) === 'search-hit-1');
  await key('Enter', 13, '\r');
  ok('Enter jumps and leaves problems view', await eventually(`${Q('#problems-toggle')}.getAttribute('aria-pressed') === 'false' && ${Q('#fleet-results')}.hidden`));
  ok('problems view does not remember forced sections', !(await js(`localStorage.getItem('unraid-open-sections') || ''`)).includes('docker'));

  // Stale data
  await js(`window.__intercept = url => /view=/.test(url) ? undefined : Promise.reject(new Error('offline'))`);
  await refresh();
  ok('one failed refresh is not stale', await js(`${Q('#stale')}.hidden`));
  await refresh();
  ok('two failed refreshes mark data stale', await js(`!${Q('#stale')}.hidden && document.body.classList.contains('stale')`));
  await js('window.__intercept = null');
  await click(Q('#stale-retry'));
  ok('stale banner clears on recovery', await eventually(`${Q('#stale')}.hidden && !document.body.classList.contains('stale')`));

  // History sections
  await load();
  const text = sel => js(`document.querySelector('${sel}')?.textContent || ''`);
  ok('capacity forecast shown', /Array full in about/.test(await text('details[data-key="a-capacity"] summary')));
  ok('availability section shown', (await text('details[data-key="a-availability"]')).includes('Watching since'));
  ok('unusually warm disk flagged', (await text('details[data-key="a-disks"] tr[data-row="disk1"]')).includes('+12°'));
  await click(byText('.alert-more', 'Show all'));
  ok('per-server limit raises its alert', (await text('#alerts')).includes('MOCK2: CPU running hot'));
  await click(Q('.alert-more'));

  // Pinned containers
  if (!await js(`${Q('details[data-key="a-docker"]')}.open`)) await click(Q('details[data-key="a-docker"] > summary'));
  await click(menuFor('a', 'plex'));
  await click(byText('.rowmenu:popover-open button', 'pin'));
  ok('pinned container appears', await eventually(`${Q('#pins .pin')}?.textContent.includes('plex')`));
  await load();
  ok('pin is remembered', await js(`document.querySelectorAll('#pins .pin').length === 1`));
  await click(byText('#pins button', 'restart'));
  ok('pinned action asks first', await js(`${Q('#confirm')}.open && ${Q('#confirm-yes')}.textContent === 'Restart container'`));
  await click(Q('#confirm-no'));
  await click(byText('#pins button', 'unpin'));
  ok('unpin removes the strip', await eventually(`${Q('#pins')}.hidden`));

  // Maintenance durations
  const maint = `document.querySelector('#server-c h2 .menu-trigger')`;
  await click(maint);
  ok('maintenance offers durations', await js(`[...document.querySelectorAll('.rowmenu:popover-open button')].map(b => b.textContent).join() === '30 minutes,2 hours,8 hours,Until turned off'`));
  await click(byText('.rowmenu:popover-open button', 'Until turned off'));
  await click(Q('#confirm-yes'));
  const head = `document.querySelector('#server-c h2').textContent`;
  ok('open-ended maintenance shown', await eventually(`${head}.includes('maint until turned off')`));
  await click(byText('#server-c h2 button', 'maint'));
  await click(Q('#confirm-yes'));
  ok('maintenance can be ended', await eventually(`!${head}.includes('until turned off')`));

  // Long graph ranges & synced hover without full SVG redraw
  await js(`document.querySelector('#charts svg').scrollIntoView({ block: 'center' })`);
  await wait(120);
  ok('segmented range thumb positioned', await js(`parseFloat(document.querySelector('#range .seg-thumb')?.style.width || '0') > 0`));
  await js(`window.__chartDataNode = document.querySelector('#charts svg .chart-data > *')`);
  const svgRect = await js(`(() => { const r = document.querySelector('#charts svg').getBoundingClientRect(); return [r.x + r.width * 0.6, r.y + r.height * 0.5]; })()`);
  await cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', x: svgRect[0], y: svgRect[1] });
  await wait(120);
  ok('chart hover syncs crosshairs across all graphs without rebuilding data layer', await js(`document.querySelectorAll('#charts .chart-hover .cross').length === document.querySelectorAll('#charts .chart-hover').length && document.querySelectorAll('#charts .chart-hover').length > 7 && window.__chartDataNode === document.querySelector('#charts svg .chart-data > *')`));
  await cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
  await click(Q('#range button[data-window="604800"]'));
  ok('7 day range', await eventually(`[...document.querySelectorAll('#charts svg text')].some(n => n.textContent === '-7d')`));
  await click(Q('#range button[data-window="300"]'));

  // Cortex unacknowledged issues navigator at the bottom
  ok('cortex fleet tile rendered', await eventually(`[...document.querySelectorAll('#fleet .fleet-tile')].some(t => t.textContent.includes('Cortex issues') && t.textContent.includes('3'))`));
  ok('cortex navigator sits at the bottom after servers', await eventually(`!document.getElementById('cortex').hidden && document.querySelectorAll('#cortex .cortex-item').length === 3 && (document.getElementById('servers').compareDocumentPosition(document.getElementById('cortex')) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0`));
  ok('cortex navigator starts on issue 1 of 3', await js(`document.querySelector('#cortex .cortex-pos')?.textContent === 'Issue 1 of 3'`));
  await click(Q('#cortex-logs-btn'));
  ok('cortex recent logs expand inline', await eventually(`document.querySelector('#cortex .cortex-logs-pre')?.textContent.includes('restarting transcoder worker')`));
  await click(Q('#cortex-corr-btn'));
  ok('cortex correlate expands cross-host events', await eventually(`document.querySelector('#cortex .cortex-corr-list')?.textContent.includes('NFS timeout talking to MOCK')`));
  await click(Q('#cortex-ai-btn'));
  ok('cortex AI diagnosis renders inline', await eventually(`document.querySelector('#cortex .logs-ai')?.textContent.includes('Container listening normally')`));
  await click(Q('#cortex-next'));
  ok('cortex next steps to issue 2', await js(`document.querySelector('#cortex .cortex-pos')?.textContent === 'Issue 2 of 3' && document.querySelector('#cortex .cortex-detail')?.textContent.includes('blk_update_request')`));
  await click(Q('#cortex-prev'));
  ok('cortex prev returns to issue 1', await js(`document.querySelector('#cortex .cortex-pos')?.textContent === 'Issue 1 of 3'`));
  await click(Q('#fleet-search'));
  await type('blk_update');
  ok('global search matches cortex issues', await eventually(`document.querySelector('#fleet-results')?.textContent.includes('Cortex')`));
  await key('Enter', 13, '\r');
  ok('global search jumps directly to cortex issue', await eventually(`document.querySelector('#cortex .cortex-pos')?.textContent === 'Issue 2 of 3'`));
  await click(Q('#cortex-prev'));
  await click(Q('#cortex-ack-btn'));
  ok('cortex ack removes issue and advances', await eventually(`document.querySelectorAll('#cortex .cortex-item').length === 2 && document.querySelector('#cortex .cortex-pos')?.textContent === 'Issue 1 of 2'`));
  await click(Q('#cortex-show-ack'));
  ok('cortex show acknowledged reveals acked issue', await eventually(`document.querySelectorAll('#cortex .cortex-item').length === 3 && !!document.querySelector('#cortex .cortex-item.is-acked')`));
  await click(Q('#cortex .cortex-item.is-acked'));
  await click(Q('#cortex-ack-btn'));
  ok('cortex unack restores issue to unacknowledged', await eventually(`!document.querySelector('#cortex .cortex-item.is-acked')`));
  await click(Q('#cortex-show-ack'));
  await eventually(`document.querySelectorAll('#cortex .cortex-item').length === 3 && document.querySelector('#cortex .cortex-summary')?.textContent.includes('3 unacknowledged')`);
  // A failed refresh while populated must not mark the Cortex panel Unavailable or hide bulk ack.
  await js(`window.__intercept = url => /view=cortex/.test(url) ? Promise.resolve(new Response('{"error":"Cortex timeout","signatures":[]}', { headers: { 'Content-Type': 'application/json' } })) : undefined`);
  await click(Q('#cortex-refresh'));
  ok('cortex refresh failure keeps populated summary and bulk ack', await eventually(`(() => {
    const s = document.querySelector('#cortex .cortex-summary');
    return s && s.textContent.includes('3 unacknowledged') && s.textContent.includes('refresh failed') && !s.textContent.includes('Unavailable') && s.title === 'Cortex timeout' && !document.querySelector('#cortex-ack-bulk').hidden && document.querySelectorAll('#cortex .cortex-item').length === 3;
  })()`));
  await click(Q('.toast button'));
  await js('window.__intercept = null');
  await click(Q('#cortex-refresh'));
  ok('cortex summary recovers after refresh succeeds', await eventually(`(() => {
    const s = document.querySelector('#cortex .cortex-summary');
    return s && s.textContent.includes('3 unacknowledged') && !s.textContent.includes('refresh failed') && !s.title;
  })()`));

  // Layout
  await js(`localStorage.setItem('unraid-open-sections', '["a-docker","a-disks","a-capacity","a-availability","c-vms"]')`);
  await load();
  let wide = await wideTables();
  ok('no sideways table scroll on desktop', wide.length === 0, wide);
  await viewport(390, 844, true);
  await load();
  wide = await wideTables();
  ok('no sideways table scroll on a phone', wide.length === 0, wide);
  // Other systems have wider fonts than this one; leave room for them.
  await js(`document.body.style.fontFamily = '"DejaVu Sans", Verdana, sans-serif'; document.body.style.letterSpacing = '0.03em'`);
  wide = await wideTables();
  ok('no sideways table scroll on a phone with a wide font', wide.length === 0, wide);
  ok('no page overflow on a phone', await js('document.documentElement.scrollWidth <= 390'));
  ok('mobile inputs stay >=16px to prevent iOS auto-zoom', await js(`parseFloat(getComputedStyle(document.querySelector('#fleet-search')).fontSize) >= 16`));
  ok('mobile view tabs are sticky', await js(`getComputedStyle(document.querySelector('#category')).position === 'sticky'`));
  await click(byText('#server-a h2 button', 'system'));
  ok('mobile dialogs open full-viewport', await eventually(`document.querySelector('#sys-dialog').open && document.querySelector('#sys-dialog').getBoundingClientRect().width >= 389`));
  await click(Q('#sys-close'));

  // The "offline" and HTTP 500 faults above are faked in the page, so nothing real should be logged.
  // The first tab is the servers; graph tabs hide them, and anything pointing at a server brings the tab back.
  const view = `document.body.dataset.view`;
  const shown = id => `getComputedStyle(${Q(id)}).display !== 'none'`;
  await js(`localStorage.removeItem('unraid-graph-view')`);
  await load();
  ok('servers are the first tab and the default', await js(`document.querySelector('#category button').dataset.category === 'servers' && document.querySelector('#category button[aria-pressed="true"]').dataset.category === 'servers' && ${view} === 'servers'`));
  ok('servers tab shows the cards and no graphs', await js(`${shown('#servers')} && ${shown('#servers-bar')} && !${shown('#charts-wrap')}`));
  await click(Q('#category button[data-category="usage"]'));
  ok('a graph tab hides the servers and shows graphs', await eventually(`!${shown('#servers')} && !${shown('#servers-bar')} && ${shown('#charts-wrap')} && document.querySelector('#charts figcaption')?.getBoundingClientRect().width > 0`));
  ok('graphs catch up when their tab opens', await eventually(`document.querySelectorAll('#charts .legend-btn').length > 0 && !document.querySelector('#charts .chart-group:not([hidden]) .muted:not([hidden])')?.textContent.includes('Collecting')`, 12000));
  await click(Q('.alert-link'));
  ok('jumping to a server brings its tab back', await eventually(`${view} === 'servers' && ${shown('#servers')}`));
  await click(Q('#category button[data-category="all"]'));
  ok('All shows servers and graphs together', await js(`${shown('#servers')} && ${shown('#charts-wrap')}`));
  ok('no browser errors', errors.length === 0, errors);
}

try {
  for (const port of [MOCK, MOCK2]) run('php', ['-S', `127.0.0.1:${port}`, 'tests/mock_unraid.php'], { MOCK_CORTEX_STATE: join(TMP, `cortex-${port}.json`) });
  run('php', ['tests/mock_ws.php', String(STATS)]);
  // A leftover server on one of these ports would silently be tested instead.
  const web = run('php', ['-S', `127.0.0.1:${WEB}`, '-t', 'public'], { UNRAID_DASH_CONFIG: join(TMP, 'config.php'), PHP_CLI_SERVER_WORKERS: '4' });
  await wait(1000);
  if (web.exitCode !== null) throw new Error(`Port ${WEB} is not available`);
  await connect();
  await cmd('Runtime.enable');
  await cmd('Log.enable');
  await cmd('Page.enable');
  await cmd('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_HOOKS });
  await tests();
} catch (e) {
  failures++;
  console.log(`FAIL stopped early: ${e.message}`);
} finally {
  if (failures && process.env.UI_SCREENSHOT && cmd) {
    const r = await cmd('Page.captureScreenshot');
    writeFileSync(process.env.UI_SCREENSHOT, Buffer.from(r.result.data, 'base64'));
  }
  ws?.close();
  // PHP workers outlive a plain kill of their parent.
  for (const c of children) {
    spawnSync('pkill', ['-P', String(c.pid)]);
    c.kill();
  }
  await wait(500);
  rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(`${checks} checks, ${failures} failed`);
process.exit(failures ? 1 : 0);
