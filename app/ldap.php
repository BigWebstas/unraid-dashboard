<?php
declare(strict_types=1);

/**
 * Active Directory / LDAP authentication helper (requires PHP ext-ldap).
 * Uses direct user UPN/DOMAIN\user bind and (optionally) AD nested group membership search.
 */

function ldap_config(): array
{
    $user = config()['ldap'] ?? [];
    $user = is_array($user) ? $user : [];
    $rawUrl = trim((string) ($user['url'] ?? ''));
    $url = preg_match('#^ldaps?://[^\s]+$#i', $rawUrl) ? rtrim($rawUrl, '/') : '';
    $enabled = ($user['enabled'] ?? false) === true && $url !== '';
    $timeout = is_numeric($user['timeout'] ?? null) ? max(2, min(30, (int) $user['timeout'])) : 5;
    return [
        'enabled'        => $enabled,
        'url'            => $url,
        'start_tls'      => ($user['start_tls'] ?? false) === true,
        'verify_tls'     => ($user['verify_tls'] ?? true) !== false,
        'upn_suffix'     => ltrim(trim((string) ($user['upn_suffix'] ?? '')), '@'),
        'domain_netbios' => rtrim(trim((string) ($user['domain_netbios'] ?? '')), '\\'),
        'base_dn'        => trim((string) ($user['base_dn'] ?? '')),
        'allowed_group'  => trim((string) ($user['allowed_group'] ?? '')),
        'nested_groups'  => ($user['nested_groups'] ?? true) !== false,
        'timeout'        => $timeout,
    ];
}

/** Escape a value for an RFC 4515 LDAP search filter (works even when ext-ldap is absent). */
function ldap_filter_escape(string $value): string
{
    if (function_exists('ldap_escape')) {
        return ldap_escape($value, '', LDAP_ESCAPE_FILTER);
    }
    $out = '';
    $len = strlen($value);
    for ($i = 0; $i < $len; $i++) {
        $ch = $value[$i];
        $ord = ord($ch);
        if ($ch === '\\' || $ch === '*' || $ch === '(' || $ch === ')' || $ord === 0) {
            $out .= sprintf('\\%02x', $ord);
        } else {
            $out .= $ch;
        }
    }
    return $out;
}

/**
 * Build the bind identity (UPN or DOMAIN\user) and normalized sAMAccountName from login input.
 * Returns null if the username contains disallowed characters.
 *
 * @return array{bind: string, sam: string, upn: string}|null
 */
function ldap_build_identity(string $username, array $cfg): ?array
{
    $u = trim($username);
    if ($u === '' || strlen($u) > 128 || !preg_match('/^[a-zA-Z0-9._@\\\\-]+$/', $u)) {
        return null;
    }
    if (str_contains($u, '@')) {
        [$sam, $domain] = explode('@', $u, 2);
        if ($sam === '' || $domain === '' || str_contains($domain, '@') || str_contains($u, '\\')) {
            return null;
        }
        return ['bind' => $u, 'sam' => $sam, 'upn' => $u];
    }
    if (str_contains($u, '\\')) {
        [$dom, $sam] = explode('\\', $u, 2);
        if ($dom === '' || $sam === '' || str_contains($sam, '\\')) {
            return null;
        }
        $upn = $cfg['upn_suffix'] !== '' ? "$sam@{$cfg['upn_suffix']}" : '';
        return ['bind' => $u, 'sam' => $sam, 'upn' => $upn];
    }
    if ($cfg['upn_suffix'] !== '') {
        $upn = "$u@{$cfg['upn_suffix']}";
        return ['bind' => $upn, 'sam' => $u, 'upn' => $upn];
    }
    if ($cfg['domain_netbios'] !== '') {
        return ['bind' => "{$cfg['domain_netbios']}\\$u", 'sam' => $u, 'upn' => ''];
    }
    return ['bind' => $u, 'sam' => $u, 'upn' => ''];
}

/** Build the Active Directory group membership search filter for an authenticated user. */
function ldap_group_filter(array $ident, array $cfg): string
{
    $samEsc = ldap_filter_escape($ident['sam']);
    $idPart = $ident['upn'] !== ''
        ? '(|(sAMAccountName=' . $samEsc . ')(userPrincipalName=' . ldap_filter_escape($ident['upn']) . '))'
        : '(sAMAccountName=' . $samEsc . ')';
    $groupEsc = ldap_filter_escape($cfg['allowed_group']);
    $memberAttr = $cfg['nested_groups'] ? 'memberOf:1.2.840.113556.1.4.1941:' : 'memberOf';
    return "(&(objectClass=user)$idPart($memberAttr=$groupEsc))";
}

/**
 * Verify credentials against Active Directory / LDAP.
 * Returns ['ok' => bool, 'user' => string, 'reason' => string, 'detail' => string].
 *
 * @return array{ok: bool, user: string, reason: string, detail: string}
 */
function ldap_authenticate(string $username, string $password): array
{
    $cfg = ldap_config();
    if (!$cfg['enabled']) {
        return ['ok' => false, 'user' => '', 'reason' => 'disabled', 'detail' => 'LDAP is disabled'];
    }
    // Never allow empty passwords or NUL bytes (guards against LDAP anonymous/unauthenticated binds).
    if ($password === '' || strlen($password) > 512 || str_contains($password, "\0")) {
        return ['ok' => false, 'user' => '', 'reason' => 'bad_input', 'detail' => 'Empty or invalid password'];
    }
    $ident = ldap_build_identity($username, $cfg);
    if ($ident === null) {
        return ['ok' => false, 'user' => '', 'reason' => 'bad_input', 'detail' => 'Invalid username format'];
    }
    if ($cfg['allowed_group'] !== '' && $cfg['base_dn'] === '') {
        return ['ok' => false, 'user' => '', 'reason' => 'misconfigured', 'detail' => 'ldap.base_dn is required when ldap.allowed_group is set'];
    }

    // Optional test hook (only when explicitly configured in test configs).
    $mock = config()['ldap']['_mock_auth'] ?? null;
    if (is_callable($mock)) {
        return $mock($ident, $password, $cfg);
    }

    if (!extension_loaded('ldap') || !function_exists('ldap_connect')) {
        return ['ok' => false, 'user' => '', 'reason' => 'no_extension', 'detail' => 'PHP ldap extension is not enabled'];
    }

    $tlsMode = $cfg['verify_tls'] ? LDAP_OPT_X_TLS_DEMAND : LDAP_OPT_X_TLS_NEVER;
    @ldap_set_option(null, LDAP_OPT_X_TLS_REQUIRE_CERT, $tlsMode);
    if ($cfg['verify_tls']) {
        $ca = trim((string) (config()['ca_bundle'] ?? ''));
        if ($ca === '' || !is_file($ca)) {
            $localCa = __DIR__ . '/ca-bundle.crt';
            $ca = is_file($localCa) ? $localCa : '';
        }
        if ($ca !== '' && defined('LDAP_OPT_X_TLS_CACERTFILE')) {
            @ldap_set_option(null, LDAP_OPT_X_TLS_CACERTFILE, $ca);
        }
    }

    $conn = @ldap_connect($cfg['url']);
    if (!$conn) {
        return ['ok' => false, 'user' => '', 'reason' => 'connect', 'detail' => 'Could not initialize LDAP connection'];
    }
    @ldap_set_option($conn, LDAP_OPT_PROTOCOL_VERSION, 3);
    @ldap_set_option($conn, LDAP_OPT_REFERRALS, 0);
    @ldap_set_option($conn, LDAP_OPT_NETWORK_TIMEOUT, $cfg['timeout']);
    @ldap_set_option($conn, LDAP_OPT_TIMELIMIT, $cfg['timeout']);
    @ldap_set_option($conn, LDAP_OPT_X_TLS_REQUIRE_CERT, $tlsMode);

    if ($cfg['start_tls'] && str_starts_with(strtolower($cfg['url']), 'ldap://')) {
        if (!@ldap_start_tls($conn)) {
            $err = ldap_error($conn);
            @ldap_unbind($conn);
            return ['ok' => false, 'user' => '', 'reason' => 'starttls', 'detail' => "StartTLS failed: $err"];
        }
    }

    if (!@ldap_bind($conn, $ident['bind'], $password)) {
        $errno = ldap_errno($conn);
        $err = ldap_error($conn);
        @ldap_unbind($conn);
        $reason = $errno === 49 ? 'bad_credentials' : 'bind_error';
        return ['ok' => false, 'user' => '', 'reason' => $reason, 'detail' => "Bind failed ($errno): $err"];
    }

    if ($cfg['allowed_group'] !== '') {
        $filter = ldap_group_filter($ident, $cfg);
        $sr = @ldap_search($conn, $cfg['base_dn'], $filter, ['dn', 'sAMAccountName'], 0, 1, $cfg['timeout']);
        if (!$sr) {
            $err = ldap_error($conn);
            @ldap_unbind($conn);
            return ['ok' => false, 'user' => '', 'reason' => 'search_error', 'detail' => "Group search failed: $err"];
        }
        $entries = @ldap_get_entries($conn, $sr);
        $count = is_array($entries) ? (int) ($entries['count'] ?? 0) : 0;
        if ($count < 1) {
            @ldap_unbind($conn);
            return ['ok' => false, 'user' => '', 'reason' => 'denied_group', 'detail' => 'User is not a member of allowed_group'];
        }
        $samFromAd = is_string($entries[0]['samaccountname'][0] ?? null) ? $entries[0]['samaccountname'][0] : $ident['sam'];
        @ldap_unbind($conn);
        return ['ok' => true, 'user' => $samFromAd, 'reason' => 'ok', 'detail' => 'Authenticated and group verified'];
    }

    @ldap_unbind($conn);
    return ['ok' => true, 'user' => $ident['sam'], 'reason' => 'ok', 'detail' => 'Authenticated'];
}
