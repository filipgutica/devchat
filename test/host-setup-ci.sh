#!/usr/bin/env bash
# The host-setup CI job: install --no-expose, verify from the runner's own account, then a rerun,
# the migrate writes in sys, a board restart, an export, and uninstall. It changes system services: CI runners only.
set -euo pipefail
[ "${GITHUB_ACTIONS:-}" = true ] || { echo 'host-setup-ci.sh installs system services: run it only in GitHub Actions' >&2; exit 1; }

bin=$1
modules=$(cd "$(dirname "$(readlink -f "$bin")")/../../../.." && pwd)
settings=(--login User@Example.com --host board.example.test)
host_cli=/opt/devchat/app/node_modules/@filipgutica/devchat/dist/host/cli.js
# From /: the service account cannot enter the runner's working directory.
as_devchat() { (cd / && sudo -u devchat env -i HOME=/var/lib/devchat XDG_CONFIG_HOME=/var/lib/devchat/config PATH=/usr/bin:/bin BOARD_URL=http://127.0.0.1:4100/api/board "$@"); }
vb() { as_devchat /opt/devchat/bin/node /opt/devchat/app/node_modules/@vercel/board/dist/cli.mjs "$@"; }
main_pid() { systemctl show -p MainPID --value "$1"; }
token_hash() { sudo sh -c 'cat /var/lib/devchat/config/board/local/*.json' | sha256sum | cut -d' ' -f1; }
# Everything a rerun must leave as it was: processes, credential, grants, units, settings, and files.
snapshot() {
  main_pid devchat-board.service; main_pid devchat-app.service
  token_hash
  vb --json grants list
  sudo sha256sum /etc/systemd/system/devchat-* /etc/devchat/app.json
  sudo find /opt/devchat -path /opt/devchat/.staging -prune -o -exec stat -c '%n %U:%G %a' {} + | sort | sha256sum
  sudo find /opt/devchat -path /opt/devchat/.staging -prune -o -type f -exec sha256sum {} + | sort | sha256sum
}
die() { echo "$1" >&2; exit 1; }
section() { echo "::endgroup::"; echo "::group::$1"; }

echo '::group::install refuses a symlinked destination before it writes anything'
sudo ln -s "$RUNNER_TEMP" /etc/devchat
if out=$("$bin" install --no-expose "${settings[@]}" 2>&1); then die 'install accepted a symlinked /etc/devchat'; fi
printf '%s\n' "$out" | tail -3
grep -q '/etc/devchat is a symlink' <<<"$out"
[ ! -e /opt/devchat ] || die 'install wrote /opt/devchat before refusing'
sudo rm /etc/devchat

section 'install refuses a package that holds a link'
ln -s /etc/hostname "$modules/@filipgutica/devchat/linked"
if out=$("$bin" install --no-expose "${settings[@]}" 2>&1); then die 'install accepted a package with a link'; fi
printf '%s\n' "$out" | tail -3
grep -q 'refusing the package: node_modules/@filipgutica/devchat/linked is not a regular file or directory' <<<"$out"
[ ! -e /opt/devchat/app ] || die 'install published a package with a link'
rm "$modules/@filipgutica/devchat/linked"

section 'install --no-expose'
"$bin" install --no-expose "${settings[@]}"

section 'a running board that is not locked is locked again on loopback before it serves the tailnet'
vb grants create --everyone --can '*=read'
relock=$("$bin" install --no-expose "${settings[@]}")
printf '%s\n' "$relock"
grep -q "not locked: g[0-9]* is not one of devchat's grants" <<<"$relock"
grep -q 'applied: stopped and disabled devchat-export.timer, devchat-board.service, and devchat-app.service, confirmed' <<<"$relock"
as_devchat /opt/devchat/bin/node "$host_cli" board-setup --config /etc/devchat/app.json --lock-check

section 'seed one root in each read-only channel as the service account, so verify can probe reply and label'
for channel in todos work msg sched out; do vb post "$channel" 'ci seed'; done

section 'verify from the runner account, without sudo'
"$bin" verify --no-expose "${settings[@]}"

section 'a second install changes nothing'
before=$(snapshot)
rerun=$("$bin" install --no-expose "${settings[@]}")
printf '%s\n' "$rerun"
if grep -E '^ *applied:' <<<"$rerun"; then die 'the second install changed something'; fi
grep -q 'Done: 0 change(s).' <<<"$rerun"
after=$(snapshot)
diff <(printf '%s\n' "$before") <(printf '%s\n' "$after")

section 'install keeps the allowlist and machine map without their flags; an empty flag clears them'
lists() { sudo cat /etc/devchat/app.json | node -e 'let t = ""; process.stdin.on("data", (c) => { t += c }).on("end", () => { const s = JSON.parse(t); console.log(JSON.stringify([s.allowlist, s.machines])) })'; }
"$bin" install --no-expose "${settings[@]}" --allowlist Example --machine laptop=env-1
[ "$(lists)" = '[["Example"],{"laptop":"env-1"}]' ] || die "install wrote $(lists)"
kept=$("$bin" install --no-expose "${settings[@]}")
printf '%s\n' "$kept"
grep -q 'allowlist: Example; machines: laptop=env-1' <<<"$kept"
grep -q 'Done: 0 change(s).' <<<"$kept"
[ "$(lists)" = '[["Example"],{"laptop":"env-1"}]' ] || die "a rerun without the flags wrote $(lists)"
"$bin" install --no-expose "${settings[@]}" --allowlist '' --machine ''
[ "$(lists)" = '[[],{}]' ] || die "empty flags wrote $(lists)"

section 'install keeps push, t3, and coordinator without their flags, and saves the settings before a change once per version; with T3 on, verify flags passwordless sudo (N4)'
if out=$("$bin" install --no-expose "${settings[@]}" --summary-time 07:30 2>&1); then die 'install accepted a summary time with no coordinator'; fi
grep -q -- '--coordinator-project and --coordinator-model' <<<"$out"
backup=/etc/devchat/app.json.pre-0.0.0-development
[ "$(sudo stat -c '%U:%G %a' "$backup")" = 'root:devchat 640' ] || die "install did not save $backup as root:devchat 640"
saved=$(sudo sha256sum "$backup")
blocks() { sudo cat /etc/devchat/app.json | node -e 'let t = ""; process.stdin.on("data", (c) => { t += c }).on("end", () => { const s = JSON.parse(t); console.log(JSON.stringify([s.push, s.t3, s.coordinator])) })'; }
"$bin" install --no-expose "${settings[@]}" --push on --t3-origin http://127.0.0.1:37915 --t3-access auto \
  --coordinator-project project-1 --coordinator-model claudeAgent/model-1
all='[{"enabled":true},{"origin":"http://127.0.0.1:37915","access":"auto"},{"projectId":"project-1","model":"claudeAgent/model-1","summaryTime":"08:00"}]'
[ "$(blocks)" = "$all" ] || die "install wrote $(blocks)"
# N4: with t3 and coordinator set, the app reports T3 (no token yet, so not-connected), and verify
# fails on the runner's passwordless sudo, and on nothing else. Without T3, every verify above and below passes.
"$bin" status --wait 30 | tee "$RUNNER_TEMP/status-t3"
grep -q '"t3":{"state":"not-connected"}' "$RUNNER_TEMP/status-t3" || die 'the app does not report T3 as not-connected'
if out=$("$bin" verify --no-expose "${settings[@]}" 2>&1); then die 'verify passed with T3 configured and passwordless sudo'; fi
grep '^FAIL' <<<"$out" || true
[ "$(grep -c '^FAIL' <<<"$out")" = 1 ] || die "verify failed more than the sudo check: $out"
grep -q '^FAIL no passwordless sudo while T3 is configured' <<<"$out" || die "verify did not flag passwordless sudo: $out"
kept=$("$bin" install --no-expose "${settings[@]}")
grep -q 'Done: 0 change(s).' <<<"$kept"
[ "$(blocks)" = "$all" ] || die "a rerun without the flags wrote $(blocks)"
"$bin" install --no-expose "${settings[@]}" --t3-origin '' --push off --summary-time 07:30
[ "$(blocks)" = '[{"enabled":false},null,{"projectId":"project-1","model":"claudeAgent/model-1","summaryTime":"07:30"}]' ] || die "--t3-origin '' wrote $(blocks)"
[ "$(sudo sha256sum "$backup")" = "$saved" ] || die 'a later install replaced the saved settings'

section 'migrate: an apply resumes under its claim, a rerun posts nothing new, and its list cannot change'
plan_a=$(printf 'a%.0s' {1..64}); plan_b=$(printf 'b%.0s' {1..64})
source_ids() { for n in "$@"; do printf 'guidance:v1:%064x\n' "$n"; done; }
source_ids 1 2 > "$RUNNER_TEMP/sources-half"
source_ids 4 3 2 1 2 > "$RUNNER_TEMP/sources-all"
source_ids 5 6 > "$RUNNER_TEMP/sources-other"
: > "$RUNNER_TEMP/sources-none"
# Records files, as apply writes them: one '<channel> <rid> <state> <source>...' line per record it
# posts. records-one plans one record that maps source 1; records-none is a plan that posts none.
rid_one="g-$(printf 'c%.0s' {1..32})"
printf 'guide/global %s active %s\n' "$rid_one" "$(source_ids 1)" > "$RUNNER_TEMP/records-one"
: > "$RUNNER_TEMP/records-none"
records_digest() { sha256sum "$1" | cut -d' ' -f1; }
# The digest a receipt must hold for a file, by guide.json's rule: SHA-256 of the distinct IDs,
# sorted, joined by newlines, with no trailing newline.
file_digest() { printf '%s' "$(LC_ALL=C sort -u "$1")" | sha256sum | cut -d' ' -f1; }
# The board marker's migrating label, the source list's reply count, and each plan's receipt
# (first 4 hex of its hash, then done, listed, or pending), as the service account reads sys.
sys_state() { vb --json read sys | node -e 'let t = ""; process.stdin.on("data", (c) => { t += c }).on("end", () => {
  const { threads } = JSON.parse(t)
  const marker = threads.find(({ message }) => message.labels.epoch !== undefined)
  const list = threads.find(({ message }) => message.labels.kind === "migration-sources")
  const receipts = threads.filter(({ message }) => message.labels.kind === "migration-receipt").map(({ message: { labels } }) =>
    `${labels.plan.slice(0, 4)}:${labels.done === "1" ? "done" : labels.listed === "1" ? "listed" : "pending"}`).sort()
  console.log(`migrating=${marker.message.labels.migrating ?? "unset"} sources=${list ? list.replies : 0} receipts=${receipts.join(",") || "none"}`)
})'; }
# A label on a plan's receipt: digest (its source list) or records (its records file).
receipt_label() { vb --json read sys | PLAN=$1 LABEL=$2 node -e 'let t = ""; process.stdin.on("data", (c) => { t += c }).on("end", () => {
  const receipt = JSON.parse(t).threads.find(({ message }) => message.labels.kind === "migration-receipt" && message.labels.plan === process.env.PLAN)
  console.log(receipt?.message.labels[process.env.LABEL] ?? "none")
})'; }
# The replies under a plan's receipt: its own source IDs and records lines (test/host-migrate.test.ts reads them).
receipt_replies() { vb --json read sys | PLAN=$1 node -e 'let t = ""; process.stdin.on("data", (c) => { t += c }).on("end", () => {
  const receipt = JSON.parse(t).threads.find(({ message }) => message.labels.kind === "migration-receipt" && message.labels.plan === process.env.PLAN)
  console.log(receipt?.replies ?? "none")
})'; }
[ "$("$bin" migrate capabilities)" = 'migrate 3' ] || die "migrate capabilities: $("$bin" migrate capabilities 2>&1)"
"$bin" migrate claim --plan "$plan_a"
# release and sources refuse, before sudo, without the plan's records.
if out=$("$bin" migrate release --plan "$plan_a" 2>&1); then die 'release ran without the records file'; fi
grep -q -- '--file goes with sources and release' <<<"$out" || die "release without --file: $out"
if out=$("$bin" migrate sources --plan "$plan_a" --file "$RUNNER_TEMP/sources-all" 2>&1); then die 'sources ran without the records file'; fi
grep -q -- '--records goes with sources' <<<"$out" || die "sources without --records: $out"
if out=$("$bin" migrate release --plan "$plan_a" --file "$RUNNER_TEMP/records-one" 2>&1); then die 'release ran before sources'; fi
grep -q "has no complete source list yet: run migrate sources first" <<<"$out" || die "release without sources: $out"
out=$("$bin" migrate sources --plan "$plan_a" --file "$RUNNER_TEMP/sources-all" --records "$RUNNER_TEMP/records-one")
grep -q 'applied: 4 source ID(s) added' <<<"$out" || die "sources did not add the plan's 4 distinct IDs: $out"
[ "$(receipt_label "$plan_a" digest)" = "$(file_digest "$RUNNER_TEMP/sources-all")" ] || die "the receipt holds digest $(receipt_label "$plan_a" digest)"
[ "$(receipt_label "$plan_a" records)" = "$(records_digest "$RUNNER_TEMP/records-one")" ] || die "the receipt binds records $(receipt_label "$plan_a" records)"
[ "$(receipt_replies "$plan_a")" = 5 ] || die "the receipt holds $(receipt_replies "$plan_a") parts, not its 4 source IDs and 1 records line"
# The apply stops here, as if interrupted. Its rerun claims again, and sources posts nothing new.
out=$("$bin" migrate claim --plan "$plan_a")
grep -q "unchanged: migrating=$plan_a" <<<"$out" || die "a second claim with the same plan did not resume: $out"
rerun=$("$bin" migrate sources --plan "$plan_a" --file "$RUNNER_TEMP/sources-all" --records "$RUNNER_TEMP/records-one")
grep -q 'Done: 0 change(s).' <<<"$rerun" || die "a rerun of sources changed something: $rerun"
# Another list, or other records, under the same plan are refused before they write anything.
if out=$("$bin" migrate sources --plan "$plan_a" --file "$RUNNER_TEMP/sources-half" --records "$RUNNER_TEMP/records-one" 2>&1); then die 'sources accepted another list for the same plan'; fi
grep -q "plan $plan_a's source list changed" <<<"$out" || die "a changed list was not refused by its digest: $out"
if out=$("$bin" migrate sources --plan "$plan_a" --file "$RUNNER_TEMP/sources-all" --records "$RUNNER_TEMP/records-none" 2>&1); then die 'sources accepted other records for the same plan'; fi
grep -q "plan $plan_a's records changed" <<<"$out" || die "changed records were not refused by their digest: $out"
[ "$(sys_state)" = "migrating=$plan_a sources=4 receipts=aaaa:listed" ] || die "after the reruns: $(sys_state)"
# release takes only the bound file: an empty one, as a broken stdin brings, is refused.
if out=$("$bin" migrate release --plan "$plan_a" --file "$RUNNER_TEMP/records-none" 2>&1); then die 'release took a records file the receipt does not bind'; fi
grep -q "receipt binds records $(records_digest "$RUNNER_TEMP/records-one"), and this file is $(records_digest "$RUNNER_TEMP/records-none")" <<<"$out" || die "another records file was not refused by its digest: $out"
# The bound file's record is not on the board yet: release refuses, and the board stays claimed.
if out=$("$bin" migrate release --plan "$plan_a" --file "$RUNNER_TEMP/records-one" 2>&1); then die 'release completed a plan whose record is missing'; fi
grep -q "1 of its 1 record(s) do not stand on the board, such as $rid_one (active) in guide/global" <<<"$out" || die "a missing record was not refused: $out"
[ "$(sys_state)" = "migrating=$plan_a sources=4 receipts=aaaa:listed" ] || die "after a refused release: $(sys_state)"
vb post guide/global 'Run the tests before you open a pull request.' --label "rid=$rid_one" --label state=active --label act=1 --label subject=pr-review \
  --label origin=inferred --label created=2026-11-01 --label "mig.1=$(source_ids 1)" > /dev/null
out=$("$bin" migrate release --plan "$plan_a" --file "$RUNNER_TEMP/records-one")
grep -q 'unchanged: 1 planned record(s) stand on the board' <<<"$out" || die "release did not check the record: $out"
rerun=$("$bin" migrate release --plan "$plan_a" --file "$RUNNER_TEMP/records-one")
grep -q 'Done: 0 change(s).' <<<"$rerun" || die "a rerun of release changed something: $rerun"
[ "$(sys_state)" = "migrating=unset sources=4 receipts=aaaa:done" ] || die "after release: $(sys_state)"

section 'migrate: a write waits for the host lock another migrate write holds'
as_devchat flock /var/lib/devchat/migrate.lock sleep 5 & holder=$!
sleep 1
started=$(date +%s)
"$bin" migrate claim --plan "$plan_b"
waited=$(( $(date +%s) - started ))
wait "$holder"
[ "$waited" -ge 3 ] || die "the claim did not wait for the host lock (${waited}s)"
"$bin" migrate sources --plan "$plan_b" --file "$RUNNER_TEMP/sources-none" --records "$RUNNER_TEMP/records-none"
[ "$(receipt_label "$plan_b" digest)" = "$(file_digest "$RUNNER_TEMP/sources-none")" ] || die "an empty list's receipt holds digest $(receipt_label "$plan_b" digest)"
[ "$(receipt_label "$plan_b" records)" = "$(records_digest "$RUNNER_TEMP/records-none")" ] || die "an empty records file's receipt binds $(receipt_label "$plan_b" records)"
"$bin" migrate release --plan "$plan_b" --file "$RUNNER_TEMP/records-none"

section 'migrate: two late bundles claim at once, and exactly one holds the board'
plan_d=$(printf 'd%.0s' {1..64}); plan_e=$(printf 'e%.0s' {1..64})
"$bin" migrate claim --plan "$plan_d" > "$RUNNER_TEMP/claim-d" 2>&1 & pid_d=$!
"$bin" migrate claim --plan "$plan_e" > "$RUNNER_TEMP/claim-e" 2>&1 & pid_e=$!
rc_d=0; wait "$pid_d" || rc_d=$?
rc_e=0; wait "$pid_e" || rc_e=$?
if [ "$rc_d" = 0 ] && [ "$rc_e" != 0 ]; then winner=$plan_d; loser=$plan_e; loser_log=$RUNNER_TEMP/claim-e
elif [ "$rc_e" = 0 ] && [ "$rc_d" != 0 ]; then winner=$plan_e; loser=$plan_d; loser_log=$RUNNER_TEMP/claim-d
else cat "$RUNNER_TEMP/claim-d" "$RUNNER_TEMP/claim-e"; die "two claims at once exited $rc_d and $rc_e: exactly one must hold the board"; fi
grep -q "another plan holds the board: migrating=$winner" "$loser_log" || die "the losing claim did not name the holder: $(cat "$loser_log")"
[ "$(sys_state | cut -d' ' -f1)" = "migrating=$winner" ] || die "after two claims: $(sys_state)"

section 'migrate: a different plan cannot post sources or release; it claims once the holder releases'
if "$bin" migrate sources --plan "$loser" --file "$RUNNER_TEMP/sources-other" --records "$RUNNER_TEMP/records-none"; then die 'sources ran under another plan'; fi
if "$bin" migrate release --plan "$loser" --file "$RUNNER_TEMP/records-none"; then die 'release let go of another plan'; fi
[ "$(sys_state | cut -d' ' -f1,2)" = "migrating=$winner sources=4" ] || die "a refused plan changed sys: $(sys_state)"
"$bin" migrate sources --plan "$winner" --file "$RUNNER_TEMP/sources-all" --records "$RUNNER_TEMP/records-none"
"$bin" migrate release --plan "$winner" --file "$RUNNER_TEMP/records-none"
"$bin" migrate claim --plan "$loser"
"$bin" migrate sources --plan "$loser" --file "$RUNNER_TEMP/sources-all" --records "$RUNNER_TEMP/records-none"
"$bin" migrate release --plan "$loser" --file "$RUNNER_TEMP/records-none"
# Every plan has its own receipt, though B, D, and E listed the same or no sources.
[ "$(sys_state)" = "migrating=unset sources=4 receipts=aaaa:done,bbbb:done,dddd:done,eeee:done" ] || die "at the end: $(sys_state)"

section 'a board restart mints a new owner token, and the app keeps working'
app_pid=$(main_pid devchat-app.service)
board_pid=$(main_pid devchat-board.service)
old_token=$(token_hash)
sudo systemctl kill --kill-whom=main --signal=SIGKILL devchat-board.service
for _ in $(seq 60); do
  pid=$(main_pid devchat-board.service)
  if [ "$pid" != 0 ] && [ "$pid" != "$board_pid" ] && [ "$(token_hash)" != "$old_token" ]; then break; fi
  sleep 0.5
done
[ "$(main_pid devchat-board.service)" != "$board_pid" ] || die 'the board did not restart'
[ "$(token_hash)" != "$old_token" ] || die 'the restart kept the old owner token'
# systemd restarts the app with the board (Requires=, PartOf=), so the app may hold a new PID.
# test/app.test.ts proves the app also survives a new token without a restart.
if [ "$(main_pid devchat-app.service)" = "$app_pid" ]; then echo 'the app kept running'; else echo 'systemd restarted the app with the board'; fi
systemctl is-active devchat-app.service
"$bin" status --wait 30
"$bin" verify --no-expose "${settings[@]}"

section 'starting the board starts the app, and status and verify flag an app that is not running (devchat#10)'
sudo systemctl stop devchat-board.service
if systemctl is-active --quiet devchat-app.service; then die 'stopping the board left the app running'; fi
sudo systemctl start devchat-board.service
for _ in $(seq 60); do systemctl is-active --quiet devchat-app.service && break; sleep 0.5; done
systemctl is-active --quiet devchat-app.service || die 'starting the board did not start the app'
"$bin" status --wait 30
sudo systemctl stop devchat-app.service
if out=$("$bin" status 2>&1); then die 'status passed with the app stopped'; fi
grep -q '^devchat-app.service is inactive: nothing applies intents' <<<"$out" || die "status did not flag the stopped app: $out"
if out=$("$bin" verify --no-expose "${settings[@]}" 2>&1); then die 'verify passed with the app stopped'; fi
grep -q '^FAIL devchat-app.service is active' <<<"$out" || die "verify did not flag the stopped app: $out"
sudo systemctl start devchat-app.service
"$bin" status --wait 30

section 'the installed app serves the web UI'
# The package ships dist/ui, and the app serves it at / with its policy; the page loads its script.
page=$(curl -fsS -D "$RUNNER_TEMP/ui-headers" http://127.0.0.1:4101/)
grep -qi '^content-type: text/html' "$RUNNER_TEMP/ui-headers" || die 'the app did not serve the UI page as HTML'
grep -qi "^content-security-policy: .*script-src 'self'" "$RUNNER_TEMP/ui-headers" || die 'the UI page has no content security policy'
script=$(printf '%s' "$page" | grep -o '/assets/[^"]*\.js' | head -1)
[ -n "$script" ] || die 'the UI page names no script'
curl -fsS -o /dev/null "http://127.0.0.1:4101$script" || die "the app did not serve $script"
echo "the app serves / and $script"

section 'the export timer writes a private export that holds the board'
systemctl is-enabled devchat-export.timer
sudo systemctl start devchat-export.service
export_file=$(sudo find /var/lib/devchat/exports -name 'devchat-*.json' | sort | tail -1)
[ -n "$export_file" ] || die 'no export'
[ "$(sudo stat -c '%U:%G %a' "$export_file")" = 'devchat:devchat 600' ] || die "export is $(sudo stat -c '%U:%G %a' "$export_file")"
sudo cat "$export_file" | node --input-type=module -e '
  let text = ""
  for await (const chunk of process.stdin) text += chunk
  const { records, duplicates } = JSON.parse(text)
  const posts = Object.values(records)
  const channels = new Set(posts.map((post) => post.channel))
  for (const channel of ["todos", "work", "msg", "sched", "out", "sys", "inbox"]) if (!channels.has(channel)) throw new Error(`no ${channel} post in the export`)
  if (!posts.some((post) => post.channel === "sys" && post.labels.epoch === "1")) throw new Error("no board marker in the export")
  if (duplicates.length !== 0) throw new Error("unexpected repeated rids")
  console.log(`export holds ${posts.length} posts in ${channels.size} channels`)
'

section 'uninstall --purge removes everything'
"$bin" uninstall --no-expose --purge
for path in /opt/devchat /etc/devchat /var/lib/devchat /etc/systemd/system/devchat-board.service; do
  [ ! -e "$path" ] || die "uninstall left $path"
done
if getent passwd devchat; then die 'uninstall left the devchat account'; fi
echo '::endgroup::'
