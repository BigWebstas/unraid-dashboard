<?php
// Run on your own machine in a terminal: php tools/setup-login.php
// Writes the password hash and a new authenticator secret into app/config.php.
declare(strict_types=1);
if (PHP_SAPI !== 'cli') {
    exit;
}
$file = __DIR__ . '/../app/config.php';
if (!is_file($file)) {
    copy(__DIR__ . '/../app/config.example.php', $file);
    chmod($file, 0600);
}
function hidden(string $prompt): string
{
    echo $prompt;
    shell_exec('stty -echo');
    $v = rtrim((string) fgets(STDIN), "\r\n");
    shell_exec('stty echo');
    echo "\n";
    return $v;
}
$pass = hidden('New password (14+ characters): ');
if (strlen($pass) < 14 || $pass !== hidden('Repeat it: ')) {
    fwrite(STDERR, "Too short or the entries differ. Nothing changed.\n");
    exit(1);
}
$secret = '';
for ($i = 0; $i < 32; $i++) {
    $secret .= 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[random_int(0, 31)];
}
$text = file_get_contents($file);
foreach (['password_hash' => password_hash($pass, PASSWORD_BCRYPT, ['cost' => 12]), 'totp_secret' => $secret] as $k => $v) {
    $text = preg_replace_callback("/('$k'\\s*=>\\s*)'[^']*'/", fn($m) => $m[1] . "'" . $v . "'", $text, 1, $n);
    if ($n !== 1) {
        fwrite(STDERR, "Could not find $k in config.php. Nothing changed.\n");
        exit(1);
    }
}
file_put_contents($file, $text);
echo "Saved to app/config.php.\n\nAdd this to your authenticator app (manual entry, time-based):\n  Account: Unraid dashboard\n  Key:     $secret\n";
