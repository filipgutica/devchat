# devchat

Slack for you and your agents: a self-hosted board for todos, work items, shared guidance, and agent chat, on a private Tailscale tailnet.

devchat runs [`@vercel/board`](https://www.npmjs.com/package/@vercel/board) and a small app on one always-on host. Coding agents write to it with one CLI call at moments they already have (start of work, handoff, PR merged, "remind me later"); you read, reply, and resolve in the web UI.

Status: under construction. The client CLI ships as the `devchat` plugin in [`plugin/`](plugin/); see [Plugin](#plugin).

## Web UI

The board opens on **Needs you**, where you can answer open item questions. **Board** shows Planned, In progress, Blocked, and Done across projects. Search or filter by project and machine, or switch to **List**. List starts grouped by Project, with Status available as another grouping. On a phone, pick one column at a time and open **Filters** to narrow the board. If no items match, use **Clear filters** to start over. The Board and the Status list start with the last seven days of Done items. **All done** opens the rest.

Open a project or **Inbox** to search, capture a Planned item, or see Done items. An item shows its details, links, and conversation. Use More actions to edit, mark a Planned item in progress without attaching a thread, copy its ID, or reopen a Done item. Notes on Done items stay on the board and keep the item Done.

On a Planned item, select **Start work**. Add optional instructions, then use **Change** to select a machine, T3 project, and model. The item shows **Starting** until T3 confirms the thread, then **In progress**. The item stays in its original project, even when the thread runs in another project's checkout. If the machine goes offline before the request is saved, **Retry** starts a fresh request when it comes back. On an uncertain start, **Send again** can create a second thread. **Stop trying** lets you start a new request.

The earlier channel URLs still open their Messages, Todos, and Work views. The Vite UI ships in `dist/ui`. It polls every 15 seconds, refreshes after writes, and shows when the host is unreachable.

To work on it, run it against a local board with sample items. It needs no sudo and no host install:

```sh
pnpm install
pnpm dev            # http://127.0.0.1:5180/ or http://localhost:5180/
pnpm dev --serve    # on this node's Tailscale address only; prints its MagicDNS URL
pnpm dev --coordinator off  # no coordinator thread, as the hub runs
pnpm dev --t3 off           # no T3 connection and no bridge
```

`pnpm dev` builds the UI once, so restart it after a change. `pnpm build && pnpm test:ui` runs the Playwright tests in `test/ui/` against a real local board.

## Hub demo and proof

Check the tracker daily flow on a seeded local board and in-memory T3. The proof checks all seven steps and saves screenshots when you pass an output directory.

```sh
pnpm build
pnpm proof:hub --daily-flow --out /tmp/devchat-daily-flow
```

Two scripts show and check the hub end to end against the live host (hub plan §5). Run them from a checkout of this repo (`pnpm install`) on the host, as the user who runs T3 Code, without sudo, after `devchat-host install` and `devchat-host t3-connect`:

```sh
pnpm demo:hub                          # writes ./hub-demo-<time>/: hub-demo.json, hub-demo.webm, steps.log
pnpm proof:hub --demo hub-demo-<time> --version <x.y.z>  # writes hub-proof.md there; exits 1 when a row fails
```

- Each script mints its own `full-access` T3 token, keeps it in a mode-700 directory under `$XDG_RUNTIME_DIR` (else `~/.cache`), and revokes its session and wipes the directory when it ends, also on Ctrl+C. It prints no code or token.
- They read the host's machine map from `/etc/devchat/app.json`. Install writes that file `root:devchat 640`, so outside the `devchat` group pass the map as install took it: `--machine <name>=<T3 environment ID>`, repeated. `--machines a,b` limits the run. They reach the app through `tailscale serve` at this node's name and the port in `/etc/devchat/routes.json`, or `--url`.
- `demo:hub` starts a `hub demo <machine>` Claude thread on each machine (`--model`, default `claudeAgent/claude-opus-5-5`) in a project Send work offers there. The thread adds a todo, starts a work item, and asks a question with the machine's own `devchat`. A machine with no such project, or whose items do not reach the board in time (`--seed-timeout`, default 300 s), is reported as not seeded, with the reason. The demo then records the UI on a 390×844 phone page, in three steps:
  1. Todos, with each seeded item's origin line.
  2. Send work to a machine other than the host (`--launch-machine <name>`; by default the first by name with a project Send work offers), with Codex and a task that ends with a question. The step waits until the item reads `Answered`: the thread's report is back.
  3. A reply on that item, "Yes, report the branch.", which goes to the same thread: `Delivered to <title> on <machine>`, then `Answered`.

  The reply needs no write from the other machine, so it is recorded even when no machine other than the host is seeded. `--launch-machine` refuses the host and a machine the run does not name. At the end, also when a step fails, it marks every item it made done through the UI, as you, and archives its threads with T3's `t3_thread_organize`. Worktrees those threads made stay. It exits 1 when the recording or the cleanup met a problem. `--no-record` skips the recording.
- The recording uses Chromium. The plan names WebKit, which needs system libraries that only sudo installs on some hosts; pass `--browser webkit` where they are installed.
- `proof:hub` writes one table of eleven checks: the host's `/devchat.json`, the T3 links (each reachable, with an `expiresAt` still to come), `devchat doctor` on each machine (through a short T3 thread), the demo's items and the threads it recorded, the privacy gate on a machine in `readwrite` mode whose work lanes are off, and the failure-path tests in `test/bridge.test.ts`. `--version` sets the least app version row 1 takes. Pass it: a checkout's own version is the `0.0.0-development` placeholder, which the proof refuses. Rows 6 and 7 read the demo's reply on the Send work item: its delivery in the thread the launch started, and that thread's answer. A row whose check T3 does not answer in full, such as a thread read that names no project, reads `unverified`. It archives the threads it starts.
- `proof:hub --full-access <name>`, repeated, is for a machine whose Claude sandbox blocks `devchat`'s state folder and network. Its row 3 (`doctor`) and row 10 (privacy gate) threads start with T3's `runtimeMode: full-access`, and their prompt tells the agent to run `devchat` outside the sandbox. Those rows' "how" says so. Other threads, and other machines, run as T3's settings say. The proof refuses a name the run does not name.

## Host setup

`devchat-host` sets up the host on Linux with systemd. Install the package with npm into a folder of its own, then run `install` from your own account. It prints every step, then runs them as one root script behind one `sudo` prompt:

```sh
npm install --ignore-scripts --prefix ~/devchat-host @filipgutica/devchat
~/devchat-host/node_modules/.bin/devchat-host install --login user@example.com --host <host>.<tailnet>.ts.net --allowlist <github-owner>
```

The script:

1. Checks, before the `sudo` prompt, that `--host` is this node's tailnet name (`tailscale status`) and that the HTTPS port is free for devchat. Then checks that `/opt`, `/opt/devchat`, `/etc/devchat`, `/var/lib/devchat`, and the unit paths hold no symlink and nothing your account could write. It writes nothing until they pass.
2. Creates the system account `devchat` and its state directory `/var/lib/devchat` (mode 700).
3. Copies the Node that runs `devchat-host` to `/opt/devchat/bin/node`, and the installed packages to `/opt/devchat/app`, both root-owned. It reads both with your account's rights into a private staging directory, and checks the staged copy: it refuses a Node that links libraries outside the system library directories, such as a Linuxbrew build, and a package that holds anything but regular files and directories.
4. Writes `/etc/devchat/app.json` and the units `devchat-board.service`, `devchat-app.service`, and `devchat-export.timer`.
5. Unless the board already runs locked, stops and disables it with its app and export timer, confirms with systemd that none runs or starts at boot, and locks it: it starts the board on loopback only, on its port plus 10000 (a port no route points to), and revokes Board's default grants. The board is safe while it is locked or stopped, whatever routes point at it. Only then are the units enabled again. If any of this fails, install exits with them stopped and disabled. Then it starts the board service, sets the grants for your tailnet login, checks them with `grants explain`, and posts the board marker.
6. Starts the app on `127.0.0.1` and the daily export timer, which keeps 14 exports in `/var/lib/devchat/exports`. The board's unit wants the app, so starting the board starts the app too.
7. Only then runs `tailscale serve --bg --https=8443` for `/api/board` and `/`, and records them in `/etc/devchat/routes.json` once tailscale shows them. devchat needs its HTTPS port to itself: install refuses a port with any other route, Funnel, or a listener other than HTTPS, and says how to clear it. It removes devchat's old mounts from the recorded port. If a change fails, it stops and disables the board, confirms it, and prints the commands that remove devchat's routes. Pass `--no-expose` to skip this.

`--allowlist <owner,...>` names the GitHub owners whose repos may appear on the board; new intents must use allowlisted repos for filing, reply targets, queue destinations, and qualified issue and PR references. An empty allowlist refuses every named repo. `--machine <name>=<T3 environment ID>`, repeated, maps each machine to its T3 environment, which the app records as a work item's `env`. Name each machine by its Tailscale machine name, the first label of its MagicDNS name, and the host by its OS host name: the MCP server at `/mcp` verifies a caller's machine by that name. `--mcp on|off` (on unless turned off) serves that MCP server while the machine map names a machine; clients then send their writes through it, and with it off they post to Board's `inbox` again, where machine names are claims and new roots get no thread binding. `--push on|off`, `--t3-origin http://127.0.0.1:<port>` with `--t3-access <level>`, and `--coordinator-project <id>` with `--coordinator-model <instance>/<model>` (T3's provider instance and model, such as `claudeAgent/claude-opus-5-5`) and `--summary-time <HH:MM>` (default `08:00`) set the release 2 blocks. `--launch-model <instance>/<model>`, repeated, names the models Send work offers, in order; without it, `claudeAgent/claude-opus-5-5` then `codex/gpt-6.2-sol`. `--push on` turns on push notifications: the app makes its VAPID key pair in `/var/lib/devchat/push.json` (mode 600) on its next start, and the host then needs outbound HTTPS to the browsers' push services. The app makes no T3 call until the `t3` block is set; the coordinator's daily thread and morning summary also need the `coordinator` block, and without it the app delivers nothing to T3. To connect, run `devchat-host t3-connect` as the user who runs T3 Code, without sudo: it mints a one-use approval code with `t3`, hands it to the app on loopback, and prints `Connected to T3 (<level>), token expires <date>`. The app exchanges the code for a 30-day token in `/var/lib/devchat/t3.json` (mode 600). The token has no refresh: from 3 days before it expires the UI and a push say so, and running `devchat-host t3-connect` again renews it. Signed in to T3 Connect, you can instead get a code in T3 (`Settings → Sharing & access → Use T3 Code in another app (MCP)`) and paste it into the devchat notice. [docs/t3.md](docs/t3.md) has the steps. While T3 is configured, `devchat-host verify` fails if the host's sudo runs without a password, since root can read the token. It runs `sudo -n -k true`, which sees only a `NOPASSWD` rule that covers every command; a rule for some commands alone is not detected, so check `sudo -l` yourself. Turning T3 off with `--t3-origin ''` revokes nothing: revoke the token with T3's own control. Set `--coordinator-project` only once the filip-stack client release whose `devchat msg verify` prints a summary's data line and state and an answer's `channel` is out; an older client cannot serve the coordinator's brief. All go to `/etc/devchat/app.json`. A rerun without a flag keeps the installed value, an empty `--allowlist`, `--machine`, or `--launch-model` clears it, and `--t3-origin ''` turns the T3 connection off. Before install changes `app.json`, it saves the old file once per version as `/etc/devchat/app.json.pre-<version>`. The plan shows what install writes.

MCP verifies the caller’s machine. Any process on that machine can supply its thread, harness, and agent name. The app saves verified receipt labels with the current board epoch so a restart can finish applying a queued write. New intents must pass the server’s text guard. MCP refuses guarded text before saving it. For direct Board inbox posts, the writer keeps the raw submission in the inbox and refuses to promote it. Matching replays keep their prior decision when the allowlist changes. [Board layout and MCP contract](docs/layout.md#mcp)

A second run changes nothing. An upgrade reruns `install` from a newer package.

- `devchat-host verify --login … --host …` runs the trust checks from your own account, without `sudo`.
- `devchat-host status` shows the services and what the app reports at `/devchat.json`. It exits 1, and says how to start it, when `devchat-app.service` is not active; `verify` fails then too.
- `devchat-host uninstall` removes devchat's `tailscale serve` mounts, and no other route, and keeps `/etc/devchat/routes.json`, with the commands to remove them, when tailscale does not confirm it. Then it removes the services, `/opt/devchat`, and `/etc/devchat`. It keeps the board's data unless you pass `--purge`.

### Backup and restore

Before upgrading, take an offline backup and a JSON export. Rollback restores that backup under a fresh epoch and keeps the installed release. Follow the [restore runbook](docs/restore.md) to rehearse the procedure, recover client queues, and reconcile writes and T3 starts made after the backup.

### Known limits

devchat's threat model is agent error under your own account, not a deliberate attacker (spec §13). These gaps fall outside it.

| Limit | Why it is accepted |
| --- | --- |
| `install` is code your account can write, and it writes the script that runs as root. | You run `install` yourself and approve its one `sudo` prompt: the same trust as running any package with `sudo`. Review the script first with `--dry-run`. |
| While the board is down, another local process could listen on its port and receive the owner token from the app or `vb`. | `vb serve` removes the token file on a clean stop. After a crash, `Restart=always` starts the board again within seconds with new keys, so a token taken from the old run is refused. The process could still serve made-up answers to the app until the board takes its port back. |
| Deleting a root on the board while the app runs can leave a reply under the deleted root. | Release 1 has no delete path: only the owner, acting on the board directly, can delete. The app refuses a reply to a root that is already deleted when it looks the root up. |

## Plugin

The `devchat` plugin in [`plugin/`](plugin/) is the client: an agent skill, a session hook, and the `devchat` command. A todo or work item goes to the board or stays on the machine, as the router decides; `devchat setup` joins a board. This repo is its marketplace for Claude Code and Codex, and each release stamps the npm package's version into the plugin's manifests. The plugin is not in the npm package.

```sh
claude plugin marketplace add filipgutica/devchat   # Claude Code
claude plugin install devchat@devchat
codex plugin marketplace add filipgutica/devchat    # Codex
codex plugin add devchat@devchat                    # then restart Codex
```

- **Session hook:** At `SessionStart`, the hook records the repository the
  session started in, so the write router can tell where a write came from.
  Once `devchat migrate local` moves the machine's guidance to devchat, it also
  injects guidance at session start, on a prompt, and after a merge or a pull
  request, from local files only. Before that it prints nothing. It opens no
  network connection and steps aside on any error.
- **Router:** Board writes need mode `readwrite` and an allowlisted working
  repository. Claude Code also needs a session record from an allowlisted
  starting repo. Codex and T3 sessions use the working repository. With work
  lanes enabled, a generic capture from a work checkout can go to Inbox after
  the client checks its private term list. The outbox sends on the next sync.
- **Items:** File a planned item with `devchat item add "<title>"`. Pass
  `--repo owner/name` to file under another project or `--inbox` to leave the
  project empty. Use `item list`, `item show <rid>`, `item comment <rid> "<text>"`,
  and `item update <rid> --done` to follow up. `todo add` also files an item.
  Run `devchat item update <rid> --start` to start an existing item and attach
  it to your current T3 thread when available. In T3 you can omit the rid from
  a comment or update when one open item matches your thread and environment.
  Replies saved on an unattached item stay on the board after it is attached.
- **Messages:** The coordinator answers the messages you write in the devchat
  UI with `devchat msg post`, `msg reply`, and `msg queue`. A queued message
  waits for the repo that does the work, and `work start` there prints it with
  the call that answers it. The coordinator acts only on a delivery that
  `devchat msg verify` reads from the board, and records each with `msg ack`.
  Messages need devchat 1.5.0 or later on the host.
- **Moving from the todos skill on a host below contract 5:** `devchat admin import` previews the open
  issues of your private todos repo and, once you approve, imports each as a
  todo: to the board when its `From:` repo is on your allowlist, otherwise on
  the machine. `devchat admin export --rollback` prints the `gh` commands that
  move your todos back to the todos skill.
- **Setup:** `devchat setup --host <tailnet host> --github-login <login> --mode
  readwrite` writes the config, installs a `devchat` command in
  `~/.local/bin`, and a sync timer, without sudo. Add `--dry-run` to see the
  steps first. No token is stored: the tailnet identifies the machine.
- **Sync timer:** On Linux and macOS, each run picks the newest complete,
  non-orphaned `devchat@devchat` release in the Codex or Claude Code user cache.
  A host update that changes only the release number needs no further step.
  Use `devchat doctor` to see the selected release. When a release changes the
  rest of the shim, doctor says so; then run `admin activate` from the
  installed release's `devchat.sh`. Fleet sync runs that step.
- **Config:** `~/.config/devchat/config.json` (or under `$XDG_CONFIG_HOME`)
  holds `mode`, `githubLogin`, `allowlist`, `boardUrl`, and `lanes`. Without
  it the mode is `off`, and devchat makes no network request.
  State lives in `~/.local/state/devchat` (or under `$XDG_STATE_HOME`).
- **Codex and Antigravity:** Board intents use the current checkout. Codex
  needs `CODEX_THREAD_ID` and Antigravity uses `T3CODE_THREAD_ID` in T3.
  Both need a contract 5 host with MCP enabled.

The skill's [SKILL.md](plugin/skills/devchat/SKILL.md) lists the commands agents call.

### Contract 5 upgrade

1. Pause ordinary CLI writers across the fleet. Drain existing queues against the contract 4 host with `devchat sync` on every machine. Confirm that the outboxes are empty before permitting the first planned contract 5 smoke write.
2. Install the new client on every machine. File one disposable item while the host still reports contract 4. The CLI should report that it needs contract 5 and keep it queued. Any entry after it waits too.
3. Confirm that the outboxes hold only the planned smoke write, that the old receipts settled, and that the old host applied its inbox. Export the board and run `node scripts/fold-preview.ts <export.json>` from this checkout. Review the output by item ID, then take the offline backup. [Backup and restore runbook](docs/restore.md)
4. Install the host and check that `/devchat.json` reports `contract: 5` and `mcp: 1`. Run `devchat sync` on each machine and verify that the queues are empty and the smoke item appears in `devchat item list`. Resume ordinary writers after verification.

A host with MCP disabled keeps contract 5 files in the outbox. An older plugin that submits a new todo after the upgrade receives `update` and keeps the refused write in `outbox/rejected/`. To undo the install, follow the restore runbook and restore the backup under a new board epoch.
