<?php
declare(strict_types=1);
require_once __DIR__ . '/ldap.php';

function config(): array
{
    static $c = null;
    if ($c === null) {
        $file = getenv('UNRAID_DASH_CONFIG') ?: __DIR__ . '/config.php';
        if (!is_file($file)) {
            fail(500, 'Not configured');
        }
        $c = require $file;
    }
    return $c;
}

function fail(int $status, string $message): never
{
    http_response_code($status);
    header('Content-Type: application/json');
    echo json_encode(['error' => $message]);
    exit;
}

function is_https(): bool
{
    return !empty($_SERVER['HTTPS']) && strtolower((string) $_SERVER['HTTPS']) !== 'off';
}

function embed_config(): array
{
    $user = config()['embed'] ?? [];
    $user = is_array($user) ? $user : [];
    $token = trim((string) ($user['token'] ?? ''));
    $rawAncestors = is_array($user['frame_ancestors'] ?? null) ? $user['frame_ancestors'] : [];
    $ancestors = [];
    foreach ($rawAncestors as $origin) {
        if (is_string($origin) && preg_match('#^https?://[a-zA-Z0-9._-]+(?::\d{1,5})?$#', trim($origin))) {
            $ancestors[] = trim($origin);
        }
    }
    return [
        'token'           => $token,
        // Require a strong token (>= 32 chars) to enable token-based iframe auth.
        'enabled'         => strlen($token) >= 32,
        'read_only'       => (bool) ($user['read_only'] ?? false),
        'frame_ancestors' => array_values(array_unique($ancestors)),
    ];
}

/** Extract token from X-Auth-Token header, Authorization: Bearer header, or (for index.php GET) ?token=. */
function request_embed_token(bool $allowQuery = false): string
{
    $hdr = trim((string) ($_SERVER['HTTP_X_AUTH_TOKEN'] ?? ''));
    if ($hdr !== '') {
        return $hdr;
    }
    $auth = trim((string) ($_SERVER['HTTP_AUTHORIZATION'] ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? ''));
    if (preg_match('/^Bearer\s+(\S+)$/i', $auth, $m)) {
        return $m[1];
    }
    if ($allowQuery && $_SERVER['REQUEST_METHOD'] === 'GET' && is_string($_GET['token'] ?? null)) {
        return trim($_GET['token']);
    }
    return '';
}

/**
 * Validate a presented embed token with constant-time comparison and the shared lockout state.
 * Returns null if no token was presented, true if valid, false if invalid/locked.
 */
function check_embed_token(bool $allowQuery = false): ?bool
{
    $presented = request_embed_token($allowQuery);
    if ($presented === '') {
        return null;
    }
    $emb = embed_config();
    $ip = $_SERVER['REMOTE_ADDR'] ?? '-';
    $status = with_state(function (array &$s) use ($emb, $presented, $ip): string {
        $now = time();
        $s['fails'] = array_values(array_filter($s['fails'], fn($f) => $now - $f[0] < 900));
        $mine = count(array_filter($s['fails'], fn($f) => $f[1] === $ip));
        if ($mine >= 5 || count($s['fails']) >= 30) {
            return 'locked';
        }
        if ($emb['enabled'] && hash_equals($emb['token'], $presented)) {
            return 'ok';
        }
        $s['fails'][] = [$now, $ip];
        return 'bad';
    });
    if ($status !== 'ok') {
        audit("embed_auth $status");
        return false;
    }
    return true;
}

/** Token for the read-only status summary (Home Assistant sensors). Separate from the embed token. */
function summary_token(): string
{
    $t = trim((string) (config()['summary']['token'] ?? ''));
    return strlen($t) >= 32 ? $t : '';
}

/** Validate a summary token against the shared lockout state. */
function check_summary_token(): bool
{
    $presented = request_embed_token(false);
    if ($presented === '' || summary_token() === '') {
        return false;
    }
    $ip = $_SERVER['REMOTE_ADDR'] ?? '-';
    $status = with_state(function (array &$s) use ($presented, $ip): string {
        $now = time();
        $s['fails'] = array_values(array_filter($s['fails'], fn($f) => $now - $f[0] < 900));
        $mine = count(array_filter($s['fails'], fn($f) => $f[1] === $ip));
        if ($mine >= 5 || count($s['fails']) >= 30) {
            return 'locked';
        }
        if (hash_equals(summary_token(), $presented)) {
            return 'ok';
        }
        $s['fails'][] = [$now, $ip];
        return 'bad';
    });
    if ($status !== 'ok') {
        audit("summary_auth $status");
    }
    return $status === 'ok';
}

/** Security headers, HTTPS enforcement and a hardened session. Call first in every entry point. */
function boot(): void
{
    ini_set('display_errors', '0');
    $c = config();
    $secure = $c['require_https'] ?? true;
    if ($secure && !is_https()) {
        fail(403, 'HTTPS required');
    }
    $emb = embed_config();
    $ancestors = $emb['frame_ancestors'];
    $framePolicy = $ancestors ? "frame-ancestors 'self' " . implode(' ', $ancestors) : "frame-ancestors 'none'";
    header("Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; manifest-src 'self'; form-action 'self'; $framePolicy; base-uri 'none'");
    header('X-Content-Type-Options: nosniff');
    if (!$ancestors) {
        header('X-Frame-Options: DENY');
    }
    header('Referrer-Policy: no-referrer');
    header('Cache-Control: no-store');
    header('X-Robots-Tag: noindex, nofollow');
    if ($secure) {
        header('Strict-Transport-Security: max-age=31536000');
    }
    ini_set('session.use_strict_mode', '1');
    ini_set('session.use_only_cookies', '1');
    session_name($secure ? '__Host-unraid' : 'unraid');
    session_set_cookie_params(['lifetime' => 0, 'path' => '/', 'secure' => $secure, 'httponly' => true, 'samesite' => 'Strict']);
    // PHP's shared temp folder is often not writable by a site's own app pool.
    $sessions = data_path('sessions');
    if (!is_dir($sessions) && !@mkdir($sessions, 0700)) {
        fail(500, 'Data directory is not writable');
    }
    session_save_path($sessions);
    ini_set('session.gc_probability', '1');
    ini_set('session.gc_divisor', '100');
    ini_set('session.gc_maxlifetime', (string) (($c['max_hours'] ?? 168) * 3600));
    if (!session_start()) {
        fail(500, 'Could not start a session');
    }
}

function logged_in(): bool
{
    if (empty($_SESSION['user'])) {
        return false;
    }
    $c = config();
    $now = time();
    $auth = is_string($_SESSION['auth'] ?? null) ? $_SESSION['auth'] : 'local';
    // A changed password, TOTP secret, or LDAP config ends existing sessions.
    $expired = $now - $_SESSION['seen'] > ($c['idle_minutes'] ?? 1440) * 60
        || $now - $_SESSION['since'] > ($c['max_hours'] ?? 168) * 3600
        || !hash_equals((string) ($_SESSION['stamp'] ?? ''), credential_stamp($auth));
    if ($expired) {
        $_SESSION = [];
        return false;
    }
    return true;
}

function credential_stamp(string $auth = 'local'): string
{
    if ($auth === 'ldap') {
        $l = ldap_config();
        return hash('sha256', implode('|', [
            'ldap',
            $l['enabled'] ? '1' : '0',
            $l['url'],
            $l['base_dn'],
            $l['allowed_group'],
            $l['upn_suffix'],
            $l['domain_netbios'],
        ]));
    }
    return hash('sha256', config()['password_hash'] . '|' . config()['totp_secret']);
}

function csrf_token(): string
{
    return $_SESSION['csrf'] ??= bin2hex(random_bytes(32));
}

function csrf_ok(?string $token): bool
{
    return !empty($_SESSION['csrf']) && is_string($token) && hash_equals($_SESSION['csrf'], $token);
}

function data_path(string $name): string
{
    $dir = config()['data_dir'];
    if (!is_dir($dir) && !@mkdir($dir, 0700, true)) {
        fail(500, 'Data directory is not writable');
    }
    return $dir . '/' . $name;
}

// The .php suffix plus exit guard keeps data files unreadable even if one is ever served.
const DATA_GUARD = "<?php exit; ?>\n";
// Records that cannot be rebuilt. Sign-in state is left out so a restore never rewinds it.
const BACKED_UP_FILES = ['metrics-history.php', 'metrics-hourly.php', 'availability.php', 'capacity.php',
    'disk-trends.php', 'smart-state.php', 'alert-state.php', 'ai-triage.php', 'latest-brief.php'];

/** Contents of a data file, or null if it is cut short or otherwise damaged. */
function decode_data(string $raw): ?array
{
    if (!str_starts_with($raw, DATA_GUARD)) {
        return null;
    }
    $data = json_decode(substr($raw, strlen(DATA_GUARD)), true);
    return is_array($data) ? $data : null;
}

/** Lock a data file through a companion file, which stays put while the data file is swapped. */
function data_lock(string $name, int $mode): mixed
{
    $h = @fopen(data_path("$name.lock"), 'c');
    return $h && flock($h, $mode) ? $h : false;
}

/**
 * Replace a file in one step: write a complete temporary copy, then rename it over the original.
 * A crash or full disk part way through leaves the original untouched.
 */
function atomic_write(string $path, string $body): bool
{
    $tmp = $path . '.' . bin2hex(random_bytes(6)) . '.tmp.php';
    $h = @fopen($tmp, 'x');
    if (!$h) {
        return false;
    }
    $ok = @fwrite($h, $body) === strlen($body) && fflush($h);
    if ($ok && function_exists('fsync')) {
        $ok = @fsync($h);
    }
    $ok = fclose($h) && $ok;
    if (!$ok) {
        @unlink($tmp);
        return false;
    }
    // On Windows a virus scanner or indexer can hold the target open for a moment.
    for ($try = 0; $try < 10; $try++) {
        if (@rename($tmp, $path)) {
            return true;
        }
        usleep(20000);
    }
    // Still blocked: writing in place beats losing the update.
    $ok = @file_put_contents($path, $body) === strlen($body);
    @unlink($tmp);
    audit('data_swap_failed file=' . basename($path) . ' result=' . ($ok ? 'written_in_place' : 'error'));
    return $ok;
}

function backup_path(string $name): string
{
    $dir = data_path('backup');
    if (!is_dir($dir)) {
        @mkdir($dir, 0700);
    }
    return "$dir/$name";
}

/** Keep one copy per file, taken from the last good contents before each day's first write. */
function backup_daily(string $name, string $raw): void
{
    $copy = backup_path($name);
    clearstatcache(true, $copy);
    if (is_file($copy) && date('Y-m-d', (int) filemtime($copy)) === date('Y-m-d')) {
        return;
    }
    atomic_write($copy, $raw);
    // Sweep up temporary files left by interrupted writes.
    foreach (glob(data_path($name) . '.*.tmp.php') ?: [] as $stray) {
        if (time() - (int) @filemtime($stray) > 3600) {
            @unlink($stray);
        }
    }
}

function backup_data(string $name): ?array
{
    if (!in_array($name, BACKED_UP_FILES, true) || !is_file(backup_path($name))) {
        return null;
    }
    return decode_data((string) @file_get_contents(backup_path($name)));
}

/** Read-modify-write a guarded JSON file in app/data under an exclusive lock. Fails closed if unwritable. */
function with_data_file(string $name, array $default, callable $fn): mixed
{
    $path = data_path($name);
    $lock = data_lock($name, LOCK_EX);
    clearstatcache(true, $path);
    // An existing file that cannot be read must not be mistaken for an empty one.
    $raw = is_file($path) ? @file_get_contents($path) : null;
    if (!$lock || $raw === false) {
        fail(500, 'Data directory is not writable');
    }
    $state = $raw === null ? null : decode_data($raw);
    if ($raw !== null && $state === null) {
        // Keep the damaged file for inspection, then carry on from the backup if there is one.
        @copy($path, preg_replace('/\.php$/', '', $path) . '.damaged.php');
        $state = backup_data($name);
        audit(($state === null ? 'data_reset' : 'data_restored') . " file=$name");
    } elseif ($state !== null && in_array($name, BACKED_UP_FILES, true)) {
        backup_daily($name, $raw);
    }
    $state = $state ?: $default;
    $result = $fn($state);
    $json = json_encode($state, JSON_INVALID_UTF8_SUBSTITUTE);
    if ($json === false || !atomic_write($path, DATA_GUARD . $json)) {
        fail(500, 'Data directory is not writable');
    }
    fclose($lock);
    return $result;
}

/** Read a guarded JSON file in app/data without writing. A damaged file is read from its backup. */
function read_data_file(string $name, array $default = []): array
{
    $path = data_path($name);
    if (!is_file($path)) {
        return $default;
    }
    $lock = data_lock($name, LOCK_SH);
    if (!$lock) {
        return $default;
    }
    $raw = @file_get_contents($path);
    $data = $raw === false ? null : (decode_data($raw) ?? backup_data($name));
    fclose($lock);
    return $data ?? $default;
}

/** Read-modify-write the auth state under an exclusive lock. Fails closed if it cannot be written. */
function with_state(callable $fn): mixed
{
    return with_data_file('auth-state.php', ['fails' => [], 'counter' => 0], $fn);
}

function alert_config(): array
{
    $defaults = [
        'cpu_warn'           => 85,
        'cpu_crit'           => 95,
        'cpu_temp_warn'      => 80, // °C; 0 turns the level off
        'cpu_temp_crit'      => 90,
        'mem_warn'           => 85,
        'mem_crit'           => 95,
        'disk_temp_warn'     => 45,
        'disk_temp_crit'     => 55,
        'cache_temp_warn'    => 55,
        'cache_temp_crit'    => 65,
        'array_warn'         => 85,
        'array_crit'         => 95,
        'parity_max_age_days' => 35, // warn when the last completed parity check is older; 0 turns it off
        'disk_temp_rise'     => 8,  // °C above a drive's previous 14-day high; 0 turns it off
        'cooldown_minutes'   => 30,
        'quiet_hours'        => '', // e.g. '23:00-07:00' suppresses warn webhooks overnight (crit still fires)
        'ai_filter_webhooks' => true,
        'webhooks'           => [],
    ];
    $user = config()['alerts'] ?? [];
    return array_merge($defaults, is_array($user) ? $user : []);
}

function curl_apply_tls(CurlHandle $h, bool $verify = true): void
{
    if (!$verify) {
        curl_setopt($h, CURLOPT_SSL_VERIFYPEER, false);
        curl_setopt($h, CURLOPT_SSL_VERIFYHOST, 0);
        return;
    }
    curl_setopt($h, CURLOPT_SSL_VERIFYPEER, true);
    curl_setopt($h, CURLOPT_SSL_VERIFYHOST, 2);
    $ca = trim((string) (config()['ca_bundle'] ?? ''));
    if ($ca !== '' && is_file($ca)) {
        curl_setopt($h, CURLOPT_CAINFO, $ca);
        return;
    }
    $localCa = __DIR__ . '/ca-bundle.crt';
    if (is_file($localCa)) {
        curl_setopt($h, CURLOPT_CAINFO, $localCa);
        return;
    }
    // Windows IIS PHP often ships without curl.cainfo configured; use Windows' CA store if available.
    if (PHP_OS_FAMILY === 'Windows' && !ini_get('curl.cainfo') && !ini_get('openssl.cafile') && defined('CURLSSLOPT_NATIVE_CA')) {
        curl_setopt($h, CURLOPT_SSL_OPTIONS, CURLSSLOPT_NATIVE_CA);
    }
}

function ai_config(): array
{
    $user = config()['ai'] ?? [];
    $user = is_array($user) ? $user : [];
    $provider = strtolower(trim((string) ($user['provider'] ?? '')));
    $apiKey = trim((string) ($user['api_key'] ?? ''));
    $defaultModel = match ($provider) {
        'gemini' => 'gemini-2.5-flash',
        'claude' => 'claude-sonnet-4-5',
        default  => '',
    };
    $model = trim((string) ($user['model'] ?? '')) ?: $defaultModel;
    $baseUrl = rtrim(trim((string) ($user['base_url'] ?? '')), '/');
    $enabled = in_array($provider, ['gemini', 'claude'], true) && $apiKey !== '' && $model !== '';
    return [
        'provider'    => $provider,
        'api_key'     => $apiKey,
        'model'       => $model,
        'base_url'    => $baseUrl,
        'enabled'     => $enabled,
        'auto_triage' => $enabled && (bool) ($user['auto_triage'] ?? true),
        'auto_suggest' => $enabled && (bool) ($user['auto_suggest'] ?? true),
        // Minutes a passing kind of alert (a container restart, a CPU spike) must last before AI is asked.
        'suggest_after' => max(0, (int) ($user['suggest_after'] ?? 10)),
        // Gemini 2.5 Flash thinking is off unless asked for: it is billed as output and these answers are short.
        'thinking'    => ($user['thinking'] ?? false) === true,
        // Off unless asked for: logs can hold secrets that redaction misses.
        'include_logs' => $enabled && ($user['include_logs'] ?? false) === true,
    ];
}

function cortex_config(): array
{
    $user = config()['cortex'] ?? [];
    $user = is_array($user) ? $user : [];
    $rawUrl = rtrim(trim((string) ($user['url'] ?? '')), '/');
    $url = preg_match('#^https?://#i', $rawUrl) ? $rawUrl : '';
    $apiToken = trim((string) ($user['api_token'] ?? ''));
    $adminToken = trim((string) ($user['admin_token'] ?? ''));
    $rawPublic = rtrim(trim((string) ($user['public_url'] ?? '')), '/');
    $publicUrl = preg_match('#^https?://#i', $rawPublic) ? $rawPublic : $url;
    $limit = is_numeric($user['limit'] ?? null) ? max(1, min(500, (int) $user['limit'])) : 50;
    $enabled = $url !== '' && $apiToken !== '';
    return [
        'enabled'     => $enabled,
        'can_ack'     => $enabled && $adminToken !== '',
        'url'         => $url,
        'public_url'  => $enabled ? $publicUrl : '',
        'api_token'   => $apiToken,
        'admin_token' => $adminToken,
        'verify_tls'  => ($user['verify_tls'] ?? true) !== false,
        'limit'       => $limit,
    ];
}

function audit(string $event): void
{
    $line = gmdate('c') . ' ' . ($_SERVER['REMOTE_ADDR'] ?? '-') . ' ' . str_replace(["\r", "\n"], ' ', $event) . "\n";
    $file = data_path('audit.log.php');
    if (!is_file($file)) {
        @file_put_contents($file, "<?php exit; ?>\n", LOCK_EX);
    }
    @file_put_contents($file, $line, FILE_APPEND | LOCK_EX);
    // Keep audit log bounded (~2,000 entries) if it grows past 512 KB.
    if ((@filesize($file) ?: 0) > 524288) {
        $lines = @file($file, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES);
        if (is_array($lines)) {
            $body = array_values(array_filter($lines, fn($l) => !str_starts_with($l, '<?php')));
            $kept = array_slice($body, -2000);
            @file_put_contents($file, "<?php exit; ?>\n" . implode("\n", $kept) . "\n", LOCK_EX);
        }
    }
}

/** Return the most recent audit log entries, newest first. */
function read_audit_log(int $limit = 200): array
{
    $limit = max(10, min(500, $limit));
    $file = data_path('audit.log.php');
    if (!is_file($file)) {
        return [];
    }
    $lines = @file($file, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES);
    if (!is_array($lines)) {
        return [];
    }
    $entries = [];
    foreach (array_reverse($lines) as $line) {
        if (str_starts_with($line, '<?php')) {
            continue;
        }
        $parts = explode(' ', $line, 3);
        $entries[] = [
            'time'  => $parts[0] ?? '',
            'ip'    => $parts[1] ?? '-',
            'event' => $parts[2] ?? $line,
        ];
        if (count($entries) >= $limit) {
            break;
        }
    }
    return $entries;
}

function base32_decode_str(string $s): string
{
    $bits = '';
    foreach (str_split(rtrim(strtoupper(str_replace(' ', '', $s)), '=')) as $ch) {
        $v = strpos('ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', $ch);
        if ($v === false) {
            return '';
        }
        $bits .= str_pad(decbin($v), 5, '0', STR_PAD_LEFT);
    }
    $out = '';
    foreach (str_split($bits, 8) as $byte) {
        if (strlen($byte) === 8) {
            $out .= chr(bindec($byte));
        }
    }
    return $out;
}

/** RFC 6238 code for one 30-second counter. */
function totp(string $secret, int $counter): string
{
    $h = hash_hmac('sha1', pack('J', $counter), base32_decode_str($secret), true);
    $o = ord($h[19]) & 0x0f;
    $n = unpack('N', substr($h, $o, 4))[1] & 0x7fffffff;
    return str_pad((string) ($n % 1000000), 6, '0', STR_PAD_LEFT);
}

/** Returns null on success, otherwise the message to show. */
function attempt_login(string $user, string $password, string $code): ?string
{
    $c = config();
    $ldap = ldap_config();
    $localReady = !empty($c['password_hash']) && strlen(base32_decode_str($c['totp_secret'] ?? '')) >= 16;
    if (!$localReady && !$ldap['enabled']) {
        return 'Login is not set up. Run tools/setup-login.php.';
    }
    $userTrim = trim($user);
    // The local break-glass username always authenticates locally with TOTP so LDAP can never bypass 2FA for it.
    $isLocalUser = $localReady && is_string($c['username'] ?? null) && $c['username'] !== '' && hash_equals($c['username'], $userTrim);
    $useLdap = $ldap['enabled'] && !$isLocalUser;
    $ip = $_SERVER['REMOTE_ADDR'] ?? '-';

    if ($useLdap) {
        $locked = with_state(function (array &$s) use ($ip): bool {
            $now = time();
            $s['fails'] = array_values(array_filter($s['fails'], fn($f) => $now - $f[0] < 900));
            $mine = count(array_filter($s['fails'], fn($f) => $f[1] === $ip));
            return $mine >= 5 || count($s['fails']) >= 30;
        });
        if ($locked) {
            audit('login locked method=ldap user=' . substr($userTrim, 0, 40));
            return 'Too many failed attempts. Try again in 15 minutes.';
        }
        $res = ldap_authenticate($userTrim, $password);
        if (!$res['ok']) {
            with_state(function (array &$s) use ($ip): void {
                $now = time();
                $s['fails'] = array_values(array_filter($s['fails'], fn($f) => $now - $f[0] < 900));
                $s['fails'][] = [$now, $ip];
            });
            $reason = $res['reason'] ?: 'bad';
            audit("login $reason method=ldap user=" . substr($userTrim, 0, 40));
            return 'Sign-in failed.';
        }
        session_regenerate_id(true);
        $_SESSION = [
            'user'  => $res['user'],
            'auth'  => 'ldap',
            'since' => time(),
            'seen'  => time(),
            'stamp' => credential_stamp('ldap'),
        ];
        audit('login ok method=ldap user=' . substr($res['user'], 0, 40));
        return null;
    }

    if (!$localReady) {
        return 'Sign-in failed.';
    }
    $result = with_state(function (array &$s) use ($c, $userTrim, $password, $code, $ip) {
        $now = time();
        $s['fails'] = array_values(array_filter($s['fails'], fn($f) => $now - $f[0] < 900));
        $mine = count(array_filter($s['fails'], fn($f) => $f[1] === $ip));
        if ($mine >= 5 || count($s['fails']) >= 30) {
            return 'locked';
        }
        $passOk = password_verify($password, $c['password_hash']);
        $userOk = hash_equals($c['username'], $userTrim);
        $matched = 0;
        $step = intdiv($now, 30);
        foreach ([$step - 1, $step, $step + 1] as $n) {
            if ($n > $s['counter'] && hash_equals(totp($c['totp_secret'], $n), $code)) {
                $matched = $n;
            }
        }
        if ($passOk && $userOk && $matched) {
            $s['counter'] = $matched; // a code works once
            return 'ok';
        }
        $s['fails'][] = [$now, $ip];
        return 'bad';
    });
    if ($result !== 'ok') {
        audit("login $result user=" . substr($userTrim, 0, 40));
        return $result === 'locked' ? 'Too many failed attempts. Try again in 15 minutes.' : 'Sign-in failed.';
    }
    session_regenerate_id(true);
    $_SESSION = [
        'user'  => $userTrim,
        'auth'  => 'local',
        'since' => time(),
        'seen'  => time(),
        'stamp' => credential_stamp('local'),
    ];
    audit("login ok user=$userTrim");
    return null;
}
