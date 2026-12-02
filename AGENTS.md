# devchat

The devchat app, its host installer (`devchat-host`), the board contract, and the client that implements it: the `devchat` agent plugin in `plugin/`, which this repo also publishes as a Claude Code and Codex marketplace. `CLAUDE.md` imports this file; edit this one.

## Checks

- `pnpm verify`: typecheck, every `test/*.test.ts`, the plugin's tests, build, and pack, as CI runs it. Run it before you push.
- `pnpm test:plugin`: the plugin's tests in `test/plugin/` (plain `.mjs` under `node --test`). The Field Guide comparisons read recordings in `test/plugin/field-guide/`, made from filip-stack `a11347b2`. When a case in `cases.mjs` changes, rebuild them with `node test/plugin/field-guide/record.mjs --filip-stack <checkout at a11347b2>`. To check a fresh recording without replacing the checked-in one, add `--out <dir>`, then run `node test/plugin/field-guide/compare.mjs <dir>`. It ignores timestamps and generated IDs but keeps record recency order.
- `pnpm test:ui`: Playwright specs in `test/ui/` against the built UI. Run it after any change under `ui/` or to a read the UI makes.
- One file: `node --test test/<name>.test.ts`. Board tests need Node 22.20 or later; CI uses 24.
- `test/host-setup-ci.sh` installs system services and runs only in GitHub Actions. Locally, check it with `bash -n`; the `host-setup` CI job is its real run.

## See it running

`pnpm dev` builds the UI and serves it on loopback against a local board seeded by `scripts/ui-host.ts`, with no sudo and no host install. When a change adds a state the UI shows, add a sample of it to that seed, then prove the change with Playwright screenshots of `pnpm dev`, started and captured in one command.

## Rules the code cannot tell you

- **One writer.** The app is the only writer in `todos`, `work`, `msg`, `sched`, and `out`. Clients write only label-free intents in `inbox`; `src/host/grants.ts` keeps the tailnet login read-only everywhere else but `guide/` and `dream`. A change that lets a client write there breaks the trust model of the spec (§2, §5, §13).
- **`by=user` means the user.** Only the UI route writes it. No intent may yield `by=user`, `kind=answer`, `kind=react`, a state label, or a post in `out`.
- **Fixtures are the client contract.** `fixtures/*.json` ship in the package, and the client's tests in `test/plugin/` read them in place. Change a shape there and in `docs/layout.md` together, with a test here that runs the fixture through the real code, and change the client in `plugin/` in the same PR.
- **The plugin is a trust path.** A change under `plugin/hooks`, or to text the hook injects, reaches every agent session's context on every machine. Review it as such. The plugin stays plain `.mjs` with no npm dependency, because hooks run offline with no install step.
- **Fold version.** `foldVersion` in `src/server/fold.ts` is recorded in the app's state file. Raise it with any change that gives an already folded thread other root labels, so the first pass of the release folds every thread again; otherwise existing roots keep the old labels until a new post reaches them.
- **Contract version.** `/devchat.json` reports `contract`; the client gates its writes on it. Raise it only with a release that adds intent kinds or fields, or a contract clients write to directly, such as `guide/*` in release 3.
- **Public repo.** Use `example/project`, `user@example.com`, and `laptop` in tests and docs, never a real machine, host, or login.
