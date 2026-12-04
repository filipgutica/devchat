# Back up and restore devchat

Restore returns the board to the pre-install backup and keeps the installed release. Get explicit approval before restoring. **Every board write after the backup is lost**, including items, comments, answers, and start requests. T3 threads that started after the backup stay in T3 and need reconciliation.

## Quiesce writers

Do this before either the backup or the restore. Close devchat UI tabs, pause agents and T3 threads that write to devchat, and stop any scripts or direct Board writers. Wait for their current requests to finish. On every client, stop scheduled syncs and wait for any manual or hook-triggered sync to exit. Keep writers and syncs paused until the corresponding procedure releases them. Keep an offline client paused when it comes back, through its own recovery.

- Linux clients: `systemctl --user stop devchat-sync.timer devchat-sync.service`
- macOS clients: `launchctl bootout "gui/$(id -u)/devchat.sync"`
- Other clients: stop the scheduler that runs `devchat sync`.

## Before installing

Run the host commands on the devchat Linux host. Stop at the first failed command and keep writers paused while you investigate.

1. Stop both services, the export timer, and any export already in progress.

   ```sh
   sudo systemctl stop devchat-export.timer devchat-export.service devchat-app.service devchat-board.service
   systemctl show -p ActiveState devchat-export.timer devchat-export.service devchat-app.service devchat-board.service
   ```

   Confirm that every listed state is `inactive` before copying.

2. Copy both directories offline. Record the path printed below. This backup contains the Board database, the owner's config, `app-state.json`, the bridge state and cutover, and `push.json` and T3 credentials if configured. Keep it private and outside the daily export rotation.

   ```sh
   backup="$(
     set -eu
     sudo install -d -m 0700 /var/backups/devchat
     archive="$(sudo mktemp -d "/var/backups/devchat/pre-install-$(date -u +%Y%m%dT%H%M%SZ).XXXXXX")"
     sudo cp -a /var/lib/devchat "$archive/state"
     sudo cp -a /etc/devchat "$archive/etc"
     printf 'Backup saved in %s\n' "$archive" >&2
     sudo find "$archive" -type f -printf '%s %P\n' >&2
     printf '%s\n' "$archive"
   )"
   ```

3. Start Board by itself and take a JSON export while the app is still stopped. The Board unit normally starts the app too, so use `--job-mode=ignore-dependencies` for this start.

   ```sh
   (
     set -eu
     test -n "$backup"
     sudo test -d "$backup"
     sudo systemctl start --job-mode=ignore-dependencies devchat-board.service
     test "$(systemctl is-active devchat-app.service)" = inactive
     export_dir="$(sudo -u devchat mktemp -d /var/lib/devchat/restore-export.XXXXXX)"
     sudo -u devchat env HOME=/var/lib/devchat XDG_CONFIG_HOME=/var/lib/devchat/config \
       /opt/devchat/bin/node /opt/devchat/app/node_modules/@filipgutica/devchat/dist/host/cli.js \
       export --dir "$export_dir"
     sudo mv "$export_dir" "$backup/board-export"
     sudo find "$backup" -type f -printf '%s %P\n'
   )
   ```

   Use the JSON export to compare board records. Use the offline directories to restore.

4. Start the app and timer when the backup is complete. Resume previously scheduled syncs and writers when the install plan allows.

   ```sh
   sudo systemctl start devchat-app.service devchat-export.timer
   ```

## Restore

1. Quiesce writers again and record the current epoch with `devchat-host status`. Stop the export timer, any export already in progress, and the app. Export the board while Board is still running.

   ```sh
   before_restore="$(
     set -eu
     sudo systemctl stop devchat-export.timer devchat-export.service devchat-app.service >&2
     archive="$(sudo mktemp -d "/var/backups/devchat/pre-restore-$(date -u +%Y%m%dT%H%M%SZ).XXXXXX")"
     export_dir="$(sudo -u devchat mktemp -d /var/lib/devchat/restore-export.XXXXXX)"
     sudo -u devchat env HOME=/var/lib/devchat XDG_CONFIG_HOME=/var/lib/devchat/config \
       /opt/devchat/bin/node /opt/devchat/app/node_modules/@filipgutica/devchat/dist/host/cli.js \
       export --dir "$export_dir" >&2
     sudo mv "$export_dir" "$archive/board-export" >&2
     printf 'Pre-restore export saved in %s\n' "$archive" >&2
     printf '%s\n' "$archive"
   )"
   ```
2. Stop Board. Confirm both services and the timer are inactive. Set `backup` to the absolute path recorded in the backup step. Move the current directories aside before copying so files created after the backup are absent from the restored state. Keep the moved directories for reconciliation.

   ```sh
   sudo systemctl stop devchat-board.service
   systemctl show -p ActiveState devchat-export.timer devchat-export.service devchat-app.service devchat-board.service
   ```

   After confirming the states, run the following with the chosen backup path.

   ```sh
   (
     set -eu
     sudo test -d "$backup/state/board"
     sudo test -f "$backup/etc/app.json"
     test -n "$before_restore"
     sudo test -d "$before_restore/board-export"
     sudo mv /var/lib/devchat "$before_restore/state"
     sudo mv /etc/devchat "$before_restore/etc"
     sudo cp -a "$backup/state" /var/lib/devchat
     sudo cp -a "$backup/etc" /etc/devchat
     printf '%s\n' "$before_restore"
   )
   ```

3. Start only Board, then change its epoch using the installed host CLI as the service account. Keep every other writer paused. The command prints the new epoch and the last restored Board log position. It cancels pending Board inbox schedules and keeps every inbox receipt through that position behind the writer's intake cursor. The writer refuses native Board scheduled posts that arrive after the cursor.

   ```sh
   sudo systemctl start --job-mode=ignore-dependencies devchat-board.service
   test "$(systemctl is-active devchat-app.service)" = inactive
   sudo -u devchat env HOME=/var/lib/devchat XDG_CONFIG_HOME=/var/lib/devchat/config \
     /opt/devchat/bin/node /opt/devchat/app/node_modules/@filipgutica/devchat/dist/host/cli.js restore-epoch
   ```

   If any command fails, keep the app and clients paused. Check the saved paths and service state before retrying. Confirm that the printed epoch differs from both the backup and the board you just stopped.

4. Start the app. Confirm the live app reports the new epoch. With T3 enabled, check that `bridge-cutover.json` holds that epoch and the restored channel heads. The bridge starts at those heads with fresh attempts and watches. It skips the automatic morning summary on the host's restore date. Reconcile that day's summary manually.

   ```sh
   sudo systemctl start devchat-app.service
   devchat-host status --wait 30
   ```

   For a custom app port, pass it as `--app-port` to `status`. If T3 is enabled, read the cutover with `sudo cat /var/lib/devchat/bridge-cutover.json`. Resume the host export timer with `sudo systemctl start devchat-export.timer` once the checks pass.

## Recover each client

Keep that client's agents, hooks, sync timer, and other writers paused. The snapshot check holds even an empty queue. A file with an unknown epoch could be adopted by a new sync after the snapshot is gone, so archive the entire outbox **before** the first fresh sync.

On Linux or macOS, set `plugin_root` to the cache directory of an installed release with cache selection. Run its doctor command and check the `sync plugin` line for the selected release or a repair step.

```sh
/bin/sh "$plugin_root/skills/devchat/scripts/devchat.sh" doctor
```

If doctor reports that the shim needs a one-time update, run the activation command it prints. If the shim is missing or needs replacement, continue recovery using the installed launcher. Setup starts the scheduler, so defer setup until the client is ready to resume.

Use the same configuration and state directories as the client timer for the archive and sync.

```sh
(
  set -eu
  state="${XDG_STATE_HOME:-$HOME/.local/state}/devchat"
  mkdir -p "$state"
  archive="$(mktemp -d "$state/pre-restore-$(date -u +%Y%m%dT%H%M%SZ).XXXXXX")"
  for name in outbox snapshot.json; do
    if [ -e "$state/$name" ] || [ -L "$state/$name" ]; then
      mv "$state/$name" "$archive/"
    fi
  done
  printf '%s\n' "$archive"
  find "$archive" -type f -print
)
```

The archive contains queued writes even when their epoch is unknown, guidance writes, sent and rejected receipts, and the old snapshot.

After the archive command succeeds, sync on Linux or macOS with the same installed launcher.

```sh
/bin/sh "$plugin_root/skills/devchat/scripts/devchat.sh" sync
```

On other clients, run the `devchat sync` command from that client's scheduler. Check that sync reports the new epoch. Keep archived files for review and re-enter approved writes through the normal UI or CLI so they get fresh IDs.

List the archived files for each machine. Compare the pre-restore JSON export with the backup's JSON export to find new or changed records since the backup. Check T3 for starts or replies already sent, then get the user's decision on what to re-enter. Resume writers and start the client scheduler after recovery. If the shim needs replacement, move the current entry aside if present and rerun setup as the step that starts the scheduler. For an existing working shim, use the platform command below.

- Linux: `systemctl --user start devchat-sync.timer`
- macOS: `launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/devchat.sync.plist"`
- Other clients: resume the scheduler that runs `devchat sync`.

## Rehearse locally

From a devchat checkout with dependencies installed, run:

```sh
npx -y pnpm@11.6.0 rehearse:restore
```

The rehearsal stops, copies, and restores a disposable Board and app state. It runs the host command with a fake service manager and runs the real client against loopback. It compares records and checks the epoch separately, exercises empty and populated outboxes, and checks pending inbox entries, saved launches, and the restore day's summary with a T3 fake. It exits after closing the local processes.
