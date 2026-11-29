<?php
// Generate the read-only summary token (Home Assistant sensors) and write it to app/config.php.
// Usage: php tools/setup-summary.php
declare(strict_types=1);
if (PHP_SAPI !== 'cli') {
    exit;
}

$file = getenv('UNRAID_DASH_CONFIG') ?: __DIR__ . '/../app/config.php';
if (!is_file($file)) {
    fwrite(STDERR, "Missing $file. Run tools/setup-login.php first.\n");
    exit(1);
}

$token = bin2hex(random_bytes(32));
$block = <<<PHP
    'summary' => [
        'token' => '$token',
    ],
PHP;

$text = file_get_contents($file);
$pattern = "/^\\s*'summary'\\s*=>\\s*\\[.*?^\\s*\\],/ms";
if (preg_match($pattern, $text)) {
    $text = preg_replace($pattern, "\n$block", $text, 1);
} else {
    $text = preg_replace("/(\\s*'servers'\\s*=>)/", "\n$block\n\n\$1", $text, 1, $count);
    if ($count !== 1) {
        fwrite(STDERR, "Could not locate insertion point in $file. Add the block manually:\n$block\n");
        exit(1);
    }
}
file_put_contents($file, $text);

echo "Saved the summary token to $file (any earlier one stops working).\n";
echo "\nToken for the X-Auth-Token header:\n  $token\n";
