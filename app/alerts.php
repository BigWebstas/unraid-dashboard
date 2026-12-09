<?php
declare(strict_types=1);

// Settings a server entry may override with its own 'alerts' block.
const SERVER_ALERT_KEYS = ['cpu_warn', 'cpu_crit', 'cpu_temp_warn', 'cpu_temp_crit', 'mem_warn', 'mem_crit',
    'disk_temp_warn', 'disk_temp_crit', 'cache_temp_warn', 'cache_temp_crit', 'array_warn', 'array_crit',
    'parity_max_age_days', 'disk_temp_rise'];

/** The numeric overrides configured for one server. */
function server_alert_overrides(string $key): array
{
    $own = config()['servers'][$key]['alerts'] ?? [];
    return is_array($own) ? array_filter(array_intersect_key($own, array_flip(SERVER_ALERT_KEYS)), 'is_numeric') : [];
}

/** Time of the last parity check that finished, or null if the history holds none. */
function last_parity_success(array $history): ?int
{
    $times = [];
    foreach ($history as $run) {
        $t = strtotime((string) ($run['date'] ?? ''));
        if ($t !== false && strtoupper((string) ($run['status'] ?? '')) === 'COMPLETED') {
            $times[] = $t;
        }
    }
    return $times ? max($times) : null;
}

/** Evaluate threshold and health alerts across all servers from status_all() output. */
function evaluate_alerts(array $serversStatus, array $cfg): array
{
    $alerts = [];
    $add = function (array $s, string $severity, string $kind, string $item, string $title, string $detail) use (&$alerts): void {
        $id = $s['key'] . ':' . $kind . ($item !== '' ? ':' . $item : '');
        $alerts[] = [
            'id'          => $id,
            'server'      => $s['key'],
            'server_name' => $s['name'],
            'severity'    => $severity, // 'crit' | 'warn'
            'kind'        => $kind,
            'title'       => $title,
            'detail'      => $detail,
        ];
    };

    $shared = $cfg;
    foreach ($serversStatus as $s) {
        $cfg = array_merge($shared, server_alert_overrides((string) $s['key']));
        if (!empty($s['errors']['config'])) {
            continue;
        }
        if (empty($s['reachable'])) {
            $add($s, 'crit', 'offline', '', 'Server unreachable', 'No response from Unraid API');
            continue;
        }
        $d = $s['sections'] ?? [];

        // Unexpected restarts stay visible for a day. The id carries the boot time so each is new.
        $rebooted = $s['history']['availability']['rebootedAt'] ?? null;
        if ($rebooted) {
            $add($s, 'warn', 'reboot', (string) $rebooted, 'Server restarted', 'Booted ' . date('M j H:i', (int) $rebooted));
        }

        // Parity check overdue (0 days turns it off)
        $maxAge = (int) ($cfg['parity_max_age_days'] ?? 35);
        if ($maxAge > 0 && !empty($d['array']['parities']) && !empty($d['parityHistory']) && empty($d['array']['parityCheckStatus']['running'])) {
            $last = last_parity_success($d['parityHistory']);
            $age = $last === null ? null : intdiv(time() - $last, 86400);
            if ($age === null || $age > $maxAge) {
                $add($s, 'warn', 'parity_overdue', '', 'Parity check overdue', $age === null ? 'No completed check in the history' : "Last completed $age days ago (limit $maxAge)");
            }
        }

        // Disk trends: errors still climbing, or a drive far hotter than it has been
        $rise = (float) ($cfg['disk_temp_rise'] ?? 8);
        foreach ((array) ($s['history']['disks'] ?? []) as $dname => $trend) {
            $trend = (array) $trend;
            if (($trend['newErrors'] ?? 0) > 0) {
                $add($s, 'warn', 'disk_errors_rising', (string) $dname, "Disk $dname errors rising", "+{$trend['newErrors']} in the last 24 hours");
            }
            if ($rise > 0 && ($trend['rise'] ?? null) !== null && $trend['rise'] >= $rise) {
                $add($s, 'warn', 'disk_temp_unusual', (string) $dname, "Disk $dname unusually warm", sprintf('%.0f°C above its previous 14-day high', $trend['rise']));
            }
        }

        // CPU
        $cpu = $d['metrics']['cpu']['percentTotal'] ?? null;
        if (is_numeric($cpu)) {
            $v = (float) $cpu;
            if ($v >= $cfg['cpu_crit']) {
                $add($s, 'crit', 'cpu', '', 'CPU critical', sprintf('%.0f%% (threshold %d%%)', $v, $cfg['cpu_crit']));
            } elseif ($v >= $cfg['cpu_warn']) {
                $add($s, 'warn', 'cpu', '', 'CPU high', sprintf('%.0f%% (threshold %d%%)', $v, $cfg['cpu_warn']));
            }
        }

        // CPU temperature (a threshold of 0 turns that level off)
        $cpuTemp = $s['cpu_temp'] ?? null;
        if (is_numeric($cpuTemp)) {
            $t = (float) $cpuTemp;
            $tCrit = (float) ($cfg['cpu_temp_crit'] ?? 90);
            $tWarn = (float) ($cfg['cpu_temp_warn'] ?? 80);
            if ($tCrit > 0 && $t >= $tCrit) {
                $add($s, 'crit', 'cpu_temp', '', 'CPU overheating', sprintf('%.0f°C (threshold %.0f°C)', $t, $tCrit));
            } elseif ($tWarn > 0 && $t >= $tWarn) {
                $add($s, 'warn', 'cpu_temp', '', 'CPU running hot', sprintf('%.0f°C (threshold %.0f°C)', $t, $tWarn));
            }
        }

        // Memory
        $mem = $d['metrics']['memory']['percentTotal'] ?? null;
        if (is_numeric($mem)) {
            $v = (float) $mem;
            if ($v >= $cfg['mem_crit']) {
                $add($s, 'crit', 'memory', '', 'Memory critical', sprintf('%.0f%% (threshold %d%%)', $v, $cfg['mem_crit']));
            } elseif ($v >= $cfg['mem_warn']) {
                $add($s, 'warn', 'memory', '', 'Memory high', sprintf('%.0f%% (threshold %d%%)', $v, $cfg['mem_warn']));
            }
        }

        // Array, parity, and disks
        if (!empty($d['array'])) {
            $a = $d['array'];
            $state = (string) ($a['state'] ?? '');
            if ($state !== '' && $state !== 'STARTED') {
                $add($s, 'crit', 'array_state', '', 'Array ' . strtolower(str_replace('_', ' ', $state)), 'Array is not started');
            }
            $totalKb = (float) ($a['capacity']['kilobytes']['total'] ?? 0);
            $usedKb = (float) ($a['capacity']['kilobytes']['used'] ?? 0);
            if ($totalKb > 0) {
                $pct = 100.0 * $usedKb / $totalKb;
                if ($pct >= $cfg['array_crit']) {
                    $add($s, 'crit', 'array_cap', '', 'Array nearly full', sprintf('%.0f%% used (threshold %d%%)', $pct, $cfg['array_crit']));
                } elseif ($pct >= $cfg['array_warn']) {
                    $add($s, 'warn', 'array_cap', '', 'Array usage high', sprintf('%.0f%% used (threshold %d%%)', $pct, $cfg['array_warn']));
                }
            }
            $pErrors = (int) ($a['parityCheckStatus']['errors'] ?? 0);
            if ($pErrors > 0) {
                $add($s, 'crit', 'parity_errors', '', 'Parity check errors', "$pErrors errors recorded");
            }
            $diskGroups = [
                [array_merge($a['parities'] ?? [], $a['disks'] ?? []), false],
                [$a['caches'] ?? [], true],
            ];
            foreach ($diskGroups as [$disks, $isPool]) {
                foreach ($disks as $disk) {
                    // Limits follow the drive type; without it, pools are assumed solid state.
                    $ssd = is_bool($disk['rotational'] ?? null) ? !$disk['rotational'] : $isPool;
                    $tWarn = $ssd ? ($cfg['cache_temp_warn'] ?? 55) : $cfg['disk_temp_warn'];
                    $tCrit = $ssd ? ($cfg['cache_temp_crit'] ?? 65) : $cfg['disk_temp_crit'];
                    $dname = (string) ($disk['name'] ?? 'disk');
                    $errs = (int) ($disk['numErrors'] ?? 0);
                    $status = $disk['status'] ?? null;
                    $badStatus = !in_array($status, ['DISK_OK', 'DISK_NP', null], true);
                    if ($errs > 0 || $badStatus) {
                        $parts = [];
                        if ($badStatus) {
                            $parts[] = strtolower(str_replace('_', ' ', (string) $status));
                        }
                        if ($errs > 0) {
                            $parts[] = "$errs errors";
                        }
                        $add($s, 'crit', 'disk_health', $dname, "Disk $dname fault", implode(', ', $parts));
                    }
                    $temp = $disk['temp'] ?? null;
                    if (is_numeric($temp)) {
                        $t = (float) $temp;
                        if ($t >= $tCrit) {
                            $add($s, 'crit', 'disk_temp', $dname, "Disk $dname overheating", sprintf('%.0f°C (threshold %d°C)', $t, $tCrit));
                        } elseif ($t >= $tWarn) {
                            $add($s, 'warn', 'disk_temp', $dname, "Disk $dname warm", sprintf('%.0f°C (threshold %d°C)', $t, $tWarn));
                        }
                    }
                }
            }
        }

        // Physical disk SMART health
        foreach ($d['disks'] ?? [] as $pd) {
            $smart = strtoupper((string) ($pd['smartStatus'] ?? ''));
            if ($smart !== '' && !in_array($smart, ['OK', 'UNKNOWN'], true)) {
                $dev = (string) ($pd['name'] ?: ($pd['device'] ?? 'disk'));
                $add($s, 'crit', 'disk_smart', strtolower(preg_replace('/[^a-zA-Z0-9._-]/', '_', $dev)), "SMART $smart on $dev", (string) ($pd['device'] ?? ''));
            }
        }

        // A drive that reported OK before and now cannot report its SMART status
        foreach ($d['disks'] ?? [] as $pd) {
            if (!empty($pd['smartLostSince'])) {
                $dev = (string) ($pd['name'] ?: ($pd['device'] ?? 'disk'));
                $node = basename((string) ($pd['device'] ?? ''));
                $item = strtolower(preg_replace('/[^a-zA-Z0-9._-]/', '_', "$dev-$node"));
                $add($s, 'warn', 'disk_smart_lost', $item, "SMART status lost on $dev", trim(($pd['device'] ?? '') . ' reported OK before and now reports UNKNOWN'));
            }
        }

        // UPS power / battery status
        foreach ($d['upsDevices'] ?? [] as $ups) {
            $uName = (string) ($ups['name'] ?: ($ups['model'] ?? 'UPS'));
            $uStatus = strtoupper((string) ($ups['status'] ?? ''));
            $uKey = strtolower(preg_replace('/[^a-zA-Z0-9._-]/', '_', (string) ($ups['id'] ?? $uName)));
            $bat = $ups['battery']['chargeLevel'] ?? null;
            $health = strtolower(trim((string) ($ups['battery']['health'] ?? '')));
            if ($uStatus !== '' && !str_contains($uStatus, 'ONLINE')) {
                $detail = $uStatus . (is_numeric($bat) ? " · battery {$bat}%" : '');
                $add($s, 'crit', 'ups', $uKey, "UPS $uName: $uStatus", $detail);
            } elseif (is_numeric($bat) && (int) $bat < 50) {
                $add($s, 'warn', 'ups', $uKey, "UPS $uName low battery", "Battery {$bat}%");
            }
            if ($health !== '' && !in_array($health, ['good', 'ok', 'unknown'], true)) {
                $add($s, 'warn', 'ups_health', $uKey, "UPS $uName battery: {$ups['battery']['health']}", 'Battery health check reported replacement or fault');
            }
        }

        // Docker port conflicts
        $lanConflicts = $d['docker']['portConflicts']['lanPorts'] ?? [];
        $contConflicts = $d['docker']['portConflicts']['containerPorts'] ?? [];
        $conflictCount = count($lanConflicts) + count($contConflicts);
        if ($conflictCount > 0) {
            $first = $lanConflicts[0]['lanIpPort'] ?? (($contConflicts[0]['privatePort'] ?? '') . '/' . ($contConflicts[0]['type'] ?? ''));
            $add($s, 'warn', 'port_conflict', '', "$conflictCount Docker port conflict" . ($conflictCount === 1 ? '' : 's'), $first ? "e.g. $first" : 'Multiple containers share a port');
        }

        // Docker containers
        foreach ($d['docker']['containers'] ?? [] as $c) {
            $cname = container_name($c);
            $status = (string) ($c['status'] ?? '');
            $state = (string) ($c['state'] ?? '');
            if (is_dead_container($c)) {
                $add($s, 'warn', 'docker', $cname, "Container $cname is dead", $status !== '' ? $status : $state);
            } elseif (preg_match('/unhealthy/i', $status)) {
                $add($s, 'warn', 'docker', $cname, "Container $cname unhealthy", $status);
            } elseif ($state !== 'RUNNING' && !empty($c['autoStart'])) {
                $add($s, 'warn', 'docker', $cname, "Auto-start container $cname stopped", $status !== '' ? $status : $state);
            }
        }

        // VMs
        foreach ($d['vms']['domains'] ?? [] as $vm) {
            if (($vm['state'] ?? '') === 'CRASHED') {
                $vname = (string) ($vm['name'] ?? 'vm');
                $add($s, 'crit', 'vm', strtolower($vname), "VM $vname crashed", 'Domain state is CRASHED');
            }
        }

        // Unread Unraid notifications (alerts / warnings)
        $unread = $d['notifications']['overview']['unread'] ?? null;
        if (is_array($unread)) {
            $aCount = (int) ($unread['alert'] ?? 0);
            $wCount = (int) ($unread['warning'] ?? 0);
            if ($aCount > 0) {
                $add($s, 'crit', 'unraid_alert', '', "$aCount Unraid alert" . ($aCount === 1 ? '' : 's'), 'Unread alert notifications on server');
            } elseif ($wCount > 0) {
                $add($s, 'warn', 'unraid_warning', '', "$wCount Unraid warning" . ($wCount === 1 ? '' : 's'), 'Unread warning notifications on server');
            }
        }

        // Clock skew (>= 2 minutes off from dashboard server)
        $skew = $s['clock_skew_sec'] ?? null;
        if (is_int($skew) && abs($skew) >= 120) {
            $mins = round(abs($skew) / 60, 1);
            $dir = $skew > 0 ? 'ahead' : 'behind';
            $add($s, 'warn', 'clock_skew', '', "Clock skew ({$mins}m $dir)", 'Check NTP settings on server');
        }

        // Core services health
        foreach ($d['services'] ?? [] as $svc) {
            if (is_array($svc) && ($svc['online'] ?? true) === false) {
                $sname = (string) ($svc['name'] ?? 'service');
                $add($s, 'warn', 'service', strtolower(preg_replace('/[^a-zA-Z0-9._-]/', '_', $sname)), "Service $sname offline", 'Core Unraid service reported offline');
            }
        }

        // License / registration status & upcoming expiration
        $reg = $d['registration'] ?? null;
        if (is_array($reg)) {
            $rState = strtoupper((string) ($reg['state'] ?? ''));
            $badReg = in_array($rState, ['EXPIRED', 'BLACKLISTED', 'EGUID', 'ENOKEYFILE', 'ENOKEYFILE1', 'ENOKEYFILE2', 'ETRIAL', 'INVALID'], true);
            if ($badReg) {
                $add($s, 'crit', 'license', '', "Unraid license: " . strtolower($rState), 'Check Registration in Unraid settings');
            } else {
                foreach ([['expiration', 'License expires'], ['updateExpiration', 'OS update eligibility expires']] as [$field, $label]) {
                    $expRaw = $reg[$field] ?? null;
                    $expTs = is_string($expRaw) && $expRaw !== '' ? strtotime($expRaw) : false;
                    if ($expTs !== false && $expTs > 0) {
                        $days = (int) floor(($expTs - time()) / 86400);
                        if ($days <= 30) {
                            $detail = $days < 0 ? 'Expired ' . abs($days) . ' days ago' : ($days === 0 ? 'Expires today' : "In $days days (" . date('Y-m-d', $expTs) . ')');
                            $add($s, 'warn', 'license', $field, $label, $detail);
                        }
                    }
                }
            }
        }

        // Server config & security hygiene (from vars)
        $vars = $d['vars'] ?? null;
        if (is_array($vars)) {
            if (!empty($vars['safeMode'])) {
                $add($s, 'warn', 'safe_mode', '', 'Booted in Safe Mode', 'Plugins are disabled until normal reboot');
            }
            if (($vars['configValid'] ?? true) === false) {
                $errTxt = is_string($vars['configError'] ?? null) && $vars['configError'] !== '' ? $vars['configError'] : 'Invalid Unraid configuration';
                $add($s, 'crit', 'config_error', '', 'Unraid config error', $errTxt);
            }
            if (!empty($vars['useTelnet'])) {
                $add($s, 'warn', 'telnet_enabled', '', 'Telnet enabled', 'Disable Telnet in Management Access (use SSH instead)');
            }
        }

        // Unraid Connect error
        $cloudErr = $d['cloud']['error'] ?? null;
        if (is_string($cloudErr) && trim($cloudErr) !== '') {
            $add($s, 'warn', 'cloud', '', 'Unraid Connect error', substr(trim($cloudErr), 0, 140));
        }
    }

    // Sort critical before warning, then by server and id for stable rendering.
    usort($alerts, fn($a, $b) => ($a['severity'] === $b['severity'] ? 0 : ($a['severity'] === 'crit' ? -1 : 1))
        ?: strcmp($a['server'], $b['server'])
        ?: strcmp($a['id'], $b['id']));
    return $alerts;
}

/** Attach snooze and per-server maintenance metadata to evaluated alerts. */
function attach_alert_state(array $alerts): array
{
    $now = time();
    $state = read_data_file('alert-state.php', ['snoozed' => [], 'maintenance' => [], 'sent' => []]);
    $snoozed = $state['snoozed'] ?? [];
    $maint = array_filter($state['maintenance'] ?? [], fn($t) => (int) $t > $now);
    $activeCount = 0;
    $snoozedCount = 0;
    foreach ($alerts as &$a) {
        $sUntil = (int) ($snoozed[$a['id']] ?? 0);
        $mUntil = (int) ($maint[$a['server']] ?? 0);
        $until = max($sUntil, $mUntil);
        $a['in_maintenance'] = $mUntil > $now;
        if ($until > $now) {
            $a['snoozed_until'] = $until;
            $snoozedCount++;
        } else {
            $a['snoozed_until'] = null;
            $activeCount++;
        }
    }
    unset($a);
    return ['alerts' => $alerts, 'active_count' => $activeCount, 'snoozed_count' => $snoozedCount, 'maintenance' => $maint];
}

/** Enable or clear per-server maintenance mode (silences all alerts & webhooks for that server). */
function server_maintenance_action(string $serverKey, string $serverName, int $minutes): array
{
    // -1 keeps maintenance on until someone turns it off.
    $open = $minutes === -1;
    if ($minutes <= 0 && !$open) {
        with_data_file('alert-state.php', ['snoozed' => [], 'maintenance' => [], 'sent' => []], function (array &$s) use ($serverKey): void {
            unset($s['maintenance'][$serverKey]);
        });
        audit("action=server_maintenance server=$serverName minutes=0 result=ok");
        return [200, "$serverName: maintenance mode ended"];
    }
    $mins = max(15, min(1440, $minutes));
    $until = time() + ($open ? 10 * 365 * 86400 : $mins * 60);
    with_data_file('alert-state.php', ['snoozed' => [], 'maintenance' => [], 'sent' => []], function (array &$s) use ($serverKey, $until): void {
        $now = time();
        $s['maintenance'] = array_filter($s['maintenance'] ?? [], fn($t) => (int) $t > $now);
        $s['maintenance'][$serverKey] = $until;
    });
    audit("action=server_maintenance server=$serverName minutes=" . ($open ? -1 : $mins) . ' result=ok');
    $label = $mins >= 60 ? round($mins / 60, 1) . 'h' : "{$mins}m";
    return [200, "$serverName: maintenance mode active " . ($open ? 'until turned off' : "for $label")];
}

/** Snooze or unsnooze alerts in app/data/alert-state.php. */
function alert_snooze_action(string $action, string $id, int $minutes = 60): array
{
    if ($action === 'alert_unsnooze_all') {
        with_data_file('alert-state.php', ['snoozed' => [], 'sent' => []], function (array &$s): void {
            $s['snoozed'] = [];
        });
        audit('action=alert_unsnooze_all result=ok');
        return [200, 'Cleared all snoozed alerts'];
    }
    if ($id === '' || strlen($id) > 200 || !preg_match('/^[a-zA-Z0-9._:@\/-]+$/', $id)) {
        return [400, 'Bad alert id'];
    }
    if ($action === 'alert_unsnooze') {
        with_data_file('alert-state.php', ['snoozed' => [], 'sent' => []], function (array &$s) use ($id): void {
            unset($s['snoozed'][$id]);
        });
        audit("action=alert_unsnooze id=$id result=ok");
        return [200, 'Alert unsnoozed'];
    }
    $mins = max(5, min(10080, $minutes));
    $until = time() + $mins * 60;
    with_data_file('alert-state.php', ['snoozed' => [], 'sent' => []], function (array &$s) use ($id, $until): void {
        $now = time();
        $s['snoozed'] = array_filter($s['snoozed'] ?? [], fn($t) => (int) $t > $now);
        $s['snoozed'][$id] = $until;
    });
    audit("action=alert_snooze id=$id minutes=$mins result=ok");
    $label = $mins >= 1440 ? round($mins / 1440, 1) . 'd' : ($mins >= 60 ? round($mins / 60, 1) . 'h' : "{$mins}m");
    return [200, "Alert snoozed for $label"];
}

/** Check if current local time falls inside an optional HH:MM-HH:MM quiet window. */
function in_quiet_hours(string $spec, ?int $now = null): bool
{
    $spec = trim($spec);
    if ($spec === '' || !preg_match('/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/', $spec, $m)) {
        return false;
    }
    $start = ((int) $m[1]) * 60 + (int) $m[2];
    $end = ((int) $m[3]) * 60 + (int) $m[4];
    if ($start > 1439 || $end > 1439 || $start === $end) {
        return false;
    }
    $ts = $now ?? time();
    $cur = ((int) date('G', $ts)) * 60 + (int) date('i', $ts);
    return $start < $end ? ($cur >= $start && $cur < $end) : ($cur >= $start || $cur < $end);
}

/** Filter alerts for webhooks: respects quiet_hours (warn suppressed, crit always fires) and AI triage. */
function filter_alerts_for_webhooks(array $alerts, array $serversStatus, array $cfg, ?int $now = null): array
{
    $quiet = in_quiet_hours((string) ($cfg['quiet_hours'] ?? ''), $now);
    if ($quiet) {
        $alerts = array_values(array_filter($alerts, fn($a) => ($a['severity'] ?? '') === 'crit'));
    }
    if (empty($cfg['ai_filter_webhooks']) || !function_exists('ai_config') || !ai_config()['enabled']) {
        return $alerts;
    }
    $byServer = [];
    foreach ($serversStatus as $s) {
        $byServer[$s['key']] = $s['sections']['notifications']['list'] ?? [];
    }
    $out = [];
    foreach ($alerts as $a) {
        if ($a['kind'] !== 'unraid_alert' && $a['kind'] !== 'unraid_warning') {
            $out[] = $a;
            continue;
        }
        $list = $byServer[$a['server']] ?? [];
        if (!$list) {
            $out[] = $a;
            continue;
        }
        $allTriaged = true;
        $actionable = [];
        foreach ($list as $n) {
            if (empty($n['ai']['priority'])) {
                $allTriaged = false;
                break;
            }
            if (in_array($n['ai']['priority'], ['critical', 'action_needed'], true)) {
                $actionable[] = $n['ai']['summary'] ?: ($n['subject'] ?: $n['title']);
            }
        }
        if ($allTriaged && !$actionable) {
            // Every unread notification was classified by AI as noise/monitor; skip webhook spam.
            continue;
        }
        if ($actionable) {
            $a['detail'] = count($actionable) . ' AI-flagged: ' . implode('; ', array_slice($actionable, 0, 2));
        }
        $out[] = $a;
    }
    return $out;
}

/** Dispatch outbound webhooks for unsnoozed alerts respecting cooldown_minutes. */
function dispatch_alert_webhooks(array $alerts, array $cfg, array $serversStatus = []): int
{
    $hooks = $cfg['webhooks'] ?? [];
    if (!$hooks || !is_array($hooks)) {
        return 0;
    }
    if ($serversStatus || !empty($cfg['quiet_hours'])) {
        $alerts = filter_alerts_for_webhooks($alerts, $serversStatus, $cfg);
    }
    $now = time();
    $cooldown = max(1, (int) ($cfg['cooldown_minutes'] ?? 30)) * 60;
    $toSend = with_data_file('alert-state.php', ['snoozed' => [], 'maintenance' => [], 'sent' => []], function (array &$s) use ($alerts, $now, $cooldown): array {
        $s['snoozed'] = array_filter($s['snoozed'] ?? [], fn($t) => (int) $t > $now);
        $s['maintenance'] = array_filter($s['maintenance'] ?? [], fn($t) => (int) $t > $now);
        $sent = $s['sent'] ?? [];
        $currentIds = array_column($alerts, 'id');
        // Clear resolved alerts so they re-arm immediately if they happen again later.
        foreach (array_keys($sent) as $oldId) {
            if (!in_array($oldId, $currentIds, true)) {
                unset($sent[$oldId]);
            }
        }
        $batch = [];
        foreach ($alerts as $a) {
            if (isset($s['snoozed'][$a['id']]) || isset($s['maintenance'][$a['server']])) {
                continue;
            }
            $prev = $sent[$a['id']] ?? null;
            $escalated = $prev && ($prev['severity'] ?? '') === 'warn' && $a['severity'] === 'crit';
            if (!$prev || $escalated || ($now - (int) ($prev['at'] ?? 0)) >= $cooldown) {
                $batch[] = $a;
                $sent[$a['id']] = ['at' => $now, 'severity' => $a['severity']];
            }
        }
        $s['sent'] = $sent;
        return $batch;
    });

    if (!$toSend) {
        return 0;
    }

    $sentCount = 0;
    foreach ($hooks as $hook) {
        if (!is_array($hook) || empty($hook['url']) || !is_string($hook['url'])) {
            continue;
        }
        $type = strtolower((string) ($hook['type'] ?? 'generic'));
        $url = $hook['url'];
        $headers = [];
        if ($type === 'discord') {
            $embeds = array_map(fn($a) => [
                'title'       => "[{$a['server_name']}] {$a['title']}",
                'description' => $a['detail'],
                'color'       => $a['severity'] === 'crit' ? 0xd93025 : 0xf2a600,
            ], array_slice($toSend, 0, 10));
            $body = json_encode(['content' => count($toSend) . ' Unraid alert' . (count($toSend) === 1 ? '' : 's'), 'embeds' => $embeds]);
            $headers[] = 'Content-Type: application/json';
        } elseif ($type === 'ntfy') {
            $lines = array_map(fn($a) => strtoupper($a['severity']) . " [{$a['server_name']}] {$a['title']}: {$a['detail']}", $toSend);
            $body = implode("\n", $lines);
            $hasCrit = (bool) array_filter($toSend, fn($a) => $a['severity'] === 'crit');
            $headers[] = 'Title: Unraid Dashboard Alerts (' . count($toSend) . ')';
            $headers[] = 'Priority: ' . ($hasCrit ? 'high' : 'default');
            $headers[] = 'Tags: ' . ($hasCrit ? 'rotating_light' : 'warning');
            if (!empty($hook['token']) && is_string($hook['token'])) {
                $headers[] = 'Authorization: Bearer ' . $hook['token'];
            }
        } else {
            $body = json_encode(['source' => 'unraid-dashboard', 'time' => gmdate('c', $now), 'alerts' => $toSend]);
            $headers[] = 'Content-Type: application/json';
            foreach ($hook['headers'] ?? [] as $hk => $hv) {
                if (is_string($hk) && is_string($hv)) {
                    $headers[] = "$hk: $hv";
                }
            }
        }

        $h = curl_init($url);
        curl_setopt_array($h, [
            CURLOPT_POST           => true,
            CURLOPT_POSTFIELDS     => $body,
            CURLOPT_HTTPHEADER     => $headers,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_CONNECTTIMEOUT => 2,
            CURLOPT_TIMEOUT        => 4,
            CURLOPT_FOLLOWLOCATION => false,
        ]);
        curl_apply_tls($h, true);
        curl_exec($h);
        $code = curl_getinfo($h, CURLINFO_RESPONSE_CODE);
        if ($code >= 200 && $code < 300) {
            $sentCount++;
        } else {
            $err = trim(curl_error($h));
            audit("webhook_error type=$type status=$code" . ($err !== '' ? ' err=' . substr($err, 0, 120) : ''));
        }
    }
    return $sentCount;
}

/** Send a formatted notification payload to all configured webhooks (used for test + daily digest). */
function send_webhook_message(array $cfg, string $title, string $bodyText, array $fields = [], bool $isCrit = false): array
{
    $hooks = $cfg['webhooks'] ?? [];
    if (!$hooks || !is_array($hooks)) {
        return [400, 'No webhooks configured in app/config.php'];
    }
    $ok = 0;
    $errors = [];
    foreach ($hooks as $idx => $hook) {
        if (!is_array($hook) || empty($hook['url']) || !is_string($hook['url'])) {
            continue;
        }
        $type = strtolower((string) ($hook['type'] ?? 'generic'));
        $url = $hook['url'];
        $headers = [];
        if ($type === 'discord') {
            $embed = [
                'title'       => substr($title, 0, 250),
                'description' => substr($bodyText, 0, 3800),
                'color'       => $isCrit ? 0xd93025 : 0x257de0,
            ];
            if ($fields) {
                $embed['fields'] = array_slice($fields, 0, 10);
            }
            $body = json_encode(['embeds' => [$embed]]);
            $headers[] = 'Content-Type: application/json';
        } elseif ($type === 'ntfy') {
            $body = $bodyText;
            $headers[] = 'Title: ' . str_replace(["\r", "\n"], ' ', substr($title, 0, 120));
            $headers[] = 'Priority: ' . ($isCrit ? 'high' : 'default');
            if (!empty($hook['token']) && is_string($hook['token'])) {
                $headers[] = 'Authorization: Bearer ' . $hook['token'];
            }
        } else {
            $body = json_encode(['source' => 'unraid-dashboard', 'time' => gmdate('c'), 'title' => $title, 'message' => $bodyText, 'fields' => $fields]);
            $headers[] = 'Content-Type: application/json';
            foreach ($hook['headers'] ?? [] as $hk => $hv) {
                if (is_string($hk) && is_string($hv)) {
                    $headers[] = "$hk: $hv";
                }
            }
        }
        $h = curl_init($url);
        curl_setopt_array($h, [
            CURLOPT_POST           => true,
            CURLOPT_POSTFIELDS     => $body,
            CURLOPT_HTTPHEADER     => $headers,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_CONNECTTIMEOUT => 4,
            CURLOPT_TIMEOUT        => 6,
            CURLOPT_FOLLOWLOCATION => false,
        ]);
        curl_apply_tls($h, true);
        curl_exec($h);
        $code = curl_getinfo($h, CURLINFO_RESPONSE_CODE);
        $err = trim(curl_error($h));
        if ($code >= 200 && $code < 300) {
            $ok++;
        } else {
            $errors[] = "#$idx ($type HTTP $code" . ($err !== '' ? ": $err" : '') . ')';
        }
    }
    audit("action=webhook_send title=" . substr($title, 0, 60) . " ok=$ok errors=" . count($errors));
    if ($errors) {
        return [502, "Sent to $ok webhook(s); failed: " . implode(', ', $errors)];
    }
    return [200, "Delivered to $ok webhook" . ($ok === 1 ? '' : 's')];
}

/** Compact fleet status for outside automation: counts and alert titles, never keys or URLs. */
function fleet_summary(array $status, array $alerts, int $time, ?array $cortexSummary = null): array
{
    $servers = [];
    foreach ($status as $s) {
        $d = $s['sections'] ?? [];
        $mine = array_filter($alerts, fn($a) => $a['server'] === $s['key'] && empty($a['snoozed_until']));
        $kb = $d['array']['capacity']['kilobytes'] ?? [];
        $temps = [];
        foreach (['parities', 'disks', 'caches'] as $group) {
            foreach ($d['array'][$group] ?? [] as $disk) {
                if (is_numeric($disk['temp'] ?? null)) {
                    $temps[] = $disk['temp'];
                }
            }
        }
        $containers = $d['docker']['containers'] ?? null;
        $servers[$s['key']] = [
            'name'             => $s['name'],
            'online'           => !empty($s['reachable']),
            'cpu_percent'      => isset($d['metrics']['cpu']['percentTotal']) ? round((float) $d['metrics']['cpu']['percentTotal'], 1) : null,
            'memory_percent'   => isset($d['metrics']['memory']['percentTotal']) ? round((float) $d['metrics']['memory']['percentTotal'], 1) : null,
            'cpu_temp'         => $s['cpu_temp'] ?? null,
            'hottest_disk'     => $temps ? max($temps) : null,
            'array_percent'    => (float) ($kb['total'] ?? 0) > 0 ? round(100 * (float) $kb['used'] / (float) $kb['total'], 1) : null,
            'parity_running'   => !empty($d['array']['parityCheckStatus']['running']),
            'containers_total' => $containers === null ? null : count($containers),
            'containers_running' => $containers === null ? null : count(array_filter($containers, fn($c) => ($c['state'] ?? '') === 'RUNNING')),
            'container_updates'  => $containers === null ? null : count(array_filter($containers, fn($c) => !empty($c['isUpdateAvailable']) && !is_dead_container($c))),
            'alerts_critical'  => count(array_filter($mine, fn($a) => $a['severity'] === 'crit')),
            'alerts_warning'   => count(array_filter($mine, fn($a) => $a['severity'] === 'warn')),
        ];
    }
    $active = array_values(array_filter($alerts, fn($a) => empty($a['snoozed_until'])));
    $out = [
        'time'            => $time,
        'online'          => count(array_filter($servers, fn($s) => $s['online'])),
        'total'           => count($servers),
        'alerts_critical' => count(array_filter($active, fn($a) => $a['severity'] === 'crit')),
        'alerts_warning'  => count(array_filter($active, fn($a) => $a['severity'] === 'warn')),
        'alerts'          => array_map(fn($a) => ['server' => $a['server_name'], 'severity' => $a['severity'], 'title' => $a['title']], $active),
        'servers'         => (object) $servers,
    ];
    if ($cortexSummary !== null) {
        $out['cortex_unacked'] = (int) ($cortexSummary['unacked'] ?? 0);
        $out['cortex_errors'] = (int) ($cortexSummary['errors'] ?? 0);
    }
    return $out;
}
