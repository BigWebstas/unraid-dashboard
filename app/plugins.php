<?php
declare(strict_types=1);
require_once __DIR__ . '/unraid.php';

/*
 * Updating Unraid plugins. A plugin installs with root access, so the only addresses ever sent to
 * a server are the ones listed for it in config.php ('plugin_urls'); the browser just names a plugin.
 * Needs the API key permissions Config: Read and Config: Update.
 */

const PLUGIN_PERMISSION_HINT = 'The API key needs the Config: Read and Config: Update permissions';
const PLUGIN_OUTPUT_LINES = 200;

/** A server's approved plugins as name => .plg address, from "name address" lines or an array. */
function plugin_urls(string $key): array
{
    $list = config()['plugin_urls'][$key] ?? [];
    if (is_string($list)) {
        $pairs = [];
        foreach (preg_split('/\R/', $list) as $line) {
            $parts = preg_split('/\s+/', trim($line));
            if (count($parts) === 2) {
                $pairs[$parts[0]] = $parts[1];
            }
        }
        $list = $pairs;
    }
    $out = [];
    foreach (is_array($list) ? $list : [] as $name => $url) {
        // Plain http would let anyone on the way swap in their own installer.
        if (is_string($url) && !preg_match('/\s/', $url) && strtolower((string) parse_url($url, PHP_URL_SCHEME)) === 'https'
            && str_ends_with(strtolower((string) parse_url($url, PHP_URL_PATH)), '.plg')) {
            $out[strtolower((string) $name)] = $url;
        }
    }
    return $out;
}

/** Plugins Unraid has announced a new version of: name => newest version and its notification ids. */
function plugin_update_notices(array $notifications): array
{
    $out = [];
    foreach ($notifications as $n) {
        if (!preg_match('/^Plugin - (.+?) \[([^\]]+)\]$/', trim((string) ($n['title'] ?? '')), $m)
            || stripos((string) ($n['subject'] ?? ''), 'Version update') === false) {
            continue;
        }
        $key = strtolower($m[1]);
        $found = $out[$key] ?? ['name' => $m[1], 'version' => $m[2], 'ids' => []];
        if (strnatcmp($m[2], $found['version']) > 0) {
            $found['version'] = $m[2];
        }
        $found['ids'][] = (string) ($n['id'] ?? '');
        $out[$key] = $found;
    }
    return $out;
}

/** Add each server's pending plugin updates to its status. */
function attach_plugin_updates(array $status): array
{
    foreach ($status as &$s) {
        $urls = plugin_urls((string) $s['key']);
        $updates = [];
        foreach (plugin_update_notices($s['sections']['notifications']['list'] ?? []) as $key => $u) {
            $updates[] = ['name' => $u['name'], 'version' => $u['version'], 'updatable' => isset($urls[$key])];
        }
        usort($updates, fn($a, $b) => strcasecmp($a['name'], $b['name']));
        $s['plugin_updates'] = $updates;
    }
    unset($s);
    return $status;
}

function plugin_error(string $error): array
{
    return [502, str_contains($error, 'Forbidden') ? PLUGIN_PERMISSION_HINT : $error];
}

/** Start installing the approved address of a plugin: [200, ['operation' => id]] or [status, message]. */
function plugin_update(array $server, string $key, string $name): array
{
    $url = plugin_urls($key)[strtolower($name)] ?? null;
    if ($url === null) {
        return [400, 'No approved address is listed for this plugin'];
    }
    // Also proves progress can be read before anything is changed.
    $r = gql($server, '{ pluginInstallOperations { status } }', [], 20);
    if ($r['error'] || !is_array($r['data']['pluginInstallOperations'] ?? null)) {
        return plugin_error($r['error'] ?? 'Could not check for running installs');
    }
    if (in_array('RUNNING', array_column($r['data']['pluginInstallOperations'], 'status'), true)) {
        return [409, 'Another plugin install is already running on this server'];
    }
    // Not forced, so Unraid refuses to install the same or an older version.
    $r = gql($server, 'mutation($input: InstallPluginInput!) { unraidPlugins { installPlugin(input: $input) { id status } } }',
        ['input' => ['url' => $url, 'name' => $name, 'forced' => false]], 30);
    $id = $r['data']['unraidPlugins']['installPlugin']['id'] ?? null;
    audit("action=plugin_update server={$server['name']} plugin=$name url=$url result=" . ($r['error'] ?? ($id ? 'started' : 'no operation')));
    if ($r['error'] || !is_string($id)) {
        return plugin_error($r['error'] ?? 'The server did not start the install');
    }
    return [200, ['operation' => $id]];
}

/** Progress of a started update. Dismisses the update notices once it has succeeded. */
function plugin_status(array $server, string $key, string $name, string $operation): array
{
    $url = plugin_urls($key)[strtolower($name)] ?? null;
    if ($url === null || $operation === '' || strlen($operation) > 100) {
        return [400, 'Bad request'];
    }
    $r = gql($server, 'query($id: ID!) { pluginInstallOperation(operationId: $id) { url status output } }', ['id' => $operation], 20);
    if ($r['error'] || !$r['reachable']) {
        return plugin_error($r['error'] ?? 'Unreachable');
    }
    $op = $r['data']['pluginInstallOperation'] ?? null;
    if (!is_array($op)) {
        // The server forgets operations after a while, or when its API restarts.
        return [200, ['status' => 'UNKNOWN', 'output' => []]];
    }
    if (rawurldecode((string) ($op['url'] ?? '')) !== rawurldecode($url)) {
        return [400, 'That operation is for a different plugin'];
    }
    $status = (string) ($op['status'] ?? 'UNKNOWN');
    if ($status === 'SUCCEEDED') {
        $list = gql($server, '{ notifications { list(filter: { type: UNREAD, offset: 0, limit: 100 }) { id title subject } } }', [], 20);
        $ids = plugin_update_notices($list['data']['notifications']['list'] ?? [])[strtolower($name)]['ids'] ?? [];
        if ($ids) {
            gql($server, 'mutation($ids: [PrefixedID!]!) { archiveNotifications(ids: $ids) { unread { total } } }', ['ids' => $ids], 20);
        }
        invalidate_status_cache(true);
    }
    return [200, ['status' => $status, 'output' => array_slice($op['output'] ?? [], -PLUGIN_OUTPUT_LINES)]];
}
