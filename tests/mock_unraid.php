<?php
// Fake Unraid GraphQL API (plus webhook & AI provider mocks) for tests: php -S 127.0.0.1:8791 tests/mock_unraid.php
/** The ref of the disk2 notification in a triage prompt; its details are logged for the tests. */
function mock_triage_ref(string $body): string
{
    if ($log = getenv('MOCK_WEBHOOK_LOG')) {
        file_put_contents("$log.triage", $body . "\n", FILE_APPEND | LOCK_EX);
    }
    $p = json_decode($body, true);
    $text = $p['contents'][0]['parts'][0]['text'] ?? $p['messages'][0]['content'] ?? '';
    foreach (json_decode(substr($text, strpos($text, "\n") + 1), true) ?? [] as $x) {
        if (str_contains($x['subject'] ?? '', 'disk2')) {
            return $x['ref'];
        }
    }
    return '';
}

function mock_fixes(string $body, string $label): string
{
    $req = json_decode($body, true);
    $prompt = $req['contents'][0]['parts'][0]['text'] ?? $req['messages'][0]['content'] ?? '';
    $items = json_decode(substr($prompt, strpos($prompt, "\n") + 1), true) ?: [];
    return json_encode(['items' => array_map(fn($x) => ['ref' => $x['ref'], 'summary' => "$label fix for {$x['title']}",
        'steps' => ['Check the logs <img src=x onerror=alert(1)>', 'Restart it'], 'caution' => 'Restarting causes downtime'], $items)]);
}

$uri = $_SERVER['REQUEST_URI'] ?? '/';
if (str_starts_with($uri, '/webhook')) {
    $sink = getenv('MOCK_WEBHOOK_LOG');
    if ($sink) {
        file_put_contents($sink, file_get_contents('php://input') . "\n", FILE_APPEND | LOCK_EX);
    }
    echo json_encode(['ok' => true]);
    return;
}
// Glances 3, as installed on the real servers: there is no version 4 path.
if (str_starts_with($uri, '/api/3/gpu')) {
    echo json_encode([
        ['key' => 'gpu_id', 'gpu_id' => 0, 'name' => 'Quadro P620', 'mem' => 73.04, 'proc' => 12, 'temperature' => 69, 'fan_speed' => 59],
        ['key' => 'gpu_id', 'gpu_id' => 1, 'name' => 'Quadro M2000', 'mem' => 28.8, 'proc' => 5, 'temperature' => 63, 'fan_speed' => null],
    ]);
    return;
}
if (str_starts_with($uri, '/api/4/')) {
    http_response_code(404);
    return;
}
if (str_starts_with($uri, '/gemini/')) {
    if (($_SERVER['HTTP_X_GOOG_API_KEY'] ?? '') !== 'test-gemini-key') {
        http_response_code(401);
        echo json_encode(['error' => ['message' => 'Bad Gemini key']]);
        return;
    }
    $body = file_get_contents('php://input');
    if (str_contains($body, 'Suggest resolutions') && ($log = getenv('MOCK_WEBHOOK_LOG'))) {
        file_put_contents("$log.fixes", $body . "\n", FILE_APPEND | LOCK_EX);
    }
    $reply = match (true) {
        str_contains($body, 'Suggest resolutions') => mock_fixes($body, 'Gemini'),
        str_contains($body, 'Recent logs:') => json_encode(['severity' => 'warn', 'summary' => 'Container listening normally with minor warnings', 'root_cause' => 'Test log output', 'steps' => ['Check config', 'Monitor next restart']]),
        str_contains($body, 'Question:') => json_encode(['answer' => 'MOCK has 8.5 TB free on the array.', 'bullets' => ['MOCK array is STARTED']]),
        str_contains($body, 'Live Unraid fleet snapshot:') => json_encode(['overall' => 'attention', 'headline' => 'MOCK needs disk2 check; DOWN is offline.', 'highlights' => ['1 server offline', 'disk2 has 3 errors'], 'actions' => [['server' => 'MOCK', 'priority' => 'critical', 'item' => 'disk2 errors', 'recommendation' => 'Run SMART test']]]),
        default => json_encode([
            'overview' => '1 storage fault needs investigation.',
            'items'    => [[
                'ref'                => mock_triage_ref($body),
                'priority'           => 'critical',
                'category'           => 'storage',
                'recommended_action' => 'investigate',
                'summary'            => 'disk2 read errors detected',
                'reason'             => '3 read errors indicate potential drive degradation',
            ]],
        ]),
    };
    echo json_encode(['candidates' => [['content' => ['parts' => [['text' => $reply]]]]], 'usageMetadata' => ['promptTokenCount' => 120, 'candidatesTokenCount' => 30]]);
    return;
}
if (str_starts_with($uri, '/claude/v1/messages')) {
    if (($_SERVER['HTTP_X_API_KEY'] ?? '') !== 'test-claude-key' || empty($_SERVER['HTTP_ANTHROPIC_VERSION'])) {
        http_response_code(401);
        echo json_encode(['error' => ['message' => 'Bad Claude key']]);
        return;
    }
    $body = file_get_contents('php://input');
    $reply = match (true) {
        str_contains($body, 'Suggest resolutions') => mock_fixes($body, 'Claude'),
        str_contains($body, 'Recent logs:') => json_encode(['severity' => 'crit', 'summary' => 'Claude detected log failure', 'root_cause' => 'OOM kill', 'steps' => ['Increase memory limit']]),
        str_contains($body, 'Question:') => json_encode(['answer' => 'Claude sees 8.5 TB free on MOCK.', 'bullets' => []]),
        str_contains($body, 'Live Unraid fleet snapshot:') => json_encode(['overall' => 'attention', 'headline' => 'Claude fleet brief ready.', 'highlights' => ['Check disk2'], 'actions' => []]),
        default => json_encode([
            'overview' => 'Claude triaged 1 disk warning.',
            'items'    => [[
                'ref'                => mock_triage_ref($body),
                'priority'           => 'action_needed',
                'category'           => 'storage',
                'recommended_action' => 'investigate',
                'summary'            => 'Inspect disk2 SMART health',
                'reason'             => 'Read errors require SMART check',
            ]],
        ]),
    };
    echo json_encode(['content' => [['type' => 'text', 'text' => $reply]]]);
    return;
}

if (str_starts_with($uri, '/api/correlate')) {
    if (($_SERVER['HTTP_AUTHORIZATION'] ?? '') !== 'Bearer test-cortex-api-token') {
        http_response_code(401);
        echo json_encode(['error' => 'Unauthorized']);
        return;
    }
    $ref = (string) ($_GET['reference_time'] ?? gmdate('c'));
    $win = (int) ($_GET['window_minutes'] ?? 5);
    echo json_encode([
        'reference_time' => $ref,
        'window_minutes' => $win,
        'window_from'    => gmdate('c', time() - 300),
        'window_to'      => gmdate('c', time() + 300),
        'severity_min'   => 'warning',
        'total_events'   => 2,
        'truncated'      => false,
        'hosts_count'    => 2,
        'hosts'          => [
            [
                'hostname'    => 'MOCK',
                'event_count' => 1,
                'events'      => [['id' => 201, 'timestamp' => $ref, 'hostname' => 'MOCK', 'severity' => 'err', 'app_name' => 'plex', 'message' => 'transcoder OOM spike']],
            ],
            [
                'hostname'    => 'MOCK2',
                'event_count' => 1,
                'events'      => [['id' => 202, 'timestamp' => $ref, 'hostname' => 'MOCK2', 'severity' => 'warning', 'app_name' => 'kernel', 'message' => 'NFS timeout talking to MOCK']],
            ],
        ],
    ]);
    return;
}

if (str_starts_with($uri, '/api/tail')) {
    if (($_SERVER['HTTP_AUTHORIZATION'] ?? '') !== 'Bearer test-cortex-api-token') {
        http_response_code(401);
        echo json_encode(['error' => 'Unauthorized']);
        return;
    }
    $host = (string) ($_GET['host'] ?? 'MOCK');
    $app = (string) ($_GET['app'] ?? 'plex');
    echo json_encode([
        'count' => 2,
        'logs'  => [
            ['id' => 101, 'timestamp' => gmdate('c', time() - 180), 'hostname' => $host, 'app_name' => $app, 'severity' => 'err', 'message' => 'transcoder failed with exit code 137'],
            ['id' => 102, 'timestamp' => gmdate('c', time() - 60), 'hostname' => $host, 'app_name' => $app, 'severity' => 'warning', 'message' => 'restarting transcoder worker'],
        ],
    ]);
    return;
}

if (str_starts_with($uri, '/api/errors/')) {
    if (($_SERVER['HTTP_AUTHORIZATION'] ?? '') !== 'Bearer test-cortex-api-token') {
        http_response_code(401);
        echo json_encode(['error' => 'Unauthorized']);
        return;
    }
    $stateFile = getenv('MOCK_CORTEX_STATE') ?: (sys_get_temp_dir() . '/mock-cortex-' . ($_SERVER['SERVER_PORT'] ?? '0') . '.json');
    $acked = is_file($stateFile) ? (json_decode((string) file_get_contents($stateFile), true) ?: []) : [];
    $all = [
        [
            'signature_hash'  => 'sig_a1b2c3d4e5f6',
            'template'        => 'transcoder failed with exit code <num>',
            'sample_message'  => 'transcoder failed with exit code 137',
            'severity'        => 'err',
            'sample_hostname' => 'MOCK',
            'sample_app_name' => 'plex',
            'first_seen_at'   => gmdate('c', time() - 7200),
            'last_seen_at'    => gmdate('c', time() - 120),
            'total_count'     => 42,
            'count_last_1h'   => 7,
        ],
        [
            'signature_hash'  => 'sig_b2c3d4e5f6a7',
            'template'        => 'blk_update_request: I/O error, dev <dev>, sector <num>',
            'sample_message'  => 'blk_update_request: I/O error, dev sdb, sector 991234',
            'severity'        => 'crit',
            'sample_hostname' => 'MOCK2',
            'sample_app_name' => 'kernel',
            'first_seen_at'   => gmdate('c', time() - 3600),
            'last_seen_at'    => gmdate('c', time() - 60),
            'total_count'     => 9,
            'count_last_1h'   => 3,
        ],
        [
            'signature_hash'  => 'sig_c3d4e5f6a7b8',
            'template'        => 'container healthcheck timed out after <dur>',
            'sample_message'  => 'container healthcheck timed out after 30s',
            'severity'        => 'warning',
            'sample_hostname' => 'MOCK',
            'sample_app_name' => 'dockerd',
            'first_seen_at'   => gmdate('c', time() - 5400),
            'last_seen_at'    => gmdate('c', time() - 300),
            'total_count'     => 15,
            'count_last_1h'   => 2,
        ],
    ];
    $path = parse_url($uri, PHP_URL_PATH);
    if ($path === '/api/errors/unaddressed') {
        $incAck = ($_GET['include_acknowledged'] ?? 'false') === 'true';
        $sigs = [];
        foreach ($all as $row) {
            $ackAt = $acked[$row['signature_hash']] ?? null;
            if (!$incAck && $ackAt !== null) {
                continue;
            }
            $row['acknowledged_at'] = $ackAt;
            $sigs[] = $row;
        }
        echo json_encode([
            'signatures'                 => $sigs,
            'filtered_count'             => 1,
            'candidate_rows'             => count($all),
            'candidate_cap'              => 5000,
            'candidate_window_truncated' => false,
        ]);
        return;
    }
    if ($path === '/api/errors/ack' || $path === '/api/errors/unack') {
        if (($_SERVER['HTTP_X_CORTEX_ADMIN_TOKEN'] ?? '') !== 'test-cortex-admin-token') {
            http_response_code(403);
            echo json_encode(['error' => 'Forbidden']);
            return;
        }
        $body = json_decode((string) file_get_contents('php://input'), true);
        if (!is_array($body)) {
            http_response_code(400);
            echo json_encode(['error' => 'Invalid JSON']);
            return;
        }
        $allowedKeys = $path === '/api/errors/ack' ? ['signature_hash', 'notes'] : ['signature_hash', 'reason'];
        if (array_diff(array_keys($body), $allowedKeys)) {
            http_response_code(400);
            echo json_encode(['error' => 'Unknown field']);
            return;
        }
        $hash = (string) ($body['signature_hash'] ?? '');
        $exists = array_filter($all, fn($r) => $r['signature_hash'] === $hash);
        if (!$exists) {
            http_response_code(404);
            echo json_encode(['error' => "Signature '$hash' not found"]);
            return;
        }
        $now = gmdate('Y-m-d\TH:i:s.000\Z');
        if ($path === '/api/errors/ack') {
            $acked[$hash] = $now;
            file_put_contents($stateFile, json_encode($acked), LOCK_EX);
            echo json_encode(['signature_hash' => $hash, 'acknowledged_at' => $now, 'actor' => 'api']);
        } else {
            unset($acked[$hash]);
            file_put_contents($stateFile, json_encode($acked), LOCK_EX);
            echo json_encode(['signature_hash' => $hash, 'unacked_at' => $now, 'actor' => 'api']);
        }
        return;
    }
    http_response_code(404);
    echo json_encode(['error' => 'Not found']);
    return;
}

if (($_SERVER['HTTP_X_API_KEY'] ?? '') !== 'test-key') {
    echo json_encode(['errors' => [['message' => 'Invalid API key']]]);
    return;
}
$q = json_decode(file_get_contents('php://input'), true)['query'];
if (str_starts_with($q, 'mutation') && (str_contains($q, 'archive') || str_contains($q, 'unreadNotification') || str_contains($q, 'unarchiveAll') || str_contains($q, 'deleteArchivedNotifications'))) {
    echo json_encode(['data' => ['ok' => true]]);
    return;
}
if (str_starts_with($q, 'mutation') && str_contains($q, 'clearArrayDiskStatistics')) {
    echo json_encode(['data' => ['array' => ['clearArrayDiskStatistics' => true]]]);
    return;
}
if (str_starts_with($q, 'mutation') && str_contains($q, 'vm {')) {
    echo json_encode(['data' => ['vm' => ['ok' => true]]]);
    return;
}
if (str_starts_with($q, 'mutation') && str_contains($q, 'setState')) {
    $want = json_decode(file_get_contents('php://input'), true)['variables']['input']['desiredState'] ?? '';
    echo json_encode(['data' => ['array' => ['setState' => ['state' => $want === 'STOP' ? 'STOPPED' : 'STARTED']]]]);
    return;
}
if (str_starts_with($q, 'mutation') && str_contains($q, 'parityCheck {')) {
    echo json_encode(['data' => ['parityCheck' => ['ok' => true]]]);
    return;
}
if (str_starts_with($q, 'mutation')) {
    if (str_contains($q, 'refreshDockerDigests')) {
        echo json_encode(['data' => ['refreshDockerDigests' => true]]);
        return;
    }
    if (str_contains($q, 'updateAutostartConfiguration(')) {
        echo json_encode(['data' => ['docker' => ['updateAutostartConfiguration' => true]]]);
        return;
    }
    if (str_contains($q, 'removeContainer(')) {
        echo json_encode(['data' => ['docker' => ['removeContainer' => true]]]);
        return;
    }
    if (str_contains($q, 'updateContainer(')) {
        echo json_encode(['data' => ['docker' => ['updateContainer' => ['id' => 'a:3', 'state' => 'RUNNING']]]]);
        return;
    }
    // Behaves like an older API without restart.
    echo json_encode(str_contains($q, 'restart(')
        ? ['errors' => [['message' => 'Cannot query field "restart" on type "DockerMutations".']]]
        : ['data' => ['docker' => ['x' => ['state' => 'RUNNING']]]]);
    return;
}
$disk = fn($n, $t, $e = 0, $spins = true) => [
    'id' => "d:$n", 'name' => $n, 'status' => 'DISK_OK', 'temp' => $t, 'numErrors' => $e,
    'numReads' => 1200, 'numWrites' => 450, 'fsSize' => 8000000000, 'fsUsed' => 6100000000,
    'rotational' => $spins, 'isSpinning' => $t !== null, 'fsType' => $spins ? 'xfs' : 'btrfs',
    'transport' => $spins ? 'ata' : 'nvme', 'warning' => 85, 'critical' => 95,
];
$data = match (true) {
    str_contains($q, 'hardware:') => ['hardware' => [
        'cpu'       => ['brand' => 'Xeon E-2288G', 'manufacturer' => 'Intel', 'cores' => 8, 'threads' => 16, 'speed' => 3.7, 'speedmax' => 5.0, 'socket' => 'LGA1151'],
        'baseboard' => ['manufacturer' => 'Supermicro', 'model' => 'X11SCH-F', 'memMax' => 137438953472, 'memSlots' => 4],
        'memory'    => ['layout' => [
            ['size' => 34359738368, 'bank' => 'DIMMA1', 'type' => 'DDR4', 'clockSpeed' => 2666, 'manufacturer' => 'Samsung', 'formFactor' => 'DIMM'],
            ['size' => 34359738368, 'bank' => 'DIMMB1', 'type' => 'DDR4', 'clockSpeed' => 2666, 'manufacturer' => 'Samsung', 'formFactor' => 'DIMM'],
        ]],
        'devices'   => [
            'gpu' => [['vendorname' => 'NVIDIA', 'class' => 'VGA compatible controller', 'type' => 'Quadro P620', 'blacklisted' => false]],
            'pci' => [['type' => 'Network', 'vendorname' => 'Intel', 'productname' => 'I210 Gigabit', 'blacklisted' => 'false']],
            'usb' => [['name' => 'SanDisk Cruzer Fit', 'bus' => '001', 'device' => '002']],
        ],
        'versions'  => ['core' => ['unraid' => '7.3.4', 'api' => '4.30.0', 'kernel' => '6.12.24'], 'packages' => ['docker' => '27.5.1', 'nginx' => '1.26.3', 'php' => '8.3.17', 'openssl' => '3.4.0']],
    ]],
    str_contains($q, 'netIfaces:') => ['netIfaces' => ['networkInterfaces' => [
        ['name' => 'br0', 'description' => 'Primary LAN', 'operstate' => 'up', 'speed' => 10000, 'duplex' => 'full', 'mtu' => 1500, 'vlanId' => null, 'ipAddress' => '192.168.1.140', 'ipv4Addresses' => [['address' => '192.168.1.140', 'netmask' => '255.255.255.0']], 'ipv6Addresses' => [], 'useDhcp' => false, 'gateway' => '192.168.1.1'],
        ['name' => 'br0.3', 'description' => 'IoT VLAN', 'operstate' => 'up', 'speed' => 1000, 'duplex' => 'full', 'mtu' => 1500, 'vlanId' => 3, 'ipAddress' => '192.168.3.140', 'ipv4Addresses' => [['address' => '192.168.3.140', 'netmask' => '255.255.255.0']], 'ipv6Addresses' => [], 'useDhcp' => false, 'gateway' => null],
    ]]],
    str_contains($q, 'services {') => ['services' => [
        ['id' => 'svc:1', 'name' => 'unraid-api', 'online' => true, 'version' => '4.30.0', 'uptime' => ['timestamp' => '2026-01-01T00:00:00Z']],
    ]],
    str_contains($q, 'registration {') => ['registration' => ['type' => 'PRO', 'state' => 'PRO', 'expiration' => null, 'updateExpiration' => '2028-01-01T00:00:00Z']],
    str_contains($q, 'vars {') => ['vars' => [
        'timeZone' => 'America/Denver', 'useNtp' => true, 'ntpServer1' => 'time.cloudflare.com',
        'safeMode' => false, 'configValid' => true, 'configError' => null, 'useSsh' => true, 'useTelnet' => false,
        'shareMoverSchedule' => '40 3 * * *', 'spindownDelay' => '30',
    ]],
    str_contains($q, 'assignableDisks') => ['assignableDisks' => [
        ['device' => '/dev/sde', 'name' => 'WDC_SPARE', 'type' => 'HD', 'size' => 4000787030016, 'interfaceType' => 'SATA', 'firmwareRevision' => '82.00A82', 'smartStatus' => 'OK', 'temperature' => 31],
    ]],
    str_contains($q, 'dockerNetworks:') => ['dockerNetworks' => ['networks' => [
        ['id' => 'net:1', 'name' => 'br0', 'driver' => 'macvlan', 'scope' => 'local', 'internal' => false, 'enableIPv6' => false, 'ipam' => ['Config' => [['Subnet' => '192.168.1.0/24']]], 'containers' => ['a:1' => ['Name' => 'cortex'], 'a:3' => ['Name' => 'plex']]],
    ]]],
    str_contains($q, 'rclone {') => ['rclone' => ['remotes' => [['name' => 'b2-backup', 'type' => 'b2']]]],
    str_contains($q, 'cloud {') => ['cloud' => ['error' => null, 'apiKey' => ['valid' => true], 'relay' => ['status' => 'connected'], 'minigraphql' => ['status' => 'CONNECTED'], 'cloud' => ['status' => 'ok']]],
    str_contains($q, 'bootInfo:') => ['bootInfo' => ['bootDevices' => [
        ['name' => 'flash', 'device' => '/dev/sda', 'status' => 'DISK_OK', 'temp' => null, 'fsType' => 'vfat', 'transport' => 'usb'],
    ]]],
    str_contains($q, 'packages') => ['info' => ['cpu' => ['packages' => ['totalPower' => 85.7, 'temp' => [57, 68.5]]]]],
    str_contains($q, 'info {') => ['info' => ['time' => gmdate('c'), 'os' => ['uptime' => '2026-01-01T00:00:00Z', 'kernel' => '6.12.24', 'uefi' => true, 'fqdn' => 'mock.lan'], 'versions' => ['core' => ['unraid' => '7.3.4', 'api' => '4.30.0', 'kernel' => '6.12.24']]]],
    str_contains($q, 'metrics') => ['metrics' => [
        'cpu'         => ['percentTotal' => 23.4, 'cpus' => array_map(fn($l) => ['percentTotal' => $l, 'percentUser' => $l / 2,
            'percentSystem' => $l / 4, 'percentNice' => 0, 'percentIrq' => 0], [10, 20, 30, 40])],
        'memory'      => ['percentTotal' => 61.2, 'total' => 1000, 'available' => 388, 'free' => 100, 'swapTotal' => 4294967296, 'swapUsed' => 536870912, 'percentSwapTotal' => 12.5],
        'temperature' => ['sensors' => [
            ['name' => 'CPU Package', 'type' => 'CPU_PACKAGE', 'location' => 'CPU', 'current' => ['value' => 68.5, 'unit' => 'CELSIUS']],
            ['name' => 'PCH', 'type' => 'CHIPSET', 'location' => 'Motherboard', 'current' => ['value' => 46.0, 'unit' => 'CELSIUS'], 'warning' => 70, 'critical' => 85],
            ['name' => 'disk1', 'type' => 'DISK', 'location' => 'Drive', 'current' => ['value' => 41, 'unit' => 'CELSIUS']],
            ['name' => 'nvme0', 'type' => 'NVME', 'location' => 'Drive', 'current' => ['value' => 48, 'unit' => 'CELSIUS']],
        ]],
        'network'     => array_map(fn($n) => ['name' => $n, 'operstate' => 'up', 'bytesReceived' => '1000', 'bytesSent' => '500',
            'receiveErrors' => 2, 'transmitErrors' => 1, 'receiveDropped' => 1200, 'transmitDropped' => 34,
            'utilizationPercent' => $n === 'br0' ? 4.25 : 0.5, 'lastUpdated' => gmdate('c')], ['lo', 'br0', 'br0.3', 'docker0', 'veth1']),
    ]],
    str_contains($q, 'array {') => ['array' => ['state' => 'STARTED', 'capacity' => ['kilobytes' => ['free' => '8500000000', 'used' => '24000000000', 'total' => '32500000000']],
        'parities' => [$disk('parity', null)], 'disks' => [$disk('disk1', 34), $disk('disk2', 41, 3)], 'caches' => [$disk('cache', 58, 0, false), $disk('nvme_ok', 50, 0, false), $disk('hdd_pool', 47)],
        'parityCheckStatus' => ['status' => 'COMPLETED', 'date' => '2026-11-01T08:00:00Z', 'errors' => 0, 'progress' => 100, 'running' => false, 'paused' => false, 'speed' => '0', 'correcting' => false]]],
    str_contains($q, 'parityHistory') => ['parityHistory' => [
        ['date' => gmdate('Y-m-d\TH:i:s.000\Z', time() - 10 * 86400), 'duration' => 35441, 'speed' => '112885838', 'status' => 'COMPLETED', 'errors' => 0],
        // An old bad result that a clean check has since replaced.
        ['date' => gmdate('Y-m-d\TH:i:s.000\Z', time() - 200 * 86400), 'duration' => 40827, 'speed' => '97993656', 'status' => 'COMPLETED', 'errors' => 40],
    ]],
    str_contains($q, 'upsDevices') => ['upsDevices' => [
        ['id' => 'ups1', 'name' => 'APC', 'model' => 'Smart-UPS', 'status' => 'ONBATT',
         'battery' => ['chargeLevel' => 88, 'estimatedRuntime' => 1800, 'health' => 'GOOD'],
         'power' => ['loadPercentage' => 32, 'currentPower' => 240, 'nominalPower' => 750, 'inputVoltage' => 121.4, 'outputVoltage' => 121.0]],
    ]],
    str_contains($q, 'disks {') => ['disks' => [
        ['device' => '/dev/sda', 'name' => 'WDC_1', 'type' => 'HD', 'serialNum' => 'SER-WDC', 'size' => 8001563222016, 'firmwareRevision' => '83.H0A83', 'interfaceType' => 'SATA', 'smartStatus' => 'OK', 'temperature' => 34],
        ['device' => '/dev/sdb', 'name' => 'ST4000_LOST', 'type' => 'HD', 'serialNum' => 'SER-LOST', 'size' => 4000787030016, 'firmwareRevision' => '0001', 'interfaceType' => 'SATA', 'smartStatus' => 'UNKNOWN', 'temperature' => 41],
        ['device' => '/dev/sdc', 'name' => 'Micron_5200', 'type' => 'SSD', 'serialNum' => 'SER-SSD', 'size' => 960197124096, 'firmwareRevision' => 'D1MU020', 'interfaceType' => 'SATA', 'smartStatus' => 'OK', 'temperature' => 51],
        ['device' => '/dev/sdd', 'name' => 'USB_STICK', 'type' => 'HD', 'serialNum' => 'SER-USB', 'size' => 32000000000, 'firmwareRevision' => '1.0', 'interfaceType' => 'USB', 'smartStatus' => 'UNKNOWN', 'temperature' => null],
    ]],
    str_contains($q, 'logFiles {') => ['logFiles' => [
        ['name' => 'syslog', 'path' => '/var/log/syslog', 'size' => 24000, 'modifiedAt' => gmdate('c')],
    ]],
    str_contains($q, 'logFile(') => ['logFile' => [
        'path' => '/var/log/syslog', 'content' => "Nov 27 14:00:00 mock kernel: eth0 link up\nNov 27 14:01:00 mock emhttpd: array started\n",
        'totalLines' => 2, 'startLine' => 1,
    ]],
    str_contains($q, 'flash {') => ['flash' => ['id' => 'f:1', 'vendor' => 'SanDisk', 'product' => 'Cruzer Fit']],
    str_contains($q, 'container(id:') => ['docker' => ['container' => [
        'id' => 'a:3', 'names' => ['/plex'], 'image' => 'lscr.io/linuxserver/plex:latest', 'command' => '/init',
        'state' => 'RUNNING', 'status' => 'Up 2 hours (unhealthy)', 'autoStart' => true, 'autoStartOrder' => 1, 'autoStartWait' => 5,
        'webUiUrl' => 'http://192.168.1.140:32400/', 'projectUrl' => 'https://plex.tv', 'supportUrl' => 'https://forums.unraid.net/plex',
        'isUpdateAvailable' => true, 'isOrphaned' => false, 'isRebuildReady' => false, 'sizeRootFs' => 450000000, 'sizeRw' => 12000000, 'sizeLog' => 150000000,
        'lanIpPorts' => ['192.168.1.140:32400'], 'ports' => [['ip' => '0.0.0.0', 'privatePort' => 32400, 'publicPort' => 32400, 'type' => 'TCP']],
        'mounts' => [['Source' => '/mnt/user/media', 'Destination' => '/media', 'Mode' => 'rw']],
        'tailscaleEnabled' => true, 'tailscaleStatus' => ['online' => true, 'backendState' => 'Running', 'keyExpired' => false, 'keyExpiryDays' => 120, 'webUiUrl' => null],
    ]]],
    str_contains($q, 'logs(id:') => ['docker' => ['logs' => [
        'containerId' => 'a:1',
        'cursor'      => '2026-11-27T21:20:02.000Z',
        'lines'       => [
            ['timestamp' => '2026-11-27T21:20:01.000Z', 'message' => 'server listening on :8080'],
            ['timestamp' => '2026-11-27T21:20:02.000Z', 'message' => '<script>alert(1)</script> ok'],
            ['timestamp' => '2026-11-27T21:20:02.000Z', 'message' => 'db connect postgres://admin:SuperSecretPw1@db:5432/app failed; PASSWORD=hunter2plain'],
        ],
    ]]],
    str_contains($q, 'docker') => ['docker' => [
        'containers' => [
            ['id' => 'a:1', 'hostConfig' => ['networkMode' => 'bridge'], 'names' => ['/cortex'], 'image' => 'x', 'state' => 'RUNNING', 'status' => 'Up 3 days (unhealthy)', 'autoStart' => true, 'autoStartOrder' => 0, 'autoStartWait' => 0, 'webUiUrl' => 'http://192.168.1.140:3100/', 'isUpdateAvailable' => true, 'isOrphaned' => false, 'isRebuildReady' => false],
            ['id' => 'a:2', 'names' => ['/<img src=x onerror=alert(1)>'], 'image' => 'x', 'state' => 'EXITED', 'status' => 'Exited (1)', 'autoStart' => true, 'webUiUrl' => 'javascript:alert(1)', 'isUpdateAvailable' => false, 'isOrphaned' => true, 'isRebuildReady' => false],
            ['id' => 'a:3', 'hostConfig' => ['networkMode' => 'bridge'], 'names' => ['/plex'], 'image' => 'x', 'state' => 'RUNNING', 'status' => 'Up 2 hours (unhealthy)', 'autoStart' => true, 'autoStartOrder' => 1, 'autoStartWait' => 5, 'webUiUrl' => 'http://192.168.1.140:32400/', 'isUpdateAvailable' => true, 'isOrphaned' => false, 'isRebuildReady' => false],
            ['id' => 'a:4', 'names' => ['/zombie'], 'image' => 'x', 'state' => 'EXITED', 'status' => 'Dead', 'autoStart' => true, 'webUiUrl' => null, 'isUpdateAvailable' => false, 'isOrphaned' => false, 'isRebuildReady' => false],
        ],
        'portConflicts' => [
            'lanPorts' => [['lanIpPort' => '192.168.1.140:8080', 'containers' => [['name' => 'app1'], ['name' => 'app2']]]],
            // The same internal port on two separate bridge containers is not a conflict.
            'containerPorts' => [['privatePort' => 3000, 'type' => 'TCP', 'containers' => [['id' => 'a:1', 'name' => 'cortex'], ['id' => 'a:3', 'name' => 'plex']]]],
        ],
    ]],
    str_contains($q, 'vms') => ['vms' => ['domains' => [
        ['id' => 'vm:1', 'name' => 'win11', 'state' => 'SHUTOFF'],
        ['id' => 'vm:2', 'name' => 'pfsense', 'state' => 'RUNNING'],
    ]]],
    str_contains($q, 'shares') => ['shares' => [['name' => 'media', 'free' => 8500000000, 'used' => 21000000000, 'cache' => true, 'include' => ['disk1', 'disk2'], 'exclude' => [], 'allocator' => 'highwater', 'floor' => '50GB', 'comment' => 'Media library', 'luksStatus' => null]]],
    str_contains($q, 'type: ARCHIVE') => ['notifications' => [
        'overview' => ['archive' => ['info' => 1, 'warning' => 0, 'alert' => 0, 'total' => 1]],
        'list'     => [['id' => 'arch:1', 'title' => 'Array', 'subject' => 'Parity check finished', 'description' => '0 errors', 'importance' => 'INFO', 'timestamp' => '2026-11-26T10:00:00Z']],
    ]],
    default => ['notifications' => ['overview' => ['unread' => ['info' => 1, 'warning' => 1, 'alert' => 0, 'total' => 2], 'archive' => ['total' => 1]],
        'list' => [['id' => 'n:1', 'title' => 'Disk', 'subject' => 'disk2 read errors', 'description' => '3 errors', 'importance' => 'WARNING', 'timestamp' => null],
            ['id' => 'n:2', 'title' => 'Unraid SMART health [197]', 'subject' => 'Warning: current pending sector is 8', 'description' => 'ST4000 (sdb)', 'importance' => 'WARNING', 'timestamp' => null]]]],
};
echo json_encode(['data' => $data]);
