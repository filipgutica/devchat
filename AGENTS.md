# devchat

The devchat app, its host installer (`devchat-host`), and the board contract that the client in `filipgutica/filip-stack` (`plugins/devchat`) implements. `CLAUDE.md` imports this file; edit this one.

## Checks

- `pnpm verify`: typecheck, every `test/*.test.ts`, build, and pack, as CI runs it. Run it before you push.
- `pnpm test:ui`: Playwright specs in `test/ui/` against the built UI. Run it after any change under `ui/` or to a read the UI makes.
- One file: `node --test test/<name>.test.ts`. Board tests need Node 22.20 or later; CI uses 24.
- `test/host-setup-ci.sh` installs system services and runs only in GitHub Actions. Locally, check it with `bash -n`; the `host-setup` CI job is its real run.

## See it running

`pnpm dev` builds the UI and serves it on loopback against a local board seeded by `scripts/ui-host.ts`, with no sudo and no host install. When a change adds a state the UI shows, add a sample of it to that seed, then prove the change with Playwright screenshots of `pnpm dev`, started and captured in one command.

## Rules the code cannot tell you

- **One writer.** The app is the only writer in `todos`, `work`, `msg`, `sched`, and `out`. Clients write only label-free intents in `inbox`; `src/host/grants.ts` keeps the tailnet login read-only everywhere else but `guide/` and `dream`. A change that lets a client write there breaks the trust model of the spec (§2, §5, §13).
- **`by=user` means the user.** Only the UI route writes it. No intent may yield `by=user`, `kind=answer`, `kind=react`, a state label, or a post in `out`.
- **Fixtures are the cross-repo contract.** `fixtures/*.json` ship in the package, and filip-stack's tests read them. Change a shape there and in `docs/layout.md` together, with a test here that runs the fixture through the real code, and treat a change as a release the client must follow.
- **Fold version.** `foldVersion` in `src/server/fold.ts` is recorded in the app's state file. Raise it with any change that gives an already folded thread other root labels, so the first pass of the release folds every thread again; otherwise existing roots keep the old labels until a new post reaches them.
- **Contract version.** `/devchat.json` reports `contract`; the client gates its writes on it. Raise it only with a release that adds intent kinds or fields, or a contract clients write to directly, such as `guide/*` in release 3.
- **Public repo.** Use `example/project`, `user@example.com`, and `laptop` in tests and docs, never a real machine, host, or login.
