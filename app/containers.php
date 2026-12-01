<?php
declare(strict_types=1);
require_once __DIR__ . '/unraid.php';

/*
 * Per-container CPU and memory history. The Unraid API only offers container statistics as a
 * GraphQL subscription, so each collection opens a websocket to every reachable server, reads one
 * round of readings and closes it again.
 */

const CONTAINER_STATS_EVERY = 50;      // seconds between collections; the scheduled poll runs each minute
const CONTAINER_STATS_DEADLINE = 5.0;  // longest a collection listens
const CONTAINER_STATS_QUIET = 1.5;     // stop this long after the last new container appeared
const CONTAINER_TOP = 8;               // history is sent for this many leaders per server and measure

/** "172.3MiB" or "37.4MB" as bytes; null when it is not a size. */
function size_bytes(string $text): ?float
{
    if (!preg_match('/^\s*([\d.]+)\s*([kmgtp]?)(i?)b\s*$/i', $text, $m)) {
        return null;
    }
    $power = $m[2] === '' ? 0 : (int) strpos('kmgtp', strtolower($m[2])) + 1;
    return (float) $m[1] * (($m[3] !== '' ? 1024 : 1000) ** $power);
}

/** Both halves of a "used / limit" or "in / out" string. */
function size_pair(string $text): array
{
    $parts = explode('/', $text, 2);
    return [size_bytes($parts[0]), size_bytes($parts[1] ?? '')];
}

/** The container's own part of a prefixed id. The API leaves terminal escape codes in stats ids. */
function stats_container_id(string $id): string
{
    $clean = preg_replace('/\x1b\[[0-9;?]*[A-Za-z]|[\x00-\x1f]/', '', $id);
    $colon = strrpos($clean, ':');
    return trim($colon === false ? $clean : substr($clean, $colon + 1));
}

function ws_frame(int $opcode, string $payload): string
{
    $n = strlen($payload);
    $head = chr(0x80 | $opcode) . ($n < 126 ? chr(0x80 | $n)
        : ($n < 65536 ? chr(0xFE) . pack('n', $n) : chr(0xFF) . pack('J', $n)));
    $mask = random_bytes(4);
    return $head . $mask . ($payload ^ str_pad('', $n, $mask));
}

/** Take one complete frame off the buffer: [final, opcode, payload], or null until more arrives. */
function ws_take(string &$buf): ?array
{
    if (strlen($buf) < 2) {
        return null;
    }
    $a = ord($buf[0]);
    $b = ord($buf[1]);
    $n = $b & 127;
    $at = 2;
    if ($n >= 126) {
        $width = $n === 126 ? 2 : 8;
        if (strlen($buf) < 2 + $width) {
            return null;
        }
        $n = unpack($width === 2 ? 'n' : 'J', substr($buf, 2, $width))[1];
        $at += $width;
    }
    $mask = '';
    if ($b & 128) {
        $mask = substr($buf, $at, 4);
        $at += 4;
    }
    if (strlen($buf) < $at + $n) {
        return null;
    }
    $payload = substr($buf, $at, $n);
    $buf = (string) substr($buf, $at + $n);
    if ($mask !== '' && $n) {
        $payload ^= str_pad('', $n, $mask);
    }
    return [(bool) ($a & 128), $a & 15, $payload];
}

/** Open the websocket and send the upgrade request; null when the server cannot be reached. */
function ws_connect(array $server)
{
    $url = parse_url((string) ($server['ws_url'] ?? $server['url']));
    if (empty($url['host'])) {
        return null;
    }
    $tls = in_array(strtolower($url['scheme'] ?? ''), ['https', 'wss'], true);
    $port = $url['port'] ?? ($tls ? 443 : 80);
    $verify = (bool) ($server['verify_tls'] ?? true);
    $ssl = ['verify_peer' => $verify, 'verify_peer_name' => $verify];
    foreach ([trim((string) (config()['ca_bundle'] ?? '')), __DIR__ . '/ca-bundle.crt'] as $ca) {
        if ($ca !== '' && is_file($ca)) {
            $ssl['cafile'] = $ca;
            break;
        }
    }
    $sock = @stream_socket_client(($tls ? 'tls' : 'tcp') . "://{$url['host']}:$port", $errno, $errstr, 3,
        STREAM_CLIENT_CONNECT, stream_context_create(['ssl' => $ssl]));
    if (!$sock) {
        return null;
    }
    stream_set_timeout($sock, 3);
    $host = $url['host'] . (isset($url['port']) ? ":$port" : '');
    $path = rtrim($url['path'] ?? '', '/') . '/graphql';
    $key = str_replace(["\r", "\n"], '', (string) $server['api_key']);
    fwrite($sock, "GET $path HTTP/1.1\r\nHost: $host\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
        . 'Sec-WebSocket-Key: ' . base64_encode(random_bytes(16)) . "\r\nSec-WebSocket-Version: 13\r\n"
        . "Sec-WebSocket-Protocol: graphql-transport-ws\r\nOrigin: " . ($tls ? 'https' : 'http') . "://$host\r\nx-api-key: $key\r\n\r\n");
    stream_set_blocking($sock, false);
    return $sock;
}

/**
 * Listen to every server at once. Returns, per server key, the latest reading of each container id;
 * a server that could not be subscribed to is left out.
 */
function container_stats_stream(array $servers, array $expected): array
{
    $open = [];
    foreach ($servers as $key => $server) {
        if ($sock = ws_connect($server)) {
            $open[$key] = ['sock' => $sock, 'buf' => '', 'message' => '', 'upgraded' => false, 'seen' => [], 'twice' => [], 'new_at' => null];
        }
    }
    $out = [];
    $deadline = microtime(true) + CONTAINER_STATS_DEADLINE;
    $send = function ($sock, array $message): void {
        @fwrite($sock, ws_frame(1, json_encode($message)));
    };
    $finish = function (string $key) use (&$open, &$out): void {
        if ($open[$key]['seen']) {
            $out[$key] = $open[$key]['seen'];
        }
        @fwrite($open[$key]['sock'], ws_frame(8, pack('n', 1000)));
        fclose($open[$key]['sock']);
        unset($open[$key]);
    };

    while ($open && ($left = $deadline - microtime(true)) > 0) {
        $read = array_map(fn($c) => $c['sock'], array_values($open));
        $write = $except = null;
        if (@stream_select($read, $write, $except, 0, (int) (min($left, 0.2) * 1000000)) === false) {
            break;
        }
        foreach (array_keys($open) as $key) {
            $c = &$open[$key];
            $done = false;
            if (in_array($c['sock'], $read, true)) {
                // TLS hands over one record at a time, so drain whatever is ready.
                while (($chunk = fread($c['sock'], 65536)) !== false && $chunk !== '') {
                    $c['buf'] .= $chunk;
                    if (strlen($c['buf']) > 4000000) {
                        break;
                    }
                }
                $done = feof($c['sock']);
                if (!$c['upgraded'] && ($end = strpos($c['buf'], "\r\n\r\n")) !== false) {
                    if (!preg_match('#^HTTP/1\.1 101#', $c['buf'])) {
                        $done = true;
                    } else {
                        $c['upgraded'] = true;
                        $c['buf'] = (string) substr($c['buf'], $end + 4);
                        $send($c['sock'], ['type' => 'connection_init', 'payload' => ['x-api-key' => $servers[$key]['api_key']]]);
                    }
                }
                while ($c['upgraded'] && ($frame = ws_take($c['buf'])) !== null) {
                    [$final, $opcode, $payload] = $frame;
                    if ($opcode === 8) {
                        $done = true;
                        break;
                    }
                    if ($opcode === 9) {
                        @fwrite($c['sock'], ws_frame(10, $payload));
                    }
                    if ($opcode > 2) {
                        continue;
                    }
                    $c['message'] .= $payload;
                    if (!$final) {
                        continue;
                    }
                    $msg = json_decode($c['message'], true);
                    $c['message'] = '';
                    $type = $msg['type'] ?? '';
                    if ($type === 'connection_ack') {
                        $send($c['sock'], ['id' => '1', 'type' => 'subscribe', 'payload' => ['query' => 'subscription { dockerContainerStats { id cpuPercent memUsage memPercent netIO blockIO } }']]);
                    } elseif ($type === 'ping') {
                        $send($c['sock'], ['type' => 'pong']);
                    } elseif ($type === 'error' || $type === 'complete') {
                        $done = true;
                    } elseif ($type === 'next' && ($s = $msg['payload']['data']['dockerContainerStats'] ?? null)) {
                        $id = stats_container_id((string) ($s['id'] ?? ''));
                        if ($id === '') {
                            continue;
                        }
                        if (isset($c['seen'][$id])) {
                            $c['twice'][$id] = true;
                        } else {
                            $c['new_at'] = microtime(true);
                        }
                        $c['seen'][$id] = $s;
                    }
                }
                }
            // A container's first reading can show no CPU use, so wait for a second one of each.
            $complete = count($c['twice']) >= max(1, $expected[$key] ?? 1);
            $quiet = $c['new_at'] !== null && microtime(true) - $c['new_at'] >= CONTAINER_STATS_QUIET;
            unset($c);
            if ($done || $complete || $quiet) {
                $finish($key);
            }
        }
    }
    foreach (array_keys($open) as $key) {
        $finish($key);
    }
    return $out;
}

/**
 * One reading of every running container: [server key => [name => reading]]. A server with no
 * running containers reports an empty list; one that could not be read is left out.
 */
function collect_container_stats(array $servers): array
{
    $jobs = [];
    foreach ($servers as $key => $server) {
        if (!empty($server['api_key'])) {
            $jobs[$key] = [$server, '{ docker { containers { id names state } } }', 6];
        }
    }
    $out = [];
    $names = [];
    foreach (gql_many($jobs) as $key => $r) {
        $list = $r['data']['docker']['containers'] ?? null;
        if (!is_array($list)) {
            continue;
        }
        foreach ($list as $c) {
            if (($c['state'] ?? '') === 'RUNNING') {
                $names[$key][stats_container_id((string) $c['id'])] = container_name($c);
            }
        }
        if (empty($names[$key])) {
            $out[$key] = [];
        }
    }
    $stats = container_stats_stream(array_intersect_key($servers, $names), array_map('count', $names));
    foreach ($stats as $key => $readings) {
        foreach ($readings as $id => $s) {
            // Stats may carry a shortened id.
            $name = $names[$key][$id] ?? null;
            if ($name === null && strlen((string) $id) >= 12) {
                foreach ($names[$key] as $full => $candidate) {
                    if (str_starts_with((string) $full, (string) $id)) {
                        $name = $candidate;
                        break;
                    }
                }
            }
            if ($name === null) {
                continue;
            }
            [$mem] = size_pair((string) ($s['memUsage'] ?? ''));
            [$rx, $tx] = size_pair((string) ($s['netIO'] ?? ''));
            [$blockRead, $blockWrite] = size_pair((string) ($s['blockIO'] ?? ''));
            $out[$key][$name] = [
                'cpu'     => round((float) ($s['cpuPercent'] ?? 0), 2),
                'mem'     => $mem === null ? null : (int) round($mem),
                'mem_pct' => round((float) ($s['memPercent'] ?? 0), 2),
                'rx'      => $rx,
                'tx'      => $tx,
                'read'    => $blockRead,
                'write'   => $blockWrite,
            ];
        }
    }
    return $out;
}

/** Add one collection to the 60-minute fine history and the 24-hour history of 5-minute averages. */
function store_container_stats(array &$h, array $collected, int $nowMs): void
{
    $values = [];
    foreach ($collected as $key => $list) {
        $h['latest'][$key] = ['t' => $nowMs, 'list' => $list];
        foreach ($list as $name => $r) {
            $values[$key][$name] = [$r['cpu'], $r['mem']];
        }
    }
    $h['at'] = $nowMs;
    if ($values) {
        $h['fine'][] = ['t' => $nowMs, 'v' => $values];
        $bucket = intdiv($nowMs, 300000) * 300000;
        $i = count($h['coarse'] ?? []) - 1;
        if ($i >= 0 && (int) $h['coarse'][$i]['b'] === $bucket) {
            $b = &$h['coarse'][$i];
            $b['t'] = $nowMs;
            foreach ($values as $key => $list) {
                foreach ($list as $name => [$cpu, $mem]) {
                    // [cpu, memory, readings averaged so far]
                    [$c0, $m0, $n] = $b['v'][$key][$name] ?? [0, null, 0];
                    $b['v'][$key][$name] = [
                        round(($c0 * $n + $cpu) / ($n + 1), 2),
                        $mem === null ? $m0 : ($m0 === null ? $mem : (int) round(($m0 * $n + $mem) / ($n + 1))),
                        $n + 1,
                    ];
                }
            }
            unset($b);
        } else {
            $first = array_map(fn($list) => array_map(fn($r) => [$r[0], $r[1], 1], $list), $values);
            $h['coarse'][] = ['b' => $bucket, 't' => $nowMs, 'v' => $first];
        }
    }
    $keep = fn(array $rows, int $ms) => array_values(array_filter($rows, fn($x) => (int) $x['t'] >= $nowMs - $ms));
    $h['fine'] = $keep($h['fine'] ?? [], 3600 * 1000);
    $h['coarse'] = $keep($h['coarse'] ?? [], 86400 * 1000);
}

/** Latest readings for every container, plus history for each server's busiest ones. */
function container_view(array $servers, array $h, int $windowSec, int $nowMs): array
{
    $windowSec = max(300, min(86400, $windowSec));
    $rows = $h[$windowSec > 3600 ? 'coarse' : 'fine'] ?? [];
    $rows = array_values(array_filter($rows, fn($x) => (int) $x['t'] >= $nowMs - $windowSec * 1000));
    $out = [];
    foreach ($servers as $key => $server) {
        $latest = $h['latest'][$key] ?? null;
        // A reading this old no longer describes the server now.
        if (!$latest || $nowMs - (int) $latest['t'] > 180000) {
            continue;
        }
        $wanted = [];
        foreach (['cpu', 'mem'] as $measure) {
            $ranked = $latest['list'];
            uasort($ranked, fn($a, $b) => ($b[$measure] ?? 0) <=> ($a[$measure] ?? 0));
            $wanted += array_slice($ranked, 0, CONTAINER_TOP, true);
        }
        $list = [];
        foreach ($latest['list'] as $name => $r) {
            $list[] = ['name' => (string) $name] + $r;
        }
        $series = [];
        foreach (array_keys($wanted) as $name) {
            foreach ($rows as $row) {
                if (isset($row['v'][$key][$name])) {
                    $series[$name][] = [(int) $row['t'], $row['v'][$key][$name][0], $row['v'][$key][$name][1]];
                }
            }
        }
        $out[] = ['key' => $key, 'name' => $server['name'], 't' => $latest['t'], 'list' => $list, 'series' => (object) $series];
    }
    return ['servers' => $out, 'window' => $windowSec, 'now' => $nowMs];
}

/** Collect when the last collection is old enough and no other request is already doing it. */
function record_and_fetch_containers(array $servers, int $windowSec = 300, bool $cachedOnly = false): array
{
    $empty = ['at' => 0, 'latest' => [], 'fine' => [], 'coarse' => []];
    $h = read_data_file('containers-history.php', $empty);
    $nowMs = (int) round(microtime(true) * 1000);
    $due = fn(array $h) => $nowMs - (int) ($h['at'] ?? 0) >= CONTAINER_STATS_EVERY * 1000;
    if (!$cachedOnly && $due($h)) {
        $lock = @fopen(data_path('containers-collect.lock'), 'c');
        if ($lock && flock($lock, LOCK_EX | LOCK_NB)) {
            // Another request may have finished collecting while this one was waiting to start.
            $h = read_data_file('containers-history.php', $empty);
            if ($due($h)) {
                $collected = collect_container_stats($servers);
                $nowMs = (int) round(microtime(true) * 1000);
                $h = with_data_file('containers-history.php', $empty, function (array &$data) use ($collected, $nowMs): array {
                    store_container_stats($data, $collected, $nowMs);
                    return $data;
                });
            }
        }
        if ($lock) {
            fclose($lock);
        }
    }
    return container_view($servers, $h, $windowSec, $nowMs);
}
