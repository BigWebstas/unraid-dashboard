<?php
// Generate a 64-char embed token for Home Assistant (or other iframe hosts) and write it to app/config.php.
// Usage: php tools/setup-embed.php [--read-only] [https://ha.webstas.net ...]
declare(strict_types=1);
if (PHP_SAPI !== 'cli') {
    exit;
}

$args = array_slice($argv, 1);
$readOnly = false;
$origins = [];
foreach ($args as $a) {
    if ($a === '--read-only') {
        $readOnly = true;
    } elseif (preg_match('#^https?://[a-zA-Z0-9._-]+(?::\d{1,5})?$#', $a)) {
        $origins[] = $a;
    } else {
        fwrite(STDERR, "Ignoring invalid origin (must be http(s)://host[:port]): $a\n");
    }
}

$file = getenv('UNRAID_DASH_CONFIG') ?: __DIR__ . '/../app/config.php';
if (!is_file($file)) {
    fwrite(STDERR, "Missing $file. Run tools/setup-login.php first.\n");
    exit(1);
}

$token = bin2hex(random_bytes(32));
$originsPhp = $origins
    ? implode(', ', array_map(fn($o) => var_export($o, true), array_values(array_unique($origins))))
    : "/* 'https://ha.webstas.net' */";
$roPhp = $readOnly ? 'true' : 'false';

$block = <<<PHP
    'embed' => [
        'token'           => '$token',
        'read_only'       => $roPhp,
        'frame_ancestors' => [$originsPhp],
    ],
PHP;

$text = file_get_contents($file);
if (preg_match("/^\\s*'embed'\\s*=>\\s*\\[.*?^\\s*\\],/ms", $text)) {
    $text = preg_replace("/^\\s*'embed'\\s*=>\\s*\\[.*?^\\s*\\],/ms", $block, $text, 1);
} else {
    $text = preg_replace("/(\\s*'servers'\\s*=>)/", "\n$block\n\n\$1", $text, 1, $count);
    if ($count !== 1) {
        fwrite(STDERR, "Could not locate insertion point in $file. Add the embed block manually:\n$block\n");
        exit(1);
    }
}
file_put_contents($file, $text);

echo "Saved embed token to $file (" . ($readOnly ? 'read-only' : 'full control') . ").\n";
if (!$origins) {
    echo "NOTE: Add your Home Assistant origin to embed.frame_ancestors in app/config.php (e.g. 'https://ha.webstas.net').\n";
}
echo "\nHome Assistant iframe URL:\n  https://unraid.webstas.net/?token=$token\n";
