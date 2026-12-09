<?php
declare(strict_types=1);

const CORTEX_CACHE_FILE = 'cortex-cache.php';
const CORTEX_CACHE_TTL  = 90;
const CORTEX_CRIT_SEVS  = ['emerg', 'emergency', 'alert', 'crit', 'critical', 'err', 'error'];

/**
 * HTTP client for Cortex REST API (/api/errors/unaddressed, /api/errors/ack, /api/errors/unack, /api/tail).
 * Tokens stay strictly server-side; all responses are normalized before returning to the browser.
 *
 * @return array{0: int, 1: array|string}
 */
function cortex_request(array $cfg, string $method, string $path, ?array $body = null, bool $admin = false): array
{
    if (!$cfg['enabled']) {
        return [400, 'Cortex integration is not configured'];
    }
    if ($admin && !$cfg['can_ack']) {
        return [400, 'Cortex admin_token is not configured'];
    }
    $url = $cfg['url'] . $path;
    $headers = [
        'Accept: application/json',
        'Authorization: Bearer ' . $cfg['api_token'],
    ];
    if ($admin) {
        $headers[] = 'X-Cortex-Admin-Token: ' . $cfg['admin_token'];
    }
    $h = curl_init($url);
    $opts = [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_FOLLOWLOCATION => false,
        CURLOPT_CONNECTTIMEOUT => 5,
        CURLOPT_TIMEOUT        => 20,
        CURLOPT_CUSTOMREQUEST  => $method,
    ];
    if ($body !== null) {
        $json = json_encode($body, JSON_UNESCAPED_SLASHES);
        if ($json === false) {
            return [400, 'Invalid request payload'];
        }
        $headers[] = 'Content-Type: application/json';
        $opts[CURLOPT_POSTFIELDS] = $json;
    }
    $opts[CURLOPT_HTTPHEADER] = $headers;
    curl_setopt_array($h, $opts);
    curl_apply_tls($h, (bool) $cfg['verify_tls']);
    $raw = curl_exec($h);
    $errno = curl_errno($h);
    $err = curl_error($h);
    $code = (int) curl_getinfo($h, CURLINFO_HTTP_CODE);

    if ($raw === false || $errno !== 0) {
        return [502, 'Could not reach Cortex: ' . ($err !== '' ? $err : 'connection failed')];
    }
    $decoded = json_decode((string) $raw, true);
    $detail = is_array($decoded)
        ? (is_string($decoded['error'] ?? null) ? $decoded['error'] : (is_string($decoded['message'] ?? null) ? $decoded['message'] : ''))
        : '';
    if ($code === 401) {
        return [502, 'Cortex rejected api_token (HTTP 401' . ($detail !== '' ? ": $detail" : '') . ') — use CORTEX_API_TOKEN, not CORTEX_TOKEN'];
    }
    if ($code === 403) {
        return [502, 'Cortex rejected admin_token (HTTP 403' . ($detail !== '' ? ": $detail" : '') . ') — check CORTEX_API_ADMIN_TOKEN'];
    }
    if ($code < 200 || $code >= 300) {
        $msg = $detail !== '' ? $detail : "Cortex returned HTTP $code";
        return [$code >= 400 && $code < 500 ? $code : 502, $msg];
    }
    if (!is_array($decoded)) {
        return [502, 'Cortex returned an invalid JSON response'];
    }
    return [200, $decoded];
}

function invalidate_cortex_cache(): void
{
    $path = data_path(CORTEX_CACHE_FILE);
    if (is_file($path)) {
        @unlink($path);
    }
}

/** Lightweight counts from the cached Cortex snapshot for immediate fleet-strip paint (zero network). */
function cortex_cache_summary(): ?array
{
    $cached = read_data_file(CORTEX_CACHE_FILE, []);
    if (!isset($cached['time'], $cached['signatures']) || !is_array($cached['signatures'])) {
        return null;
    }
    $unacked = 0;
    $errors = 0;
    foreach ($cached['signatures'] as $s) {
        if (!is_array($s) || !empty($s['acknowledged_at'])) {
            continue;
        }
        $unacked++;
        if (in_array(strtolower((string) ($s['severity'] ?? '')), CORTEX_CRIT_SEVS, true)) {
            $errors++;
        }
    }
    return [
        'unacked' => $unacked,
        'errors'  => $errors,
        'time'    => (int) $cached['time'],
    ];
}

/** Compact, redacted summary of top cached unacknowledged Cortex issues for AI fleet brief & Q&A. */
function cortex_ai_snapshot(int $maxItems = 15): ?array
{
    if (!cortex_config()['enabled']) {
        return null;
    }
    $cached = read_data_file(CORTEX_CACHE_FILE, []);
    if (!isset($cached['signatures']) || !is_array($cached['signatures'])) {
        return null;
    }
    $unacked = array_values(array_filter($cached['signatures'], fn($s) => is_array($s) && empty($s['acknowledged_at'])));
    $errors = 0;
    foreach ($unacked as $s) {
        if (in_array(strtolower((string) ($s['severity'] ?? '')), CORTEX_CRIT_SEVS, true)) {
            $errors++;
        }
    }
    // Prioritize error+ severity first, then highest recent count.
    usort($unacked, function (array $a, array $b): int {
        $ac = in_array(strtolower((string) ($a['severity'] ?? '')), CORTEX_CRIT_SEVS, true) ? 0 : 1;
        $bc = in_array(strtolower((string) ($b['severity'] ?? '')), CORTEX_CRIT_SEVS, true) ? 0 : 1;
        return $ac <=> $bc ?: ((int) ($b['count_last_1h'] ?? 0) <=> (int) ($a['count_last_1h'] ?? 0)) ?: ((int) ($b['total_count'] ?? 0) <=> (int) ($a['total_count'] ?? 0));
    });
    $top = [];
    foreach (array_slice($unacked, 0, max(1, $maxItems)) as $s) {
        $pattern = (string) ($s['template'] ?? $s['sample_message'] ?? '');
        if (function_exists('redact_secrets')) {
            $pattern = redact_secrets($pattern);
        }
        $top[] = [
            'severity' => (string) ($s['severity'] ?? 'err'),
            'host'     => (string) ($s['sample_hostname'] ?? 'unknown'),
            'app'      => $s['sample_app_name'] ?? null,
            'count_1h' => (int) ($s['count_last_1h'] ?? 0),
            'total'    => (int) ($s['total_count'] ?? 0),
            'pattern'  => substr($pattern, 0, 140),
        ];
    }
    return [
        'unacknowledged_total' => count($unacked),
        'errors_total'         => $errors,
        'top_issues'           => $top,
    ];
}

/** @return array{0: int, 1: array|string} */
function cortex_correlate(string $referenceTime, int $windowMinutes = 5, int $limit = 40): array
{
    $cfg = cortex_config();
    if (!$cfg['enabled']) {
        return [400, 'Cortex integration is not configured'];
    }
    $ts = strtotime(trim($referenceTime));
    if ($ts === false || $ts <= 0) {
        return [400, 'Invalid reference timestamp'];
    }
    $win = max(1, min(60, $windowMinutes));
    $lim = max(5, min(100, $limit));
    $qs = http_build_query([
        'reference_time' => gmdate('Y-m-d\TH:i:s\Z', $ts),
        'window_minutes' => $win,
        'limit'          => $lim,
    ]);
    [$status, $res] = cortex_request($cfg, 'GET', '/api/correlate?' . $qs);
    if ($status !== 200 || !is_array($res)) {
        return [$status, is_string($res) ? $res : 'Could not correlate Cortex events'];
    }
    $hosts = [];
    foreach (is_array($res['hosts'] ?? null) ? $res['hosts'] : [] as $h) {
        if (!is_array($h)) {
            continue;
        }
        $events = [];
        foreach (is_array($h['events'] ?? null) ? $h['events'] : [] as $ev) {
            if (!is_array($ev)) {
                continue;
            }
            $events[] = [
                'timestamp' => (string) ($ev['timestamp'] ?? $ev['received_at'] ?? ''),
                'severity'  => strtolower((string) ($ev['severity'] ?? '')),
                'app_name'  => is_string($ev['app_name'] ?? null) ? $ev['app_name'] : '',
                'message'   => (string) ($ev['message'] ?? ''),
            ];
        }
        $hosts[] = [
            'hostname'    => (string) ($h['hostname'] ?? 'unknown'),
            'event_count' => (int) ($h['event_count'] ?? count($events)),
            'events'      => $events,
        ];
    }
    return [200, [
        'reference_time' => (string) ($res['reference_time'] ?? gmdate('Y-m-d\TH:i:s\Z', $ts)),
        'window_minutes' => (int) ($res['window_minutes'] ?? $win),
        'window_from'    => (string) ($res['window_from'] ?? ''),
        'window_to'      => (string) ($res['window_to'] ?? ''),
        'total_events'   => (int) ($res['total_events'] ?? 0),
        'truncated'      => (bool) ($res['truncated'] ?? false),
        'hosts_count'    => (int) ($res['hosts_count'] ?? count($hosts)),
        'hosts'          => $hosts,
    ]];
}

/** @return array{0: int, 1: array|string} */
function cortex_unaddressed_errors(int $limit = 0, bool $includeAcknowledged = false): array
{
    $cfg = cortex_config();
    if (!$cfg['enabled']) {
        return [400, 'Cortex integration is not configured'];
    }
    $lim = $limit > 0 ? max(1, min(500, $limit)) : $cfg['limit'];
    $qs = http_build_query([
        'limit'                => $lim,
        'include_acknowledged' => $includeAcknowledged ? 'true' : 'false',
    ]);
    [$status, $res] = cortex_request($cfg, 'GET', '/api/errors/unaddressed?' . $qs);
    if ($status !== 200 || !is_array($res)) {
        return [$status, is_string($res) ? $res : 'Could not fetch Cortex issues'];
    }
    $rawSigs = is_array($res['signatures'] ?? null) ? $res['signatures'] : [];
    $sigs = [];
    foreach ($rawSigs as $row) {
        if (!is_array($row) || !is_string($row['signature_hash'] ?? null)) {
            continue;
        }
        $sigs[] = [
            'signature_hash'  => $row['signature_hash'],
            'template'        => (string) ($row['template'] ?? ''),
            'sample_message'  => (string) ($row['sample_message'] ?? ''),
            'severity'        => strtolower((string) ($row['severity'] ?? 'err')),
            'sample_hostname' => (string) ($row['sample_hostname'] ?? ''),
            'sample_app_name' => is_string($row['sample_app_name'] ?? null) ? $row['sample_app_name'] : null,
            'first_seen_at'   => (string) ($row['first_seen_at'] ?? ''),
            'last_seen_at'    => (string) ($row['last_seen_at'] ?? ''),
            'total_count'     => (int) ($row['total_count'] ?? 0),
            'count_last_1h'   => (int) ($row['count_last_1h'] ?? 0),
            'acknowledged_at' => is_string($row['acknowledged_at'] ?? null) && $row['acknowledged_at'] !== '' ? $row['acknowledged_at'] : null,
        ];
    }
    return [200, [
        'signatures'                 => $sigs,
        'filtered_count'             => (int) ($res['filtered_count'] ?? 0),
        'candidate_rows'             => (int) ($res['candidate_rows'] ?? count($sigs)),
        'candidate_cap'              => (int) ($res['candidate_cap'] ?? 5000),
        'candidate_window_truncated' => (bool) ($res['candidate_window_truncated'] ?? false),
        'can_ack'                    => $cfg['can_ack'],
        'public_url'                 => $cfg['public_url'],
        'cached'                     => false,
        'stale'                      => false,
        'time'                       => time(),
    ]];
}

/**
 * Cached wrapper around cortex_unaddressed_errors() for instant initial paint (<20ms vs ~4.5s live).
 * Only caches the default unacknowledged view at the configured limit.
 *
 * @return array{0: int, 1: array|string}
 */
function cortex_unaddressed_cached(int $limit = 0, bool $includeAcknowledged = false, bool $cachedOnly = false, bool $force = false): array
{
    $cfg = cortex_config();
    if (!$cfg['enabled']) {
        return [400, 'Cortex integration is not configured'];
    }
    $lim = $limit > 0 ? max(1, min(500, $limit)) : $cfg['limit'];
    $cacheable = !$includeAcknowledged && $lim === $cfg['limit'];

    if ($cacheable && !$force) {
        $cached = read_data_file(CORTEX_CACHE_FILE, []);
        $hasData = isset($cached['time'], $cached['signatures']) && is_array($cached['signatures']);
        $fresh = $hasData && (time() - (int) $cached['time']) < CORTEX_CACHE_TTL;
        if ($fresh || ($cachedOnly && $hasData)) {
            return [200, [
                'signatures'                 => $cached['signatures'],
                'filtered_count'             => (int) ($cached['filtered_count'] ?? 0),
                'candidate_rows'             => (int) ($cached['candidate_rows'] ?? count($cached['signatures'])),
                'candidate_cap'              => (int) ($cached['candidate_cap'] ?? 5000),
                'candidate_window_truncated' => (bool) ($cached['candidate_window_truncated'] ?? false),
                'can_ack'                    => $cfg['can_ack'],
                'public_url'                 => $cfg['public_url'],
                'cached'                     => true,
                'stale'                      => !$fresh,
                'time'                       => (int) $cached['time'],
            ]];
        }
    }

    [$status, $res] = cortex_unaddressed_errors($lim, $includeAcknowledged);
    if ($status === 200 && is_array($res) && $cacheable) {
        try {
            with_data_file(CORTEX_CACHE_FILE, [], function (array &$c) use ($res): void {
                $c = [
                    'time'                       => $res['time'],
                    'signatures'                 => $res['signatures'],
                    'filtered_count'             => $res['filtered_count'],
                    'candidate_rows'             => $res['candidate_rows'],
                    'candidate_cap'              => $res['candidate_cap'],
                    'candidate_window_truncated' => $res['candidate_window_truncated'],
                ];
            });
        } catch (Throwable) {
            // Cache write failures should not block returning live issues.
        }
    }
    return [$status, $res];
}

/** @return array{0: int, 1: array|string} */
function cortex_recent_logs(string $host = '', string $app = '', int $limit = 25): array
{
    $cfg = cortex_config();
    if (!$cfg['enabled']) {
        return [400, 'Cortex integration is not configured'];
    }
    $params = ['n' => max(1, min(100, $limit))];
    $host = trim($host);
    $app = trim($app);
    if ($host !== '') {
        $params['host'] = substr($host, 0, 128);
    }
    if ($app !== '') {
        $params['app'] = substr($app, 0, 128);
    }
    [$status, $res] = cortex_request($cfg, 'GET', '/api/tail?' . http_build_query($params));
    if ($status !== 200 || !is_array($res)) {
        return [$status, is_string($res) ? $res : 'Could not fetch Cortex logs'];
    }
    $rawLogs = is_array($res['logs'] ?? null) ? $res['logs'] : [];
    $logs = [];
    foreach ($rawLogs as $row) {
        if (!is_array($row)) {
            continue;
        }
        $logs[] = [
            'timestamp' => (string) ($row['timestamp'] ?? $row['received_at'] ?? ''),
            'hostname'  => (string) ($row['hostname'] ?? ''),
            'app_name'  => is_string($row['app_name'] ?? null) ? $row['app_name'] : '',
            'severity'  => strtolower((string) ($row['severity'] ?? '')),
            'message'   => (string) ($row['message'] ?? ''),
        ];
    }
    return [200, ['count' => count($logs), 'logs' => $logs]];
}

/** @return array{0: int, 1: string} */
function cortex_ack_action(string $action, string $hash, string $note = ''): array
{
    $cfg = cortex_config();
    $hash = trim($hash);
    if ($hash === '' || !preg_match('/^[a-zA-Z0-9._:-]{4,128}$/', $hash)) {
        return [400, 'Invalid Cortex signature hash'];
    }
    $note = trim($note);
    if (strlen($note) > 2000) {
        $note = substr($note, 0, 2000);
    }
    $isAck = $action === 'cortex_ack';
    $path = $isAck ? '/api/errors/ack' : '/api/errors/unack';
    $payload = ['signature_hash' => $hash];
    if ($note !== '') {
        $payload[$isAck ? 'notes' : 'reason'] = $note;
    }
    [$status, $res] = cortex_request($cfg, 'POST', $path, $payload, true);
    $shortHash = substr($hash, 0, 16);
    if ($status !== 200) {
        audit("action=$action signature=$shortHash result=error");
        return [$status, is_string($res) ? $res : 'Cortex request failed'];
    }
    invalidate_cortex_cache();
    audit("action=$action signature=$shortHash result=ok");
    return [200, $isAck ? "Cortex issue $shortHash acknowledged" : "Cortex issue $shortHash unacknowledged"];
}

/** @return array{0: int, 1: string} */
function cortex_ack_bulk_action(array $hashes, string $note = ''): array
{
    $cfg = cortex_config();
    if (!$cfg['enabled']) {
        return [400, 'Cortex integration is not configured'];
    }
    if (!$cfg['can_ack']) {
        return [400, 'Cortex admin_token is not configured'];
    }
    $clean = [];
    foreach ($hashes as $h) {
        if (!is_string($h)) {
            continue;
        }
        $h = trim($h);
        if ($h !== '' && preg_match('/^[a-zA-Z0-9._:-]{4,128}$/', $h)) {
            $clean[$h] = true;
        }
    }
    $list = array_keys($clean);
    if (!$list || count($list) > 100) {
        return [400, 'Select 1 to 100 Cortex issues to acknowledge'];
    }
    $note = trim($note);
    if (strlen($note) > 2000) {
        $note = substr($note, 0, 2000);
    }
    $ok = 0;
    $failed = 0;
    $lastErr = '';
    foreach ($list as $hash) {
        $payload = ['signature_hash' => $hash];
        if ($note !== '') {
            $payload['notes'] = $note;
        }
        [$st, $res] = cortex_request($cfg, 'POST', '/api/errors/ack', $payload, true);
        if ($st === 200) {
            $ok++;
        } else {
            $failed++;
            $lastErr = is_string($res) ? $res : "HTTP $st";
        }
    }
    if ($ok > 0) {
        invalidate_cortex_cache();
    }
    $total = count($list);
    audit("action=cortex_ack_bulk total=$total ok=$ok failed=$failed result=" . ($ok > 0 ? 'ok' : 'error'));
    if ($ok === 0) {
        return [502, $lastErr !== '' ? $lastErr : 'Failed to acknowledge Cortex issues'];
    }
    $msg = "Acknowledged $ok Cortex issue" . ($ok === 1 ? '' : 's');
    if ($failed > 0) {
        $msg .= " ($failed failed)";
    }
    return [200, $msg];
}
