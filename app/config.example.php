<?php
// Copy to config.php (same folder) and fill in. Never commit config.php.
return [
    // Login. Generate both values with: php tools/setup-login.php
    // Kept as a break-glass local admin account (with TOTP) even when LDAP is enabled below.
    'username'      => 'admin',
    'password_hash' => '',
    'totp_secret'   => '',

    // Optional Active Directory / LDAP login (password-only for AD users; local admin + TOTP stays active).
    // Requires PHP's ldap extension (uncomment extension=ldap in php.ini on IIS).
    // Test your settings from CLI with: php tools/test-ldap.php <username>
    'ldap' => [
        'enabled'        => false,
        'url'            => '',    // e.g. 'ldaps://dc01.home.local:636' or 'ldap://192.168.1.10:389'
        'start_tls'      => false, // true to upgrade ldap:// (389) with StartTLS
        'verify_tls'     => true,  // set false only for self-signed internal AD certificates
        'upn_suffix'     => '',    // e.g. 'home.local' (typing 'alice' binds as alice@home.local)
        'domain_netbios' => '',    // optional alternative e.g. 'HOME' (binds as HOME\alice)
        'base_dn'        => '',    // e.g. 'DC=home,DC=local' (required when allowed_group is set)
        'allowed_group'  => '',    // optional AD group DN e.g. 'CN=Unraid Admins,OU=Groups,DC=home,DC=local'
        'nested_groups'  => true,  // true resolves nested AD groups via LDAP_MATCHING_RULE_IN_CHAIN
        'timeout'        => 5,
    ],

    // Writable by the IIS app pool, outside the site root. Holds login throttling, history, alert state and the action log.
    'data_dir'      => __DIR__ . '/data',

    // Only false for local testing over plain http.
    'require_https' => true,

    'idle_minutes'  => 30,
    'max_hours'     => 8,

    // Server-side graph history stored in app/data/metrics-history.php (minutes).
    'history' => [
        'retention_minutes' => 60,
    ],

    // Thresholds for the top alert banner, desktop notifications and optional outbound webhooks.
    'alerts' => [
        'cpu_warn'         => 85,
        'cpu_crit'         => 95,
        'mem_warn'         => 85,
        'mem_crit'         => 95,
        'cpu_temp_warn'      => 80,   // °C CPU temperature; 0 turns the level off
        'cpu_temp_crit'      => 90,
        'disk_temp_warn'     => 45,   // °C for spinning drives, in the array or a pool
        'disk_temp_crit'     => 55,
        'cache_temp_warn'    => 55,   // °C for SSD/NVMe drives, in the array or a pool
        'cache_temp_crit'    => 65,
        'array_warn'         => 85,
        'array_crit'         => 95,
        'parity_max_age_days' => 35,  // warn when the last completed parity check is older; 0 turns it off
        'disk_temp_rise'     => 8,    // °C above a drive's previous 14-day high; 0 turns it off
        'cooldown_minutes'   => 30,
        'quiet_hours'        => '',   // optional e.g. '23:00-07:00' suppresses warn webhooks overnight (crit still fires)
        'ai_filter_webhooks' => true, // when AI is enabled, suppress Unraid notification webhooks if all items are AI-classified as noise/monitor
        'webhooks'           => [
            // ['type' => 'discord', 'url' => 'https://discord.com/api/webhooks/...'],
            // ['type' => 'ntfy',    'url' => 'https://ntfy.sh/your-topic', 'token' => ''],
            // ['type' => 'generic', 'url' => 'https://example.com/webhook', 'headers' => []],
        ],
    ],

    // Optional AI notification triage (set provider to 'gemini' or 'claude' and supply api_key).
    // Leave empty to disable. Defaults: gemini-2.5-flash (gemini) / claude-sonnet-4-5 (claude).
    'ai' => [
        'provider'    => '',   // 'gemini' | 'claude'
        'api_key'     => '',
        'model'       => '',   // optional override
        'auto_triage' => true, // automatically triage new unread notifications on load and poll
        'auto_suggest' => true, // automatically suggest fixes for new warning and critical alerts
        'include_logs' => false, // true sends recent log lines of failing containers with those requests
                                 // (obvious secrets are redacted, but redaction can miss some)
    ],

    // Optional token authentication for embedding inside an iframe (e.g. Home Assistant).
    // Generate a 64-char token with: php tools/setup-embed.php
    // Never commit the real token. Leave empty to disable token auth and keep framing blocked.
    'embed' => [
        'token'           => '',    // >= 32 random characters; passed via ?token=... on index.php
        'read_only'       => false, // true blocks all POST actions (kiosk/view-only iframe)
        'frame_ancestors' => [
            // 'https://ha.webstas.net',
            // 'http://192.168.1.10:8123',
        ],
    ],

    // Optional read-only status feed for Home Assistant sensors: GET api.php?view=summary with
    // the token in an X-Auth-Token header. Generate with: php tools/setup-summary.php
    'summary' => [
        'token' => '',    // >= 32 random characters; empty disables the feed
    ],

    // Optional Cortex integration for the unacknowledged issues navigator at the bottom of the page.
    // Leave url or api_token empty to disable. admin_token enables acknowledging/unacknowledging issues.
    'cortex' => [
        'url'         => '',   // e.g. 'http://192.168.1.140:3100'
        'api_token'   => '',   // CORTEX_API_TOKEN (Bearer token for /api/*)
        'admin_token' => '',   // optional CORTEX_API_ADMIN_TOKEN (X-Cortex-Admin-Token for ack/unack)
        'public_url'  => '',   // optional browser link to Cortex UI (defaults to url)
        'verify_tls'  => true, // set false only for self-signed LAN certificates
        'limit'       => 50,   // max unacknowledged signatures fetched (1..500)
    ],

    // One API key per server (Unraid: Settings > Management Access > API Keys).
    // 'protected' containers and 'protected_vms' can be viewed but never controlled from the page.
    // A server may override any threshold above for itself, e.g. 'alerts' => ['cpu_temp_warn' => 85].
    // Optional one-click plugin updates. A plugin installs with root access, so only addresses
    // listed here can be installed, one "name https://....plg" per line for each server key. The
    // API key also needs Config: Read and Config: Update. See README for a command that prints them.
    'plugin_urls' => [
        // 'zuse' => '
        //     community.applications https://raw.githubusercontent.com/unraid/community.applications/master/plugins/community.applications.plg
        // ',
    ],

    // GPU graphs: give a server 'glances_url' => 'http://tower:61208' (a Glances container with
    // access to the cards; the Unraid API reports no GPU readings).

    // Container statistics use a websocket at the same address; 'ws_url' overrides it if a proxy
    // serves websockets somewhere else.
    'servers' => [
        'zuse' => ['name' => 'ZUSE', 'url' => 'http://192.168.1.140', 'api_key' => '', 'protected' => ['cortex'], 'protected_vms' => []],
        'clu'  => ['name' => 'CLU',  'url' => 'http://192.168.1.186', 'api_key' => '', 'protected' => [], 'protected_vms' => []],
        'tron' => ['name' => 'TRON', 'url' => 'http://192.168.1.105', 'api_key' => '', 'protected' => [], 'protected_vms' => []],
    ],
];
