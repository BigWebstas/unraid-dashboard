<?php
declare(strict_types=1);

/*
 * Long-term records built from status refreshes: availability and restarts, capacity growth, and
 * per-disk error and temperature trends. They only advance while something is polling, so run
 * tools/poll.php on a schedule for continuous data.
 */

// A longer silence than this means nobody was watching, so the time counts as neither up nor down.
const WATCH_GAP = 600;
// Boot time moving by more than this is a restart rather than a clock correction.
const REBOOT_SHIFT = 300;
const AVAILABILITY_DAYS = 90;
const CAPACITY_DAYS = 365;
const TREND_DAYS = 30;
const BASELINE_DAYS = 14;
const BASELINE_MIN_DAYS = 7;
const FORECAST_DAYS = 90;

/** Update every record from status_all() output and attach each server's summary as 'history'. */
function record_history(array $status, ?int $now = null): array
{
    $now ??= time();
    $watched = array_values(array_filter($status, fn($s) => empty($s['errors']['config'])));
    if (!$watched) {
        return $status;
    }
    $availability = record_availability($watched, $now);
    $capacity = record_capacity($watched, $now);
    $disks = record_disk_trends($watched, $now);
    foreach ($status as &$s) {
        $k = $s['key'];
        if (isset($availability[$k])) {
            $s['history'] = [
                'availability' => $availability[$k],
                'capacity'     => $capacity[$k] ?? [],
                'disks'        => (object) ($disks[$k] ?? []),
            ];
        }
    }
    unset($s);
    return $status;
}

function record_availability(array $status, int $now): array
{
    return with_data_file('availability.php', ['servers' => []], function (array &$data) use ($status, $now): array {
        $out = [];
        $today = date('Y-m-d', $now);
        $oldest = $now - AVAILABILITY_DAYS * 86400;
        foreach ($status as $s) {
            $rec = $data['servers'][$s['key']] ?? ['first' => $now, 'last' => null, 'up' => null, 'boot' => null, 'events' => [], 'days' => []];
            $up = !empty($s['reachable']);
            $gap = $rec['last'] === null ? null : $now - $rec['last'];
            if ($gap !== null && $gap >= 0 && $gap <= WATCH_GAP) {
                $day = $rec['days'][$today] ?? [0, 0];
                $day[$rec['up'] ? 0 : 1] += $gap;
                $rec['days'][$today] = $day;
            }
            $open = null;
            foreach ($rec['events'] as $i => $e) {
                if ($e['type'] === 'outage' && $e['to'] === null) {
                    $open = $i;
                }
            }
            // An outage that spans an unwatched stretch ends where watching stopped.
            if ($open !== null && $gap !== null && $gap > WATCH_GAP) {
                $rec['events'][$open]['to'] = $rec['last'];
                $rec['events'][$open]['unverified'] = true;
                $open = null;
            }
            if (!$up && $open === null) {
                $rec['events'][] = ['type' => 'outage', 'at' => $now, 'to' => null];
            } elseif ($up && $open !== null) {
                $rec['events'][$open]['to'] = $now;
            }
            $booted = strtotime((string) ($s['sections']['info']['os']['uptime'] ?? ''));
            if ($booted !== false) {
                if ($rec['boot'] !== null && $booted - $rec['boot'] > REBOOT_SHIFT) {
                    $rec['events'][] = ['type' => 'reboot', 'at' => $booted];
                }
                $rec['boot'] = $booted;
            }
            $rec['last'] = $now;
            $rec['up'] = $up;
            $rec['events'] = array_slice(array_values(array_filter(
                $rec['events'],
                fn($e) => ($e['type'] === 'outage' && $e['to'] === null) || ($e['to'] ?? $e['at']) >= $oldest
            )), -200);
            $cutoff = date('Y-m-d', $oldest);
            $rec['days'] = array_filter($rec['days'], fn($d) => $d >= $cutoff, ARRAY_FILTER_USE_KEY);
            $data['servers'][$s['key']] = $rec;

            $from = date('Y-m-d', $now - 29 * 86400);
            $recent = array_filter($rec['days'], fn($d) => $d >= $from, ARRAY_FILTER_USE_KEY);
            $upSec = array_sum(array_column($recent, 0));
            $total = $upSec + array_sum(array_column($recent, 1));
            $reboots = array_filter($rec['events'], fn($e) => $e['type'] === 'reboot' && $now - $e['at'] < 86400);
            $events = $rec['events'];
            usort($events, fn($a, $b) => $b['at'] <=> $a['at']);
            $out[$s['key']] = [
                'since'      => $rec['first'],
                // Too little watched time would make the percentage meaningless.
                'uptimePct'  => $total >= 3600 ? round(100 * $upSec / $total, 2) : null,
                'rebootedAt' => $reboots ? max(array_column($reboots, 'at')) : null,
                'events'     => array_slice($events, 0, 20),
            ];
        }
        return $out;
    });
}

/** Current size of every volume worth tracking, in KB. Shares have no size of their own. */
function volumes_of(array $sections): array
{
    $out = [];
    $kb = $sections['array']['capacity']['kilobytes'] ?? null;
    if (!empty($sections['array']['disks']) && (float) ($kb['total'] ?? 0) > 0) {
        $out['array:Array'] = [(float) $kb['used'], (float) $kb['total']];
    }
    foreach ($sections['array']['caches'] ?? [] as $d) {
        if ((float) ($d['fsSize'] ?? 0) > 0) {
            $out['pool:' . $d['name']] = [(float) ($d['fsUsed'] ?? 0), (float) $d['fsSize']];
        }
    }
    foreach ($sections['shares'] ?? [] as $share) {
        if ((float) ($share['used'] ?? 0) > 0) {
            $out['share:' . $share['name']] = [(float) $share['used'], null];
        }
    }
    return $out;
}

/** Least-squares growth per day over [dayNumber => used]; null until the readings span a week. */
function growth_per_day(array $points): ?float
{
    if (count($points) < 2 || max(array_keys($points)) - min(array_keys($points)) < BASELINE_MIN_DAYS) {
        return null;
    }
    $n = count($points);
    $mx = array_sum(array_keys($points)) / $n;
    $my = array_sum($points) / $n;
    $num = 0.0;
    $den = 0.0;
    foreach ($points as $x => $y) {
        $num += ($x - $mx) * ($y - $my);
        $den += ($x - $mx) ** 2;
    }
    return $den > 0 ? $num / $den : null;
}

function record_capacity(array $status, int $now): array
{
    $today = date('Y-m-d', $now);
    $data = read_data_file('capacity.php', ['at' => 0, 'servers' => []]);
    // One reading a day per volume, refreshed hourly, keeps writes rare.
    $stale = $now - (int) ($data['at'] ?? 0) >= 3600;
    foreach ($status as $s) {
        foreach (array_keys(volumes_of($s['sections'] ?? [])) as $v) {
            $stale = $stale || !isset($data['servers'][$s['key']][$v][$today]);
        }
    }
    if ($stale) {
        $data = with_data_file('capacity.php', ['at' => 0, 'servers' => []], function (array &$d) use ($status, $now, $today): array {
            $cutoff = date('Y-m-d', $now - CAPACITY_DAYS * 86400);
            foreach ($status as $s) {
                foreach (volumes_of($s['sections'] ?? []) as $v => $reading) {
                    $days = $d['servers'][$s['key']][$v] ?? [];
                    $days[$today] = $reading;
                    $d['servers'][$s['key']][$v] = array_filter($days, fn($k) => $k >= $cutoff, ARRAY_FILTER_USE_KEY);
                }
            }
            $d['at'] = $now;
            return $d;
        });
    }
    $out = [];
    $from = date('Y-m-d', $now - FORECAST_DAYS * 86400);
    foreach ($status as $s) {
        foreach (volumes_of($s['sections'] ?? []) as $v => [$used, $total]) {
            $points = [];
            foreach ($data['servers'][$s['key']][$v] ?? [] as $date => $reading) {
                if ($date >= $from) {
                    $points[(int) floor(strtotime("$date 12:00:00 UTC") / 86400)] = (float) $reading[0];
                }
            }
            $slope = growth_per_day($points);
            $left = null;
            if ($slope !== null && $total !== null && $slope > 0) {
                $days = max(0.0, $total - $used) / $slope;
                $left = $days <= 3650 ? (int) round($days) : null;
            }
            [$kind, $name] = explode(':', $v, 2);
            $out[$s['key']][] = [
                'kind'     => $kind,
                'name'     => $name,
                'used'     => $used,
                'total'    => $total,
                'perDay'   => $slope === null ? null : round($slope, 1),
                'daysLeft' => $left,
                'readings' => count($points),
            ];
        }
    }
    return $out;
}

function record_disk_trends(array $status, int $now): array
{
    return with_data_file('disk-trends.php', ['servers' => []], function (array &$data) use ($status, $now): array {
        $today = date('Y-m-d', $now);
        $cutoff = date('Y-m-d', $now - TREND_DAYS * 86400);
        $from = date('Y-m-d', $now - BASELINE_DAYS * 86400);
        $out = [];
        foreach ($status as $s) {
            $a = $s['sections']['array'] ?? [];
            foreach (array_merge($a['parities'] ?? [], $a['disks'] ?? [], $a['caches'] ?? []) as $d) {
                $name = (string) ($d['name'] ?? '');
                if ($name === '') {
                    continue;
                }
                $rec = $data['servers'][$s['key']][$name] ?? ['errors' => null, 'rises' => [], 'days' => []];
                $errors = isset($d['numErrors']) ? (int) $d['numErrors'] : null;
                // The counter restarts with the array, so only increases count.
                if ($errors !== null && $rec['errors'] !== null && $errors > $rec['errors']) {
                    $rec['rises'][] = [$now, $errors - $rec['errors']];
                }
                $rec['errors'] = $errors ?? $rec['errors'];
                $rec['rises'] = array_values(array_filter($rec['rises'], fn($r) => $now - $r[0] < 86400));

                $temp = is_numeric($d['temp'] ?? null) ? (float) $d['temp'] : null;
                if ($temp !== null) {
                    [$lo, $hi] = $rec['days'][$today] ?? [$temp, $temp];
                    $rec['days'][$today] = [min($lo, $temp), max($hi, $temp)];
                }
                $rec['days'] = array_filter($rec['days'], fn($k) => $k >= $cutoff, ARRAY_FILTER_USE_KEY);
                $data['servers'][$s['key']][$name] = $rec;

                $recent = array_filter($rec['days'], fn($k) => $k >= $from, ARRAY_FILTER_USE_KEY);
                // Today is left out of the baseline it is compared with.
                $past = array_filter($recent, fn($k) => $k < $today, ARRAY_FILTER_USE_KEY);
                $rise = null;
                if ($temp !== null && count($past) >= BASELINE_MIN_DAYS) {
                    $rise = round($temp - max(array_column($past, 1)), 1);
                }
                $out[$s['key']][$name] = [
                    'range'     => $recent ? [min(array_column($recent, 0)), max(array_column($recent, 1))] : null,
                    'days'      => count($recent),
                    'newErrors' => array_sum(array_column($rec['rises'], 1)),
                    'rise'      => $rise,
                ];
            }
        }
        return $out;
    });
}

/** Fold a finished 5-minute graph bucket into the 30-day hourly history. */
function record_hourly_metrics(array $bucket, int $nowMs): void
{
    with_data_file('metrics-hourly.php', ['hours' => []], function (array &$h) use ($bucket, $nowMs): void {
        $hour = intdiv((int) $bucket['b'], 3600000) * 3600000;
        $n = (int) ($bucket['n'] ?? 1);
        $hours = $h['hours'] ?? [];
        $i = count($hours) - 1;
        if ($i < 0 || (int) $hours[$i]['b'] !== $hour) {
            $hours[] = ['b' => $hour, 't' => (int) $bucket['t'], 'n' => $n, 'v' => $bucket['v']];
        } else {
            $total = $hours[$i]['n'] + $n;
            foreach ($bucket['v'] as $server => $values) {
                $cur = $hours[$i]['v'][$server] ?? [];
                foreach ($values as $key => $value) {
                    if ($value === null) {
                        continue;
                    }
                    if (!isset($cur[$key])) {
                        $cur[$key] = $value;
                    } elseif ($key === 'cpu_temp' || $key === 'disk_temp') {
                        $cur[$key] = max($cur[$key], $value);
                    } else {
                        $cur[$key] = round(($cur[$key] * $hours[$i]['n'] + $value * $n) / $total, 1);
                    }
                }
                $hours[$i]['v'][$server] = $cur;
            }
            $hours[$i]['n'] = $total;
            $hours[$i]['t'] = (int) $bucket['t'];
        }
        $oldest = $nowMs - 30 * 86400 * 1000;
        $h['hours'] = array_values(array_filter($hours, fn($x) => (int) $x['t'] >= $oldest));
    });
}
