# Unraid dashboard

One page showing ZUSE, CLU and TRON: array, parity history, SMART disk health, UPS status,
CPU and memory, Docker and VMs, shares, system logs, and notifications. Supports Docker
controls (start/stop/restart, one-click updates, bulk recovery, stopped and dead container removal, live log viewer
with AI diagnosis), VM controls, parity check controls, array start and stop, bulk notification dismissal with
auto AI triage (Gemini or Claude), live graphing with 5m/15m/1h/24h server-side
history, an in-app audit log viewer, and alerting with snooze, desktop notifications, and
AI-filtered outbound webhooks.
PHP on IIS, talking to each server's built-in Unraid GraphQL API.

```
public/      IIS site root (index.php, api.php, charts.js, app.js, js/*.js, PWA manifest + icon)
app/         backend code (lib, unraid, alerts, ai), config.php, data/ (never served)
tools/       setup-login.php, poll.php (CLI poller & digest), install-tasks.ps1 (Task Scheduler)
tests/       bash tests/run.sh   (API end-to-end) and node tests/ui.mjs (browser UI; Node 22+
             and Chrome/Chromium). Mock API & AI providers, no real servers touched
```

## Setup

1. **API key on each server**: Settings > Management Access > API Keys > Create.
   Do not use the Admin role. Grant custom permissions only:
   - Read: Array, Disk, Docker, Info, Notifications, Share, VMs (optional: Logs, UPS, Flash, Plugins)
   - For plugin updates only (see below): Config read and update
   - Update: Docker (start/stop/restart/update/autostart), Notifications (dismiss / bulk dismiss), VMs (start/stop/pause/resume/reboot/reset/force stop), Array (parity check controls)
   - Delete: Docker (remove stopped and dead containers)
2. **Login**: `php tools/setup-login.php` creates `app/config.php`, stores a password hash and
   prints a key to add to your authenticator app.
3. **Config**: paste each API key into `app/config.php`. List containers under `protected`
   and VMs under `protected_vms` that must never be controlled from the web. Optionally tune
   `alerts` thresholds and add `webhooks` (`discord`, `ntfy`, or `generic`).
4. **Copy** `public/`, `app/`, and `tools/` to `wwwroot\unraid\`.
5. **IIS**: new site with physical path `wwwroot\unraid\public`, host name
   `unraid.webstas.net`, and an HTTPS binding with a certificate. Add the DNS record.
   Needs PHP with the `curl` extension, and URL Rewrite.
6. **Permissions**: give the site's app pool identity Modify on `app\data` only
   (create the folder), and Read on the rest.
7. **Background polling & daily digest (optional, recommended)**: on Windows IIS, run
   `powershell -ExecutionPolicy Bypass -File tools\install-tasks.ps1` (use `-Uninstall` to
   remove) to register both `UnraidDashboard-Poll` (every 1 minute: 24/7 graph history,
   auto AI triage, headless webhooks) and `UnraidDashboard-Digest` (daily 07:30 AI Fleet
   Health Digest). On Linux, schedule `php tools/poll.php --quiet` (every 1m) and
   `php tools/poll.php --digest --quiet` (daily) via cron.

## Plugin updates (optional)

Each server card lists the plugins Unraid has announced a new version of (from its unread
notifications, newest 40, so an update applied elsewhere stays listed until dismissed). To add
**Update** buttons:

1. On each server, open a terminal and print the addresses its plugins were installed from:

   ```bash
   for f in /boot/config/plugins/*.plg; do u=$(plugin pluginURL "$f") || continue; n=$(plugin name "$f"); echo "${n:-$(basename "$f" .plg)} $u"; done
   ```

2. Check the output, then paste it under that server's key in `plugin_urls` in `app/config.php`
   (see `config.example.php`). Only `https` addresses ending in `.plg` are accepted, and a plugin
   installed later needs adding.
3. Grant that server's API key **Config: Read** and **Config: Update**.

A button asks for confirmation, installs the listed address without `forced` (so Unraid refuses
the same or an older version), shows the installer output and dismisses the update notification on
success. Read-only embeds have no buttons. **Security:** with Config: Update, anyone holding that
API key can install any plugin, with root access, and change other configuration, whatever this
dashboard lists. Leave the permission off if that is not acceptable.

## Graphs, Alerting & AI

- **Tabs and graphs**: the first tab is the server cards; the others show graphs grouped as Usage, Temperatures, Network and Containers, and All shows everything. A server's CPU and Memory labels link to its Glances page when `glances_url` is set. Graphs: CPU %, Memory %, Network RX (in), Network TX (out), Hottest disk/NVMe temp (°C),
  CPU temp (°C) and CPU power (W), plus per-thread load (latest reading only), a user/system CPU
  split and a memory breakdown (in use vs. reclaimable cache) for each server, network health
  (dropped and errored packets per minute, busiest uplink use, and a table of uplinks with their
  lifetime counters), across selectable `5m`, `15m`, `1h`, and `24h` timeframes backed by
  `app/data/metrics-history.php`, with one-click CSV export. Initial page load and range
  switches paint immediately from server-side caches (`status-cache.php`, `metrics-history.php`),
  slow SMART/optional scopes cache for 10 minutes (`slow-cache.php`). CPU temperature and power
  come from the CPU package readings and disk temps from fast array queries; the slow sensor query
  runs (at most every 60 seconds, cached in `temp-cache.php`) only when either is missing.
- **GPUs (optional)**: usage, memory and temperature graphs and a table with fan speed, read from
  Glances (v3 or v4, without a password unless it is part of the address). Set `glances_url` on a
  server. In Unraid's Glances template use the `ubuntu-` image (for example
  `nicolargo/glances:ubuntu-3.4.0.5-full`; the Alpine one reported no cards), add
  `--runtime=nvidia` to Extra Parameters and the variables `NVIDIA_VISIBLE_DEVICES=all` and
  `NVIDIA_DRIVER_CAPABILITIES=all`; the NVIDIA driver plugin is required. Intel graphics are not
  reported.
- **Look**: Material 3. Colors are the tonal roles of a blue seed (light and dark), cards are
  filled surface containers, and buttons, segmented controls, chips, dialogs, menus, fields and
  snackbars follow the M3 component types, shape scale and state layers. The font stack starts with
  Roboto and falls back to the system font (the page's Content-Security-Policy allows no web fonts).
- **Wallpaper**: an animated Tron light-cycle background behind the page (adapted from the
  Tron_Light_Cycle_Wallpaper project), dark theme only. It is on by default, except in embeds and for
  browsers asking for reduced motion; **More > Wallpaper** switches it per browser. It draws at
  30 frames a second and stops completely when off, the theme is light or the tab is hidden.
- **Containers**: the eight busiest containers per server by CPU or memory, each with its recent
  history, and a table of every running container with network and disk totals. CPU is a share of
  one thread, so it can pass 100%. Readings are collected at most every 50 seconds over the API's
  websocket subscription and kept for 24 hours (`containers-history.php`), so longer ranges show
  the last 24 hours. The dashboard host needs websocket access to each server.
- **Alerts**: Aggregates offline servers, CPU/memory/array capacity thresholds, CPU temperature
  (`cpu_temp_warn/crit`, default 80/90 °C, 0 turns a level off), separate HDD
  (`disk_temp_warn/crit`) vs. SSD/NVMe (`cache_temp_warn/crit`) temp thresholds chosen by the
  drive type Unraid reports, wherever the drive sits, drives whose SMART status was `OK` and has
  been `UNKNOWN` for 15 minutes (the API reports no failure value; see below), SMART
  failures, UPS power/battery status, Docker port conflicts, parity errors, dead/unhealthy or
  stopped auto-start containers, crashed VMs, and unread Unraid warnings/alerts into a top
  banner with 1h/24h snoozing, per-server maintenance mode (`maint`), optional browser desktop
  notifications, webhook quiet hours (`quiet_hours`), and AI-filtered outbound webhooks.
- **Suggested fixes (optional, needs AI)**: each warning and critical alert gets a short cause,
  up to four steps and any risk, shown under the alert. They are generated on dashboard load and
  by `tools/poll.php`, cached for 7 days or until the alert changes, and skipped for snoozed
  alerts and servers in maintenance (`suggest fix` asks anyway). The provider receives the alert,
  the related container, disk or notification details and server names; no keys or serial
  numbers. Nothing is run automatically. Set `ai.auto_suggest` to `false` for on-request only.
- **Logs with suggestions (off by default)**: `'include_logs' => true` in the `ai` block adds the
  last 40 log lines (up to 3,000 characters) of unhealthy, stopped and dead containers, so the
  suggestion can name the actual error. Passwords, tokens, keys, URL credentials, email
  addresses and long random strings are redacted first, but **redaction can miss secrets**.
  Protected containers' logs are never sent.
- **History**: each server keeps an **Availability** record (outages and restarts, 90 days, with
  30-day uptime), a **Capacity trend** (daily readings; after 7 days it shows growth and when the
  array or a pool will fill), and per-disk 14-day temperature ranges. Alerts cover restarts in
  the last 24 hours, parity checks older than `parity_max_age_days` (default 35), disk error
  counts that rose in 24 hours, and drives `disk_temp_rise` °C (default 8) above their usual
  high. Graphs also offer 7 and 30 day ranges from hourly averages. All of this records only
  while something polls, so schedule `tools/poll.php`. An outage means the dashboard host could
  not reach the server.
- **Per-server limits**: give a server entry its own `'alerts' => [...]` to override any shared
  threshold, e.g. `'alerts' => ['cpu_temp_warn' => 85]`.
- **Maintenance** lasts 30 minutes, 2 hours, 8 hours or until turned off. **Pinned containers**
  (`pin` in a container's `⋯` menu) sit above the server cards, per browser.
- **SMART limits**: Unraid's API reports only `OK` or `UNKNOWN` and no drive attributes, so the
  dashboard cannot detect a failing drive by itself. Rely on Unraid's own SMART monitoring with
  notifications enabled; unread SMART warnings are listed in each server's **SMART health**
  section (from the newest 40 unread). A lost-status alert clears when the drive reports `OK`
  again; to forget a drive for good, delete `app/data/smart-state.php`.
- **Health & Observability**: In-app **Config & API Scope Health** modal (`Health`), **Audit
  log** viewer with JSON export, **Global fleet search** (`/` or `Ctrl+K`), **Fleet summary
  strip**, installable **PWA**, and Light/Dark/Auto theme toggle.
- **Working with the page**: long alert lists start with the five most severe; refreshes keep ticked notifications, filter focus and table
  scroll. Open sections, hidden graphs, hidden graph series and the **Problems only** view are
  remembered per browser. Summary tiles and alerts jump to the matching server section, search
  results take arrow keys and Enter, less common actions sit in `⋯` menus, and a banner
  appears after two failed refreshes. Menus and toasts need a browser with the Popover API
  (Chrome/Edge 114+, Firefox 125+, Safari 17+).
- **Home Assistant iframe embed (optional)**: Run
  `php tools/setup-embed.php https://ha.webstas.net` (add `--read-only` for a kiosk/view-only
  iframe) to generate a 64-character token and whitelist your Home Assistant origin in CSP
  `frame-ancestors`. Add a Home Assistant Webpage card or `panel_iframe` pointing to
  `https://unraid.webstas.net/?token=YOUR_TOKEN`. Token auth uses the `X-Auth-Token` header
  (no cross-site cookies required, works in Safari/Chrome/HA mobile apps) and strips `?token=`
  from the URL bar immediately after load.
- **Active Directory / LDAP login (optional)**: Enable the `ldap` block in `app/config.php`
  with your DC `url` (`ldaps://dc01.home.local:636` or `ldap://...:389` with `'start_tls' => true`),
  `upn_suffix` (e.g. `'home.local'`) or `domain_netbios`, and optionally `base_dn` + `allowed_group`
  (supports nested AD groups via `LDAP_MATCHING_RULE_IN_CHAIN`). AD users sign in with username +
  password only while the local `username` + TOTP stays active as a break-glass fallback. Requires
  PHP's `ldap` extension (`extension=ldap` in `php.ini` on Windows IIS) and can be verified from CLI
  with `php tools/test-ldap.php <username>`.
- **AI notification triage (optional)**: Configure `ai` in `app/config.php` with
  `'provider' => 'gemini'` or `'claude'`, `'api_key' => '...'`, and an optional `'model'`
  override (defaults: `gemini-2.5-flash` / `claude-sonnet-4-5`). Automatically triages new
  unread notifications in the background on dashboard load and during `tools/poll.php` runs
  (set `'auto_triage' => false` for manual-only), caches results in `app/data/ai-triage.php`,
  links each category straight to the matching notifications, and adds `Dismiss N AI-noise`.
- **Cortex unacknowledged issues navigator (optional)**: Configure `cortex` in `app/config.php`
  with `'url'`, `'api_token'` (`CORTEX_API_TOKEN`), and optional `'admin_token'`
  (`CORTEX_API_ADMIN_TOKEN`, enables ack/unack). Adds a fleet summary tile, Home Assistant
  `view=summary` counts (`cortex_unacked`, `cortex_errors`), AI Fleet Brief / Q&A context,
  global search hits (`/` or `Ctrl+K`), and a master-detail navigator at the bottom of the
  page backed by server-side caching (`app/data/cortex-cache.php`, warmed by `tools/poll.php`),
  IP-to-server & Docker container jump links, inline recent logs (`/api/tail`), cross-host
  **Correlate ±5m** (`/api/correlate`), one-click AI diagnosis, single & bulk acknowledgement,
  and a **Show acknowledged** toggle.

## Home Assistant sensors

Run `php tools/setup-summary.php`, then read the feed with the printed token. It is read-only,
lists counts, temperatures and alert titles, and cannot open or control anything else. Failed
attempts count towards the sign-in lockout.

```yaml
rest:
  - resource: https://unraid.webstas.net/api.php?view=summary
    headers:
      X-Auth-Token: !secret unraid_summary_token
    scan_interval: 60
    sensor:
      - name: Unraid critical alerts
        value_template: "{{ value_json.alerts_critical }}"
      - name: Unraid servers online
        value_template: "{{ value_json.online }}"
      - name: ZUSE array used
        unit_of_measurement: "%"
        value_template: "{{ value_json.servers.zuse.array_percent }}"
```

## Security

- Password plus time-based code; each code works once.
- 5 failures per address (30 overall) locks sign-in for 15 minutes.
- Sessions end after 30 minutes without activity, or 8 hours.
- Actions need a CSRF token, are validated against fresh server lookups and `protected` /
  `protected_vms` lists, and are logged to `app/data/audit.log.php`.
- Both `web.config` files turn IIS output caching off. With it on, IIS served signed-in
  responses to people who were not signed in. Do not remove that line.
- API keys and webhook URLs stay on the IIS server and are never sent to the browser.
- All state files in `app/data/` (`auth-state.php`, `alert-state.php`, `metrics-history.php`,
  `audit.log.php`) carry a `<?php exit; ?>` guard.
- IIS reaches Unraid over plain HTTP on the LAN, so the key is visible to anyone who can
  sniff that segment. Set an `https://` URL per server if yours have trusted certificates.
- Data files are replaced in one step (a complete temporary copy is renamed over the old one),
  so an interrupted write leaves the previous version. History, alert, SMART and AI records are
  also copied to `app/data/backup/` before each day's first write; a damaged file is restored
  from that copy, kept as `*.damaged.php`, and noted in the audit log. This guards against
  damaged files, not a lost disk: include `app/data/` in your server backups.
- To end all sessions, change the password with the setup script.
- To clear a lockout, delete `app/data/auth-state.php`.
