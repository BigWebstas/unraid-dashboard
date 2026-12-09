<?php
declare(strict_types=1);
require_once __DIR__ . '/history.php';

// Each section is its own query so a missing permission or schema difference only blanks that card.
const SECTIONS = [
    'system'           => '{ info { time os { uptime kernel uefi fqdn } versions { core { unraid api kernel } } } }',
    'metrics'          => '{ metrics { cpu { percentTotal } memory { percentTotal total available swapTotal swapUsed percentSwapTotal } } }',
    'array'            => '{ array { state capacity { kilobytes { free used total } }
        parities { id name status temp numErrors numReads numWrites rotational isSpinning fsType transport }
        disks { id name status temp numErrors numReads numWrites fsSize fsUsed rotational isSpinning fsType transport warning critical }
        caches { id name status temp numErrors numReads numWrites fsSize fsUsed rotational isSpinning fsType transport warning critical }
        parityCheckStatus { status date errors progress running paused speed correcting } } }',
    'parity_history'   => '{ parityHistory { date duration speed status errors } }',
    'disks'            => '{ disks { device name type serialNum size firmwareRevision interfaceType smartStatus temperature } }',
    'ups'              => '{ upsDevices { id name model status battery { chargeLevel estimatedRuntime health } power { loadPercentage currentPower nominalPower inputVoltage outputVoltage } } }',
    'flash'            => '{ flash { id vendor product } }',
    'docker'           => '{ docker { containers { id names image state status autoStart autoStartOrder autoStartWait webUiUrl isUpdateAvailable isOrphaned isRebuildReady hostConfig { networkMode } }
        portConflicts { lanPorts { lanIpPort containers { name } } containerPorts { privatePort type containers { id name } } } } }',
    'vms'              => '{ vms { domains { id name state } } }',
    'shares'           => '{ shares { name free used cache include exclude allocator floor comment luksStatus } }',
    'notifications'    => '{ notifications { overview { unread { info warning alert total } archive { total } }
        list(filter: { type: UNREAD, offset: 0, limit: 40 }) { id title subject description importance timestamp } } }',
    // Optional & slow sections (cached in slow-cache.php; missing scopes or older schemas are ignored).
    'hardware'         => '{ hardware: info { cpu { brand manufacturer cores threads speed speedmax socket } baseboard { manufacturer model memMax memSlots } memory { layout { size bank type clockSpeed manufacturer formFactor } } devices { gpu { vendorname class type blacklisted } pci { type vendorname productname blacklisted } usb { name bus device } } versions { core { unraid api kernel } packages { docker nginx php openssl } } } }',
    'net_ifaces'       => '{ netIfaces: info { networkInterfaces { name description operstate speed duplex mtu vlanId ipAddress ipv4Addresses { address netmask } ipv6Addresses { address } useDhcp gateway } } }',
    'services'         => '{ services { id name online version uptime { timestamp } } }',
    'registration'     => '{ registration { type state expiration updateExpiration } }',
    'vars'             => '{ vars { timeZone useNtp ntpServer1 safeMode configValid configError useSsh useTelnet shareMoverSchedule spindownDelay } }',
    'assignable_disks' => '{ assignableDisks { device name type size interfaceType firmwareRevision smartStatus temperature } }',
    'docker_networks'  => '{ dockerNetworks: docker { networks { id name driver scope internal enableIPv6 ipam containers } } }',
    'rclone'           => '{ rclone { remotes { name type } } }',
    'cloud'            => '{ cloud { error apiKey { valid } relay { status } minigraphql { status } cloud { status } } }',
    'boot_devices'     => '{ bootInfo: array { bootDevices { name device status temp fsType transport } } }',
];

function gql_handle(array $server, string $query, array $variables = [], int $timeout = 12): CurlHandle
{
    $h = curl_init(rtrim($server['url'], '/') . '/graphql');
    $body = ['query' => $query] + ($variables ? ['variables' => $variables] : []);
    curl_setopt_array($h, [
        CURLOPT_POST           => true,
        CURLOPT_POSTFIELDS     => json_encode($body),
        CURLOPT_HTTPHEADER     => ['Content-Type: application/json', 'x-api-key: ' . $server['api_key']],
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_CONNECTTIMEOUT => 4,
        CURLOPT_TIMEOUT        => $timeout,
        CURLOPT_FOLLOWLOCATION => false, // never forward the key elsewhere
    ]);
    curl_apply_tls($h, (bool) ($server['verify_tls'] ?? true));
    return $h;
}

/** @return array{data: ?array, error: ?string, reachable: bool} */
function gql_result(CurlHandle $h, ?string $raw): array
{
    $status = curl_getinfo($h, CURLINFO_RESPONSE_CODE);
    if ($status === 0) {
        return ['data' => null, 'error' => 'Unreachable', 'reachable' => false];
    }
    $json = json_decode((string) $raw, true);
    if (!is_array($json)) {
        return ['data' => null, 'error' => "HTTP $status from server", 'reachable' => true];
    }
    $error = isset($json['errors'][0]['message']) ? substr($json['errors'][0]['message'], 0, 200) : null;
    return ['data' => $json['data'] ?? null, 'error' => $error, 'reachable' => true];
}

function gql(array $server, string $query, array $variables = [], int $timeout = 60): array
{
    $h = gql_handle($server, $query, $variables, $timeout);
    $raw = curl_exec($h);
    return gql_result($h, $raw === false ? null : $raw);
}

/** Run many queries in parallel. $jobs: [[server, query, timeout], ...]; results keep the same keys. */
function gql_many(array $jobs): array
{
    $multi = curl_multi_init();
    $handles = [];
    foreach ($jobs as $i => [$server, $query, $timeout]) {
        $handles[$i] = gql_handle($server, $query, [], $timeout);
        curl_multi_add_handle($multi, $handles[$i]);
    }
    do {
        $state = curl_multi_exec($multi, $running);
        if ($running) {
            curl_multi_select($multi, 1.0);
        }
    } while ($running && $state === CURLM_OK);

    $out = [];
    foreach ($handles as $i => $h) {
        $out[$i] = gql_result($h, curl_multi_getcontent($h));
        curl_multi_remove_handle($multi, $h);
    }
    return $out;
}

/**
 * Physical uplinks and their VLANs. Docker, VPN and per-container interfaces are left out so
 * traffic is not counted twice. A server can override this with 'interfaces' => ['br0', ...].
 */
function uplinks(array $server, array $all): array
{
    if (!empty($server['interfaces'])) {
        return array_values(array_filter($all, fn($n) => in_array($n['name'], $server['interfaces'], true)));
    }
    $bridged = (bool) array_filter($all, fn($n) => preg_match('/^br0(\.\d+)?$/', $n['name']));
    // When br0 exists, eth and bond devices are its members.
    $pattern = $bridged ? '/^(br0(\.\d+)?|wlan\d+)$/' : '/^(eth\d+|bond\d+|wlan\d+)(\.\d+)?$/';
    return array_values(array_filter($all, fn($n) => preg_match($pattern, $n['name'])));
}

/** Extract max CPU/Disk temperatures (in °C) and extra hardware sensors from metrics.temperature.sensors. */
function extract_temps(array $sensors): array
{
    $cpu = null;
    $disk = null;
    $extra = [];
    foreach ($sensors as $s) {
        $val = $s['current']['value'] ?? null;
        if (!is_numeric($val)) {
            continue;
        }
        $c = (float) $val;
        if (strtoupper((string) ($s['current']['unit'] ?? 'CELSIUS')) === 'FAHRENHEIT') {
            $c = ($c - 32.0) * 5.0 / 9.0;
        }
        $type = strtoupper((string) ($s['type'] ?? ''));
        if ($type === 'CPU_PACKAGE' || $type === 'CPU_CORE') {
            $cpu = $cpu === null ? $c : max($cpu, $c);
        } elseif ($type === 'DISK' || $type === 'NVME') {
            $disk = $disk === null ? $c : max($disk, $c);
        } else {
            $name = trim((string) ($s['name'] ?? ''));
            if ($name !== '') {
                $extra[] = [
                    'name'     => $name,
                    'type'     => $type !== '' ? $type : 'OTHER',
                    'location' => is_string($s['location'] ?? null) ? $s['location'] : null,
                    'temp'     => round($c, 1),
                    'warning'  => is_numeric($s['warning'] ?? null) ? round((float) $s['warning'], 1) : null,
                    'critical' => is_numeric($s['critical'] ?? null) ? round((float) $s['critical'], 1) : null,
                ];
            }
        }
    }
    return [
        'cpu_temp'  => $cpu !== null ? round($cpu, 1) : null,
        'disk_temp' => $disk !== null ? round($disk, 1) : null,
        'sensors'   => $extra,
    ];
}

// Slow or optional sections cached for 10 minutes in app/data/slow-cache.php so SMART scans
// and forbidden optional scopes never block 30-second dashboard refreshes.
const SLOW_SECTIONS = [
    'disks', 'parity_history', 'flash', 'ups',
    'hardware', 'net_ifaces', 'services', 'registration', 'vars',
    'assignable_disks', 'docker_networks', 'rclone', 'cloud', 'boot_devices',
];
const OPTIONAL_SECTIONS = [
    'hardware', 'net_ifaces', 'services', 'registration', 'vars',
    'assignable_disks', 'docker_networks', 'rclone', 'cloud', 'boot_devices',
];
const SLOW_CACHE_TTL = 600;
const CPU_TEMP_TTL = 60;
// How long a drive must stay UNKNOWN before it is reported; longer than one slow-cache cycle.
const SMART_LOST_AFTER = 900;

/** Power draw (watts) and hottest package temperature from info.cpu.packages; null where not reported. */
function cpu_packages(?array $p): array
{
    $power = $p['totalPower'] ?? null;
    $temps = array_filter($p['temp'] ?? [], fn($t) => is_numeric($t) && $t > 0);
    return [
        'power' => is_numeric($power) && $power > 0 ? round((float) $power, 1) : null,
        'temp'  => $temps ? round((float) max($temps), 1) : null,
    ];
}

/** Per-thread load, plus the user and system shares of total CPU time averaged over all threads. */
function cpu_cores(array $cpus): array
{
    if (!$cpus) {
        return ['load' => [], 'user' => null, 'system' => null];
    }
    $mean = fn(array $keys) => round(array_sum(array_map(
        fn($c) => array_sum(array_map(fn($k) => (float) ($c[$k] ?? 0), $keys)), $cpus)) / count($cpus), 1);
    return [
        'load'   => array_map(fn($c) => (int) round((float) ($c['percentTotal'] ?? 0)), array_values($cpus)),
        'user'   => $mean(['percentUser', 'percentNice']),
        'system' => $mean(['percentSystem', 'percentIrq']),
    ];
}

/** Reclaimable cache (available but not free) as a share of total memory. */
function mem_cache_percent(?array $m): ?float
{
    $total = (float) ($m['total'] ?? 0);
    if ($total <= 0 || !isset($m['available'], $m['free'])) {
        return null;
    }
    return round(max(0.0, (float) $m['available'] - (float) $m['free']) / $total * 100, 1);
}

/** Sum of the given counters over the interfaces; null unless every one of them is reported. */
function net_counter(array $net, array $fields): ?float
{
    $sum = 0.0;
    foreach ($net as $n) {
        foreach ($fields as $f) {
            if (!is_numeric($n[$f] ?? null)) {
                return null;
            }
            $sum += (float) $n[$f];
        }
    }
    return $net ? $sum : null;
}

/** State, link metadata, and lifetime error counters of each uplink, for the interface table. */
function interface_health(array $net, array $infoIfaces = []): array
{
    $byName = [];
    foreach ($infoIfaces as $inf) {
        if (is_array($inf) && is_string($inf['name'] ?? null)) {
            $byName[$inf['name']] = $inf;
        }
    }
    return array_map(function ($n) use ($byName) {
        $inf = $byName[$n['name'] ?? ''] ?? [];
        $ip = is_string($inf['ipAddress'] ?? null) && $inf['ipAddress'] !== ''
            ? $inf['ipAddress']
            : ($inf['ipv4Addresses'][0]['address'] ?? null);
        return [
            'name'   => $n['name'],
            'state'  => $n['operstate'] ?? null,
            'util'   => is_numeric($n['utilizationPercent'] ?? null) ? round((float) $n['utilizationPercent'], 2) : null,
            'drops'  => net_counter([$n], ['receiveDropped', 'transmitDropped']),
            'errors' => net_counter([$n], ['receiveErrors', 'transmitErrors']),
            'speed'  => is_numeric($inf['speed'] ?? null) && (int) $inf['speed'] > 0 ? (int) $inf['speed'] : null,
            'ip'     => is_string($ip) ? $ip : null,
            'mtu'    => is_numeric($inf['mtu'] ?? null) ? (int) $inf['mtu'] : null,
            'duplex' => is_string($inf['duplex'] ?? null) ? $inf['duplex'] : null,
        ];
    }, array_values($net));
}

/**
 * Address of each server's Glances page for the links on its card. A configured address that
 * carries a user name or password is not sent to the browser.
 */
function attach_glances_links(array $status, array $servers): array
{
    foreach ($status as &$s) {
        $url = rtrim((string) ($servers[$s['key']]['glances_url'] ?? ''), '/');
        $p = parse_url($url);
        $ok = $url !== '' && is_array($p) && in_array(strtolower($p['scheme'] ?? ''), ['http', 'https'], true)
            && !empty($p['host']) && !isset($p['user']) && !isset($p['pass']);
        if ($ok) {
            $s['glances_url'] = $url;
        }
    }
    unset($s);
    return $status;
}

/** The cards in a Glances GPU response, with null for anything a card does not report. */
function gpu_list(?array $rows): array
{
    $num = fn($v) => is_numeric($v) ? round((float) $v, 1) : null;
    $out = [];
    foreach ($rows ?? [] as $g) {
        if (is_array($g) && isset($g['gpu_id'])) {
            $out[] = [
                'name' => substr((string) ($g['name'] ?? 'GPU'), 0, 80),
                'util' => $num($g['proc'] ?? null),
                'mem'  => $num($g['mem'] ?? null),
                'temp' => $num($g['temperature'] ?? null),
                'fan'  => $num($g['fan_speed'] ?? null),
            ];
        }
    }
    return array_slice($out, 0, 8);
}

/**
 * GPU readings from the Glances instance of each server that has a 'glances_url'; the Unraid API
 * reports none. Glances 4 and 3 answer on different paths, so both are asked at once.
 */
function gpu_all(array $servers): array
{
    $multi = curl_multi_init();
    $handles = [];
    foreach ($servers as $key => $server) {
        $base = rtrim((string) ($server['glances_url'] ?? ''), '/');
        if (!preg_match('#^https?://#i', $base)) {
            continue;
        }
        foreach ([4, 3] as $version) {
            $h = curl_init("$base/api/$version/gpu");
            curl_setopt_array($h, [
                CURLOPT_RETURNTRANSFER => true,
                CURLOPT_CONNECTTIMEOUT => 2,
                CURLOPT_TIMEOUT        => 3,
                CURLOPT_FOLLOWLOCATION => false,
            ]);
            curl_apply_tls($h, (bool) ($server['verify_tls'] ?? true));
            curl_multi_add_handle($multi, $h);
            $handles[] = [$key, $h];
        }
    }
    do {
        $state = curl_multi_exec($multi, $running);
        if ($running) {
            curl_multi_select($multi, 1.0);
        }
    } while ($running && $state === CURLM_OK);

    $out = [];
    foreach ($handles as [$key, $h]) {
        $rows = curl_getinfo($h, CURLINFO_RESPONSE_CODE) === 200 ? json_decode((string) curl_multi_getcontent($h), true) : null;
        if (is_array($rows) && ($list = gpu_list($rows))) {
            $out[$key] = $list;
        }
        curl_multi_remove_handle($multi, $h);
    }
    return $out;
}

/** CPU, memory, swap, power, UPS wattage, temperatures and uplink network counters. */
function metrics_all(array $servers, bool $refreshCpuTemp = false): array
{
    $fastQuery = '{ metrics { cpu { percentTotal cpus { percentTotal percentUser percentSystem percentNice percentIrq } }
        memory { percentTotal total available free swapTotal swapUsed percentSwapTotal } network { name operstate bytesReceived bytesSent receiveErrors transmitErrors
        receiveDropped transmitDropped utilizationPercent lastUpdated } } }';
    $packageQuery = '{ info { cpu { packages { totalPower temp } } } }';
    $diskTempQuery = '{ array { parities { temp } disks { temp } caches { temp } } }';
    $cpuTempQuery = '{ metrics { temperature { sensors { name type location current { value unit } warning critical } } } }';
    $upsPowerQuery = '{ upsDevices { power { currentPower loadPercentage } } }';

    $now = time();
    $tempCache = read_data_file('temp-cache.php', ['servers' => []]);
    $cachedTemps = is_array($tempCache['servers'] ?? null) ? $tempCache['servers'] : [];
    $slowCache = read_data_file('slow-cache.php', ['servers' => []]);
    $cachedSlow = is_array($slowCache['servers'] ?? null) ? $slowCache['servers'] : [];

    $jobs = [];
    $queriedTemp = [];
    foreach ($servers as $key => $server) {
        if (empty($server['api_key'])) {
            continue;
        }
        $jobs["$key|fast"] = [$server, $fastQuery, 8];
        $jobs["$key|disk"] = [$server, $diskTempQuery, 6];
        $jobs["$key|pkg"] = [$server, $packageQuery, 6];
        // Poll UPS wattage only for servers known to have UPS devices (or before slow-cache runs).
        $slowSec = $cachedSlow[$key]['sections'] ?? null;
        if ($slowSec === null || !empty($slowSec['upsDevices'])) {
            $jobs["$key|ups"] = [$server, $upsPowerQuery, 5];
        }
        // The sensor query is slow, so it runs at most once a minute (and refreshes extra sensors every 5m).
        $age = $now - (int) ($cachedTemps[$key]['sensors_at'] ?? 0);
        if ($refreshCpuTemp || (empty($cachedTemps[$key]['skip_sensors']) && $age >= CPU_TEMP_TTL) || $age >= 300) {
            $jobs["$key|temp"] = [$server, $cpuTempQuery, 12];
            $queriedTemp[$key] = true;
        }
    }
    $results = gql_many($jobs);
    $gpus = gpu_all($servers);

    $newTempEntries = [];
    $out = [];
    foreach ($servers as $key => $server) {
        $m = $results["$key|fast"]['data']['metrics'] ?? null;
        $net = uplinks($server, $m['network'] ?? []);

        // Fast disk/NVMe max temp directly from array (~50ms vs ~7,900ms for sensors).
        $diskTemp = null;
        $a = $results["$key|disk"]['data']['array'] ?? null;
        if (is_array($a)) {
            foreach (array_merge($a['parities'] ?? [], $a['disks'] ?? [], $a['caches'] ?? []) as $dk) {
                if (is_numeric($dk['temp'] ?? null)) {
                    $t = (float) $dk['temp'];
                    $diskTemp = $diskTemp === null ? $t : max($diskTemp, $t);
                }
            }
            if ($diskTemp !== null) {
                $diskTemp = round($diskTemp, 1);
            }
        }

        // UPS total wattage draw (null if no UPS reports currentPower).
        $upsPower = null;
        foreach ($results["$key|ups"]['data']['upsDevices'] ?? [] as $u) {
            $pw = $u['power']['currentPower'] ?? null;
            if (is_numeric($pw) && (float) $pw >= 0) {
                $upsPower = ($upsPower ?? 0.0) + (float) $pw;
            }
        }
        if ($upsPower !== null) {
            $upsPower = round($upsPower, 1);
        }

        // CPU temp from the package readings, else from the sensor query (also a disk_temp fallback).
        $pkg = cpu_packages($results["$key|pkg"]['data']['info']['cpu']['packages'] ?? null);
        $skipSensors = $pkg['temp'] !== null && $diskTemp !== null;
        $prev = $cachedTemps[$key] ?? [];
        $prevCpuTemp = $prev['cpu_temp'] ?? null;
        $prevAt = (int) ($prev['at'] ?? 0);
        $freshCpu = $pkg['temp'];
        $sensorsAt = (int) ($prev['sensors_at'] ?? 0);
        $extraSensors = is_array($prev['sensors'] ?? null) ? $prev['sensors'] : [];
        if (!empty($queriedTemp[$key])) {
            $sensorsAt = $now;
            $sensors = $results["$key|temp"]['data']['metrics']['temperature']['sensors'] ?? null;
            if (is_array($sensors)) {
                $extracted = extract_temps($sensors);
                $freshCpu ??= $extracted['cpu_temp'];
                $diskTemp ??= $extracted['disk_temp'];
                $extraSensors = $extracted['sensors'];
            }
        }
        // Keep the previous reading for up to 5m if a source hiccups under high load.
        $cpuTemp = $freshCpu ?? (($prevCpuTemp !== null && ($now - $prevAt) < 300) ? $prevCpuTemp : null);
        $newTempEntries[$key] = [
            'at'           => $freshCpu !== null ? $now : $prevAt,
            'cpu_temp'     => $cpuTemp,
            'sensors_at'   => $sensorsAt,
            'skip_sensors' => $skipSensors,
            'sensors'      => $extraSensors,
        ];
        $cores = cpu_cores($m['cpu']['cpus'] ?? []);
        $infoIfaces = $cachedSlow[$key]['sections']['netIfaces']['networkInterfaces'] ?? [];
        $interfaces = interface_health($net, is_array($infoIfaces) ? $infoIfaces : []);
        $utils = array_filter(array_column($interfaces, 'util'), 'is_numeric');
        $swapTotal = (float) ($m['memory']['swapTotal'] ?? 0);
        $swapPct = $swapTotal > 0 && is_numeric($m['memory']['percentSwapTotal'] ?? null)
            ? round((float) $m['memory']['percentSwapTotal'], 1)
            : null;

        $out[] = [
            'key'       => $key,
            'name'      => $server['name'],
            'cpu'       => isset($m['cpu']['percentTotal']) ? round((float) $m['cpu']['percentTotal'], 1) : null,
            'mem'       => isset($m['memory']['percentTotal']) ? round((float) $m['memory']['percentTotal'], 1) : null,
            'swap'      => $swapPct,
            'cpu_temp'  => $cpuTemp,
            'disk_temp' => $diskTemp,
            'power'     => $pkg['power'],
            'ups_power' => $upsPower,
            'cpu_user'  => $cores['user'],
            'cpu_sys'   => $cores['system'],
            'mem_cache' => mem_cache_percent($m['memory'] ?? null),
            'cores'     => $cores['load'],
            'link_util' => $utils ? max($utils) : null,
            'ifaces'    => $interfaces,
            'gpus'      => $gpus[$key] ?? [],
            'net'       => $net ? [
                'rx'         => array_sum(array_map(fn($n) => (float) $n['bytesReceived'], $net)),
                'tx'         => array_sum(array_map(fn($n) => (float) $n['bytesSent'], $net)),
                'drops'      => net_counter($net, ['receiveDropped', 'transmitDropped']),
                'errors'     => net_counter($net, ['receiveErrors', 'transmitErrors']),
                'at'         => $net[0]['lastUpdated'],
                'interfaces' => array_column($net, 'name'),
            ] : null,
        ];
    }

    if ($newTempEntries) {
        with_data_file('temp-cache.php', ['servers' => []], function (array &$c) use ($newTempEntries): void {
            $c['servers'] = array_merge($c['servers'] ?? [], $newTempEntries);
        });
    }

    return $out;
}

/**
 * Poll live metrics (unless $cachedOnly or a fresh sample was recorded < 4s ago), compute
 * server-side network rates, append to app/data/metrics-history.php (60m fine + 24h coarse),
 * and return history for the requested window.
 */
function record_and_fetch_metrics(array $servers, int $windowSec = 300, int $sinceMs = 0, bool $pollLive = true, bool $cachedOnly = false): array
{
    $fineSec = max(300, (int) (config()['history']['retention_minutes'] ?? 60) * 60);
    $coarseSec = 24 * 3600;
    $windowSec = max(60, min(30 * 86400, $windowSec));
    $closed = null;
    $nowMs = (int) round(microtime(true) * 1000);

    // Fast path: serve straight from metrics-history.php when cached-only or freshly polled (< 3.5s).
    $existing = read_data_file('metrics-history.php', ['names' => [], 'samples' => [], 'coarse' => [], 'prev_net' => []]);
    $existingSamples = $existing['samples'] ?? [];
    $lastExistingT = $existingSamples ? (int) $existingSamples[count($existingSamples) - 1]['t'] : 0;
    if ($cachedOnly || ($pollLive && $lastExistingT > 0 && ($nowMs - $lastExistingT) < 3500)) {
        $pollLive = false;
    }

    $live = $pollLive ? metrics_all($servers) : null;
    if ($live === null && !empty($existing['names'])) {
        $history = ['names' => $existing['names'], 'samples' => $existingSamples, 'coarse' => $existing['coarse'] ?? [], 'cores' => $existing['cores'] ?? [], 'ifaces' => $existing['ifaces'] ?? [], 'gpus' => $existing['gpus'] ?? []];
    } else {
        $history = with_data_file('metrics-history.php', ['names' => [], 'samples' => [], 'coarse' => [], 'prev_net' => []], function (array &$h) use ($servers, $live, $nowMs, $fineSec, $coarseSec, &$closed): array {
            $h['names'] = array_values(array_map(fn($k, $s) => [$k, $s['name']], array_keys($servers), $servers));
            $prevNet = $h['prev_net'] ?? [];
            $samples = $h['samples'] ?? [];
            $coarse = $h['coarse'] ?? [];

            if ($live !== null) {
                $last = $samples ? $samples[count($samples) - 1] : null;
                $v = [];
                foreach ($live as $s) {
                    $k = $s['key'];
                    $rx = null;
                    $tx = null;
                    $perMin = ['drops' => null, 'errors' => null];
                    $net = $s['net'];
                    if ($net && !empty($net['at'])) {
                        try {
                            $atMs = (int) round((float) (new DateTimeImmutable((string) $net['at']))->format('U.u') * 1000);
                        } catch (Throwable) {
                            $atMs = $nowMs;
                        }
                        $old = $prevNet[$k] ?? null;
                        if ($old && isset($old['at'], $old['rx'], $old['tx'])) {
                            $dt = ($atMs - (int) $old['at']) / 1000.0;
                            if ($dt > 0 && $dt <= 125 && $net['rx'] >= $old['rx'] && $net['tx'] >= $old['tx']) {
                                $rx = round(($net['rx'] - $old['rx']) / $dt, 1);
                                $tx = round(($net['tx'] - $old['tx']) / $dt, 1);
                            }
                            foreach (array_keys($perMin) as $c) {
                                // A counter that went down was reset, so that interval is unknown.
                                if ($dt > 0 && $dt <= 125 && isset($old[$c], $net[$c]) && $net[$c] >= $old[$c]) {
                                    $perMin[$c] = round(($net[$c] - $old[$c]) / $dt * 60, 1);
                                }
                            }
                        }
                        $prevNet[$k] = ['rx' => $net['rx'], 'tx' => $net['tx'], 'drops' => $net['drops'], 'errors' => $net['errors'], 'at' => $atMs];
                    } else {
                        unset($prevNet[$k]);
                    }
                    // Per-thread load is only kept for the latest poll; it is too bulky for history.
                    if ($s['cores']) {
                        $h['cores'][$k] = ['t' => $nowMs, 'load' => $s['cores']];
                    }
                    if ($s['ifaces']) {
                        $h['ifaces'][$k] = ['t' => $nowMs, 'list' => $s['ifaces']];
                    }
                    $v[$k] = [
                        'cpu'       => $s['cpu'],
                        'mem'       => $s['mem'],
                        'swap'      => $s['swap'],
                        'cpu_temp'  => $s['cpu_temp'],
                        'disk_temp' => $s['disk_temp'],
                        'rx'        => $rx,
                        'tx'        => $tx,
                        'power'     => $s['power'],
                        'ups_power' => $s['ups_power'],
                        'cpu_user'  => $s['cpu_user'],
                        'cpu_sys'   => $s['cpu_sys'],
                        'mem_cache' => $s['mem_cache'],
                        'net_drops' => $perMin['drops'],
                        'net_errors' => $perMin['errors'],
                        'link_util' => $s['link_util'],
                    ];
                    if ($s['gpus']) {
                        $h['gpus'][$k] = ['t' => $nowMs, 'list' => $s['gpus']];
                        foreach ($s['gpus'] as $n => $g) {
                            $v[$k] += ["gpu{$n}_util" => $g['util'], "gpu{$n}_mem" => $g['mem'], "gpu{$n}_temp" => $g['temp']];
                        }
                    }
                }
                $h['prev_net'] = $prevNet;
                if (!$last || ($nowMs - (int) $last['t']) >= 3500) {
                    $samples[] = ['t' => $nowMs, 'v' => $v];
                    $bucketMs = intdiv($nowMs, 300000) * 300000;
                    $cIdx = count($coarse) - 1;
                    if ($cIdx >= 0 && (int) ($coarse[$cIdx]['b'] ?? 0) === $bucketMs) {
                        $b =& $coarse[$cIdx];
                        $n = (int) ($b['n'] ?? 1) + 1;
                        $b['t'] = $nowMs;
                        $b['n'] = $n;
                        foreach ($v as $sk => $sv) {
                            $cur = $b['v'][$sk] ?? [];
                            foreach (['cpu', 'mem', 'swap', 'rx', 'tx', 'power', 'ups_power', 'cpu_user', 'cpu_sys', 'mem_cache', 'net_drops', 'net_errors', 'link_util', ...preg_grep('/^gpu\d+_(util|mem)$/', array_keys($sv))] as $avgKey) {
                                if ($sv[$avgKey] !== null) {
                                    $cur[$avgKey] = isset($cur[$avgKey])
                                        ? round((($cur[$avgKey] * ($n - 1)) + $sv[$avgKey]) / $n, 1)
                                        : $sv[$avgKey];
                                }
                            }
                            foreach (['cpu_temp', 'disk_temp', ...preg_grep('/^gpu\d+_temp$/', array_keys($sv))] as $maxKey) {
                                if ($sv[$maxKey] !== null) {
                                    $cur[$maxKey] = isset($cur[$maxKey]) ? max($cur[$maxKey], $sv[$maxKey]) : $sv[$maxKey];
                                }
                            }
                            $b['v'][$sk] = $cur;
                        }
                        unset($b);
                    } else {
                        $closed = $cIdx >= 0 ? $coarse[$cIdx] : null;
                        $coarse[] = ['b' => $bucketMs, 't' => $nowMs, 'n' => 1, 'v' => $v];
                    }
                }
            }

            $fineCutoff = $nowMs - $fineSec * 1000;
            $samples = array_values(array_filter($samples, fn($x) => (int) ($x['t'] ?? 0) >= $fineCutoff));
            if (count($samples) > 1000) {
                $samples = array_slice($samples, -1000);
            }
            $coarseCutoff = $nowMs - $coarseSec * 1000;
            $coarse = array_values(array_filter($coarse, fn($x) => (int) ($x['t'] ?? 0) >= $coarseCutoff));
            if (count($coarse) > 320) {
                $coarse = array_slice($coarse, -320);
            }
            $h['samples'] = $samples;
            $h['coarse'] = $coarse;
            return ['names' => $h['names'], 'samples' => $samples, 'coarse' => $coarse, 'cores' => $h['cores'] ?? [], 'ifaces' => $h['ifaces'] ?? [], 'gpus' => $h['gpus'] ?? []];
        });
    }

    if ($closed !== null) {
        record_hourly_metrics($closed, $nowMs);
    }

    if ($windowSec > $coarseSec && $sinceMs === 0) {
        // Hourly history, topped up with the 5-minute buckets not yet folded into it.
        $minT = $nowMs - $windowSec * 1000;
        $hours = read_data_file('metrics-hourly.php', ['hours' => []])['hours'] ?? [];
        $hours = array_values(array_filter($hours, fn($x) => (int) $x['t'] >= $minT));
        $lastHourT = $hours ? (int) $hours[count($hours) - 1]['t'] : 0;
        $tail = array_filter($history['coarse'], fn($x) => (int) $x['t'] >= $minT && (int) $x['t'] > $lastHourT);
        $filtered = array_map(fn($x) => ['t' => $x['t'], 'v' => $x['v']], array_merge($hours, array_values($tail)));
    } elseif ($windowSec > $fineSec && $sinceMs === 0) {
        $minT = $nowMs - $windowSec * 1000;
        $earliestFine = $history['samples'] ? (int) $history['samples'][0]['t'] : $nowMs;
        $older = array_values(array_filter(
            $history['coarse'],
            fn($x) => (int) $x['t'] >= $minT && (int) $x['t'] < $earliestFine
        ));
        $olderClean = array_map(fn($x) => ['t' => $x['t'], 'v' => $x['v']], $older);
        // Downsample the fine tail lightly for 24h view (every 4th point + latest) to keep payload compact.
        $fine = $history['samples'];
        if (count($fine) > 120) {
            $step = max(2, intdiv(count($fine), 90));
            $picked = [];
            foreach ($fine as $idx => $pt) {
                if ($idx % $step === 0 || $idx === count($fine) - 1) {
                    $picked[] = $pt;
                }
            }
            $fine = $picked;
        }
        $filtered = array_merge($olderClean, $fine);
    } else {
        $minT = $sinceMs > 0 ? $sinceMs : ($nowMs - $windowSec * 1000);
        $filtered = array_values(array_filter(
            $history['samples'],
            fn($x) => $sinceMs > 0 ? ((int) $x['t'] > $sinceMs) : ((int) $x['t'] >= $minT)
        ));
    }

    return [
        'servers' => $live ?? [],
        'names'   => $history['names'],
        'samples' => $filtered,
        'cores'   => (object) ($history['cores'] ?? []),
        'ifaces'  => (object) ($history['ifaces'] ?? []),
        'gpus'    => (object) ($history['gpus'] ?? []),
        'now'     => $nowMs,
    ];
}

/** Dismissing archives notifications; they stay in the server's archive. */
function notification_action(array $server, string $action, string $id, array $ids = [], ?string $importance = null): array
{
    if ($action === 'dismiss') {
        if ($id === '' || strlen($id) > 400) {
            return [400, 'Bad notification id'];
        }
        $r = gql($server, 'mutation($id: PrefixedID!) { archiveNotification(id: $id) { id } }', ['id' => $id]);
        $done = 'Notification dismissed';
    } elseif ($action === 'dismiss_selected') {
        $clean = array_values(array_filter($ids, fn($x) => is_string($x) && $x !== '' && strlen($x) <= 400));
        if (!$clean || count($clean) > 100) {
            return [400, 'Select 1 to 100 notifications'];
        }
        $r = gql($server, 'mutation($ids: [PrefixedID!]!) { archiveNotifications(ids: $ids) { unread { total } } }', ['ids' => $clean]);
        $n = count($clean);
        $done = "$n notification" . ($n === 1 ? '' : 's') . ' dismissed';
    } else {
        $imp = $importance !== null && $importance !== '' ? strtoupper($importance) : null;
        if ($imp !== null && !in_array($imp, ['INFO', 'WARNING', 'ALERT'], true)) {
            return [400, 'Bad importance filter'];
        }
        if ($imp !== null) {
            $r = gql($server, 'mutation($importance: NotificationImportance) { archiveAll(importance: $importance) { unread { total } } }', ['importance' => $imp]);
            $done = 'All ' . strtolower($imp) . ' notifications dismissed';
        } else {
            $r = gql($server, 'mutation { archiveAll { unread { total } } }');
            $done = 'All notifications dismissed';
        }
    }
    audit("action=$action server={$server['name']}" . ($importance ? " importance=$importance" : '') . ' result=' . ($r['error'] ?? 'ok'));
    return $r['error'] ? [502, $r['error']] : [200, "{$server['name']}: $done"];
}

/** Dismiss unread notifications across all configured servers. */
function notification_dismiss_all_servers(array $servers, ?string $importance = null): array
{
    $imp = $importance !== null && $importance !== '' ? strtoupper($importance) : null;
    if ($imp !== null && !in_array($imp, ['INFO', 'WARNING', 'ALERT'], true)) {
        return [400, 'Bad importance filter'];
    }
    $ok = 0;
    $errors = [];
    foreach ($servers as $server) {
        if (empty($server['api_key'])) {
            continue;
        }
        [$st, $msg] = notification_action($server, 'dismiss_all', '', [], $imp);
        if ($st === 200) {
            $ok++;
        } else {
            $errors[] = "{$server['name']} ($msg)";
        }
    }
    $label = $imp ? strtolower($imp) . ' notifications' : 'notifications';
    if ($errors) {
        return [502, "Dismissed $label on $ok server(s); failed: " . implode(', ', $errors)];
    }
    return [200, "Dismissed $label on $ok server" . ($ok === 1 ? '' : 's')];
}

/**
 * All sections of all servers, fetched in parallel. Slow/optional sections (disks SMART,
 * parity_history, flash, plugins, ups) are cached in app/data/slow-cache.php for 10 minutes
 * so 30s refreshes complete in ~1s instead of waiting ~10s on smartctl.
 */
function status_all(array $servers, bool $refreshSlow = false): array
{
    $now = time();
    $slowCache = read_data_file('slow-cache.php', ['servers' => []]);
    $cachedSlow = is_array($slowCache['servers'] ?? null) ? $slowCache['servers'] : [];

    $jobs = [];
    $out = [];
    $slowQueried = [];
    foreach ($servers as $key => $server) {
        $out[$key] = ['key' => $key, 'name' => $server['name'], 'url' => $server['url'], 'reachable' => false, 'sections' => [], 'errors' => []];
        if (empty($server['api_key'])) {
            $out[$key]['errors']['config'] = 'No API key configured';
            continue;
        }
        $slowFresh = !$refreshSlow
            && isset($cachedSlow[$key]['at'])
            && ($now - (int) $cachedSlow[$key]['at']) < SLOW_CACHE_TTL;
        if ($slowFresh) {
            $out[$key]['sections'] += ($cachedSlow[$key]['sections'] ?? []);
        } else {
            $slowQueried[$key] = ['at' => $now, 'sections' => []];
        }
        foreach (SECTIONS as $section => $query) {
            if ($slowFresh && in_array($section, SLOW_SECTIONS, true)) {
                continue;
            }
            $timeout = $section === 'disks' ? 18 : 12;
            $jobs["$key|$section"] = [$server, $query, $timeout];
        }
    }
    foreach (gql_many($jobs) as $job => $r) {
        [$key, $section] = explode('|', $job);
        $out[$key]['reachable'] = $out[$key]['reachable'] || $r['reachable'];
        if (!empty($r['data'])) {
            $out[$key]['sections'] += $r['data'];
            if (isset($slowQueried[$key]) && in_array($section, SLOW_SECTIONS, true)) {
                $slowQueried[$key]['sections'] += $r['data'];
            }
        }
        // Optional or service-disabled sections are not faults.
        $err = (string) ($r['error'] ?? '');
        $ignorable = in_array($section, OPTIONAL_SECTIONS, true)
            || ($section === 'vms' && str_contains($err, 'VMs are not available'))
            || ($section === 'parity_history' && (str_contains($err, 'not found') || str_contains($err, 'Forbidden')))
            || ($section === 'ups' && (str_contains($err, 'Forbidden') || str_contains($err, 'not available')))
            || ($section === 'flash' && str_contains($err, 'Forbidden'))
            || ($section === 'disks' && $err === 'Unreachable');
        if ($r['error'] && !$ignorable) {
            $out[$key]['errors'][$section] = $r['error'];
        }
    }
    // Only persist slow cache for servers that were actually reachable during the probe.
    $slowToSave = [];
    foreach ($slowQueried as $key => $entry) {
        if ($out[$key]['reachable']) {
            $slowToSave[$key] = $entry;
        }
    }
    if ($slowToSave) {
        with_data_file('slow-cache.php', ['servers' => []], function (array &$c) use ($slowToSave): void {
            $c['servers'] = array_merge($c['servers'] ?? [], $slowToSave);
        });
    }
    foreach ($out as $key => &$s) {
        $protected = array_map('strtolower', $servers[$key]['protected'] ?? []);
        if (isset($s['sections']['docker']['containers'])) {
            foreach ($s['sections']['docker']['containers'] as &$c) {
                $c['protected'] = in_array(container_name($c), $protected, true);
            }
            unset($c);
        }
        if (isset($s['sections']['array']['parityCheckStatus']) && is_array($s['sections']['array']['parityCheckStatus'])) {
            $s['sections']['array']['parityCheckStatus'] = normalize_parity_status($s['sections']['array']['parityCheckStatus']);
        }
        if (isset($s['sections']['docker']['portConflicts']['containerPorts'])) {
            $s['sections']['docker']['portConflicts']['containerPorts'] = shared_port_conflicts(
                $s['sections']['docker']['portConflicts']['containerPorts'], $s['sections']['docker']['containers'] ?? []);
        }
        $protectedVms = array_map('strtolower', $servers[$key]['protected_vms'] ?? []);
        if (isset($s['sections']['vms']['domains'])) {
            foreach ($s['sections']['vms']['domains'] as &$v) {
                $v['protected'] = in_array(strtolower((string) ($v['name'] ?? '')), $protectedVms, true);
            }
            unset($v);
        }
        $srvTime = is_string($s['sections']['info']['time'] ?? null) ? strtotime($s['sections']['info']['time']) : false;
        if ($srvTime !== false && $srvTime > 0) {
            $s['clock_skew_sec'] = $srvTime - time();
        }
    }
    unset($s);
    return record_history(attach_cpu_temps(track_smart(array_values($out))));
}

/**
 * The API reports only OK or UNKNOWN, so the useful signal is a drive that used to be OK and no
 * longer is. Remembers such drives in app/data/smart-state.php and marks them with smartLostSince.
 * Drives that never reported OK (common for USB) are ignored. Serial numbers stay on the server.
 */
function track_smart(array $status, ?int $now = null): array
{
    if (!array_filter($status, fn($s) => !empty($s['sections']['disks']))) {
        return $status;
    }
    $now ??= time();
    return with_data_file('smart-state.php', ['servers' => []], function (array &$state) use ($status, $now): array {
        foreach ($status as &$s) {
            foreach ($s['sections']['disks'] ?? [] as $i => $d) {
                // Device letters can change across reboots, so prefer the serial number.
                $serial = trim((string) ($d['serialNum'] ?? ''));
                $id = $serial !== '' ? $serial : ($d['name'] ?? '') . '|' . ($d['device'] ?? '');
                $smart = strtoupper((string) ($d['smartStatus'] ?? ''));
                if ($smart === 'OK') {
                    $state['servers'][$s['key']][$id] = ['unknown_since' => null];
                } elseif ($smart === 'UNKNOWN' && isset($state['servers'][$s['key']][$id])) {
                    $since = $state['servers'][$s['key']][$id]['unknown_since'] ?? $now;
                    $state['servers'][$s['key']][$id] = ['unknown_since' => $since];
                    if ($now - $since >= SMART_LOST_AFTER) {
                        $s['sections']['disks'][$i]['smartLostSince'] = $since;
                    }
                }
                unset($s['sections']['disks'][$i]['serialNum']);
            }
        }
        unset($s);
        return $status;
    });
}

/**
 * Add the latest CPU temperature collected by graph polling, so status refreshes never wait on
 * the slow sensor query. Readings older than 5 minutes are left out.
 */
function attach_cpu_temps(array $status): array
{
    $cache = read_data_file('temp-cache.php', ['servers' => []]);
    foreach ($status as &$s) {
        $t = $cache['servers'][$s['key']] ?? null;
        if (!empty($s['reachable']) && isset($t['cpu_temp'], $t['at']) && time() - (int) $t['at'] < 300) {
            $s['cpu_temp'] = $t['cpu_temp'];
        }
        if (!empty($s['reachable']) && !empty($t['sensors']) && is_array($t['sensors']) && isset($t['sensors_at']) && time() - (int) $t['sensors_at'] < 900) {
            $s['sensors'] = $t['sensors'];
        }
    }
    unset($s);
    return $status;
}

/**
 * Stale-while-revalidate status snapshot backed by app/data/status-cache.php.
 * - $cachedOnly: returns cached snapshot in <20ms if < 180s old (instant first paint).
 * - !$force: deduplicates rapid multi-tab refreshes within 8 seconds.
 * @return array{time: int, servers: array, cached: bool}
 */
function status_all_cached(array $servers, bool $cachedOnly = false, bool $force = false, bool $refreshSlow = false): array
{
    $now = time();
    $snap = read_data_file('status-cache.php', ['at' => 0, 'servers' => []]);
    $age = $now - (int) ($snap['at'] ?? 0);
    $hasSnap = !empty($snap['servers']) && is_array($snap['servers']);

    if ($cachedOnly && $hasSnap && $age < 180) {
        return ['time' => (int) $snap['at'], 'servers' => $snap['servers'], 'cached' => true];
    }
    if (!$force && $hasSnap && $age < 8) {
        return ['time' => (int) $snap['at'], 'servers' => $snap['servers'], 'cached' => true];
    }

    $fresh = status_all($servers, $refreshSlow);
    with_data_file('status-cache.php', ['at' => 0, 'servers' => []], function (array &$c) use ($now, $fresh): void {
        $c['at'] = $now;
        $c['servers'] = $fresh;
    });
    return ['time' => $now, 'servers' => $fresh, 'cached' => false];
}

/** Clear cached status snapshot after mutating actions so the next refresh reflects live changes. */
function invalidate_status_cache(bool $includeSlow = false): void
{
    with_data_file('status-cache.php', ['at' => 0, 'servers' => []], function (array &$c): void {
        $c['at'] = 0;
    });
    if ($includeSlow) {
        with_data_file('slow-cache.php', ['servers' => []], function (array &$c): void {
            $c['servers'] = [];
        });
    }
}

/**
 * The API reports every container port number used more than once, but containers with their own
 * network can all listen on the same one. Keep only containers that share a network: those on the
 * host's, or joined to another container's. Anything whose network is unknown is kept.
 */
function shared_port_conflicts(array $conflicts, array $containers): array
{
    $byId = [];
    $byName = [];
    foreach ($containers as $c) {
        $byId[(string) ($c['id'] ?? '')] = $c;
        $byName[container_name($c)] = $c;
    }
    $find = function (string $ref) use ($byId, $byName): ?array {
        $ref = ltrim($ref, '/');
        if (isset($byName[strtolower($ref)])) {
            return $byName[strtolower($ref)];
        }
        foreach ($byId as $id => $c) {
            $own = substr((string) strrchr(":$id", ':'), 1);
            if ($ref !== '' && ($id === $ref || str_starts_with($own, $ref))) {
                return $c;
            }
        }
        return null;
    };
    // Which network a container listens on; null when that cannot be told.
    $network = function (?array $c) use ($find): ?string {
        for ($hops = 0; $c !== null && $hops < 5; $hops++) {
            $mode = (string) ($c['hostConfig']['networkMode'] ?? '');
            if ($mode === '') {
                return null;
            }
            if (!str_starts_with($mode, 'container:')) {
                return $mode === 'host' ? 'host' : 'own:' . ($c['id'] ?? '');
            }
            $c = $find(substr($mode, 10));
        }
        return null;
    };
    $real = [];
    foreach ($conflicts as $conflict) {
        $groups = [];
        $unknown = false;
        foreach ($conflict['containers'] ?? [] as $member) {
            $net = $network($find((string) ($member['id'] ?? '')) ?? $find((string) ($member['name'] ?? '')));
            $unknown = $unknown || $net === null;
            $groups[$net ?? ''][] = $member;
        }
        if ($unknown) {
            $real[] = $conflict;
            continue;
        }
        foreach ($groups as $members) {
            if (count($members) > 1) {
                $real[] = ['containers' => $members] + $conflict;
            }
        }
    }
    return $real;
}

/**
 * Unraid 7.3 reports a check that is under way only through its status: PAUSED or RUNNING with
 * the running and paused flags empty. Fill them in so the card offers Resume or Pause, not Start.
 */
function normalize_parity_status(array $p): array
{
    $status = strtoupper((string) ($p['status'] ?? ''));
    if (($status === 'RUNNING' || $status === 'PAUSED') && !isset($p['running'])) {
        $p['running'] = true;
        $p['paused'] = $status === 'PAUSED';
    }
    return $p;
}

function container_name(array $c): string
{
    return strtolower(ltrim($c['names'][0] ?? '', '/'));
}

function is_dead_container(array $c): bool
{
    return ($c['state'] ?? '') !== 'RUNNING'
        && preg_match('/^dead\b/i', trim((string) ($c['status'] ?? ''))) === 1;
}

function run_container_mutation(array $server, string $id, string $action): array
{
    if ($action === 'remove_dead' || $action === 'remove') {
        return gql($server, 'mutation($id: PrefixedID!) { docker { removeContainer(id: $id, withImage: false) } }', ['id' => $id]);
    }
    if ($action === 'update') {
        return gql($server, 'mutation($id: PrefixedID!) { docker { updateContainer(id: $id) { id state } } }', ['id' => $id], 120);
    }
    $run = fn(string $verb) => gql($server, "mutation(\$id: PrefixedID!) { docker { $verb(id: \$id) { state } } }", ['id' => $id]);
    $r = $run($action);
    // Older Unraid API versions have no restart mutation.
    if ($action === 'restart' && str_contains((string) $r['error'], 'Cannot query field')) {
        $r = $run('stop');
        if (!$r['error']) {
            $r = $run('start');
        }
    }
    return $r;
}

/** @return array{0: int, 1: string} HTTP status and message */
function container_action(array $server, string $id, string $action): array
{
    if (!in_array($action, ['start', 'stop', 'restart', 'pause', 'unpause', 'remove', 'remove_dead', 'update'], true)) {
        return [400, 'Unknown action'];
    }
    // Look the container up fresh: the id from the browser is never trusted on its own.
    $list = gql($server, '{ docker { containers { id names state status } } }', [], 15);
    $found = null;
    foreach ($list['data']['docker']['containers'] ?? [] as $c) {
        if ($c['id'] === $id) {
            $found = $c;
        }
    }
    if (!$found) {
        return [$list['error'] ? 502 : 404, $list['error'] ?? 'No such container'];
    }
    $name = container_name($found);
    if (in_array($name, array_map('strtolower', $server['protected'] ?? []), true)) {
        return [403, "$name is protected"];
    }
    if ($action === 'remove_dead' && !is_dead_container($found)) {
        return [409, "$name is not dead"];
    }
    // Only a stopped container can be removed, so nothing in use disappears.
    if ($action === 'remove' && ($found['state'] ?? '') !== 'EXITED') {
        return [409, "Stop $name before removing it"];
    }
    $r = run_container_mutation($server, $id, $action);
    audit("action=$action server={$server['name']} container=$name result=" . ($r['error'] ?? 'ok'));
    $done = match ($action) {
        'remove_dead' => "$name: dead container removed",
        'remove'      => "$name: container removed",
        'update'      => "$name: update completed",
        default       => "$name: $action done",
    };
    if ($r['error']) {
        $err = $r['error'];
        if (str_starts_with($action, 'remove') && str_contains($err, 'Forbidden')) {
            return [403, "Forbidden — grant Delete: Docker on {$server['name']}'s Unraid API key"];
        }
        return [502, $err];
    }
    return [200, $done];
}

/** Bulk Docker actions: start stopped auto-start, restart unhealthy, remove dead, or update outdated containers. */
function docker_bulk_action(array $server, string $action): array
{
    if (!in_array($action, ['docker_start_stopped', 'docker_restart_unhealthy', 'docker_remove_dead', 'docker_update_all'], true)) {
        return [400, 'Unknown action'];
    }
    $list = gql($server, '{ docker { containers { id names state status autoStart isUpdateAvailable } } }', [], 15);
    if ($list['error'] && empty($list['data']['docker']['containers'])) {
        return [502, $list['error']];
    }
    $protected = array_map('strtolower', $server['protected'] ?? []);
    $verb = match ($action) {
        'docker_start_stopped'     => 'start',
        'docker_restart_unhealthy' => 'restart',
        'docker_remove_dead'       => 'remove_dead',
        'docker_update_all'        => 'update',
    };
    $ok = 0;
    $skipped = 0;
    $errors = [];

    foreach ($list['data']['docker']['containers'] ?? [] as $c) {
        $match = match ($action) {
            'docker_start_stopped'     => ($c['state'] ?? '') !== 'RUNNING' && !empty($c['autoStart']) && !is_dead_container($c),
            'docker_restart_unhealthy' => (bool) preg_match('/unhealthy/i', (string) ($c['status'] ?? '')),
            'docker_remove_dead'       => is_dead_container($c),
            'docker_update_all'        => !empty($c['isUpdateAvailable']) && !is_dead_container($c),
        };
        if (!$match) {
            continue;
        }
        $name = container_name($c);
        if (in_array($name, $protected, true)) {
            $skipped++;
            continue;
        }
        $r = run_container_mutation($server, $c['id'], $verb);
        audit("action=$action server={$server['name']} container=$name result=" . ($r['error'] ?? 'ok'));
        if ($r['error']) {
            $errors[] = "$name ({$r['error']})";
        } else {
            $ok++;
        }
    }

    if ($ok === 0 && !$errors) {
        $note = $skipped ? " (skipped $skipped protected)" : '';
        return [200, "{$server['name']}: no containers needed action$note"];
    }
    $past = match ($verb) {
        'start'       => 'started',
        'restart'     => 'restarted',
        'remove_dead' => 'removed',
        'update'      => 'updated',
    };
    $noun = $verb === 'remove_dead' ? 'dead container' : 'container';
    $msg = "{$server['name']}: $past $ok $noun" . ($ok === 1 ? '' : 's');
    if ($skipped) {
        $msg .= " ($skipped protected skipped)";
    }
    if ($errors) {
        return [502, "$msg; failed: " . implode(', ', array_slice($errors, 0, 3))];
    }
    return [200, $msg];
}

/** Fetch full details for one Docker container (ports, mounts, sizes, Tailscale, command). */
function container_details(array $server, string $id): array
{
    $list = gql($server, '{ docker { containers { id names } } }', [], 15);
    $exists = false;
    foreach ($list['data']['docker']['containers'] ?? [] as $c) {
        if (($c['id'] ?? '') === $id) {
            $exists = true;
            break;
        }
    }
    if (!$exists) {
        return [$list['error'] ? 502 : 404, $list['error'] ?? 'No such container'];
    }
    $q = 'query($id: PrefixedID!) { docker { container(id: $id) { id names image command state status autoStart autoStartOrder autoStartWait webUiUrl projectUrl supportUrl registryUrl iconUrl isUpdateAvailable isOrphaned isRebuildReady sizeRootFs sizeRw sizeLog lanIpPorts ports { ip privatePort publicPort type } mounts tailscaleEnabled tailscaleStatus { online backendState keyExpired keyExpiryDays webUiUrl } } } }';
    $r = gql($server, $q, ['id' => $id], 15);
    if ($r['error'] || empty($r['data']['docker']['container'])) {
        return [502, $r['error'] ?? 'Could not load container details'];
    }
    $c = $r['data']['docker']['container'];
    $protected = array_map('strtolower', $server['protected'] ?? []);
    $c['protected'] = in_array(container_name($c), $protected, true);
    return [200, ['server' => $server['name'], 'container' => $c]];
}

/** Toggle a container's autoStart flag via updateAutostartConfiguration. */
function container_autostart(array $server, string $id, bool $autoStart): array
{
    $list = gql($server, '{ docker { containers { id names autoStart } } }', [], 15);
    $found = null;
    foreach ($list['data']['docker']['containers'] ?? [] as $c) {
        if (($c['id'] ?? '') === $id) {
            $found = $c;
            break;
        }
    }
    if (!$found) {
        return [$list['error'] ? 502 : 404, $list['error'] ?? 'No such container'];
    }
    $name = container_name($found);
    if (in_array($name, array_map('strtolower', $server['protected'] ?? []), true)) {
        return [403, "$name is protected"];
    }
    $q = 'mutation($entries: [DockerAutostartEntryInput!]!) { docker { updateAutostartConfiguration(entries: $entries) } }';
    $r = gql($server, $q, ['entries' => [['id' => $id, 'autoStart' => $autoStart]]], 15);
    $stateStr = $autoStart ? 'on' : 'off';
    audit("action=docker_autostart server={$server['name']} container=$name autostart=$stateStr result=" . ($r['error'] ?? 'ok'));
    return $r['error'] ? [502, $r['error']] : [200, "{$server['name']}: $name auto-start $stateStr"];
}

/** Refresh Docker image update digests on a server. */
function docker_refresh_digests(array $server): array
{
    $r = gql($server, 'mutation { refreshDockerDigests }', [], 60);
    audit("action=docker_refresh_digests server={$server['name']} result=" . ($r['error'] ?? 'ok'));
    return $r['error'] ? [502, $r['error']] : [200, "{$server['name']}: checked for container updates"];
}

/** Fetch recent log lines for one Docker container (read-only; allowed on protected containers). */
function container_logs(array $server, string $id, int $tail = 200, ?string $since = null): array
{
    $list = gql($server, '{ docker { containers { id names state status } } }', [], 15);
    $found = null;
    foreach ($list['data']['docker']['containers'] ?? [] as $c) {
        if (($c['id'] ?? '') === $id) {
            $found = $c;
        }
    }
    if (!$found) {
        return [$list['error'] ? 502 : 404, $list['error'] ?? 'No such container'];
    }
    $tail = max(10, min(1000, $tail));
    $vars = ['id' => $id, 'tail' => $tail];
    if ($since !== null && $since !== '') {
        if (strlen($since) > 40 || !preg_match('/^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})$/', $since)) {
            return [400, 'Bad since timestamp'];
        }
        $vars['since'] = $since;
    }
    $query = 'query($id: PrefixedID!, $tail: Int, $since: DateTime) { docker { logs(id: $id, tail: $tail, since: $since) { containerId cursor lines { timestamp message } } } }';
    $r = gql($server, $query, $vars, 15);
    if ($r['error']) {
        return [502, $r['error']];
    }
    $logs = $r['data']['docker']['logs'] ?? [];
    return [200, [
        'server'    => $server['name'],
        'container' => ltrim((string) ($found['names'][0] ?? $id), '/'),
        'state'     => (string) ($found['state'] ?? ''),
        'status'    => (string) ($found['status'] ?? ''),
        'cursor'    => $logs['cursor'] ?? null,
        'lines'     => is_array($logs['lines'] ?? null) ? $logs['lines'] : [],
    ]];
}

/** List available Unraid system log files (requires Read: Logs API key scope). */
function system_log_files(array $server): array
{
    $r = gql($server, '{ logFiles { name path size modifiedAt } }', [], 12);
    if ($r['error']) {
        $msg = str_contains($r['error'], 'Forbidden')
            ? 'Forbidden — grant Read: Logs on this server\'s Unraid API key'
            : $r['error'];
        return [str_contains($r['error'], 'Forbidden') ? 403 : 502, $msg];
    }
    return [200, ['server' => $server['name'], 'files' => $r['data']['logFiles'] ?? []]];
}

/** Read trailing lines from one Unraid system log file (validated against live logFiles list). */
function system_log_content(array $server, string $path, int $lines = 200): array
{
    [$st, $list] = system_log_files($server);
    if ($st !== 200) {
        return [$st, $list];
    }
    $matched = null;
    foreach ($list['files'] as $f) {
        if (($f['path'] ?? '') === $path) {
            $matched = $f;
            break;
        }
    }
    if (!$matched) {
        return [404, 'Unknown log file'];
    }
    $lines = max(20, min(1000, $lines));
    $r = gql(
        $server,
        'query($path: String!, $lines: Int) { logFile(path: $path, lines: $lines) { path content totalLines startLine } }',
        ['path' => $path, 'lines' => $lines],
        15
    );
    if ($r['error']) {
        return [502, $r['error']];
    }
    $lf = $r['data']['logFile'] ?? [];
    return [200, [
        'server'     => $server['name'],
        'name'       => (string) ($matched['name'] ?? basename($path)),
        'path'       => $path,
        'totalLines' => (int) ($lf['totalLines'] ?? 0),
        'startLine'  => $lf['startLine'] ?? null,
        'content'    => (string) ($lf['content'] ?? ''),
    ]];
}

/** Probe each server's read-only API capabilities without exposing secrets. */
function probe_server_scopes(array $servers): array
{
    $probes = [
        'info'          => '{ info { versions { core { unraid } } } }',
        'array'         => '{ array { state } }',
        'docker'        => '{ docker { id } }',
        'vms'           => '{ vms { domains { id } } }',
        'shares'        => '{ shares { name } }',
        'notifications' => '{ notifications { overview { unread { total } } } }',
        'logs'          => '{ logFiles { name } }',
        'ups'           => '{ upsDevices { id } }',
        'flash'         => '{ flash { id } }',
    ];
    $jobs = [];
    $out = [];
    foreach ($servers as $key => $s) {
        $out[$key] = [
            'key'           => $key,
            'name'          => $s['name'],
            'url'           => $s['url'],
            'has_api_key'   => !empty($s['api_key']),
            'protected'     => array_values($s['protected'] ?? []),
            'protected_vms' => array_values($s['protected_vms'] ?? []),
            'scopes'        => [],
        ];
        if (empty($s['api_key'])) {
            continue;
        }
        foreach ($probes as $scope => $q) {
            $jobs["$key|$scope"] = [$s, $q, 8];
        }
    }
    foreach (gql_many($jobs) as $job => $r) {
        [$key, $scope] = explode('|', $job);
        $err = (string) ($r['error'] ?? '');
        $status = match (true) {
            !$r['reachable']                                            => 'offline',
            $err === ''                                                 => 'ok',
            str_contains($err, 'Forbidden')                             => 'forbidden',
            str_contains($err, 'not available') || str_contains($err, 'not found') => 'disabled',
            default                                                     => 'error',
        };
        $out[$key]['scopes'][$scope] = $status;
    }
    return array_values($out);
}

/**
 * Why the array cannot be started or stopped right now, or null if it can. $protected names the
 * running protected containers and VMs: stopping the array would stop them, and protection means
 * this dashboard never does that.
 */
function array_change_blocker(string $action, string $state, array $parity, array $protected): ?string
{
    $label = strtolower(str_replace('_', ' ', $state));
    if ($action === 'array_start') {
        return $state === 'STOPPED' ? null : "The array is $label, so it cannot be started";
    }
    if ($state !== 'STARTED') {
        return "The array is $label, so it cannot be stopped";
    }
    if (in_array(strtoupper((string) ($parity['status'] ?? '')), ['RUNNING', 'PAUSED'], true) || !empty($parity['running'])) {
        return 'A parity check is under way. Cancel it before stopping the array';
    }
    if ($protected) {
        return 'Stopping the array would also stop protected ' . implode(', ', array_slice($protected, 0, 5));
    }
    return null;
}

/** Start or stop the array, after a fresh look at its state. */
function array_action(array $server, string $action): array
{
    if (!in_array($action, ['array_start', 'array_stop'], true)) {
        return [400, 'Unknown action'];
    }
    $r = gql_many([
        'array'  => [$server, '{ array { state parityCheckStatus { status running } } }', 15],
        'docker' => [$server, '{ docker { containers { names state } } }', 15],
        'vms'    => [$server, '{ vms { domains { name state } } }', 15],
    ]);
    $state = $r['array']['data']['array']['state'] ?? null;
    if (!is_string($state)) {
        return [502, $r['array']['error'] ?? 'Could not read the array state'];
    }
    $protected = [];
    $wantContainers = array_map('strtolower', $server['protected'] ?? []);
    $wantVms = array_map('strtolower', $server['protected_vms'] ?? []);
    if ($action === 'array_stop') {
        $containers = $r['docker']['data']['docker']['containers'] ?? null;
        $vms = $r['vms']['data']['vms']['domains'] ?? null;
        // Without a list, protection cannot be checked, so nothing is stopped.
        if (($wantContainers && !is_array($containers)) || ($wantVms && !is_array($vms))) {
            return [502, 'Could not check which protected containers and VMs are running'];
        }
        foreach ($containers ?? [] as $c) {
            if (($c['state'] ?? '') === 'RUNNING' && in_array(container_name($c), $wantContainers, true)) {
                $protected[] = container_name($c);
            }
        }
        foreach ($vms ?? [] as $v) {
            if (($v['state'] ?? '') === 'RUNNING' && in_array(strtolower((string) ($v['name'] ?? '')), $wantVms, true)) {
                $protected[] = (string) $v['name'];
            }
        }
    }
    $why = array_change_blocker($action, $state, $r['array']['data']['array']['parityCheckStatus'] ?? [], $protected);
    if ($why !== null) {
        audit("action=$action server={$server['name']} result=refused: $why");
        return [409, $why];
    }
    $go = gql($server, 'mutation($input: ArrayStateInput!) { array { setState(input: $input) { state } } }',
        ['input' => ['desiredState' => $action === 'array_stop' ? 'STOP' : 'START']], 140);
    audit("action=$action server={$server['name']} result=" . ($go['error'] ?? 'ok'));
    if ($go['error']) {
        // A stop can take minutes while containers shut down, so a timeout may still be working.
        return [502, $go['reachable'] ? $go['error'] : 'No answer yet. The array may still be changing; check the server'];
    }
    return [200, "{$server['name']}: array " . ($action === 'array_stop' ? 'stopped' : 'started')];
}

/** VM lifecycle actions with fresh lookup and protected_vms enforcement. */
function vm_action(array $server, string $id, string $action): array
{
    $map = [
        'vm_start'      => 'start',
        'vm_stop'       => 'stop',
        'vm_pause'      => 'pause',
        'vm_resume'     => 'resume',
        'vm_reboot'     => 'reboot',
        'vm_reset'      => 'reset',
        'vm_force_stop' => 'forceStop',
    ];
    if (!isset($map[$action])) {
        return [400, 'Unknown action'];
    }
    $list = gql($server, '{ vms { domains { id name state } } }', [], 15);
    $found = null;
    foreach ($list['data']['vms']['domains'] ?? [] as $v) {
        if (($v['id'] ?? '') === $id) {
            $found = $v;
        }
    }
    if (!$found) {
        return [$list['error'] ? 502 : 404, $list['error'] ?? 'No such VM'];
    }
    $name = (string) ($found['name'] ?? $id);
    if (in_array(strtolower($name), array_map('strtolower', $server['protected_vms'] ?? []), true)) {
        return [403, "$name is protected"];
    }
    $verb = $map[$action];
    $r = gql($server, "mutation(\$id: PrefixedID!) { vm { $verb(id: \$id) } }", ['id' => $id]);
    audit("action=$action server={$server['name']} vm=$name result=" . ($r['error'] ?? 'ok'));
    $label = str_replace('_', ' ', substr($action, 3));
    return $r['error'] ? [502, $r['error']] : [200, "{$server['name']}: $name $label done"];
}

/** Parity check lifecycle controls. */
function parity_action(array $server, string $action): array
{
    $queries = [
        'parity_start'         => ['mutation { parityCheck { start(correct: false) } }', 'parity check started'],
        'parity_start_correct' => ['mutation { parityCheck { start(correct: true) } }', 'correcting parity check started'],
        'parity_pause'         => ['mutation { parityCheck { pause } }', 'parity check paused'],
        'parity_resume'        => ['mutation { parityCheck { resume } }', 'parity check resumed'],
        'parity_cancel'        => ['mutation { parityCheck { cancel } }', 'parity check cancelled'],
    ];
    if (!isset($queries[$action])) {
        return [400, 'Unknown action'];
    }
    [$query, $done] = $queries[$action];
    $r = gql($server, $query, [], 30);
    audit("action=$action server={$server['name']} result=" . ($r['error'] ?? 'ok'));
    return $r['error'] ? [502, $r['error']] : [200, "{$server['name']}: $done"];
}

/** Clear accumulated I/O and error counters for one array disk. */
function disk_clear_stats(array $server, string $diskId): array
{
    if ($diskId === '' || strlen($diskId) > 200) {
        return [400, 'Bad disk id'];
    }
    $list = gql($server, '{ array { parities { id name } disks { id name } caches { id name } } }', [], 15);
    $a = $list['data']['array'] ?? null;
    if (!is_array($a)) {
        return [502, $list['error'] ?? 'Could not list array disks'];
    }
    $found = null;
    foreach (array_merge($a['parities'] ?? [], $a['disks'] ?? [], $a['caches'] ?? []) as $dk) {
        if (($dk['id'] ?? '') === $diskId) {
            $found = $dk;
            break;
        }
    }
    if (!$found) {
        return [404, 'No such disk'];
    }
    $name = (string) ($found['name'] ?? $diskId);
    $r = gql($server, 'mutation($id: PrefixedID!) { array { clearArrayDiskStatistics(id: $id) } }', ['id' => $diskId], 20);
    audit("action=disk_clear_stats server={$server['name']} disk=$name result=" . ($r['error'] ?? 'ok'));
    return $r['error'] ? [502, $r['error']] : [200, "{$server['name']}: cleared statistics for $name"];
}

/** Fetch archived Unraid notifications for one server. */
function archived_notifications(array $server, int $limit = 50): array
{
    $lim = max(1, min(100, $limit));
    $q = "query { notifications { overview { archive { info warning alert total } } list(filter: { type: ARCHIVE, offset: 0, limit: $lim }) { id title subject description importance timestamp } } }";
    $r = gql($server, $q, [], 15);
    if ($r['error'] && empty($r['data']['notifications'])) {
        return [502, $r['error']];
    }
    $n = $r['data']['notifications'] ?? [];
    return [200, [
        'server'   => $server['name'],
        'overview' => $n['overview']['archive'] ?? ['info' => 0, 'warning' => 0, 'alert' => 0, 'total' => 0],
        'list'     => is_array($n['list'] ?? null) ? $n['list'] : [],
    ]];
}

/** Restore or delete archived notifications on one server. */
function archived_notification_action(array $server, string $action, string $id = '', ?string $importance = null): array
{
    if ($action === 'unarchive_notification') {
        if ($id === '' || strlen($id) > 400) {
            return [400, 'Bad notification id'];
        }
        $r = gql($server, 'mutation($id: PrefixedID!) { unreadNotification(id: $id) { id } }', ['id' => $id], 20);
        $done = 'Notification restored to unread';
    } elseif ($action === 'unarchive_all') {
        $imp = $importance !== null && $importance !== '' ? strtoupper($importance) : null;
        if ($imp !== null && !in_array($imp, ['INFO', 'WARNING', 'ALERT'], true)) {
            return [400, 'Bad importance filter'];
        }
        $r = $imp !== null
            ? gql($server, 'mutation($importance: NotificationImportance) { unarchiveAll(importance: $importance) { unread { total } } }', ['importance' => $imp], 20)
            : gql($server, 'mutation { unarchiveAll { unread { total } } }', [], 20);
        $done = 'Archived notifications restored';
    } elseif ($action === 'delete_archived_notifications') {
        $r = gql($server, 'mutation { deleteArchivedNotifications { archive { total } } }', [], 20);
        $done = 'Archived notifications deleted';
    } else {
        return [400, 'Unknown action'];
    }
    audit("action=$action server={$server['name']} result=" . ($r['error'] ?? 'ok'));
    return $r['error'] ? [502, $r['error']] : [200, "{$server['name']}: $done"];
}
