#!/usr/bin/env node
import { board, type Board } from '@vercel/board'
import { spawnSync } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { cancelInboxSchedules, createBoardPort } from '../server/board-port.ts'
import { localDate } from '../shared/delivery.ts'
import { boardMarker, channels } from '../shared/layout.ts'
import { exportBoard } from './export.ts'
import { boardLockProblems, lockBoard, serviceAccount, setupBoard } from './grants.ts'
import { abandonMigration, claimMigration, migrateActions, migrateContract, migrateLockFile, parsePlannedRecords, parseSourceIds, planHash, postSources, recordsDigest, releaseMigration, sourceListDigest, withHostLock } from './migrate.ts'
import { parseSelfName, parseServeStatus, planServe, routesSchema, type Routes } from './serve.ts'
import { installSteps, migrateSteps, renderPlan, renderScript, uninstallSteps, type Step } from './script.ts'
import {
  blockFlags, boardUrl, defaultPorts, describeLists, hostPaths, installSettingsSchema, listFlags, mergeSettings, readSettings, rootFileProblems,
  settingsSchema, unitNames, type InstallSettings,
} from './settings.ts'
import { t3Connect, T3ConnectFailure } from './t3-connect.ts'
import { inactiveApp, unitState, verifyHost } from './verify.ts'

const usage = `usage: devchat-host <command> [options]

  install     set up the devchat host with one sudo prompt (prints every step first)
              --login <tailnet login> --host <name>.ts.net [--https-port 8443]
              [--board-port 4100] [--app-port 4101] [--allowlist <owner,...>]
              [--machine <name>=<T3 environment ID>]... [--push on|off] [--mcp on|off]
              [--t3-origin http://127.0.0.1:<port>] [--t3-access <level>]
              [--coordinator-project <id>] [--coordinator-model <instance>/<model>] [--summary-time <HH:MM>]
              [--launch-model <instance>/<model>]... [--node <path>] [--no-expose] [--dry-run]
              Without a flag, install keeps the installed value; an empty --allowlist,
              --machine, or --launch-model clears it, and --t3-origin '' turns the T3 connection
              off. Levels: read-only, approval-required, auto-accept-edits, auto, full-access. The
              summary time defaults to 08:00. Send work offers the --launch-model models in order,
              claudeAgent/claude-opus-5-5 then codex/gpt-6.2-sol when none is set. --mcp (default on)
              serves /mcp, which verifies each machine's name, while the machine map names any.
  verify      run the release 1 trust checks from your own account, without sudo
              --login <tailnet login> --host <name>.ts.net [ports as install] [--no-expose]
  status      show the services and what the app reports   [--app-port 4101] [--wait <seconds>]
  t3-connect  connect devchat to T3 Code, or renew its 30-day token, with no code to paste. Run it as
              the user who runs T3, without sudo. It reads the level and T3's origin from the app.
              [--level <level>] [--t3-origin http://127.0.0.1:<port>]: only for an app that reports none
              [--app-port 4101] [--https-port 8443]: the installed ports, read from the install by default
              [--login <tailnet login>]: when tailscale names no user for this node
  uninstall   reverse install with one sudo prompt
              [--no-expose] [--purge: also delete the board's data] [--dry-run]
  export      write the daily export (the export timer runs it as the service account)
              --config <file> --dir <dir>
  restore-epoch
              fence a restored Board under a fresh epoch, as the service account
              with Board running, the app stopped, and writers quiesced [--config <file>]
  migrate     a guidance migration's writes in sys, as the service account, with one sudo prompt each
              claim --plan <sha256>     hold the board marker for this plan (exit 0 if it already does)
              sources --plan <sha256> --file <ids> --records <records>
                                        post the plan's source list (one Field Guide ID per line), and
                                        bind its records file to the plan's receipt
              release --plan <sha256> --file <records>
                                        complete the plan once each of its records stands, then let
                                        go of the board marker
              abandon --plan <sha256>   let go of the board marker without completing the plan
              capabilities              print the migrate steps this devchat-host takes, without sudo
              [--dry-run]`

const settingFlags = {
  login: { type: 'string' },
  host: { type: 'string' },
  'https-port': { type: 'string' },
  'board-port': { type: 'string' },
  'app-port': { type: 'string' },
  allowlist: { type: 'string' },
  machine: { type: 'string', multiple: true },
  push: { type: 'string' },
  mcp: { type: 'string' },
  't3-origin': { type: 'string' },
  't3-access': { type: 'string' },
  'coordinator-project': { type: 'string' },
  'coordinator-model': { type: 'string' },
  'summary-time': { type: 'string' },
  'launch-model': { type: 'string', multiple: true },
  'no-expose': { type: 'boolean' },
} as const

async function ask(question: string) {
  if (!process.stdin.isTTY) return undefined
  const prompt = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await prompt.question(question)).trim() || undefined
  } finally {
    prompt.close()
  }
}

type SettingValues = {
  login?: string; host?: string; 'https-port'?: string; 'board-port'?: string; 'app-port'?: string
  allowlist?: string; machine?: string[]; push?: string; mcp?: string; 't3-origin'?: string; 't3-access'?: string
  'coordinator-project'?: string; 'coordinator-model'?: string; 'summary-time'?: string; 'launch-model'?: string[]
}

async function resolveSettings(values: SettingValues): Promise<InstallSettings> {
  const port = (value: string | undefined, fallback: number) => (value === undefined ? fallback : Number(value))
  return installSettingsSchema.parse({
    login: values.login ?? await ask('Tailnet login (user@example.com): '),
    host: values.host ?? await ask('Host name on the tailnet (<host>.<tailnet>.ts.net): '),
    httpsPort: port(values['https-port'], defaultPorts.httpsPort),
    boardPort: port(values['board-port'], defaultPorts.boardPort),
    appPort: port(values['app-port'], defaultPorts.appPort),
    ...listFlags(values),
    ...blockFlags(values),
  })
}

/** This package's version: install names the settings backup after it. package.json sits two levels up from src/host and dist/host. */
async function packageVersion() {
  return z.object({ version: z.string() }).parse(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))).version
}

/** The npm `node_modules` this CLI was installed into, which install copies to /opt. */
function installedModules() {
  const packageRoot = dirname(dirname(dirname(realpathSync(fileURLToPath(import.meta.url)))))
  const modules = dirname(dirname(packageRoot))
  if (basename(dirname(packageRoot)) !== '@filipgutica' || basename(modules) !== 'node_modules') {
    throw new Error('run devchat-host from an npm install: npm install --ignore-scripts --prefix <dir> @filipgutica/devchat')
  }
  return modules
}

/** Prints the plan, then runs the whole script as root with one sudo prompt. `input` goes to the script's stdin. */
function runAsRoot(steps: Step[], dryRun: boolean, input?: string) {
  console.log(`devchat-host will run these steps as root:\n${renderPlan(steps)}`)
  const script = renderScript(steps)
  if (dryRun) {
    console.log(`\n--- root script ---\n${script}`)
    return 0
  }
  // The script goes as an argument, never as a file the user's account could change while it runs.
  const [command, ...args] = process.getuid?.() === 0 ? ['bash'] : ['sudo', 'bash']
  // sudo reads its password from the terminal, never from stdin, so stdin can carry input.
  const result = spawnSync(command ?? 'bash', [...args, '-c', script, 'devchat-host'],
    input === undefined ? { stdio: 'inherit' } : { stdio: ['pipe', 'inherit', 'inherit'], input })
  if (result.error) throw result.error
  return result.status ?? 1
}

async function openBoardWhenReady(waitSeconds: number) {
  const deadline = Date.now() + waitSeconds * 1000
  while (true) {
    // A new handle per attempt: each one reads the owner token file again.
    const handle: Board = board()
    try {
      await handle.me()
      return handle
    } catch (error) {
      if (Date.now() > deadline) throw error
      await sleep(500)
    }
  }
}

/**
 * The routes a finished install recorded, if any, trusted only when root alone can change the
 * file. `skip` lists the read errors that mean "no record here", such as EACCES before sudo.
 */
async function readRoutes(file: string = hostPaths.routesFile, skip = ['ENOENT']): Promise<Routes | undefined> {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error instanceof Error && 'code' in error && skip.includes(String(error.code))) return undefined
    throw error
  }
  const problems = await rootFileProblems(file)
  if (problems.length > 0) throw new Error(`not trusting ${file}: ${problems.join('; ')}`)
  return routesSchema.parse(JSON.parse(text))
}

function tailscale(...args: string[]) {
  const result = spawnSync('tailscale', args, { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`tailscale ${args.join(' ')} failed: ${result.error?.message ?? result.stderr.trim()}`)
  return result.stdout
}

const appInfo = z.object({ board: z.object({ reachable: z.boolean() }) }).passthrough()

async function status(appPort: number, waitSeconds: number) {
  for (const unit of [unitNames.board, unitNames.app, unitNames.exportTimer]) console.log(`${unit}: ${unitState(unit)}`)
  const deadline = Date.now() + waitSeconds * 1000
  while (true) {
    let line: string
    let ready = false
    try {
      const response = await fetch(`http://127.0.0.1:${appPort}/devchat.json`, { signal: AbortSignal.timeout(5_000) })
      const body = await response.text()
      ready = response.ok && appInfo.parse(JSON.parse(body)).board.reachable
      line = `app /devchat.json: ${body}`
    } catch (error) {
      line = `app /devchat.json: not answering (${error instanceof Error ? error.message : error})`
    }
    if (ready || Date.now() > deadline) {
      console.log(line)
      // Checked last, so a waited-for start counts: an app that answers but whose unit is not active
      // (run by hand, say) still fails, since systemd would not restart it.
      const problem = inactiveApp(unitState(unitNames.app))
      if (problem) console.log(problem)
      return ready && !problem ? 0 : 1
    }
    await sleep(1_000)
  }
}

/** `devchat-host migrate <action>`: checks its input as the user, then runs the write with one sudo prompt. */
function migrate(args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    plan: { type: 'string' }, file: { type: 'string' }, records: { type: 'string' }, 'dry-run': { type: 'boolean' },
  } })
  if (positionals.length === 1 && positionals[0] === 'capabilities') {
    console.log(`migrate ${migrateContract}`)
    return 0
  }
  if (positionals.length !== 1) throw new Error('migrate takes one action: claim, sources, release, abandon, or capabilities')
  const action = z.enum(migrateActions).parse(positionals[0])
  const plan = planHash.parse(values.plan)
  // sources takes the plan's source IDs and records, and release the same records, which devchat migrate apply writes.
  if ((action === 'sources' || action === 'release') !== (values.file !== undefined)) throw new Error('--file goes with sources and release, and only with them: devchat migrate apply runs both; to let go of the board, run migrate abandon')
  if ((action === 'sources') !== (values.records !== undefined)) throw new Error('--records goes with sources, and only with it: devchat migrate apply runs it')
  // Checked here, before sudo, and again by the service account, which writes sys.
  const input = values.file === undefined ? undefined : readFileSync(values.file, 'utf8')
  let digests: { sources: string; records: string } | undefined
  if (input !== undefined && action === 'sources') {
    const records = readFileSync(values.records!, 'utf8')
    const sources = parseSourceIds(input)
    console.log(`${sources.length} source ID(s) in ${values.file}`)
    console.log(`${parsePlannedRecords(records).length} planned record(s) in ${values.records}`)
    // The service account checks its stdin against the list read here, so a stdin cut short never
    // passes for the plan's list.
    digests = { sources: sourceListDigest(sources), records: recordsDigest(records) }
  }
  if (input !== undefined && action === 'release') console.log(`${parsePlannedRecords(input).length} planned record(s) in ${values.file}`)
  return runAsRoot(migrateSteps({ action, plan, digests }), values['dry-run'] ?? false, input)
}

/**
 * The service account's side of `migrate`: the `sys` write itself, under the host lock (`--lock`,
 * by default in the state directory). `sources` reads its IDs on stdin, refuses them unless their
 * digest is `--sources-digest`, and binds `--records-digest`; `release` reads the plan's records file.
 */
async function migrateBoard(args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    config: { type: 'string' }, plan: { type: 'string' }, lock: { type: 'string' }, 'records-digest': { type: 'string' }, 'sources-digest': { type: 'string' },
  } })
  const action = z.enum(migrateActions).parse(positionals[0])
  const plan = planHash.parse(values.plan)
  // Parsed before the board is opened, so a bad file writes nothing.
  const input = action === 'sources' || action === 'release' ? readFileSync(0, 'utf8') : ''
  const sources = action === 'sources' ? parseSourceIds(input) : []
  const digest = action === 'sources' ? z.string().regex(/^[0-9a-f]{64}$/, '--records-digest is a records file\'s SHA-256 in lowercase hex').parse(values['records-digest']) : ''
  if (action === 'sources') {
    const expected = z.string().regex(/^[0-9a-f]{64}$/, '--sources-digest is a source list\'s SHA-256 in lowercase hex').parse(values['sources-digest'])
    const read = sourceListDigest(sources)
    if (read !== expected) throw new Error(`the source IDs on stdin have digest ${read}, not ${expected}, the list devchat-host read: nothing was written. Run devchat migrate apply again`)
  }
  process.env.BOARD_URL ??= boardUrl(await readSettings(values.config))
  const handle = await openBoardWhenReady(10)
  const log = (line: string) => console.log(line)
  await withHostLock(values.lock ?? migrateLockFile, async () => {
    if (action === 'claim') await claimMigration(handle, plan, log)
    else if (action === 'release') await releaseMigration(handle, plan, input, log)
    else if (action === 'abandon') await abandonMigration(handle, plan, log)
    else await postSources(handle, plan, sources, digest, log)
  })
  return 0
}

async function main(argv: string[]) {
  const [command, ...rest] = argv
  switch (command) {
    case 'install': {
      const { values } = parseArgs({ args: rest, options: { ...settingFlags, node: { type: 'string' }, 'dry-run': { type: 'boolean' } } })
      const settings = await resolveSettings(values)
      const expose = !values['no-expose']
      // The same plan the root script runs before it exposes anything, here before any change. An
      // earlier install's /etc/devchat may be closed to this account; the root script reads it then.
      if (expose) {
        planServe(parseServeStatus(tailscale('serve', 'status', '--json')), settings, parseSelfName(tailscale('status', '--json')),
          { recorded: await readRoutes(hostPaths.routesFile, ['ENOENT', 'EACCES']) })
      }
      const steps = installSteps({
        settings,
        nodeSource: realpathSync(values.node ?? process.execPath),
        modulesSource: installedModules(),
        sourceUid: process.getuid?.() ?? 0,
        sourceGid: process.getgid?.() ?? 0,
        expose,
        version: await packageVersion(),
      })
      const code = runAsRoot(steps, values['dry-run'] ?? false)
      if (code === 0 && !values['dry-run']) {
        console.log(`\nCheck it from your own account: devchat-host verify --login ${settings.login} --host ${settings.host}` +
          ` --https-port ${settings.httpsPort} --board-port ${settings.boardPort} --app-port ${settings.appPort}${expose ? '' : ' --no-expose'}`)
        if (expose) console.log(`devchat: https://${settings.host}:${settings.httpsPort}/`)
      }
      return code
    }
    case 'uninstall': {
      const { values } = parseArgs({ args: rest, options: {
        'no-expose': settingFlags['no-expose'], purge: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
      } })
      return runAsRoot(uninstallSteps({ expose: !values['no-expose'], purge: values.purge ?? false }), values['dry-run'] ?? false)
    }
    case 'verify': {
      const { values } = parseArgs({ args: rest, options: settingFlags })
      const results = await verifyHost(await resolveSettings(values), { expose: !values['no-expose'] })
      for (const { name, ok, detail } of results) console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} (${detail})`)
      const failed = results.filter(({ ok }) => !ok).length
      console.log(failed === 0 ? `\nAll ${results.length} checks passed.` : `\n${failed} of ${results.length} checks failed.`)
      return failed === 0 ? 0 : 1
    }
    case 'status': {
      const { values } = parseArgs({ args: rest, options: { 'app-port': settingFlags['app-port'], wait: { type: 'string' } } })
      return status(settingsSchema.shape.appPort.parse(Number(values['app-port'] ?? defaultPorts.appPort)), Number(values.wait ?? 0))
    }
    case 't3-connect': {
      const { values } = parseArgs({ args: rest, options: {
        level: { type: 'string' }, 't3-origin': settingFlags['t3-origin'], 'app-port': settingFlags['app-port'], 'https-port': settingFlags['https-port'], login: settingFlags.login,
      } })
      // The installed ports, from the routes the install recorded, unless both are given.
      const flagged = values['app-port'] !== undefined && values['https-port'] !== undefined
      const routes = flagged ? undefined : await readRoutes(hostPaths.routesFile, ['ENOENT', 'EACCES'])
      // Every port in the settings has the same schema.
      const port = (flag: string | undefined, installed: number | undefined, fallback: number) => settingsSchema.shape.httpsPort.parse(Number(flag ?? installed ?? fallback))
      try {
        console.log(await t3Connect({
          appPort: port(values['app-port'], routes?.appPort, defaultPorts.appPort),
          httpsPort: port(values['https-port'], routes?.httpsPort, defaultPorts.httpsPort),
          level: values.level, origin: values['t3-origin'], login: values.login,
        }))
        return 0
      } catch (error) {
        // Only this command's own words: never T3's or the app's text, or a credential.
        console.error(`error: ${error instanceof T3ConnectFailure ? error.message : 't3-connect failed'}`)
        return 1
      }
    }
    case 'export': {
      const { values } = parseArgs({ args: rest, options: { config: { type: 'string' }, dir: { type: 'string' } } })
      process.env.BOARD_URL = boardUrl(await readSettings(values.config))
      const { file, records, duplicates, pruned } = await exportBoard(board(), values.dir ?? hostPaths.exportDir)
      console.log(`exported ${records} records (${duplicates} with a repeated rid) to ${file}; removed ${pruned.length} old exports`)
      return 0
    }
    case 'restore-epoch': {
      const { values } = parseArgs({ args: rest, options: { config: { type: 'string' } } })
      if (unitState(unitNames.app) !== 'inactive') throw new Error(`${unitNames.app} must be inactive to restore the board epoch`)
      process.env.BOARD_URL = boardUrl(await readSettings(values.config))
      const handle = await openBoardWhenReady(10)
      await serviceAccount(handle, 'restore-epoch')
      const marker = await handle.posted(boardMarker.id)
      const previousEpoch = marker.labels.epoch
      if (marker.deleted || marker.channel !== boardMarker.channel || !previousEpoch) throw new Error('the restored board has no live board marker with an epoch')
      // A backup may be restored more than once. Choose independently of its epoch and stay
      // within the numeric epoch /devchat.json can report.
      let epoch: string
      do {
        epoch = String(randomInt(2, 2 ** 48))
      } while (epoch === previousEpoch)
      // Cancel future sends before taking the cursor. The writer rejects any send still in flight.
      await cancelInboxSchedules(createBoardPort(handle))
      const { cursor } = await handle.channel(channels.inbox).messages({ limit: 1 })
      await handle.label(marker.id, {
        if: { epoch: previousEpoch },
        set: { epoch, 'restored-through': cursor, 'restored-on': localDate(new Date()) },
      })
      console.log(`board epoch ${epoch} (was ${previousEpoch}), restored through Board cursor ${cursor}`)
      return 0
    }
    case 'migrate': return migrate(rest)
    // Internal: the root script of `migrate` runs this as the service account, through loopback.
    case 'migrate-board': return migrateBoard(rest)
    // Internal: the install script runs these as the service account, through loopback.
    case 'board-setup': {
      const { values } = parseArgs({ args: rest, options: {
        config: { type: 'string' }, wait: { type: 'string' }, lock: { type: 'boolean' }, 'lock-check': { type: 'boolean' },
        'board-port': { type: 'string' },
      } })
      const settings = await readSettings(values.config)
      // --board-port: the loopback-only board install locks on a port no route points to.
      process.env.BOARD_URL ??= boardUrl({ boardPort: settingsSchema.shape.boardPort.parse(Number(values['board-port'] ?? settings.boardPort)) })
      const handle = await openBoardWhenReady(Number(values.wait ?? 30))
      if (values['lock-check']) {
        const problems = await boardLockProblems(handle, settings.login)
        for (const problem of problems) console.log(`not locked: ${problem}`)
        return problems.length === 0 ? 0 : 1
      }
      await (values.lock ? lockBoard : setupBoard)(handle, settings.login, (line) => console.log(line))
      return 0
    }
    // Prints the settings install writes: these flags, with the installed allowlist and machine map
    // where the flags leave them out. The root script runs it as the service account, which can read app.json.
    case 'settings-merge': {
      const { values } = parseArgs({ args: rest, options: { config: { type: 'string' }, update: { type: 'string' } } })
      const update = installSettingsSchema.parse(JSON.parse(values.update ?? 'null'))
      const config = values.config ?? hostPaths.configFile
      // Its allowlist and machine map flow into the settings root writes: only a root-owned regular
      // file that only root can change is trusted. A first install has none.
      const problems = await rootFileProblems(config).catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
        throw error
      })
      if (problems && problems.length > 0) throw new Error(`not trusting ${config}: ${problems.join('; ')}`)
      const current = problems ? await readSettings(config) : null
      const settings = mergeSettings(update, current)
      console.error(`  ${describeLists(settings, 'none')}`)
      console.log(JSON.stringify(settings, null, 2))
      return 0
    }
    case 'serve-plan': {
      const { values } = parseArgs({ args: rest, options: {
        config: { type: 'string' }, routes: { type: 'string' }, status: { type: 'string' }, self: { type: 'string' }, remove: { type: 'boolean' },
      } })
      if (values.status === undefined || values.self === undefined) throw new Error('serve-plan needs --status <file> --self <file>')
      const plan = planServe(parseServeStatus(readFileSync(values.status, 'utf8')), await readSettings(values.config),
        parseSelfName(readFileSync(values.self, 'utf8')), { recorded: await readRoutes(values.routes), remove: values.remove ?? false })
      for (const line of plan) console.log(line)
      return 0
    }
    default:
      console.log(usage)
      return command === undefined || command === 'help' || command === '--help' ? 0 : 2
  }
}

try {
  process.exitCode = await main(process.argv.slice(2))
} catch (error) {
  const message = error instanceof z.ZodError ? z.prettifyError(error) : error instanceof Error ? error.message : String(error)
  console.error(`error: ${message}`)
  process.exitCode = 1
}
