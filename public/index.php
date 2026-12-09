<?php
declare(strict_types=1);
require __DIR__ . '/path.php';
require APP_DIR . '/lib.php';
boot();

$error = null;
$tokenAuth = check_embed_token(true);
$viaToken = $tokenAuth === true;
if ($tokenAuth === false) {
    $error = 'Invalid embed token.';
}
if (!$viaToken && $_SERVER['REQUEST_METHOD'] === 'POST') {
    if (!csrf_ok($_POST['csrf'] ?? null)) {
        $error = 'The page expired. Try again.';
    } elseif (isset($_POST['logout'])) {
        $_SESSION = [];
        session_destroy();
        header('Location: ./', true, 303);
        exit;
    } else {
        $error = attempt_login(
            (string) ($_POST['username'] ?? ''),
            (string) ($_POST['password'] ?? ''),
            preg_replace('/\D/', '', (string) ($_POST['code'] ?? ''))
        );
        if ($error === null) {
            header('Location: ./', true, 303);
            exit;
        }
    }
}
$in = $viaToken || logged_in();
$ldapEnabled = ldap_config()['enabled'];
$sessionUser = !$viaToken && is_string($_SESSION['user'] ?? null) ? $_SESSION['user'] : '';
$csrf = htmlspecialchars(csrf_token(), ENT_QUOTES);
$embedTokenAttr = $viaToken ? htmlspecialchars(request_embed_token(true), ENT_QUOTES) : '';
$readOnly = $viaToken && embed_config()['read_only'];
$embedMode = $viaToken || (($_GET['embed'] ?? '') === '1');
?>
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<meta name="theme-color" content="#f9f9ff" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#111318" media="(prefers-color-scheme: dark)">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Unraid">
<link rel="manifest" href="manifest.json">
<link rel="icon" href="icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="icon.svg">
<?php if ($in): ?><meta name="csrf" content="<?= $csrf ?>"><?php endif ?>
<?php if ($viaToken): ?><meta name="auth-token" content="<?= $embedTokenAttr ?>"><?php endif ?>
<title><?= $in ? 'Unraid servers' : 'Sign in' ?></title>
<link rel="stylesheet" href="style.css?v=1.17.0">
</head>
<body<?= $embedMode ? ' class="embed"' : '' ?><?= $readOnly ? ' data-readonly="1"' : '' ?>>
<?php if ($in): ?>
<canvas id="wallpaper" class="wallpaper" aria-hidden="true" hidden></canvas>
<div id="load-bar" class="load-bar" aria-hidden="true"></div>
<header>
  <h1>Unraid servers</h1>
  <div class="search-wrap">
    <input type="search" id="fleet-search" placeholder="Search fleet… (/ or Ctrl+K)" autocomplete="off" aria-label="Search across all servers" role="combobox" aria-expanded="false" aria-controls="fleet-results" aria-autocomplete="list">
    <div id="fleet-results" class="search-results" role="listbox" aria-label="Search results" hidden></div>
  </div>
  <span id="updated">Loading…</span>
  <select id="refresh-rate" aria-label="Auto-refresh interval">
    <option value="15000">15s</option>
    <option value="30000" selected>30s</option>
    <option value="60000">60s</option>
    <option value="0">Paused</option>
  </select>
  <button id="ai-open" type="button" hidden>AI assistant</button>
  <button id="refresh" type="button">Refresh</button>
  <button id="more-open" type="button" aria-label="More options" title="More options">⋯</button>
  <div id="more-menu" class="popup" popover>
    <button id="health-open" type="button">Health</button>
    <button id="audit-open" type="button">Audit log</button>
    <button id="webhook-test" type="button" hidden>Test webhooks</button>
    <button id="theme-toggle" type="button" data-keep-open="1" title="Switch light/dark/system theme">Theme: auto</button>
    <button id="wallpaper-toggle" type="button" data-keep-open="1" title="Animated Tron light-cycle background (dark theme only)">Wallpaper: off</button>
    <button id="notify-toggle" type="button" data-keep-open="1" hidden>Desktop alerts</button>
    <?php if (!$viaToken): ?><form method="post"><input type="hidden" name="csrf" value="<?= $csrf ?>"><button name="logout" value="1" data-keep-open="1">Sign out<?= $sessionUser !== '' ? ' (' . htmlspecialchars($sessionUser, ENT_QUOTES) . ')' : '' ?></button></form><?php endif ?>
  </div>
</header>
<div id="toasts" popover="manual"></div>
<div id="stale" class="stale-banner" role="alert" hidden><span></span><button type="button" id="stale-retry" class="small">Retry now</button></div>
<section id="fleet" class="fleet-strip" aria-label="Fleet summary" hidden></section>
<section id="alerts" aria-label="Active alerts" hidden></section>
<div id="category" class="segmented views" role="group" aria-label="View">
  <button type="button" data-category="servers" aria-pressed="true">Servers</button>
  <button type="button" data-category="usage" aria-pressed="false">Usage</button>
  <button type="button" data-category="temperature" aria-pressed="false">Temperatures</button>
  <button type="button" data-category="network" aria-pressed="false">Network</button>
  <button type="button" data-category="containers" aria-pressed="false">Containers</button>
  <button type="button" data-category="all" aria-pressed="false">All</button>
</div>
<section id="charts-wrap" aria-label="Live graphs">
  <div class="bar">
    <h2 class="section-title">Metrics</h2>
    <div class="bar-right">
      <div id="range" class="segmented" role="group" aria-label="Time range">
        <button type="button" data-window="300" aria-pressed="true">5m</button>
        <button type="button" data-window="900" aria-pressed="false">15m</button>
        <button type="button" data-window="3600" aria-pressed="false">1h</button>
        <button type="button" data-window="86400" aria-pressed="false">24h</button>
        <button type="button" data-window="604800" aria-pressed="false">7d</button>
        <button type="button" data-window="2592000" aria-pressed="false">30d</button>
      </div>
      <button type="button" id="metrics-export" class="small">Export CSV</button>
      <button type="button" id="graphs-toggle" class="small" aria-expanded="true" aria-controls="charts">Hide graphs</button>
    </div>
  </div>
  <div id="charts"></div>
</section>
<section id="pins" class="pins" aria-label="Pinned containers" hidden></section>
<div id="servers-bar" class="bar">
  <h2 class="section-title">Servers</h2>
  <button type="button" id="problems-toggle" class="small" aria-pressed="false">Problems only</button>
</div>
<main id="servers"></main>
<section id="cortex" class="cortex-section" aria-label="Cortex unacknowledged issues" hidden></section>
<dialog id="confirm">
  <p id="confirm-text"></p>
  <input id="confirm-type" class="filter-input" autocomplete="off" hidden>
  <menu><button type="button" id="confirm-no">Cancel</button><button type="button" id="confirm-yes">Confirm</button></menu>
</dialog>
<dialog id="logs-dialog" class="logs-dialog">
  <div class="logs-head">
    <div>
      <h2 id="logs-title">Container logs</h2>
      <span id="logs-meta" class="muted"></span>
    </div>
    <button type="button" id="logs-close">Close</button>
  </div>
  <div class="logs-tools">
    <select id="logs-file" hidden aria-label="System log file"></select>
    <input type="search" id="logs-filter" class="filter-input" placeholder="Filter lines…">
    <label class="logs-opt">Lines
      <select id="logs-tail">
        <option value="100">100</option>
        <option value="200" selected>200</option>
        <option value="500">500</option>
        <option value="1000">1000</option>
      </select>
    </label>
    <label class="logs-opt" id="logs-ts-wrap"><input type="checkbox" id="logs-ts" checked> Timestamps</label>
    <button type="button" id="logs-follow" class="small" aria-pressed="false">Auto-refresh: off</button>
    <button type="button" id="logs-diagnose" class="small" hidden>Diagnose with AI</button>
    <button type="button" id="logs-refresh" class="small">Refresh</button>
    <button type="button" id="logs-copy" class="small">Copy</button>
  </div>
  <div id="logs-ai" class="logs-ai" hidden></div>
  <pre id="logs-body" class="logs-body">Loading…</pre>
</dialog>
<dialog id="audit-dialog" class="logs-dialog">
  <div class="logs-head">
    <div>
      <h2>Audit log</h2>
      <span id="audit-meta" class="muted"></span>
    </div>
    <button type="button" id="audit-close">Close</button>
  </div>
  <div class="logs-tools">
    <input type="search" id="audit-filter" class="filter-input" placeholder="Filter audit events…">
    <button type="button" id="audit-export" class="small">Export JSON</button>
    <button type="button" id="audit-refresh" class="small">Refresh</button>
  </div>
  <div id="audit-body" class="scroll audit-scroll"></div>
</dialog>
<dialog id="container-dialog" class="logs-dialog">
  <div class="logs-head">
    <div>
      <h2 id="cd-title">Container details</h2>
      <span id="cd-meta" class="muted"></span>
    </div>
    <button type="button" id="cd-close">Close</button>
  </div>
  <div id="cd-actions" class="row-actions"></div>
  <div id="cd-body" class="cd-body">Loading…</div>
</dialog>
<dialog id="sys-dialog" class="logs-dialog">
  <div class="logs-head">
    <div>
      <h2 id="sys-title">System &amp; hardware</h2>
      <span id="sys-meta" class="muted"></span>
    </div>
    <button type="button" id="sys-close">Close</button>
  </div>
  <div id="sys-body" class="cd-body">Loading…</div>
</dialog>
<dialog id="archive-dialog" class="logs-dialog">
  <div class="logs-head">
    <div>
      <h2 id="archive-title">Archived notifications</h2>
      <span id="archive-meta" class="muted"></span>
    </div>
    <span class="actions">
      <button type="button" id="archive-restore-all" class="small" hidden>Restore all</button>
      <button type="button" id="archive-delete-all" class="small danger" hidden>Delete all</button>
      <button type="button" id="archive-refresh" class="small">Refresh</button>
      <button type="button" id="archive-close">Close</button>
    </span>
  </div>
  <div id="archive-body" class="cd-body">Loading…</div>
</dialog>
<dialog id="ai-dialog" class="logs-dialog">
  <div class="logs-head">
    <div>
      <h2>AI Fleet Assistant</h2>
      <span id="ai-meta" class="muted"></span>
    </div>
    <button type="button" id="ai-close">Close</button>
  </div>
  <div class="ai-section">
    <div class="ai-sec-head">
      <strong>Fleet Health Brief</strong>
      <button type="button" id="ai-brief-btn" class="small">Refresh brief</button>
    </div>
    <div id="ai-brief-body" class="ai-panel">Click "Refresh brief" for an AI health summary across all servers.</div>
  </div>
  <div class="ai-section">
    <strong>Ask about your servers</strong>
    <form id="ai-ask-form" class="ai-ask-form">
      <input type="text" id="ai-question" placeholder="e.g. Which server has the most free space? What needs attention on ZUSE?" maxlength="600" required>
      <button type="submit" id="ai-ask-btn">Ask</button>
    </form>
    <div id="ai-chips" class="triage-pills">
      <button type="button" class="small" data-q="What needs my attention right now across all servers?">What needs attention?</button>
      <button type="button" class="small" data-q="Which server has the most free storage space and how are the disks looking?">Storage &amp; disks</button>
      <button type="button" class="small" data-q="Which Docker containers are unhealthy, dead, or have updates available?">Docker status</button>
    </div>
    <div id="ai-ask-body" class="ai-panel" hidden></div>
  </div>
</dialog>
<dialog id="health-dialog" class="logs-dialog">
  <div class="logs-head">
    <div>
      <h2>Config &amp; API Scope Health</h2>
      <span id="health-meta" class="muted"></span>
    </div>
    <span class="actions">
      <button type="button" id="health-refresh" class="small">Refresh</button>
      <button type="button" id="health-close">Close</button>
    </span>
  </div>
  <div id="health-body" class="cd-body">Loading…</div>
</dialog>
<script src="charts.js?v=1.17.0"></script>
<script src="wallpaper.js?v=1.17.0"></script>
<script type="module" src="app.js?v=1.17.0"></script></script>
<?php else: ?>
<main class="login">
  <form method="post">
    <h1>Sign in</h1>
    <?php if ($ldapEnabled): ?><p class="muted login-hint">Use your Active Directory credentials, or local admin + authenticator code.</p><?php endif ?>
    <?php if ($error): ?><p class="bad" role="alert"><?= htmlspecialchars($error) ?></p><?php endif ?>
    <input type="hidden" name="csrf" value="<?= $csrf ?>">
    <label>Username<input name="username" autocomplete="username" required autofocus></label>
    <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
    <label>Authenticator code<?= $ldapEnabled ? ' <span class="muted">(local admin only)</span>' : '' ?><input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="7"<?= $ldapEnabled ? ' placeholder="Optional for AD users"' : ' required' ?>></label>
    <button>Sign in</button>
  </form>
</main>
<?php endif ?>
</body>
</html>
