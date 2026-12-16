#!/usr/bin/env bash
# End-to-end test against the mock API. Uses throwaway credentials in a temp dir.
set -euo pipefail
cd "$(dirname "$0")/.."
T=$(mktemp -d)
trap 'kill $M $W $WSMOCK 2>/dev/null || true; rm -rf "$T"' EXIT
SECRET=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP
HASH=$(php -r 'echo password_hash("correct horse battery", PASSWORD_BCRYPT);')
cat >"$T/config.php" <<EOF
<?php return [
    'username'=>'admin',
    'password_hash'=>'$HASH',
    'totp_secret'=>'$SECRET',
    'data_dir'=>'$T/data',
    'require_https'=>false,
    'alerts'=>[
        'disk_temp_warn'=>45,
        'disk_temp_crit'=>55,
        'cooldown_minutes'=>30,
        'webhooks'=>[['type'=>'generic','url'=>'http://127.0.0.1:8791/webhook']],
    ],
    'ai'=>[
        'provider'=>'gemini',
        'api_key'=>'test-gemini-key',
        'model'=>'gemini-2.5-flash',
        'base_url'=>'http://127.0.0.1:8791/gemini',
        'suggest_after'=>0,
    ],
    'embed'=>[
        'token'=>'0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        'read_only'=>false,
        'frame_ancestors'=>['https://ha.example.com'],
    ],
    'summary'=>['token'=>'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210'],
    'cortex'=>['url'=>'http://127.0.0.1:8791','api_token'=>'test-cortex-api-token','admin_token'=>'test-cortex-admin-token','public_url'=>'https://cortex.example.test'],
    'servers'=>[
        'a'=>['name'=>'MOCK','url'=>'http://127.0.0.1:8791','ws_url'=>'http://127.0.0.1:8793','glances_url'=>'http://127.0.0.1:8791/','api_key'=>'test-key','protected'=>['cortex'],'protected_vms'=>['pfsense']],
        'b'=>['name'=>'DOWN','url'=>'http://127.0.0.1:1','api_key'=>'test-key','protected'=>[],'protected_vms'=>[],
              'alerts'=>['cpu_temp_warn'=>99,'disk_temp_warn'=>50,'webhooks'=>1]],
    ],
];
EOF
mkdir -p "$T/data"
printf '<?php exit; ?>\n{"servers":{"a":{"SER-LOST":{"unknown_since":%d}}}}' "$(($(date +%s) - 3600))" >"$T/data/smart-state.php"
MOCK_WEBHOOK_LOG="$T/webhooks.log" MOCK_CORTEX_STATE="$T/cortex.json" php -S 127.0.0.1:8791 tests/mock_unraid.php >"$T/mock.log" 2>&1 & M=$!
UNRAID_DASH_CONFIG="$T/config.php" php -S 127.0.0.1:8790 -t public >"$T/web.log" 2>&1 & W=$!
php tests/mock_ws.php 8793 >"$T/ws.log" 2>&1 & WSMOCK=$!
sleep 1
U=http://127.0.0.1:8790
fails=0
check() { if [[ "$2" == *"$3"* ]]; then echo "ok   $1"; else echo "FAIL $1: ${2:0:300}"; fails=1; fi; }
c() { curl -s -b "$T/jar" -c "$T/jar" "$@"; }
form_token() { c $U/ | grep -o 'name="csrf" value="[a-f0-9]*' | head -1 | sed 's/.*value="//'; }
code() { php -r 'require "app/lib.php"; echo totp($argv[1], intdiv(time(),30));' "$SECRET"; }
login() { c -L -d "csrf=$(form_token)" -d username=admin --data-urlencode "password=$1" -d "code=$2" $U/; }

# IIS once replayed signed-in responses to strangers; both site configs must keep caching off.
for f in web.config public/web.config; do check "no IIS caching: $f" "$(cat $f)" '<caching enabled="false" enableKernelCache="false" />'; done
check "RFC 6238 vector" "$(php -r 'require "app/lib.php"; echo totp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 1);')" 287082
check "api needs login" "$(c $U/api.php)" "Signed out"
check "wrong password" "$(login nope "$(code)")" "Sign-in failed"
check "wrong code" "$(login 'correct horse battery' 000000)" "Sign-in failed"
CODE=$(code)
check "good login" "$(login 'correct horse battery' "$CODE")" 'id="servers"'
TOKEN=$(c $U/ | grep -o 'meta name="csrf" content="[a-f0-9]*' | sed 's/.*content="//')
S=$(c "$U/api.php?active=1")
check "status data" "$S" '"unraid":"7.3.4"'
check "offline server" "$S" '"docker":"Unreachable"'
check "protected flag" "$S" '"protected":true'
check "alerts evaluated (offline)" "$S" '"id":"b:offline"'
check "alerts evaluated (disk fault)" "$S" '"id":"a:disk_health:disk2"'
check "alerts evaluated (disk temp)" "$S" '"id":"a:disk_temp:cache"'
[[ "$S" != *a:disk_temp:nvme_ok* ]] && echo "ok   cache 50C below cache threshold" || { echo "FAIL cache 50C falsely alerted"; fails=1; }
check "HDD pool uses HDD limit" "$S" '"id":"a:disk_temp:hdd_pool"'
check "cpu temp thresholds advertised" "$S" '"cpu_temp_warn":80'
check "cache thresholds advertised" "$S" '"cache_temp_warn":55'
check "pwa manifest served" "$(c $U/manifest.json)" '"display": "standalone"'
check "quiet hours suppresses warn keeps crit" "$(UNRAID_DASH_CONFIG="$T/config.php" php -r 'require "app/lib.php"; require "app/alerts.php"; $ts=mktime(23,30,0,1,1,2026); $a=[["id"=>"1","server"=>"a","kind"=>"cpu","severity"=>"warn"],["id"=>"2","server"=>"a","kind"=>"offline","severity"=>"crit"]]; $out=filter_alerts_for_webhooks($a,[],["quiet_hours"=>"23:00-07:00","ai_filter_webhooks"=>false],$ts); echo count($out).":".$out[0]["severity"];')" "1:crit"
check "alerts evaluated (SMART status lost)" "$S" '"id":"a:disk_smart_lost:st4000_lost-sdb"'
[[ "$S" != *disk_smart_lost:usb_stick* ]] && echo "ok   never-OK drive not flagged" || { echo "FAIL USB drive flagged"; fails=1; }
[[ "$S" != *SER-* ]] && echo "ok   drive serials not sent to browser" || { echo "FAIL serial leaked"; fails=1; }
check "smart state guarded" "$(head -1 "$T/data/smart-state.php")" '<?php exit; ?>'
smart() { UNRAID_DASH_CONFIG="$T/config.php" php -r 'require "app/lib.php"; require "app/unraid.php"; $out=""; foreach(array_slice($argv,1) as $step){[$smart,$at]=explode("@",$step); $r=track_smart([["key"=>"t","sections"=>["disks"=>[["device"=>"/dev/sdz","name"=>"D","serialNum"=>$argv[1].$argv[2],"smartStatus"=>$smart]]]]],(int)$at); $out.=isset($r[0]["sections"]["disks"][0]["smartLostSince"])?"L":"-";} echo $out;' "$@"; }
check "smart OK then briefly unknown" "$(smart OK@1000 UNKNOWN@2000 UNKNOWN@2899)" "---"
check "smart unknown long enough" "$(smart OK@1001 UNKNOWN@2000 UNKNOWN@2900)" "--L"
check "smart recovery clears" "$(smart OK@1002 UNKNOWN@2000 UNKNOWN@3000 OK@3100 UNKNOWN@3200)" "--L--"
check "smart never OK stays quiet" "$(smart UNKNOWN@1003 UNKNOWN@9000)" "--"
check "alerts evaluated (UPS)" "$S" '"id":"a:ups:ups1"'
check "alerts evaluated (port conflict)" "$S" '"id":"a:port_conflict"'
check "separate containers sharing an internal port are ignored" "$S" '"containerPorts":[]'
check "port conflict count" "$S" '1 Docker port conflict"'
ports() { php -r 'require "app/lib.php"; require "app/unraid.php"; $c=fn($n,$m)=>["id"=>"s:{$n}0000000000000","names"=>["/$n"],"hostConfig"=>["networkMode"=>$m]]; $all=[$c("h1","host"),$c("h2","host"),$c("br","bridge"),$c("vpn","bridge"),$c("j1","container:vpn"),$c("j2","container:vpn0000000000000"),$c("q","")]; foreach(array_slice($argv,1) as $set){$m=array_map(fn($n)=>["name"=>$n],explode(",",$set)); $r=shared_port_conflicts([["privatePort"=>80,"type"=>"TCP","containers"=>$m]],$all); echo "[".implode(";",array_map(fn($x)=>implode(",",array_column($x["containers"],"name")),$r))."]";}' "$@"; }
check "parity check under way is recognised from its status" "$(php -r 'require "app/lib.php"; require "app/unraid.php"; echo json_encode(eval($argv[1]));' 'return [normalize_parity_status(["status"=>"PAUSED","progress"=>6]), normalize_parity_status(["status"=>"RUNNING"]), normalize_parity_status(["status"=>"COMPLETED"]), normalize_parity_status(["status"=>"PAUSED","running"=>false])];')" '[{"status":"PAUSED","progress":6,"running":true,"paused":true},{"status":"RUNNING","running":true,"paused":false},{"status":"COMPLETED"},{"status":"PAUSED","running":false}]'
check "shared networks still conflict" "$(ports h1,h2,br vpn,j1,br j1,j2 h1,br br,vpn)" '[h1,h2][vpn,j1][j1,j2][][]'
check "unknown network keeps the conflict" "$(ports q,br)" '[q,br]'
check "parity history fetched" "$S" '"duration":35441'
check "docker webUiUrl fetched" "$S" '"webUiUrl":"http:\/\/192.168.1.140:32400\/"'
check "flash fetched" "$S" '"product":"Cruzer Fit"'
check "hardware fetched" "$S" '"brand":"Xeon E-2288G"'
check "network interfaces fetched" "$S" '"ipAddress":"192.168.1.140"'
check "services fetched" "$S" '"services":[{"id":"svc:1"'
check "registration fetched" "$S" '"state":"PRO"'
check "vars fetched" "$S" '"timeZone":"America\/Denver"'
check "assignable disks fetched" "$S" '"WDC_SPARE"'
check "docker networks fetched" "$S" '"driver":"macvlan"'
check "rclone remotes fetched" "$S" '"b2-backup"'
check "share metadata fetched" "$S" '"allocator":"highwater"'
check "ups line voltage fetched" "$S" '"inputVoltage":121.4'
check "disk spin and fs fetched" "$S" '"isSpinning":true,"fsType":"xfs"'
check "webhooks count advertised" "$S" '"webhooks":1'
[[ "$S" != *test-key* ]] && echo "ok   key not leaked" || { echo "FAIL key leaked"; fails=1; }
[[ "$S" != *test-gemini-key* ]] && echo "ok   ai key not leaked" || { echo "FAIL ai key leaked"; fails=1; }
check "ai enabled advertised" "$S" '"provider":"gemini"'
check "ai auto_triage advertised" "$S" '"auto_triage":true'
[[ "$S" != *127.0.0.1:8791/webhook* ]] && echo "ok   webhook url not leaked" || { echo "FAIL webhook url leaked"; fails=1; }
WH_COUNT_1=$(wc -l < "$T/webhooks.log" 2>/dev/null || echo 0)
[[ "$WH_COUNT_1" -eq 1 ]] && echo "ok   webhook fired once" || { echo "FAIL webhook fired $WH_COUNT_1 times"; fails=1; }
c "$U/api.php" >/dev/null
WH_COUNT_2=$(wc -l < "$T/webhooks.log" 2>/dev/null || echo 0)
[[ "$WH_COUNT_2" -eq 1 ]] && echo "ok   webhook cooldown deduplicates" || { echo "FAIL webhook duplicated ($WH_COUNT_2)"; fails=1; }

act() { c -H "X-CSRF-Token: $1" -d "{\"server\":\"a\",\"id\":\"$2\",\"action\":\"$3\"}" $U/api.php; }
post() { c -H "X-CSRF-Token: $1" -d "$2" $U/api.php; }
check "csrf enforced" "$(act bad a:3 stop)" "Bad token"
check "stop" "$(act "$TOKEN" a:3 stop)" "plex: stop done"
check "pause container" "$(act "$TOKEN" a:3 pause)" "plex: pause done"
check "unpause container" "$(act "$TOKEN" a:3 unpause)" "plex: unpause done"
check "pause protected refused" "$(act "$TOKEN" a:1 pause)" "cortex is protected"
check "disk clear stats" "$(act "$TOKEN" d:disk2 disk_clear_stats)" "cleared statistics for disk2"
check "disk clear stats unknown" "$(act "$TOKEN" d:nope disk_clear_stats)" "No such disk"
check "archived notifications fetched" "$(c "$U/api.php?view=archived_notifications&server=a")" "Parity check finished"
check "unarchive notification" "$(act "$TOKEN" arch:1 unarchive_notification)" "Notification restored to unread"
check "unarchive all" "$(post "$TOKEN" '{"server":"a","action":"unarchive_all"}')" "Archived notifications restored"
check "delete archived notifications" "$(post "$TOKEN" '{"server":"a","action":"delete_archived_notifications"}')" "Archived notifications deleted"
check "restart fallback" "$(act "$TOKEN" a:3 restart)" "plex: restart done"
check "protected refused" "$(act "$TOKEN" a:1 stop)" "cortex is protected"
check "unknown container" "$(act "$TOKEN" a:99 stop)" "No such container"
check "unknown action" "$(act "$TOKEN" a:3 removeContainer)" "Unknown action"
check "docker bulk start stopped" "$(post "$TOKEN" '{"server":"a","action":"docker_start_stopped"}')" "started 1 container"
check "docker bulk restart unhealthy" "$(post "$TOKEN" '{"server":"a","action":"docker_restart_unhealthy"}')" "restarted 1 container (1 protected skipped)"
check "docker update single" "$(act "$TOKEN" a:3 update)" "plex: update completed"
check "docker update refuses protected" "$(act "$TOKEN" a:1 update)" "cortex is protected"
check "docker update bulk" "$(post "$TOKEN" '{"server":"a","action":"docker_update_all"}')" "updated 1 container (1 protected skipped)"
check "docker refresh digests" "$(post "$TOKEN" '{"server":"a","action":"docker_refresh_digests"}')" "checked for container updates"
check "stopping the array refuses while a protected container runs" "$(post "$TOKEN" '{"server":"a","action":"array_stop"}')" "Stopping the array would also stop protected cortex"
check "starting a started array refused" "$(post "$TOKEN" '{"server":"a","action":"array_start"}')" "The array is started, so it cannot be started"
check "array refusal audited" "$(cat "$T/data/audit.log.php")" "action=array_stop server=MOCK result=refused"
check "array actions need csrf" "$(post bad '{"server":"a","action":"array_stop"}')" "Bad token"
sed "s/'protected'=>\['cortex'\],'protected_vms'=>\['pfsense'\]/'protected'=>[],'protected_vms'=>[]/" "$T/config.php" >"$T/open.php"
check "array stops when nothing protected runs" "$(UNRAID_DASH_CONFIG="$T/open.php" php -r 'require "app/lib.php"; require "app/unraid.php"; echo json_encode(array_action(config()["servers"]["a"], "array_stop"));')" '[200,"MOCK: array stopped"]'
check "array decision rules" "$(php -r 'require "app/lib.php"; require "app/unraid.php"; $d=fn(...$x)=>array_change_blocker(...$x); echo json_encode([$d("array_stop","STARTED",["status"=>"COMPLETED"],[]), $d("array_stop","STARTED",["status"=>"PAUSED"],[]), $d("array_stop","STOPPED",[],[]), $d("array_start","STOPPED",[],["x"]), $d("array_start","NEW_ARRAY",[],[]), $d("array_stop","STARTED",["running"=>true],[])]);')" '[null,"A parity check is under way. Cancel it before stopping the array","The array is stopped, so it cannot be stopped",null,"The array is new array, so it cannot be started","A parity check is under way. Cancel it before stopping the array"]'
check "docker autostart toggle" "$(post "$TOKEN" '{"server":"a","id":"a:3","action":"docker_autostart","autoStart":false}')" "plex auto-start off"
check "docker autostart protected refused" "$(post "$TOKEN" '{"server":"a","id":"a:1","action":"docker_autostart","autoStart":false}')" "cortex is protected"
check "container details" "$(c "$U/api.php?view=container&server=a&id=a:3")" '"sizeLog":150000000'
check "container details unknown" "$(c "$U/api.php?view=container&server=a&id=a:99")" "No such container"
check "remove dead refuses running" "$(act "$TOKEN" a:3 remove_dead)" "plex is not dead"
check "remove dead refuses protected" "$(act "$TOKEN" a:1 remove_dead)" "cortex is protected"
check "remove dead single" "$(act "$TOKEN" a:4 remove_dead)" "zombie: dead container removed"
check "remove dead bulk" "$(post "$TOKEN" '{"server":"a","action":"docker_remove_dead"}')" "removed 1 dead container"
check "remove refuses running" "$(act "$TOKEN" a:3 remove)" "Stop plex before removing it"
check "remove refuses protected" "$(act "$TOKEN" a:1 remove)" "cortex is protected"
check "remove stopped container" "$(act "$TOKEN" a:2 remove)" "container removed"
check "remove audited" "$(cat "$T/data/audit.log.php")" "action=remove server=MOCK"
check "audit log remove_dead" "$(cat "$T/data/audit.log.php")" "action=remove_dead server=MOCK container=zombie result=ok"
LOGS=$(c "$U/api.php?view=logs&server=a&id=a:1&tail=50&active=1")
check "container logs (protected allowed)" "$LOGS" 'server listening on :8080'
check "container logs cursor" "$LOGS" '"cursor":"2026-11-27T21:20:02.000Z"'
check "container logs unknown" "$(c "$U/api.php?view=logs&server=a&id=a:99")" "No such container"
check "container logs bad since" "$(c "$U/api.php?view=logs&server=a&id=a:1&since=bad")" "Bad since timestamp"
check "container logs bad server" "$(c "$U/api.php?view=logs&server=nope&id=a:1")" "Bad request"
check "syslogs list" "$(c "$U/api.php?view=syslogs&server=a")" '"name":"syslog"'
check "syslog content" "$(c "$U/api.php?view=syslog&server=a&path=/var/log/syslog&lines=50")" "eth0 link up"
check "syslog unknown path refused" "$(c "$U/api.php?view=syslog&server=a&path=/etc/shadow")" "Unknown log file"
check "audit viewer endpoint" "$(c "$U/api.php?view=audit&limit=50")" "action=remove_dead"
check "ai diagnose container logs" "$(post "$TOKEN" '{"server":"a","id":"a:1","action":"ai_diagnose_logs","tail":50}')" "Container listening normally"
check "ai diagnose syslog" "$(post "$TOKEN" '{"server":"a","path":"/var/log/syslog","action":"ai_diagnose_syslog","tail":50}')" "Container listening normally"
check "ai fleet brief" "$(post "$TOKEN" '{"action":"ai_fleet_brief"}')" "MOCK needs disk2 check"
check "latest brief persisted" "$(c "$U/api.php?view=brief")" "MOCK needs disk2 check"
check "latest brief guarded" "$(head -1 "$T/data/latest-brief.php")" '<?php exit; ?>'
BRIEF=$(UNRAID_DASH_CONFIG="$T/config.php" php -r 'require "app/lib.php"; require "app/ai.php"; $srv = ["server"=>"A","reachable"=>false,"cpu_pct"=>null,"array_free_gb"=>0.0,"array_tot_gb"=>100.0,"smart_failed"=>[],"shares"=>[["name"=>"roomy","free_gb"=>50.0,"used_gb"=>50.0],["name"=>"tight","free_gb"=>5.0,"used_gb"=>95.0],["name"=>"full","free_gb"=>0.0,"used_gb"=>100.0],["name"=>"blank","free_gb"=>0.0,"used_gb"=>0.0]],"unread_notes"=>["info"=>0,"alert"=>2]];
echo json_encode(ai_brief_snapshot(["time"=>"t","servers"=>[$srv,["server"=>"B","array_free_gb"=>0.0,"array_tot_gb"=>0.0,"shares"=>[],"unread_notes"=>null]],"alerts"=>[]]));')
check "brief drops empty fields and roomy shares" "$BRIEF" '{"time":"t","servers":[{"server":"A","reachable":false,"array_free_gb":0,"array_tot_gb":100,"unread_notes":{"alert":2},"shares_low_on_space":[{"name":"tight","free_gb":5,"used_gb":95},{"name":"full","free_gb":0,"used_gb":100}]},{"server":"B"}]}'
check "ai ask fleet" "$(post "$TOKEN" '{"action":"ai_ask","question":"Which server has the most free space?"}')" "8.5 TB free"
check "ai ask short rejected" "$(post "$TOKEN" '{"action":"ai_ask","question":"?"}')" "Question must be between"
check "test webhooks action" "$(post "$TOKEN" '{"action":"test_webhooks"}')" "Delivered to 1 webhook"
DIGEST_OUT=$(UNRAID_DASH_CONFIG="$T/config.php" php tools/poll.php --digest)
check "cli poll digest" "$DIGEST_OUT" "digest=attention"
check "vm start" "$(act "$TOKEN" vm:1 vm_start)" "MOCK: win11 start done"
check "vm pause" "$(act "$TOKEN" vm:1 vm_pause)" "MOCK: win11 pause done"
check "vm resume" "$(act "$TOKEN" vm:1 vm_resume)" "MOCK: win11 resume done"
check "vm reboot" "$(act "$TOKEN" vm:1 vm_reboot)" "MOCK: win11 reboot done"
check "vm reset" "$(act "$TOKEN" vm:1 vm_reset)" "MOCK: win11 reset done"
check "vm force stop" "$(act "$TOKEN" vm:1 vm_force_stop)" "MOCK: win11 force stop done"
check "protected vm refused" "$(act "$TOKEN" vm:2 vm_stop)" "pfsense is protected"
check "unknown vm" "$(act "$TOKEN" vm:99 vm_start)" "No such VM"
check "parity start" "$(post "$TOKEN" '{"server":"a","action":"parity_start"}')" "parity check started"
check "parity start correcting" "$(post "$TOKEN" '{"server":"a","action":"parity_start_correct"}')" "correcting parity check started"
check "parity pause" "$(post "$TOKEN" '{"server":"a","action":"parity_pause"}')" "parity check paused"
check "parity resume" "$(post "$TOKEN" '{"server":"a","action":"parity_resume"}')" "parity check resumed"
check "parity cancel" "$(post "$TOKEN" '{"server":"a","action":"parity_cancel"}')" "parity check cancelled"
check "alert snooze" "$(post "$TOKEN" '{"action":"alert_snooze","id":"a:disk_temp:cache","minutes":60}')" "Alert snoozed"
S2=$(c "$U/api.php")
check "alert marked snoozed" "$S2" '"id":"a:disk_temp:cache"'
check "alert snooze state guarded" "$(head -1 "$T/data/alert-state.php")" '<?php exit; ?>'
check "alert unsnooze" "$(post "$TOKEN" '{"action":"alert_unsnooze","id":"a:disk_temp:cache"}')" "Alert unsnoozed"
check "alert unsnooze all" "$(post "$TOKEN" '{"action":"alert_unsnooze_all"}')" "Cleared all snoozed alerts"
check "maintenance mode start" "$(post "$TOKEN" '{"server":"a","action":"server_maintenance","minutes":120}')" "MOCK: maintenance mode active"
S_MAINT=$(c "$U/api.php")
check "maintenance flag on alert" "$S_MAINT" '"in_maintenance":true'
check "maintenance until turned off" "$(post "$TOKEN" '{"server":"a","action":"server_maintenance","minutes":-1}')" "maintenance mode active until turned off"
check "maintenance mode end" "$(post "$TOKEN" '{"server":"a","action":"server_maintenance","minutes":0}')" "MOCK: maintenance mode ended"
H=$(c "$U/api.php?view=health")
check "health endpoint data_dir" "$H" '"data_dir_writable":true'
check "health endpoint scopes" "$H" '"docker":"ok"'
check "health endpoint ldap status" "$H" '"ldap":{"enabled":false,'
[[ "$H" != *test-key* && "$H" != *test-gemini-key* && "$H" != *test-cortex-api-token* && "$H" != *test-cortex-admin-token* && "$H" != *127.0.0.1:8791/webhook* && "$H" != *0123456789abcdef0123456789abcdef* ]] && echo "ok   health leaks no secrets" || { echo "FAIL health leaked secret"; fails=1; }
check "cortex status advertised" "$S" '"cortex":{"enabled":true,"can_ack":true'
[[ "$S" != *test-cortex-api-token* && "$S" != *test-cortex-admin-token* ]] && echo "ok   cortex tokens not leaked" || { echo "FAIL cortex token leaked"; fails=1; }
CX=$(c "$U/api.php?view=cortex")
check "cortex unaddressed fetched" "$CX" '"signature_hash":"sig_a1b2c3d4e5f6"'
check "cortex ack needs csrf" "$(post bad '{"action":"cortex_ack","signature_hash":"sig_a1b2c3d4e5f6"}')" "Bad token"
check "cortex ack works" "$(post "$TOKEN" '{"action":"cortex_ack","signature_hash":"sig_a1b2c3d4e5f6","note":"investigated"}')" "acknowledged"
[[ "$(c "$U/api.php?view=cortex")" != *sig_a1b2c3d4e5f6* ]] && echo "ok   acked signature hidden by default" || { echo "FAIL acked signature still shown"; fails=1; }
check "cortex include_ack returns acked" "$(c "$U/api.php?view=cortex&include_ack=1")" '"signature_hash":"sig_a1b2c3d4e5f6"'
check "cortex unack works" "$(post "$TOKEN" '{"action":"cortex_unack","signature_hash":"sig_a1b2c3d4e5f6","reason":"reopen"}')" "unacknowledged"
check "cortex unack restores issue" "$(c "$U/api.php?view=cortex")" '"signature_hash":"sig_a1b2c3d4e5f6"'
check "cortex cache written and guarded" "$(head -1 "$T/data/cortex-cache.php")" '<?php exit; ?>'
check "cortex cached fetch works" "$(c "$U/api.php?view=cortex&cached=1")" '"cached":true,"stale":false'
UNRAID_DASH_CONFIG="$T/config.php" php -r 'require "app/lib.php"; with_data_file("cortex-cache.php",[],function(array &$c){$c["time"]=time()-120;});'
check "cortex stale cache flagged" "$(c "$U/api.php?view=cortex&cached=1")" '"cached":true,"stale":true'
c "$U/api.php?view=cortex&force=1" >/dev/null
check "cortex recent logs fetched" "$(c "$U/api.php?view=cortex_logs&host=MOCK&app=plex")" 'restarting transcoder worker'
check "cortex correlate fetched" "$(c "$U/api.php?view=cortex_correlate&ref=2026-11-29T12:00:00Z&window=5")" 'NFS timeout talking to MOCK'
check "cortex ai diagnose works" "$(post "$TOKEN" '{"action":"cortex_diagnose","hostname":"MOCK","app_name":"plex","severity":"err","template":"transcoder failed","sample_message":"transcoder failed with exit code 137"}')" "Container listening normally"
check "cortex bulk ack works" "$(post "$TOKEN" '{"action":"cortex_ack_bulk","hashes":["sig_a1b2c3d4e5f6","sig_c3d4e5f6a7b8"],"note":"batch"}')" "Acknowledged 2 Cortex issues"
post "$TOKEN" '{"action":"cortex_unack","signature_hash":"sig_a1b2c3d4e5f6"}' >/dev/null
post "$TOKEN" '{"action":"cortex_unack","signature_hash":"sig_c3d4e5f6a7b8"}' >/dev/null
c "$U/api.php?view=cortex" >/dev/null
check "cortex in ai snapshot" "$(UNRAID_DASH_CONFIG="$T/config.php" php -r 'require "app/lib.php"; require "app/alerts.php"; require "app/ai.php"; require "app/cortex.php"; echo json_encode(ai_fleet_snapshot([], []));')" '"unacknowledged_total":3'
check "cortex audit logged" "$(cat "$T/data/audit.log.php")" "action=cortex_ack signature=sig_a1b2c3d4e5f6 result=ok"
EMB_TOK=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
EMB_HDR=$(curl -sD - "$U/?token=$EMB_TOK")
check "embed csp frame-ancestors" "$EMB_HDR" "frame-ancestors 'self' https://ha.example.com"
check "embed index renders dashboard" "$EMB_HDR" 'meta name="auth-token"'
check "embed api via X-Auth-Token" "$(curl -s -H "X-Auth-Token: $EMB_TOK" "$U/api.php?cached=1")" '"servers":['
check "embed api via Bearer" "$(curl -s -H "Authorization: Bearer $EMB_TOK" "$U/api.php?cached=1")" '"servers":['
check "embed post allowed" "$(curl -s -H "X-Auth-Token: $EMB_TOK" -d '{"server":"a","id":"a:3","action":"stop"}' $U/api.php)" "plex: stop done"
check "embed bad token refused" "$(curl -s -H "X-Auth-Token: wrongtokenwrongtokenwrongtokenwrong" "$U/api.php")" "Invalid token"
SUM_TOK=fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210
cp "$T/data/auth-state.php" "$T/auth-state.bak"
SUM=$(curl -s -H "X-Auth-Token: $SUM_TOK" "$U/api.php?view=summary")
check "summary feed" "$SUM" '"online":1,"total":2'
check "summary includes cortex counts" "$SUM" '"cortex_unacked":3,"cortex_errors":2'
check "summary per server" "$SUM" '"array_percent":73.8'
[[ "$SUM" != *test-key* && "$SUM" != *127.0.0.1* && "$SUM" != *SER-* && "$SUM" != *csrf* ]] && echo "ok   summary leaks nothing" || { echo "FAIL summary leaked detail"; fails=1; }
check "summary accepts bearer" "$(curl -s -H "Authorization: Bearer $SUM_TOK" "$U/api.php?view=summary")" '"alerts_critical":'
check "summary token cannot read status" "$(curl -s -H "X-Auth-Token: $SUM_TOK" "$U/api.php")" "Invalid token"
check "summary token cannot act" "$(curl -s -H "X-Auth-Token: $SUM_TOK" -d '{"server":"a","id":"a:3","action":"stop"}' "$U/api.php?view=summary")" "Invalid token"
check "embed token is not a summary token" "$(curl -s -H "X-Auth-Token: $EMB_TOK" "$U/api.php?view=summary")" "Invalid token"
check "summary needs a token" "$(curl -s "$U/api.php?view=summary")" "Invalid token"
# Those refusals count towards the shared lockout; undo them for the tests that follow.
cp "$T/auth-state.bak" "$T/data/auth-state.php"
sed -i "s|'read_only'=>false|'read_only'=>true|" "$T/config.php"
sleep 3
check "embed read_only blocks post" "$(curl -s -H "X-Auth-Token: $EMB_TOK" -d '{"server":"a","id":"a:3","action":"stop"}' $U/api.php)" "Read-only embed token"
check "embed read_only allows get" "$(curl -s -H "X-Auth-Token: $EMB_TOK" "$U/api.php?cached=1")" '"read_only":true'
sed -i "s|'read_only'=>true|'read_only'=>false|" "$T/config.php"
sleep 3
check "audit log" "$(cat "$T/data/audit.log.php")" "action=stop server=MOCK container=plex result=ok"
check "audit log vm" "$(cat "$T/data/audit.log.php")" "action=vm_start server=MOCK vm=win11 result=ok"
check "audit log parity" "$(cat "$T/data/audit.log.php")" "action=parity_start server=MOCK result=ok"

check "server override advertised" "$(c "$U/api.php")" '"server_thresholds":{"b":{"cpu_temp_warn":99,"disk_temp_warn":50}}'
check "history on status" "$S" '"availability":{"since":'

# Alert rules fed with synthetic status: argv[1] is a PHP expression for one server entry.
alerts() { UNRAID_DASH_CONFIG="$T/config.php" php -r 'require "app/lib.php"; require "app/unraid.php"; require "app/alerts.php"; $s=eval("return $argv[1];"); foreach(evaluate_alerts([$s+["name"=>"A","reachable"=>true]],alert_config()) as $a) echo $a["kind"].";";' "$1"; }
quiet() { [[ "$2" != *"$3"* ]] && echo "ok   $1" || { echo "FAIL $1: $2"; fails=1; }; }
check "override raises one server's limit" "$(alerts '["key"=>"a","cpu_temp"=>85]')" "cpu_temp;"
quiet "override leaves that server quiet" "$(alerts '["key"=>"b","cpu_temp"=>85]')" "cpu_temp"
parity() { alerts "['key'=>'a','sections'=>['array'=>['state'=>'STARTED','parities'=>[['name'=>'parity']],'parityCheckStatus'=>['running'=>$3]],'parityHistory'=>[['date'=>gmdate('c',time()-$1*86400),'status'=>'$2']]]]"; }
check "parity overdue" "$(parity 40 COMPLETED false)" "parity_overdue"
quiet "recent parity check is fine" "$(parity 20 COMPLETED false)" "parity_overdue"
check "cancelled check does not count" "$(parity 1 CANCELLED false)" "parity_overdue"
quiet "running check silences overdue" "$(parity 40 COMPLETED true)" "parity_overdue"
check "reboot alert" "$(alerts '["key"=>"a","history"=>["availability"=>["rebootedAt"=>1000]]]')" "reboot;"
check "rising errors alert" "$(alerts '["key"=>"a","history"=>["disks"=>["disk1"=>["newErrors"=>2]]]]')" "disk_errors_rising"
check "unusual heat alert" "$(alerts '["key"=>"a","history"=>["disks"=>["disk1"=>["rise"=>9]]]]')" "disk_temp_unusual"
quiet "small rise is fine" "$(alerts '["key"=>"a","history"=>["disks"=>["disk1"=>["rise"=>4]]]]')" "disk_temp_unusual"
check "ups replace battery alert" "$(alerts '["key"=>"a","sections"=>["upsDevices"=>[["id"=>"u1","name"=>"APC","status"=>"ONLINE","battery"=>["chargeLevel"=>100,"health"=>"Replace"]]]]]')" "ups_health;"
check "clock skew alert" "$(alerts '["key"=>"a","clock_skew_sec"=>300]')" "clock_skew;"
check "offline service alert" "$(alerts '["key"=>"a","sections"=>["services"=>[["name"=>"unraid-api","online"=>false]]]]')" "service;"
check "expired license alert" "$(alerts '["key"=>"a","sections"=>["registration"=>["state"=>"EXPIRED"]]]')" "license;"
check "expiring license update alert" "$(alerts '["key"=>"a","sections"=>["registration"=>["state"=>"UNLEASHED","updateExpiration"=>gmdate("c",time()+10*86400)]]]')" "license;"
check "safe mode alert" "$(alerts '["key"=>"a","sections"=>["vars"=>["safeMode"=>true,"configValid"=>true,"useTelnet"=>false]]]')" "safe_mode;"
check "config error alert" "$(alerts '["key"=>"a","sections"=>["vars"=>["safeMode"=>false,"configValid"=>false,"configError"=>"corrupt"]]]')" "config_error;"
check "telnet enabled alert" "$(alerts '["key"=>"a","sections"=>["vars"=>["safeMode"=>false,"configValid"=>true,"useTelnet"=>true]]]')" "telnet_enabled;"
check "cloud error alert" "$(alerts '["key"=>"a","sections"=>["cloud"=>["error"=>"relay down"]]]')" "cloud;"

# Recorders driven with a controlled clock and their own data folder.
sed "s|$T/data|$T/hist|" "$T/config.php" >"$T/hist.php"
cat >"$T/record.php" <<'PHP'
<?php
require 'app/lib.php'; require 'app/unraid.php';
function srv($up, $boot, $used = 100, $temp = 30, $errors = 0) {
    return ['key' => 'a', 'name' => 'A', 'reachable' => $up, 'errors' => [], 'sections' => $up ? ['info' => ['os' => ['uptime' => gmdate('c', $boot)]],
        'array' => ['capacity' => ['kilobytes' => ['used' => $used, 'total' => 1000]], 'disks' => [['name' => 'disk1', 'temp' => $temp, 'numErrors' => $errors, 'fsSize' => 1, 'fsUsed' => 0]]]] : []];
}
$h = fn($s, $t) => record_history([$s], $t)[0]['history'];
$t = strtotime('2026-03-01 00:00:00 UTC');
for ($i = 0; $i <= 12; $i++) $h(srv(true, 1000), $t + $i * 300);
$h(srv(false, 1000), $t + 3900); $h(srv(false, 1000), $t + 4200);
$a = $h(srv(true, 1000), $t + 4500)['availability'];
echo 'outage=', $a['events'][0]['to'] - $a['events'][0]['at'], ' uptime=', $a['uptimePct'], "
";
$a = $h(srv(true, $t + 4600), $t + 4800)['availability'];
echo 'reboot=', $a['rebootedAt'] === $t + 4600 ? 'yes' : 'no', "
";
$h(srv(false, 0), $t + 5100);
$a = $h(srv(true, $t + 4600, 110), $t + 90000)['availability'];
$o = array_values(array_filter($a['events'], fn($e) => $e['type'] === 'outage'))[0];
echo 'unwatched=', $o['to'] - $o['at'], ' flag=', !empty($o['unverified']) ? 'yes' : 'no', "
";
for ($d = 2; $d <= 11; $d++) $last = $h(srv(true, $t + 4600, 100 + 10 * $d, 30, 0), $t + $d * 86400);
$v = $last['capacity'][0];
echo 'growth=', $v['perDay'], ' left=', $v['daysLeft'], "
";
$d = (array) $h(srv(true, $t + 4600, 220, 42, 3), $t + 12 * 86400)['disks'];
echo 'rise=', $d['disk1']['rise'], ' new=', $d['disk1']['newErrors'], "
";
$d = (array) $h(srv(true, $t + 4600, 220, 30, 3), $t + 14 * 86400)['disks'];
echo 'later=', $d['disk1']['newErrors'], "
";
$early = growth_per_day([1 => 5.0, 4 => 9.0]);
echo 'early=', $early === null ? 'none' : $early, "
";
PHP
REC=$(UNRAID_DASH_CONFIG="$T/hist.php" php "$T/record.php")
check "outage recorded" "$REC" "outage=600"
check "reboot detected" "$REC" "reboot=yes"
check "unwatched time not counted" "$REC" "unwatched=0 flag=yes"
check "capacity forecast" "$REC" "growth=10 left=79"
check "disk trend" "$REC" "rise=12 new=3"
check "error rise expires" "$REC" "later=0"
check "no forecast under a week" "$REC" "early=none"
check "history files guarded" "$(head -qn1 "$T"/hist/{availability,capacity,disk-trends}.php | sort -u)" '<?php exit; ?>'

# Safe writes: atomic swap, daily backup, recovery from damage, and no lost updates.
sed "s|$T/data|$T/safe|" "$T/config.php" >"$T/safe.php"
safe() { UNRAID_DASH_CONFIG="$T/safe.php" php -r 'require "app/lib.php"; eval($argv[1]);' "$1"; }
bump() { safe 'with_data_file("capacity.php",["n"=>0],function(array &$d){$d["n"]++;});'; }
read_n() { safe 'echo read_data_file("capacity.php",["n"=>-1])["n"];'; }
bump; bump
check "backup taken before first rewrite" "$(tail -n +2 "$T/safe/backup/capacity.php")" '{"n":1}'
bump
check "backup kept for the rest of the day" "$(tail -n +2 "$T/safe/backup/capacity.php")" '{"n":1}'
touch -d '2 days ago' "$T/safe/backup/capacity.php"; bump
check "backup refreshed next day" "$(tail -n +2 "$T/safe/backup/capacity.php")" '{"n":3}'
check "backup guarded" "$(head -1 "$T/safe/backup/capacity.php")" '<?php exit; ?>'
printf '<?php exit; ?>\n{"n":4' >"$T/safe/capacity.php"
check "damaged file read from backup" "$(read_n)" "3"
bump
check "damaged file restored, then updated" "$(read_n)" "4"
check "damaged copy kept" "$(cat "$T/safe/capacity.damaged.php")" '{"n":4'
check "restore audited" "$(cat "$T/safe/audit.log.php")" "data_restored file=capacity.php"
: >"$T/safe/capacity.php"; bump
check "emptied file restored" "$(read_n)" "4"
rm "$T/safe/capacity.php"
check "deleted file stays reset" "$(read_n)" "-1"
safe 'with_data_file("status-cache.php",[],function(array &$d){$d=["s"=>"bad \xff byte"];});'
check "bad bytes do not wipe a file" "$(safe 'echo read_data_file("status-cache.php")["s"];')" "bad "
safe 'with_data_file("temp-cache.php",[],function(array &$d){$d=["v"=>1];});'
safe 'try { with_data_file("temp-cache.php",[],function(array &$d){$d=["v"=>2]; throw new Exception();}); } catch (Exception $e) {}'
check "interrupted update keeps old data" "$(safe 'echo read_data_file("temp-cache.php")["v"];')" "1"
[[ ! -e "$T/safe/backup/temp-cache.php" ]] && echo "ok   caches not backed up" || { echo "FAIL cache backed up"; fails=1; }
safe 'with_data_file("alert-state.php",["n"=>0],function(array &$d){});'
PIDS=()
for _ in 1 2 3 4 5 6; do safe 'for($i=0;$i<50;$i++){ with_data_file("alert-state.php",["n"=>0],function(array &$d){$d["n"]++;}); if (!isset(read_data_file("alert-state.php")["n"])) echo "TORN"; }' >>"$T/torn.log" & PIDS+=($!); done
wait "${PIDS[@]}"
check "concurrent writers lose nothing" "$(safe 'echo read_data_file("alert-state.php")["n"];')" "300"
[[ ! -s "$T/torn.log" ]] && echo "ok   readers never see a partial file" || { echo "FAIL partial read"; fails=1; }
[[ -z "$(find "$T/safe" "$T/data" -name '*.tmp.php')" ]] && echo "ok   no temporary files left" || { echo "FAIL temporary files left"; fails=1; }

HOURLY=$(UNRAID_DASH_CONFIG="$T/hist.php" php -r 'require "app/lib.php"; require "app/unraid.php"; $now=(int)(microtime(true)*1000); $h=intdiv($now-3*86400000,3600000)*3600000; foreach([[0,10,40],[300000,30,50]] as [$o,$cpu,$temp]) record_hourly_metrics(["b"=>$h+$o,"t"=>$h+$o,"n"=>1,"v"=>["a"=>["cpu"=>$cpu,"cpu_temp"=>$temp]]],$now); echo json_encode(record_and_fetch_metrics(config()["servers"],604800,0,false)["samples"]); echo "|", count(record_and_fetch_metrics(config()["servers"],86400,0,false)["samples"]);')
check "7 day history from hourly buckets" "$HOURLY" '"cpu":20,"cpu_temp":50'
check "24h window excludes older hours" "$HOURLY" '|0'

M2=$(c "$U/api.php?view=metrics&window=3600")
check "metrics cpu" "$M2" '"cpu":23.4'
check "metrics mem" "$M2" '"mem":61.2'
check "metrics temps" "$M2" '"cpu_temp":68.5,"disk_temp":58'
check "cpu temp on status" "$(c "$U/api.php?force=1")" '"cpu_temp":68.5'
cputemp() { UNRAID_DASH_CONFIG="$T/config.php" php -r 'require "app/lib.php"; require "app/alerts.php"; $cfg=array_merge(alert_config(),["cpu_temp_warn"=>(int)$argv[2],"cpu_temp_crit"=>(int)$argv[3]]); foreach(evaluate_alerts([["key"=>"a","name"=>"A","reachable"=>true,"cpu_temp"=>(float)$argv[1]]],$cfg) as $a) echo $a["kind"].":".$a["severity"];' "$@"; }
check "cpu temp warning" "$(cputemp 82 80 90)" "cpu_temp:warn"
check "cpu temp critical" "$(cputemp 91 80 90)" "cpu_temp:crit"
[[ -z "$(cputemp 79 80 90)" ]] && echo "ok   cpu temp below limit" || { echo "FAIL cpu temp alerted below limit"; fails=1; }
[[ -z "$(cputemp 95 0 0)" ]] && echo "ok   cpu temp alerts can be turned off" || { echo "FAIL disabled cpu temp alerted"; fails=1; }
ssd() { UNRAID_DASH_CONFIG="$T/config.php" php -r 'require "app/lib.php"; require "app/alerts.php"; $d=["name"=>"d","status"=>"DISK_OK","temp"=>50,"numErrors"=>0,"rotational"=>false]; echo count(evaluate_alerts([["key"=>"a","name"=>"A","reachable"=>true,"sections"=>["array"=>["state"=>"STARTED","disks"=>[$d]]]]],alert_config()));'; }
[[ "$(ssd)" == 0 ]] && echo "ok   array SSD uses SSD limit" || { echo "FAIL array SSD judged as HDD"; fails=1; }
check "metrics cpu power" "$M2" '"power":85.7'
check "metrics user and system split" "$M2" '"cpu_user":12.5,"cpu_sys":6.3'
check "metrics reclaimable cache" "$M2" '"mem_cache":28.8'
check "latest per-core load" "$M2" '"load":[10,20,30,40]'
check "per-core load kept out of history" "$(php -r '$d=json_decode(substr(file_get_contents($argv[1]),14),true); echo str_contains(json_encode([$d["samples"],$d["coarse"]]),"load") ? "leaked" : "clean";' "$T/data/metrics-history.php")" clean
pure() { php -r 'require "app/lib.php"; require "app/unraid.php"; echo json_encode(eval($argv[1]));' "$1"; }
check "missing package data is blank" "$(pure 'return [cpu_packages(null), cpu_packages(["totalPower"=>0,"temp"=>[]]), cpu_cores([]), mem_cache_percent(["total"=>1])];')" '[{"power":null,"temp":null},{"power":null,"temp":null},{"load":[],"user":null,"system":null},null]'
check "uplinks only" "$M2" '"rx":2000,"tx":1000'
check "status carries the Glances link" "$S" '"glances_url":"http:\/\/127.0.0.1:8791"'
check "Glances address with credentials is withheld" "$(php -r 'require "app/lib.php"; require "app/unraid.php"; $r=attach_glances_links([["key"=>"a"],["key"=>"b"],["key"=>"c"],["key"=>"d"]],["a"=>["glances_url"=>"http://user:pw@h:61208"],"b"=>["glances_url"=>"ftp://h"],"c"=>["glances_url"=>"https://h:61208/"],"d"=>[]]); echo json_encode(array_column($r,"glances_url","key"));')" '{"c":"https:\/\/h:61208"}'
check "gpu readings in history" "$M2" '"gpu0_util":12,"gpu0_mem":73,"gpu0_temp":69,"gpu1_util":5,"gpu1_mem":28.8,"gpu1_temp":63'
check "latest gpu list" "$M2" '{"name":"Quadro M2000","util":5,"mem":28.8,"temp":63,"fan":null}'
[[ "$M2" != *glances* && "$M2" != *8791* ]] && echo "ok   Glances address not sent to browser" || { echo "FAIL Glances address sent"; fails=1; }
check "unusable Glances replies ignored" "$(UNRAID_DASH_CONFIG="$T/config.php" pure 'return [gpu_list(null), gpu_list(["error"=>"x"]), gpu_all(["a"=>["glances_url"=>"file:///etc/passwd"],"b"=>["glances_url"=>"http://127.0.0.1:1"]])];')" '[[],[],[]]'
GH=$(UNRAID_DASH_CONFIG="$T/hist.php" php -r 'require "app/lib.php"; require "app/unraid.php"; $now=(int)(microtime(true)*1000); $h=intdiv($now-5*86400000,3600000)*3600000; foreach([[0,10,40],[300000,30,50]] as [$o,$u,$t]) record_hourly_metrics(["b"=>$h+$o,"t"=>$h+$o,"n"=>1,"v"=>["g"=>["gpu0_util"=>$u,"gpu0_temp"=>$t]]],$now); foreach(record_and_fetch_metrics(config()["servers"],604800,0,false)["samples"] as $x) if(isset($x["v"]["g"])) echo json_encode($x["v"]["g"]);')
check "gpu usage averaged and temperature kept at its peak" "$GH" '{"gpu0_util":20,"gpu0_temp":50}'
check "link use is the busiest uplink" "$M2" '"link_util":4.25'
check "interface health listed" "$M2" '"name":"br0.3","state":"up","util":0.5,"drops":1234,"errors":3,"speed":1000,"ip":"192.168.3.140"'
check "metrics ups power" "$M2" '"ups_power":240'
check "metrics swap usage" "$M2" '"swap":12.5'
check "extra sensors attached on status" "$(c "$U/api.php?force=1")" '"name":"PCH"'
sed "s#$T/data#$T/netdata#" "$T/config.php" >"$T/net.php"
NET=$(UNRAID_DASH_CONFIG="$T/net.php" php -r 'require "app/lib.php"; require "app/unraid.php"; with_data_file("metrics-history.php",[],function(array &$h){$h["prev_net"]["a"]=["rx"=>0,"tx"=>0,"drops"=>1868,"errors"=>100,"at"=>(time()-60)*1000];}); $v=record_and_fetch_metrics(config()["servers"],300)["samples"][0]["v"]["a"]; echo (abs($v["net_drops"]-600)<30?"rate":$v["net_drops"]), "|", json_encode($v["net_errors"]);')
check "dropped packets per minute, reset counter blank" "$NET" 'rate|null'
check "missing counters are blank" "$(pure 'return [net_counter([["receiveDropped"=>1]],["receiveDropped","transmitDropped"]), net_counter([],["receiveDropped"])];')" '[null,null]'

CT=$(c "$U/api.php?view=containers&window=3600")
check "container stats collected" "$CT" '{"name":"cortex","cpu":12.5,"mem":180669645,'
check "container stats latest reading wins" "$CT" '{"name":"plex","cpu":250.75,"mem":2684354560,'
check "container network and disk totals" "$CT" '"rx":1500000,"tx":20000,"read":2000000000,"write":0'
check "container history sent" "$CT" '"series":{'
[[ "$CT" != *unknown* && "$CT" != *'"key":"b"'* ]] && echo "ok   unknown ids and unreachable servers left out" || { echo "FAIL unexpected container data: ${CT:0:300}"; fails=1; }
check "container history guarded" "$(head -1 "$T/data/containers-history.php")" '<?php exit; ?>'
BEFORE=$(cat "$T/data/containers-history.php")
c "$U/api.php?view=containers&window=3600" >/dev/null
[[ "$BEFORE" == "$(cat "$T/data/containers-history.php")" ]] && echo "ok   fresh container stats are not collected again" || { echo "FAIL collected twice"; fails=1; }
check "containers need login" "$(curl -s "$U/api.php?view=containers")" "Signed out"
ct() { php -r 'require "app/lib.php"; require "app/containers.php"; echo json_encode(eval($argv[1]));' "$1"; }
check "container sizes parsed" "$(ct 'return [size_bytes("0B"), size_bytes("153kB"), size_bytes("1.5GiB"), size_bytes("--"), stats_container_id("srv:\x1b[2Jabc123")];')" '[0,153000,1610612736,null,"abc123"]'
check "container history averaged and pruned" "$(ct '$h=[]; $r=fn($c)=>["a"=>["x"=>["cpu"=>$c,"mem"=>100]]]; $t=300000*1000000; foreach([[$t-90000000,50],[$t,10],[$t+60000,30]] as [$at,$c]) store_container_stats($h,$r($c),$at); return [count($h["fine"]), count($h["coarse"]), $h["coarse"][0]["v"]["a"]["x"]];')" '[2,1,[20,100,2]]'
check "history samples returned" "$M2" '"samples":[{'
check "history file guarded" "$(head -1 "$T/data/metrics-history.php")" '<?php exit; ?>'
check "slow cache guarded" "$(head -1 "$T/data/slow-cache.php")" '<?php exit; ?>'
check "status cache guarded" "$(head -1 "$T/data/status-cache.php")" '<?php exit; ?>'
check "temp cache guarded" "$(head -1 "$T/data/temp-cache.php")" '<?php exit; ?>'
c "$U/api.php?force=1" >/dev/null
SCACHED=$(c "$U/api.php?cached=1")
check "instant cached status" "$SCACHED" '"cached":true'
MCACHED=$(c "$U/api.php?view=metrics&window=3600&cached=1")
check "instant cached metrics" "$MCACHED" '"samples":[{'
check "history 24h coarse stored" "$(cat "$T/data/metrics-history.php")" '"coarse":[{'
M24=$(c "$U/api.php?view=metrics&window=86400")
check "metrics 24h window" "$M24" '"samples":[{'
check "ai webhook filter suppresses noise" "$(UNRAID_DASH_CONFIG="$T/config.php" php -r 'require "app/lib.php"; require "app/alerts.php"; $a=[["id"=>"a:unraid_warning","server"=>"a","kind"=>"unraid_warning","severity"=>"warn","detail"=>"x"]]; $st=[["key"=>"a","sections"=>["notifications"=>["list"=>[["id"=>"1","ai"=>["priority"=>"noise","summary"=>"routine"]]]]]]]; echo count(filter_alerts_for_webhooks($a,$st,["ai_filter_webhooks"=>true]));')" "0"
POLL_OUT=$(UNRAID_DASH_CONFIG="$T/config.php" php tools/poll.php)
check "cli poll script" "$POLL_OUT" "metrics="
check "cli poll collects containers" "$POLL_OUT" "containers="
check "cli poll auto ai triage" "$POLL_OUT" "ai_analyzed="

check "dismiss" "$(act "$TOKEN" n:1 dismiss)" "Notification dismissed"
AI_G=$(post "$TOKEN" '{"server":"a","action":"ai_triage"}')
check "ai triage gemini" "$AI_G" '"priority":"critical"'
check "ai triage category" "$AI_G" '"category":"storage"'
check "ai triage cache guarded" "$(head -1 "$T/data/ai-triage.php")" '<?php exit; ?>'
S_AI=$(c "$U/api.php")
check "ai triage cached on status" "$S_AI" '"summary":"disk2 read errors detected"'
# Token use: short refs, one entry per distinct text, skipped items wait.
TSENT=$(cat "$T/webhooks.log.triage")
[[ "$TSENT" == *'\"ref\":\"1\"'* && "$TSENT" != *'n:1'* ]] && echo "ok   triage sends short refs, not ids" || { echo "FAIL triage refs"; fails=1; }
BEFORE=$(wc -l <"$T/webhooks.log.triage")
post "$TOKEN" '{"server":"a","action":"ai_triage"}' >/dev/null
[[ $(wc -l <"$T/webhooks.log.triage") -eq $BEFORE ]] && echo "ok   skipped notification not sent again at once" || { echo "FAIL skipped notification resent"; fails=1; }
cat >"$T/tokens.php" <<'PHP'
<?php
foreach (['lib', 'unraid', 'containers', 'alerts', 'ai'] as $f) require "app/$f.php";
$ai = ai_config();
$n = fn($id, $d, $imp = 'INFO') => ['id' => $id, 'title' => 'Backup', 'subject' => 'Appdata', 'description' => $d, 'importance' => $imp];
$k = fn($x) => ai_cache_key('a', $x, $ai);
echo $k($n('1', 'Backup done [3h, 47m]!')) === $k($n('2', 'Backup done [58m]!')) ? 'repeat-reused ' : '';
echo $k($n('1', 'found 0 errors')) !== $k($n('2', 'found 5 errors')) ? 'counts-kept ' : '';
echo $k($n('1', 'down 5m', 'WARNING')) !== $k($n('2', 'down 50m', 'WARNING')) ? 'warnings-exact ' : '';
$srv = fn(...$l) => ['key' => 'a', 'sections' => ['notifications' => ['list' => $l]]];
$w = fn($c) => ['id' => 'a:unraid_warning:', 'kind' => 'unraid_warning', 'severity' => 'warn', 'title' => "$c Unraid warnings"];
$one = $srv($n('1', 'failed', 'WARNING'));
$two = $srv($n('1', 'failed', 'WARNING'), $n('2', 'failed', 'WARNING'));
echo ai_fix_key($w(1), $one, $ai) === ai_fix_key($w(2), $two, $ai) ? 'count-ignored ' : '';
echo ai_fix_key($w(1), $one, $ai) !== ai_fix_key($w(1), $srv($n('3', 'disk full', 'WARNING')), $ai) ? 'new-text-asked ' : '';
$disk = ['name' => 'disk2', 'id' => 'WDC_SERIAL123', 'temp' => 50];
echo !str_contains(ai_json(ai_fix_context(['id' => 'a:disk_temp:disk2', 'kind' => 'disk_temp'], ['sections' => ['array' => ['disks' => [$disk]]]])), 'SERIAL123') ? "no-serial\n" : "\n";
PHP
check "token-saving cache keys" "$(UNRAID_DASH_CONFIG="$T/config.php" php "$T/tokens.php")" "repeat-reused counts-kept warnings-exact count-ignored new-text-asked no-serial"
check "ai triage needs csrf" "$(post bad '{"server":"a","action":"ai_triage"}')" "Bad token"
# Suggested fixes (the poll run above may already have cached some; start clean).
rm -f "$T/data/ai-fixes.php" "$T/webhooks.log.fixes"
check "ai suggest needs csrf" "$(post bad '{"action":"ai_suggest"}')" "Bad token"
post "$TOKEN" '{"action":"alert_snooze","id":"a:port_conflict","minutes":60}' >/dev/null
check "ai suggests fixes" "$(post "$TOKEN" '{"action":"ai_suggest","auto":true}')" "AI suggested fixes for"
FIXED=$(c "$U/api.php")
check "fix attached to critical alert" "$FIXED" '"fix":{"summary":"Gemini fix for Disk disk2 fault"'
check "fix attached to warning alert" "$FIXED" 'Gemini fix for Container plex unhealthy'
[[ "$FIXED" != *'Gemini fix for 1 Docker port conflict'* ]] && echo "ok   snoozed alert not sent" || { echo "FAIL snoozed alert sent"; fails=1; }
SENT=$(cat "$T/webhooks.log.fixes")
[[ "$SENT" != *test-key* && "$SENT" != *SER-* && "$SENT" != *127.0.0.1* && "$SENT" != *192.168.1.140:32400/* ]] && echo "ok   no keys, serials or web URLs sent to AI" || { echo "FAIL secrets in AI prompt"; fails=1; }
BEFORE=$(wc -l <"$T/webhooks.log.fixes")
check "cached fixes not asked again" "$(post "$TOKEN" '{"action":"ai_suggest"}')" "No new suggestions"
[[ $(wc -l <"$T/webhooks.log.fixes") -eq $BEFORE ]] && echo "ok   no second AI call" || { echo "FAIL AI called again"; fails=1; }
check "ask again for one alert" "$(post "$TOKEN" '{"action":"ai_suggest","id":"a:port_conflict"}')" "AI suggested fixes for 1 alert"
check "ask again unknown alert" "$(post "$TOKEN" '{"action":"ai_suggest","id":"a:nothing"}')" "no longer active"
post "$TOKEN" '{"action":"alert_unsnooze_all"}' >/dev/null
[[ "$SENT" != *recent_log* ]] && echo "ok   logs not sent by default" || { echo "FAIL logs sent without opt-in"; fails=1; }
# Opting in sends redacted log tails for failing, unprotected containers.
sed -i "s|'provider'=>'gemini',|'provider'=>'gemini','include_logs'=>true,|" "$T/config.php"; sleep 3
: >"$T/webhooks.log.fixes"
check "logs opt-in refreshes container fixes" "$(post "$TOKEN" '{"action":"ai_suggest"}')" "AI suggested fixes for"
SENT=$(cat "$T/webhooks.log.fixes")
check "log tail sent" "$SENT" "server listening on :8080"
[[ "$SENT" != *SuperSecretPw1* && "$SENT" != *hunter2plain* ]] && echo "ok   log secrets redacted" || { echo "FAIL log secret sent"; fails=1; }
LOGGED=$(php -r 'foreach(file($argv[1]) as $line){ $p=json_decode($line,true)["contents"][0]["parts"][0]["text"]; foreach(json_decode(substr($p,strpos($p,"\n")+1),true) as $x) if(isset($x["context"]["recent_log"])) echo $x["ref"]," "; }' "$T/webhooks.log.fixes")
check "failing container logs sent" "$LOGGED" "a:docker:plex"
[[ "$LOGGED" != *a:docker:cortex* ]] && echo "ok   protected container logs withheld" || { echo "FAIL protected logs sent: $LOGGED"; fails=1; }
check "health shows log setting" "$(c "$U/api.php?view=health")" '"include_logs":true'
sed -i "s|'include_logs'=>true,||" "$T/config.php"; sleep 3

cat >"$T/redact.php" <<'PHP'
<?php
require 'app/lib.php'; require 'app/ai.php';
// [input, text that must be gone]
$cases = [
    ['password: hunter2', 'hunter2'], ['DB_PASSWORD=p4ss word', 'p4ss'], ['"api_key": "abc123def"', 'abc123def'],
    ['Authorization: Bearer abcdef123456', 'abcdef123456'], ['using bearer zzzz9999yyyy', 'zzzz9999yyyy'],
    ['Cookie: sid=shortval', 'shortval'], ['mysql://root:r00t@10.0.0.2/db', 'r00t'], ['GET /x?apikey=qwerty12&y=1', 'qwerty12'],
    ['GET /cb?code=xyz987', 'xyz987'], ['run --password swordfish now', 'swordfish'], ['The temporary password is Tr0ub4dor', 'Tr0ub4dor'],
    ['key sk-abcdefgh12345678', 'abcdefgh12345678'], ['jwt eyJhbGciOiJIUzI1.eyJzdWIiOiIx.sig', 'eyJzdWIiOiIx'],
    ['bot 123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw', 'AAHdqTcvCH1v'], ['user jane.doe@example.com logged in', 'jane.doe@'],
    ['hash 9f86d081884c7d659a2feaa0c55ad015', '9f86d081884c'],
    ["-----BEGIN RSA PRIVATE KEY-----
MIIEowIBAAK
-----END RSA PRIVATE KEY-----", 'MIIEowIBAAK'],
    ["-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaA", 'b3BlbnNzaA'],
];
$bad = [];
foreach ($cases as [$in, $secret]) if (str_contains(redact_secrets($in), $secret)) $bad[] = $in;
echo $bad ? 'leaked: ' . implode(' | ', $bad) : 'all redacted', "
";
$plain = 'Error: connect ECONNREFUSED 192.168.1.5:5432 at /app/server.js:42 (retry 3)';
echo redact_secrets($plain) === $plain ? 'errors kept' : 'over-redacted: ' . redact_secrets($plain), "
";
PHP
RED=$(UNRAID_DASH_CONFIG="$T/config.php" php "$T/redact.php")
check "secret shapes redacted" "$RED" "all redacted"
check "ordinary errors kept" "$RED" "errors kept"

# A failing provider is not retried straight away.
rm -f "$T/data/ai-fixes.php"
sed -i "s|test-gemini-key|wrong-key|" "$T/config.php"; sleep 3
check "ai suggest provider error" "$(post "$TOKEN" '{"action":"ai_suggest"}')" "Bad Gemini key"
check "failed alerts wait before retry" "$(post "$TOKEN" '{"action":"ai_suggest"}')" "No new suggestions"
check "provider error pauses scheduled AI" "$(UNRAID_DASH_CONFIG="$T/config.php" php tools/poll.php --alerts-only)" "ai_paused_until="
[[ $(UNRAID_DASH_CONFIG="$T/config.php" php -r 'require "app/lib.php"; require "app/ai.php"; $f=ai_sanitize_fix(["summary"=>str_repeat("é",500),"steps"=>[1,"ok"]]); echo json_encode($f) !== false && count($f["steps"])===1 ? "good" : "bad";') == good ]] && echo "ok   long and odd AI text trimmed safely" || { echo "FAIL AI text trimming"; fails=1; }
sed -i "s|wrong-key|test-gemini-key|" "$T/config.php"; sleep 3
rm -f "$T/data/ai-fixes.php"
check "manual AI call lifts the pause" "$(post "$TOKEN" '{"action":"ai_ask","question":"Which server has the most free space?"}')$(UNRAID_DASH_CONFIG="$T/config.php" php -r 'require "app/lib.php"; require "app/ai.php"; echo ai_paused() === null ? "unpaused" : "paused";')" "unpaused"
check "ai token usage audited" "$(grep 'action=ai_ask' "$T/data/audit.log.php" | tail -1)" "tokens_in=120 tokens_out=30"
check "gemini flash thinking off" "$(cat "$T/webhooks.log.fixes")" '"thinkingBudget":0'
# A passing alert must last before AI is asked; a button press does not wait.
sed -i "s|'suggest_after'=>0|'suggest_after'=>10|" "$T/config.php"; sleep 3
post "$TOKEN" '{"action":"ai_suggest"}' >/dev/null
SETTLE=$(c "$U/api.php")
[[ "$SETTLE" == *'Gemini fix for Disk disk2 fault'* && "$SETTLE" != *'Gemini fix for Container plex'* ]] && echo "ok   new container alert waits to settle" || { echo "FAIL settle time"; fails=1; }
check "suggest button does not wait" "$(post "$TOKEN" '{"action":"ai_suggest","id":"a:docker:plex"}')" "AI suggested fixes for 1 alert"
rm -f "$T/data/ai-fixes.php"; post "$TOKEN" '{"action":"ai_suggest"}' >/dev/null
php -r '$f=$argv[1]; $s=file_get_contents($f); $p=strpos($s,"\n")+1; $d=json_decode(substr($s,$p),true); foreach($d["seen"] as &$t) $t-=700; file_put_contents($f,substr($s,0,$p).json_encode($d));' "$T/data/ai-fixes.php"
post "$TOKEN" '{"action":"ai_suggest"}' >/dev/null
check "settled alert is asked about" "$(c "$U/api.php")" "Gemini fix for Container plex"
sed -i "s|'suggest_after'=>10|'suggest_after'=>0|" "$T/config.php"; sleep 3
rm -f "$T/data/ai-fixes.php"
check "cli poll suggests fixes" "$(UNRAID_DASH_CONFIG="$T/config.php" php tools/poll.php --alerts-only)" "ai_fixes="

# Switch provider to Claude and verify Claude Messages API adapter end-to-end.
sed -i "s|'provider'=>'gemini'|'provider'=>'claude'|; s|'api_key'=>'test-gemini-key'|'api_key'=>'test-claude-key'|; s|'model'=>'gemini-2.5-flash'|'model'=>'claude-sonnet-4-5'|; s|127.0.0.1:8791/gemini|127.0.0.1:8791/claude|" "$T/config.php"
sleep 3
AI_C=$(post "$TOKEN" '{"action":"ai_triage"}')
check "ai triage claude" "$AI_C" '"provider":"claude"'
check "ai triage claude result" "$AI_C" '"priority":"action_needed"'
check "claude suggests fixes" "$(post "$TOKEN" '{"action":"ai_suggest","id":"a:disk_health:disk2"}')" "AI suggested fixes for 1 alert"
check "claude fix shown" "$(c "$U/api.php")" 'Claude fix for Disk disk2 fault'
check "dismiss selected" "$(post "$TOKEN" '{"server":"a","action":"dismiss_selected","ids":["n:1","n:2"]}')" "2 notifications dismissed"
check "dismiss selected empty" "$(post "$TOKEN" '{"server":"a","action":"dismiss_selected","ids":[]}')" "Select 1 to 100 notifications"
check "dismiss by importance" "$(post "$TOKEN" '{"server":"a","action":"dismiss_all","importance":"WARNING"}')" "All warning notifications dismissed"
check "dismiss bad importance" "$(post "$TOKEN" '{"server":"a","action":"dismiss_all","importance":"BOGUS"}')" "Bad importance filter"
check "dismiss all" "$(act "$TOKEN" "" dismiss_all)" "All notifications dismissed"
check "dismiss all servers" "$(post "$TOKEN" '{"action":"dismiss_all_servers"}')" "Dismissed notifications on 1 server(s); failed: DOWN"
check "dismiss needs csrf" "$(act bad n:1 dismiss)" "Bad token"
check "dismiss needs id" "$(act "$TOKEN" "" dismiss)" "Bad request"
rm "$T/jar"
check "code replay refused" "$(login 'correct horse battery' "$CODE")" "Sign-in failed"
for _ in 1 2 3; do login nope 000000 >/dev/null; done
check "lockout" "$(login nope 000000)" "Too many failed attempts"

# Active Directory / LDAP login unit & security checks (isolated config with mock bind hook).
mkdir -p "$T/ldap-data"
cat >"$T/ldap-config.php" <<EOF
<?php return [
    'username'=>'admin', 'password_hash'=>'$HASH', 'totp_secret'=>'$SECRET',
    'data_dir'=>'$T/ldap-data', 'require_https'=>false,
    'ldap'=>[
        'enabled'=>true, 'url'=>'ldaps://dc01.home.local:636', 'upn_suffix'=>'home.local',
        'base_dn'=>'DC=home,DC=local', 'allowed_group'=>'CN=Unraid Admins,OU=Groups,DC=home,DC=local',
        'nested_groups'=>true,
        '_mock_auth'=>function(array \$ident, string \$pass, array \$cfg): array {
            if (\$ident['bind'] === 'alice@home.local' && \$pass === 'ad-secret-pass') {
                return ['ok'=>true, 'user'=>'alice', 'reason'=>'ok', 'detail'=>'mock ok'];
            }
            if (\$ident['bind'] === 'mallory@home.local' && \$pass === 'ad-secret-pass') {
                return ['ok'=>false, 'user'=>'', 'reason'=>'denied_group', 'detail'=>'not in group'];
            }
            return ['ok'=>false, 'user'=>'', 'reason'=>'bad_credentials', 'detail'=>'bad creds'];
        },
    ],
    'servers'=>[],
];
EOF
cat >"$T/ldap-test.php" <<'PHP'
<?php
require 'app/lib.php';
$_SERVER['REMOTE_ADDR'] = '127.0.0.1';
$_SESSION = [];
$cfg = ldap_config();
echo 'upn=' . (ldap_build_identity('alice', $cfg)['bind'] ?? 'null') . "\n";
echo 'inject=' . (ldap_build_identity('alice)(|(uid=*', $cfg) === null ? 'blocked' : 'BAD') . "\n";
$flt = ldap_group_filter(ldap_build_identity('alice', $cfg), $cfg);
echo 'nested=' . (str_contains($flt, 'memberOf:1.2.840.113556.1.4.1941:') ? 'yes' : 'no') . "\n";
echo 'empty_pw=' . (ldap_authenticate('alice', '')['reason'] === 'bad_input' ? 'blocked' : 'BAD') . "\n";
echo 'local_needs_totp=' . (attempt_login('admin', 'correct horse battery', '') === 'Sign-in failed.' ? 'yes' : 'no') . "\n";
echo 'group_denied=' . (attempt_login('mallory', 'ad-secret-pass', '') === 'Sign-in failed.' ? 'yes' : 'no') . "\n";
// Reset session regeneration warning in CLI by suppressing only session_regenerate_id if no active session.
@session_start();
$err = attempt_login('alice', 'ad-secret-pass', '');
echo 'ldap_ok=' . ($err === null && ($_SESSION['auth'] ?? '') === 'ldap' && ($_SESSION['user'] ?? '') === 'alice' ? 'yes' : 'no') . "\n";
echo 'logged_in=' . (logged_in() ? 'yes' : 'no') . "\n";
// Stamp changes when allowed_group changes (invalidates old LDAP sessions).
echo 'stamp_diff=' . (credential_stamp('ldap') !== credential_stamp('local') ? 'yes' : 'no') . "\n";
PHP
LDAP_OUT=$(UNRAID_DASH_CONFIG="$T/ldap-config.php" php "$T/ldap-test.php" 2>/dev/null)
check "ldap upn bind built" "$LDAP_OUT" "upn=alice@home.local"
check "ldap injection blocked" "$LDAP_OUT" "inject=blocked"
check "ldap nested group filter" "$LDAP_OUT" "nested=yes"
check "ldap empty password blocked" "$LDAP_OUT" "empty_pw=blocked"
check "local admin still requires totp" "$LDAP_OUT" "local_needs_totp=yes"
check "ldap non-member denied" "$LDAP_OUT" "group_denied=yes"
check "ldap login succeeds without totp" "$LDAP_OUT" "ldap_ok=yes"
check "ldap session valid" "$LDAP_OUT" "logged_in=yes"
check "ldap credential stamp distinct" "$LDAP_OUT" "stamp_diff=yes"
check "ldap login audited" "$(cat "$T/ldap-data/audit.log.php")" "login ok method=ldap user=alice"
check "ldap denied audited" "$(cat "$T/ldap-data/audit.log.php")" "login denied_group method=ldap user=mallory"
check "login page marks code optional with ldap" "$(UNRAID_DASH_CONFIG="$T/ldap-config.php" php -r '$_SERVER["REQUEST_METHOD"]="GET"; $_SERVER["HTTPS"]="off"; require "public/index.php";' 2>/dev/null)" 'Optional for AD users'

sed -i "s/'require_https'=>false/'require_https'=>true/" "$T/config.php"
sleep 3 # let opcache notice the change
check "https required" "$(curl -s $U/)" "HTTPS required"
exit $fails
