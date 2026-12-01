<?php
// Stands in for the Unraid API's container statistics subscription: php tests/mock_ws.php <port>
declare(strict_types=1);
require __DIR__ . '/../app/containers.php';

$listen = stream_socket_server('tcp://127.0.0.1:' . (int) $argv[1], $errno, $error) or exit("$error\n");
$send = fn($c, array $m) => @fwrite($c, ws_frame(1, json_encode($m)));
$stat = fn(string $id, float $cpu, string $mem) => ['id' => '1', 'type' => 'next', 'payload' => ['data' => ['dockerContainerStats' => [
    'id' => $id, 'cpuPercent' => $cpu, 'memUsage' => "$mem / 15.55GiB", 'memPercent' => 1.5, 'netIO' => '1.5MB / 20kB', 'blockIO' => '2GB / 0B']]]];
while (true) {
    if (!($c = @stream_socket_accept($listen, 3600))) {
        continue;
    }
    stream_set_timeout($c, 3);
    $head = '';
    while (($line = fgets($c)) !== false && $line !== "\r\n") {
        $head .= $line;
    }
    if (!str_contains($head, 'x-api-key: test-key') || !str_contains($head, 'graphql-transport-ws')) {
        fwrite($c, "HTTP/1.1 401 Unauthorized\r\n\r\n");
        fclose($c);
        continue;
    }
    fwrite($c, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    $buf = '';
    $read = function () use ($c, &$buf): ?array {
        while (($frame = ws_take($buf)) === null) {
            $chunk = fread($c, 4096);
            if ($chunk === false || $chunk === '') {
                return null;
            }
            $buf .= $chunk;
        }
        return json_decode($frame[2], true);
    };
    if (($read()['type'] ?? '') === 'connection_init') {
        $send($c, ['type' => 'connection_ack']);
        if (($read()['type'] ?? '') === 'subscribe') {
            $send($c, ['type' => 'ping']);
            // A first round without CPU readings, then real ones; one id carries a terminal escape code.
            $send($c, $stat("a:\x1b[H1", 0.0, '100MiB'));
            $send($c, $stat('a:3', 0.0, '2GiB'));
            $send($c, $stat('a:unknown', 9.0, '1MiB'));
            // One message split over two frames.
            $json = json_encode($stat('a:1', 12.5, '172.3MiB'));
            $half = ws_frame(1, substr($json, 0, 20));
            $half[0] = chr(1);
            fwrite($c, $half . ws_frame(0, substr($json, 20)));
            $send($c, $stat("a:3\x1b[K", 250.75, '2.5GiB'));
            usleep(200000);
        }
    }
    @fwrite($c, ws_frame(8, pack('n', 1000)));
    fclose($c);
}
