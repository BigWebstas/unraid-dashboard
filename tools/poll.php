<?php
// Run on a schedule (Windows Task Scheduler / cron every 1 minute) to populate server-side
// graph history and dispatch outbound webhook alerts even when no browser tab is open.
// Usage: php tools/poll.php [--metrics-only | --alerts-only | --digest] [--quiet]
declare(strict_types=1);

if (PHP_SAPI !== 'cli') {
    http_response_code(403);
    exit;
}

require __DIR__ . '/../app/lib.php';
require __DIR__ . '/../app/unraid.php';
require __DIR__ . '/../app/containers.php';
require __DIR__ . '/../app/alerts.php';
require __DIR__ . '/../app/ai.php';
require __DIR__ . '/../app/cortex.php';

$args = array_slice($argv, 1);
$metricsOnly = in_array('--metrics-only', $args, true);
$alertsOnly = in_array('--alerts-only', $args, true);
$digest = in_array('--digest', $args, true);
$quiet = in_array('--quiet', $args, true);

$servers = config()['servers'];
$summary = [];

if ($digest) {
    $ai = ai_config();
    $status = attach_cached_triage(status_all($servers), $ai);
    $cfg = alert_config();
    $alerts = evaluate_alerts($status, $cfg);
    [$bst, $brief] = ai_fleet_brief($status, $alerts);
    if ($bst !== 200) {
        fwrite(STDERR, 'Digest failed: ' . (is_string($brief) ? $brief : $bst) . "\n");
        exit(1);
    }
    $lines = [$brief['headline']];
    foreach ($brief['highlights'] ?? [] as $h) {
        $lines[] = "- $h";
    }
    foreach ($brief['actions'] ?? [] as $a) {
        $lines[] = strtoupper($a['priority']) . " [{$a['server']}] {$a['item']}: {$a['recommendation']}";
    }
    $body = implode("\n", $lines);
    $sentNote = 'webhooks=none';
    if (!empty($cfg['webhooks'])) {
        [$wst, $wmsg] = send_webhook_message($cfg, 'Unraid Fleet Digest (' . strtoupper($brief['overall']) . ')', $body, [], $brief['overall'] === 'critical');
        $sentNote = "webhooks=$wst ($wmsg)";
    }
    if (!$quiet) {
        echo gmdate('c') . " digest={$brief['overall']} $sentNote\n$body\n";
    }
    exit(0);
}

if (!$alertsOnly) {
    $m = record_and_fetch_metrics($servers, 3600, 0, true);
    $summary[] = 'metrics=' . count($m['samples']) . ' samples';
    $containers = record_and_fetch_containers($servers, 3600);
    $summary[] = 'containers=' . array_sum(array_map(fn($s) => count($s['list']), $containers['servers']));
}

if (!$metricsOnly) {
    $snap = status_all_cached($servers, false, true);
    $status = $snap['servers'];
    $ai = ai_config();
    $aiNote = '';
    // After a provider error the scheduled calls wait (see ai_call); buttons still try at once.
    $paused = $ai['enabled'] ? ai_paused() : null;
    if ($paused !== null) {
        $aiNote = 'ai_paused_until=' . gmdate('H:i', (int) $paused['until']);
    } elseif ($ai['enabled'] && $ai['auto_triage']) {
        [$st, $res] = triage_notifications($servers, null, false, $status);
        $aiNote = $st === 200
            ? 'ai_analyzed=' . ($res['analyzed'] ?? 0) . ' ai_cached=' . ($res['cached'] ?? 0)
            : 'ai_error=' . (is_string($res) ? $res : $st);
    }
    $status = attach_cached_triage($status, $ai);
    $cfg = alert_config();
    $alerts = evaluate_alerts($status, $cfg);
    $sent = dispatch_alert_webhooks($alerts, $cfg, $status);
    $summary[] = 'alerts=' . count($alerts) . ' webhooks_sent=' . $sent;
    // After the webhooks, so a slow AI never delays a notification.
    if ($ai['auto_suggest'] && ai_paused() === null) {
        [$st, $res] = suggest_alert_fixes($status, attach_alert_state($alerts)['alerts']);
        $summary[] = $st === 200 ? 'ai_fixes=' . $res['added'] : 'ai_fix_error=' . (is_string($res) ? $res : $st);
    }
    if ($aiNote !== '') {
        $summary[] = $aiNote;
    }
    if (!$alertsOnly && cortex_config()['enabled']) {
        [$cst, $cres] = cortex_unaddressed_cached(0, false, false, true);
        $summary[] = $cst === 200 && is_array($cres)
            ? 'cortex=' . count($cres['signatures'] ?? [])
            : 'cortex_error=' . (is_string($cres) ? $cres : $cst);
    }
}

if (!$quiet) {
    echo gmdate('c') . ' ' . implode(' ', $summary) . "\n";
}
