<?php
// Interactive CLI diagnostic for Active Directory / LDAP login configuration.
// Usage: php tools/test-ldap.php <username>
declare(strict_types=1);

if (PHP_SAPI !== 'cli') {
    http_response_code(403);
    exit;
}

require __DIR__ . '/../app/lib.php';

$cfg = ldap_config();
echo 'PHP ldap extension: ' . (extension_loaded('ldap') ? 'loaded' : 'NOT LOADED (enable extension=ldap in php.ini)') . "\n";
echo 'LDAP enabled:       ' . ($cfg['enabled'] ? 'yes' : 'no') . "\n";
echo 'URL:                ' . ($cfg['url'] !== '' ? $cfg['url'] : '(not set)') . "\n";
echo 'StartTLS / Verify:  ' . ($cfg['start_tls'] ? 'StartTLS on' : 'StartTLS off') . ' / verify_tls=' . ($cfg['verify_tls'] ? 'true' : 'false') . "\n";
echo 'UPN / NetBIOS:      ' . ($cfg['upn_suffix'] ?: '(none)') . ' / ' . ($cfg['domain_netbios'] ?: '(none)') . "\n";
echo 'Base DN:            ' . ($cfg['base_dn'] ?: '(not set)') . "\n";
echo 'Allowed group:      ' . ($cfg['allowed_group'] ?: '(any valid user)') . ($cfg['allowed_group'] !== '' ? ($cfg['nested_groups'] ? ' [nested]' : ' [direct]') : '') . "\n";

$username = $argv[1] ?? '';
if ($username === '') {
    echo "\nUsage: php tools/test-ldap.php <username>\n";
    exit($cfg['enabled'] && extension_loaded('ldap') ? 0 : 1);
}

$ident = ldap_build_identity($username, $cfg);
if ($ident === null) {
    fwrite(STDERR, "\nInvalid username syntax.\n");
    exit(1);
}
echo "\nResolved bind identity: {$ident['bind']} (sAMAccountName: {$ident['sam']})\n";
if ($cfg['allowed_group'] !== '') {
    echo 'Group filter:           ' . ldap_group_filter($ident, $cfg) . "\n";
}

echo 'Password: ';
$password = '';
if (PHP_OS_FAMILY === 'Windows') {
    $ps = 'powershell -NoProfile -Command "$p = Read-Host -AsSecureString; [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($p))"';
    $password = rtrim((string) shell_exec($ps), "\r\n");
} else {
    system('stty -echo');
    $password = rtrim((string) fgets(STDIN), "\r\n");
    system('stty echo');
    echo "\n";
}

$res = ldap_authenticate($username, $password);
if ($res['ok']) {
    echo "SUCCESS: authenticated as '{$res['user']}' ({$res['detail']})\n";
    exit(0);
}
fwrite(STDERR, "FAILED ({$res['reason']}): {$res['detail']}\n");
exit(1);
