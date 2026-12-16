<?php
declare(strict_types=1);
require __DIR__ . '/path.php';
require APP_DIR . '/lib.php';
require APP_DIR . '/unraid.php';
require APP_DIR . '/containers.php';
require APP_DIR . '/alerts.php';
require APP_DIR . '/ai.php';
require APP_DIR . '/cortex.php';
boot();

// Read-only summary for automation. Its own token grants nothing else.
if ($_SERVER['REQUEST_METHOD'] === 'GET' && ($_GET['view'] ?? '') === 'summary') {
    $allowed = check_summary_token();
    // Frequent polling must not pile up session files.
    if (session_status() === PHP_SESSION_ACTIVE) {
        session_destroy();
    }
    if (!$allowed) {
        fail(401, 'Invalid token');
    }
    $snap = status_all_cached(config()['servers'], true);
    $status = attach_cached_triage($snap['servers'], ai_config());
    $info = attach_alert_state(evaluate_alerts($status, alert_config()));
    $cxSum = cortex_config()['enabled'] ? cortex_cache_summary() : null;
    header('Content-Type: application/json');
    echo json_encode(fleet_summary($status, $info['alerts'], $snap['time'], $cxSum));
    exit;
}

$tokenAuth = check_embed_token(false);
$viaToken = $tokenAuth === true;
if ($tokenAuth === false) {
    fail(401, 'Invalid token');
}
if (!$viaToken && !logged_in()) {
    fail(401, 'Signed out');
}
$embedCfg = embed_config();
$readOnly = $viaToken && $embedCfg['read_only'];
$servers = config()['servers'];

if ($_SERVER['REQUEST_METHOD'] === 'GET' && ($_GET['view'] ?? '') === 'metrics') {
    // Graph polling never extends the idle timeout.
    session_write_close();
    $window = (int) ($_GET['window'] ?? 300);
    $since = (int) ($_GET['since'] ?? 0);
    $cachedOnly = ($_GET['cached'] ?? '') === '1';
    header('Content-Type: application/json');
    echo json_encode(record_and_fetch_metrics($servers, $window, $since, true, $cachedOnly));
    exit;
}

if ($_SERVER['REQUEST_METHOD'] === 'GET' && ($_GET['view'] ?? '') === 'containers') {
    // Like graph polling, this never extends the idle timeout.
    session_write_close();
    header('Content-Type: application/json');
    echo json_encode(record_and_fetch_containers($servers, (int) ($_GET['window'] ?? 300), ($_GET['cached'] ?? '') === '1'));
    exit;
}

if ($_SERVER['REQUEST_METHOD'] === 'GET' && ($_GET['view'] ?? '') === 'logs') {
    if (($_GET['active'] ?? '') === '1') {
        $_SESSION['seen'] = time();
    }
    session_write_close();
    $key = is_string($_GET['server'] ?? null) ? $_GET['server'] : '';
    $id = is_string($_GET['id'] ?? null) ? $_GET['id'] : '';
    $tail = is_numeric($_GET['tail'] ?? null) ? (int) $_GET['tail'] : 200;
    $since = is_string($_GET['since'] ?? null) && $_GET['since'] !== '' ? $_GET['since'] : null;
    if (!isset($servers[$key]) || $id === '') {
        fail(400, 'Bad request');
    }
    [$status, $result] = container_logs($servers[$key], $id, $tail, $since);
    if ($status !== 200) {
        fail($status, is_string($result) ? $result : 'Could not fetch logs');
    }
    header('Content-Type: application/json');
    echo json_encode($result);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] === 'GET' && ($_GET['view'] ?? '') === 'syslogs') {
    $_SESSION['seen'] = time();
    session_write_close();
    $key = is_string($_GET['server'] ?? null) ? $_GET['server'] : '';
    if (!isset($servers[$key])) {
        fail(400, 'Bad request');
    }
    [$status, $result] = system_log_files($servers[$key]);
    if ($status !== 200) {
        fail($status, is_string($result) ? $result : 'Could not list log files');
    }
    header('Content-Type: application/json');
    echo json_encode($result);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] === 'GET' && ($_GET['view'] ?? '') === 'syslog') {
    if (($_GET['active'] ?? '') === '1') {
        $_SESSION['seen'] = time();
    }
    session_write_close();
    $key = is_string($_GET['server'] ?? null) ? $_GET['server'] : '';
    $path = is_string($_GET['path'] ?? null) ? $_GET['path'] : '';
    $lines = is_numeric($_GET['lines'] ?? null) ? (int) $_GET['lines'] : 200;
    if (!isset($servers[$key]) || $path === '') {
        fail(400, 'Bad request');
    }
    [$status, $result] = system_log_content($servers[$key], $path, $lines);
    if ($status !== 200) {
        fail($status, is_string($result) ? $result : 'Could not read log file');
    }
    header('Content-Type: application/json');
    echo json_encode($result);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] === 'GET' && ($_GET['view'] ?? '') === 'container') {
    $_SESSION['seen'] = time();
    session_write_close();
    $key = is_string($_GET['server'] ?? null) ? $_GET['server'] : '';
    $id = is_string($_GET['id'] ?? null) ? $_GET['id'] : '';
    if (!isset($servers[$key]) || $id === '') {
        fail(400, 'Bad request');
    }
    [$status, $result] = container_details($servers[$key], $id);
    if ($status !== 200) {
        fail($status, is_string($result) ? $result : 'Could not fetch container details');
    }
    header('Content-Type: application/json');
    echo json_encode($result);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] === 'GET' && ($_GET['view'] ?? '') === 'archived_notifications') {
    $_SESSION['seen'] = time();
    session_write_close();
    $key = is_string($_GET['server'] ?? null) ? $_GET['server'] : '';
    $limit = is_numeric($_GET['limit'] ?? null) ? (int) $_GET['limit'] : 50;
    if (!isset($servers[$key])) {
        fail(400, 'Bad request');
    }
    [$status, $result] = archived_notifications($servers[$key], $limit);
    if ($status !== 200) {
        fail($status, is_string($result) ? $result : 'Could not fetch archived notifications');
    }
    header('Content-Type: application/json');
    echo json_encode($result);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] === 'GET' && ($_GET['view'] ?? '') === 'health') {
    $_SESSION['seen'] = time();
    session_write_close();
    with_data_file('slow-cache.php', ['servers' => []], function (array &$c): void {
        $c['servers'] = [];
    });
    $c = config();
    $alertsCfg = alert_config();
    $ai = ai_config();
    $cortex = cortex_config();
    $ldap = ldap_config();
    $dataDir = $c['data_dir'] ?? '';
    header('Content-Type: application/json');
    echo json_encode([
        'php_version'       => PHP_VERSION,
        'os_family'         => PHP_OS_FAMILY,
        'summary_enabled'   => summary_token() !== '',
        'overrides'         => (object) array_filter(array_combine(array_column($servers, 'name'), array_map('server_alert_overrides', array_map('strval', array_keys($servers))))),
        'require_https'     => (bool) ($c['require_https'] ?? true),
        'idle_minutes'      => (int) ($c['idle_minutes'] ?? 1440),
        'max_hours'         => (int) ($c['max_hours'] ?? 168),
        'retention_minutes' => (int) ($c['history']['retention_minutes'] ?? 60),
        'data_dir_writable' => $dataDir !== '' && is_dir($dataDir) && is_writable($dataDir),
        'ca_bundle_present' => is_file(APP_DIR . '/ca-bundle.crt') || (!empty($c['ca_bundle']) && is_file((string) $c['ca_bundle'])),
        'alerts'            => [
            'cpu_warn'           => $alertsCfg['cpu_warn'],
            'cpu_crit'           => $alertsCfg['cpu_crit'],
            'mem_warn'           => $alertsCfg['mem_warn'],
            'mem_crit'           => $alertsCfg['mem_crit'],
            'cpu_temp_warn'      => $alertsCfg['cpu_temp_warn'],
            'cpu_temp_crit'      => $alertsCfg['cpu_temp_crit'],
            'disk_temp_warn'     => $alertsCfg['disk_temp_warn'],
            'disk_temp_crit'     => $alertsCfg['disk_temp_crit'],
            'cache_temp_warn'    => $alertsCfg['cache_temp_warn'],
            'cache_temp_crit'    => $alertsCfg['cache_temp_crit'],
            'array_warn'         => $alertsCfg['array_warn'],
            'array_crit'         => $alertsCfg['array_crit'],
            'parity_max_age_days' => $alertsCfg['parity_max_age_days'],
            'disk_temp_rise'     => $alertsCfg['disk_temp_rise'],
            'cooldown_minutes'   => $alertsCfg['cooldown_minutes'],
            'quiet_hours'        => $alertsCfg['quiet_hours'],
            'in_quiet_hours'     => in_quiet_hours((string) ($alertsCfg['quiet_hours'] ?? '')),
            'ai_filter_webhooks' => (bool) $alertsCfg['ai_filter_webhooks'],
            'webhooks_count'     => count(is_array($alertsCfg['webhooks'] ?? null) ? $alertsCfg['webhooks'] : []),
        ],
        'ai'                => [
            'enabled'     => $ai['enabled'],
            'auto_triage' => $ai['auto_triage'],
            'auto_suggest' => $ai['auto_suggest'],
            'include_logs' => $ai['include_logs'],
            'provider'    => $ai['provider'],
            'model'       => $ai['model'],
        ],
        'embed'             => [
            'enabled'         => $embedCfg['enabled'],
            'read_only'       => $embedCfg['read_only'],
            'frame_ancestors' => $embedCfg['frame_ancestors'],
        ],
        'cortex'            => [
            'enabled' => $cortex['enabled'],
            'can_ack' => $cortex['can_ack'],
        ],
        'ldap'              => [
            'enabled'          => $ldap['enabled'],
            'extension_loaded' => extension_loaded('ldap'),
            'group_restricted' => $ldap['allowed_group'] !== '',
            'start_tls'        => $ldap['start_tls'],
            'nested_groups'    => $ldap['nested_groups'],
        ],
        'servers'           => probe_server_scopes($servers),
    ]);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] === 'GET' && ($_GET['view'] ?? '') === 'brief') {
    $_SESSION['seen'] = time();
    session_write_close();
    header('Content-Type: application/json');
    echo json_encode(['brief' => read_latest_brief()]);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] === 'GET' && ($_GET['view'] ?? '') === 'cortex') {
    if (($_GET['active'] ?? '') === '1') {
        $_SESSION['seen'] = time();
    }
    session_write_close();
    $limit = is_numeric($_GET['limit'] ?? null) ? (int) $_GET['limit'] : 0;
    $includeAck = ($_GET['include_ack'] ?? '') === '1';
    $cachedOnly = ($_GET['cached'] ?? '') === '1';
    $force = ($_GET['force'] ?? '') === '1';
    [$status, $result] = cortex_unaddressed_cached($limit, $includeAck, $cachedOnly, $force);
    if ($status === 400 && !cortex_config()['enabled']) {
        fail(400, is_string($result) ? $result : 'Cortex integration is not configured');
    }
    header('Content-Type: application/json');
    if ($status !== 200 || !is_array($result)) {
        // Return HTTP 200 with a structured error so IIS / reverse proxies never intercept 502s.
        $cfg = cortex_config();
        echo json_encode([
            'error'      => is_string($result) ? $result : 'Could not fetch Cortex issues',
            'signatures' => [],
            'can_ack'    => $cfg['can_ack'],
            'public_url' => $cfg['public_url'],
            'cached'     => false,
            'time'       => time(),
        ]);
        exit;
    }
    echo json_encode($result);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] === 'GET' && ($_GET['view'] ?? '') === 'cortex_logs') {
    $_SESSION['seen'] = time();
    session_write_close();
    $host = is_string($_GET['host'] ?? null) ? $_GET['host'] : '';
    $app = is_string($_GET['app'] ?? null) ? $_GET['app'] : '';
    $n = is_numeric($_GET['n'] ?? null) ? (int) $_GET['n'] : 25;
    [$status, $result] = cortex_recent_logs($host, $app, $n);
    if ($status === 400 && !cortex_config()['enabled']) {
        fail(400, is_string($result) ? $result : 'Cortex integration is not configured');
    }
    header('Content-Type: application/json');
    if ($status !== 200 || !is_array($result)) {
        echo json_encode(['error' => is_string($result) ? $result : 'Could not fetch Cortex logs', 'logs' => []]);
        exit;
    }
    echo json_encode($result);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] === 'GET' && ($_GET['view'] ?? '') === 'cortex_correlate') {
    $_SESSION['seen'] = time();
    session_write_close();
    $ref = is_string($_GET['ref'] ?? null) ? $_GET['ref'] : '';
    $win = is_numeric($_GET['window'] ?? null) ? (int) $_GET['window'] : 5;
    [$status, $result] = cortex_correlate($ref, $win, 40);
    if ($status === 400 && !cortex_config()['enabled']) {
        fail(400, is_string($result) ? $result : 'Cortex integration is not configured');
    }
    header('Content-Type: application/json');
    if ($status !== 200 || !is_array($result)) {
        echo json_encode(['error' => is_string($result) ? $result : 'Could not correlate Cortex events', 'hosts' => [], 'total_events' => 0]);
        exit;
    }
    echo json_encode($result);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] === 'GET' && ($_GET['view'] ?? '') === 'audit') {
    $_SESSION['seen'] = time();
    session_write_close();
    $limit = is_numeric($_GET['limit'] ?? null) ? (int) $_GET['limit'] : 200;
    header('Content-Type: application/json');
    echo json_encode(['entries' => read_audit_log($limit)]);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] === 'GET') {
    // Background refreshes do not extend the idle timeout; only a person's activity does.
    if (($_GET['active'] ?? '') === '1') {
        $_SESSION['seen'] = time();
    }
    session_write_close();
    $cachedOnly = ($_GET['cached'] ?? '') === '1';
    $force = ($_GET['force'] ?? '') === '1';
    $refreshSlow = ($_GET['refresh_slow'] ?? '') === '1';
    $ai = ai_config();
    $cortex = cortex_config();
    $aiPaused = ai_paused() !== null;
    $snap = status_all_cached($servers, $cachedOnly, $force, $refreshSlow);
    $status = attach_glances_links(attach_cached_triage($snap['servers'], $ai), $servers);
    $cfg = alert_config();
    $rawAlerts = evaluate_alerts($status, $cfg);
    if (!$snap['cached']) {
        dispatch_alert_webhooks($rawAlerts, $cfg, $status);
    }
    $alertInfo = attach_alert_state($rawAlerts);
    $alertInfo['alerts'] = attach_cached_fixes($alertInfo['alerts'], $status, $ai);
    header('Content-Type: application/json');
    echo json_encode([
        'time'        => $snap['time'],
        'cached'      => $snap['cached'],
        'read_only'   => $readOnly,
        'servers'     => $status,
        'alerts'      => $alertInfo['alerts'],
        'maintenance' => $alertInfo['maintenance'],
        'ai'          => [
            'enabled'     => $ai['enabled'],
            // Off while a provider error pauses scheduled calls, so open pages wait too.
            'auto_triage' => $ai['auto_triage'] && !$aiPaused,
            'auto_suggest' => $ai['auto_suggest'] && !$aiPaused,
            'provider'    => $ai['provider'],
            'model'       => $ai['model'],
        ],
        'cortex'      => [
            'enabled'    => $cortex['enabled'],
            'can_ack'    => $cortex['can_ack'],
            'public_url' => $cortex['public_url'],
            'summary'    => $cortex['enabled'] ? cortex_cache_summary() : null,
        ],
        'webhooks'   => count(is_array($cfg['webhooks'] ?? null) ? $cfg['webhooks'] : []),
        'server_thresholds' => (object) array_filter(array_combine(array_keys($servers), array_map('server_alert_overrides', array_map('strval', array_keys($servers))))),
        'thresholds' => [
            'cpu_temp_warn'   => $cfg['cpu_temp_warn'],
            'cpu_temp_crit'   => $cfg['cpu_temp_crit'],
            'disk_temp_warn'  => $cfg['disk_temp_warn'],
            'disk_temp_crit'  => $cfg['disk_temp_crit'],
            'cache_temp_warn' => $cfg['cache_temp_warn'],
            'cache_temp_crit' => $cfg['cache_temp_crit'],
            'array_warn'      => $cfg['array_warn'],
            'array_crit'      => $cfg['array_crit'],
        ],
    ]);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    fail(405, 'Method not allowed');
}
// Token auth uses an explicit header (immune to CSRF); cookie sessions require X-CSRF-Token.
if (!$viaToken && !csrf_ok($_SERVER['HTTP_X_CSRF_TOKEN'] ?? null)) {
    fail(403, 'Bad token');
}
if ($readOnly) {
    fail(403, 'Read-only embed token');
}
$in = json_decode((string) file_get_contents('php://input'), true);
$key = is_array($in) && is_string($in['server'] ?? null) ? $in['server'] : '';
$action = is_array($in) && is_string($in['action'] ?? null) ? $in['action'] : '';
$id = is_array($in) && is_string($in['id'] ?? null) ? $in['id'] : '';
$ids = is_array($in) && is_array($in['ids'] ?? null) ? $in['ids'] : [];
$importance = is_array($in) && is_string($in['importance'] ?? null) ? $in['importance'] : null;
$minutes = is_array($in) && is_numeric($in['minutes'] ?? null) ? (int) $in['minutes'] : 60;
// Background AI runs never extend the idle session timeout.
if (!$viaToken && !(in_array($action, ['ai_triage', 'ai_suggest'], true) && is_array($in) && !empty($in['auto']))) {
    $_SESSION['seen'] = time();
}
session_write_close();

if ($action === '') {
    fail(400, 'Bad request');
}

// Alert snooze/unsnooze and cross-server notification dismissal do not target a single Unraid server.
if (in_array($action, ['alert_snooze', 'alert_unsnooze', 'alert_unsnooze_all'], true)) {
    [$status, $message] = alert_snooze_action($action, $id, $minutes);
    if ($status !== 200) {
        fail($status, $message);
    }
    header('Content-Type: application/json');
    echo json_encode(['message' => $message]);
    exit;
}

if ($action === 'cortex_ack' || $action === 'cortex_unack') {
    $hash = is_array($in) && is_string($in['signature_hash'] ?? null) ? $in['signature_hash'] : '';
    $note = is_array($in) && is_string($in['note'] ?? null) ? $in['note'] : '';
    [$status, $message] = cortex_ack_action($action, $hash, $note);
    if ($status !== 200) {
        fail($status, $message);
    }
    header('Content-Type: application/json');
    echo json_encode(['message' => $message]);
    exit;
}

if ($action === 'cortex_ack_bulk') {
    set_time_limit(150);
    $hashes = is_array($in) && is_array($in['hashes'] ?? null) ? $in['hashes'] : [];
    $note = is_array($in) && is_string($in['note'] ?? null) ? $in['note'] : '';
    [$status, $message] = cortex_ack_bulk_action($hashes, $note);
    if ($status !== 200) {
        fail($status, $message);
    }
    header('Content-Type: application/json');
    echo json_encode(['message' => $message]);
    exit;
}

if ($action === 'cortex_diagnose') {
    set_time_limit(150);
    $host = is_array($in) && is_string($in['hostname'] ?? null) ? trim($in['hostname']) : '';
    $app = is_array($in) && is_string($in['app_name'] ?? null) ? trim($in['app_name']) : '';
    $sev = is_array($in) && is_string($in['severity'] ?? null) ? trim($in['severity']) : 'err';
    $tmpl = is_array($in) && is_string($in['template'] ?? null) ? trim($in['template']) : '';
    $sample = is_array($in) && is_string($in['sample_message'] ?? null) ? trim($in['sample_message']) : '';
    if ($tmpl === '' && $sample === '') {
        fail(400, 'Bad request');
    }
    $lines = [
        "Cortex recurring error signature (severity: $sev)",
        'Host: ' . ($host !== '' ? $host : 'unknown') . ($app !== '' ? " · App: $app" : ''),
    ];
    if ($tmpl !== '') {
        $lines[] = 'Normalized pattern: ' . $tmpl;
    }
    if ($sample !== '') {
        $lines[] = 'Sample message: ' . $sample;
    }
    [$lst, $lres] = cortex_recent_logs($host, $app, 20);
    if ($lst === 200 && is_array($lres) && !empty($lres['logs'])) {
        $lines[] = 'Recent matching logs from Cortex:';
        foreach ($lres['logs'] as $entry) {
            $lines[] = trim(($entry['timestamp'] ?? '') . ' [' . ($entry['severity'] ?? '') . '] ' . ($entry['message'] ?? ''));
        }
    }
    $logText = redact_secrets(implode("\n", $lines));
    $target = 'Cortex issue' . ($app !== '' ? " ($app)" : '');
    [$status, $result] = diagnose_logs_with_ai($host !== '' ? $host : 'Cortex', $target, $logText);
    if ($status !== 200) {
        fail($status, is_string($result) ? $result : 'AI diagnosis failed');
    }
    header('Content-Type: application/json');
    echo json_encode($result);
    exit;
}

if ($action === 'dismiss_all_servers') {
    set_time_limit(150);
    [$status, $message] = notification_dismiss_all_servers($servers, $importance);
    if ($status !== 200) {
        fail($status, $message);
    }
    invalidate_status_cache();
    header('Content-Type: application/json');
    echo json_encode(['message' => $message]);
    exit;
}

if ($action === 'ai_triage') {
    set_time_limit(150);
    $force = is_array($in) && !empty($in['force']);
    [$status, $result] = triage_notifications($servers, $key !== '' ? $key : null, $force);
    if ($status !== 200) {
        fail($status, is_string($result) ? $result : 'AI triage failed');
    }
    header('Content-Type: application/json');
    echo json_encode($result);
    exit;
}

if ($action === 'ai_suggest') {
    set_time_limit(220);
    $ai = ai_config();
    // Alerts are worked out here; the browser only names which one to ask about again.
    $stAll = attach_cached_triage(status_all_cached($servers, true)['servers'], $ai);
    $alAll = attach_alert_state(evaluate_alerts($stAll, alert_config()))['alerts'];
    [$status, $result] = suggest_alert_fixes($stAll, $alAll, $id !== '' ? $id : null);
    if ($status !== 200) {
        fail($status, is_string($result) ? $result : 'AI suggestions failed');
    }
    header('Content-Type: application/json');
    echo json_encode($result);
    exit;
}

if ($action === 'test_webhooks') {
    $cfg = alert_config();
    [$status, $message] = send_webhook_message(
        $cfg,
        'Unraid Dashboard — Test Webhook',
        'Webhook delivery check from Unraid Dashboard at ' . gmdate('c') . '.',
        [['name' => 'Servers', 'value' => implode(', ', array_column($servers, 'name')), 'inline' => true]]
    );
    if ($status !== 200) {
        fail($status, $message);
    }
    header('Content-Type: application/json');
    echo json_encode(['message' => $message]);
    exit;
}

if ($action === 'ai_fleet_brief' || $action === 'ai_ask') {
    set_time_limit(150);
    $ai = ai_config();
    $stAll = attach_cached_triage(status_all($servers), $ai);
    $alAll = evaluate_alerts($stAll, alert_config());
    if ($action === 'ai_fleet_brief') {
        [$status, $result] = ai_fleet_brief($stAll, $alAll);
    } else {
        $question = is_array($in) && is_string($in['question'] ?? null) ? $in['question'] : '';
        [$status, $result] = ai_ask_fleet($stAll, $alAll, $question);
    }
    if ($status !== 200) {
        fail($status, is_string($result) ? $result : 'AI request failed');
    }
    header('Content-Type: application/json');
    echo json_encode($result);
    exit;
}

if ($action === 'ai_diagnose_logs' || $action === 'ai_diagnose_syslog') {
    set_time_limit(150);
    if (!isset($servers[$key])) {
        fail(400, 'Bad request');
    }
    $linesReq = is_array($in) && is_numeric($in['tail'] ?? null) ? (int) $in['tail'] : 150;
    if ($action === 'ai_diagnose_logs') {
        if ($id === '') {
            fail(400, 'Bad request');
        }
        [$lst, $lres] = container_logs($servers[$key], $id, min(300, max(30, $linesReq)));
        if ($lst !== 200) {
            fail($lst, is_string($lres) ? $lres : 'Could not fetch container logs');
        }
        $logText = implode("\n", array_map(fn($l) => trim(($l['timestamp'] ?? '') . ' ' . ($l['message'] ?? '')), $lres['lines'] ?? []));
        $target = 'Docker container ' . ($lres['container'] ?? $id);
    } else {
        $path = is_array($in) && is_string($in['path'] ?? null) ? $in['path'] : '';
        if ($path === '') {
            fail(400, 'Bad request');
        }
        [$lst, $lres] = system_log_content($servers[$key], $path, min(300, max(30, $linesReq)));
        if ($lst !== 200) {
            fail($lst, is_string($lres) ? $lres : 'Could not read system log');
        }
        $logText = (string) ($lres['content'] ?? '');
        $target = 'System log ' . ($lres['name'] ?? $path);
    }
    [$status, $result] = diagnose_logs_with_ai($servers[$key]['name'], $target, $logText);
    if ($status !== 200) {
        fail($status, is_string($result) ? $result : 'AI log diagnosis failed');
    }
    header('Content-Type: application/json');
    echo json_encode($result);
    exit;
}

$noIdActions = ['dismiss_all', 'dismiss_selected', 'unarchive_all', 'delete_archived_notifications',
    'docker_start_stopped', 'docker_restart_unhealthy',
    'docker_remove_dead', 'docker_update_all', 'docker_refresh_digests', 'server_maintenance',
    'parity_start', 'parity_start_correct', 'parity_pause', 'parity_resume', 'parity_cancel', 'array_start', 'array_stop'];

if (!isset($servers[$key]) || ($id === '' && !in_array($action, $noIdActions, true))) {
    fail(400, 'Bad request');
}

set_time_limit(150);
[$status, $message] = match (true) {
    $action === 'server_maintenance'                                        => server_maintenance_action($key, $servers[$key]['name'], $minutes),
    in_array($action, ['dismiss', 'dismiss_selected', 'dismiss_all'], true) => notification_action($servers[$key], $action, $id, $ids, $importance),
    in_array($action, ['unarchive_notification', 'unarchive_all', 'delete_archived_notifications'], true)
                                                                            => archived_notification_action($servers[$key], $action, $id, $importance),
    $action === 'disk_clear_stats'                                          => disk_clear_stats($servers[$key], $id),
    $action === 'docker_refresh_digests'                                    => docker_refresh_digests($servers[$key]),
    $action === 'docker_autostart'                                          => container_autostart($servers[$key], $id, (bool) ($in['autoStart'] ?? false)),
    str_starts_with($action, 'docker_')                                     => docker_bulk_action($servers[$key], $action),
    str_starts_with($action, 'vm_')                                         => vm_action($servers[$key], $id, $action),
    str_starts_with($action, 'parity_')                                     => parity_action($servers[$key], $action),
    str_starts_with($action, 'array_')                                      => array_action($servers[$key], $action),
    default                                                                 => container_action($servers[$key], $id, $action),
};
if ($status !== 200) {
    fail($status, $message);
}
invalidate_status_cache();
header('Content-Type: application/json');
echo json_encode(['message' => $message]);
