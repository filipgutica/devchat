#!/usr/bin/env node

// devchat's lifecycle hook, for SessionStart, UserPromptSubmit, and PostToolUse (Bash).
//
// At SessionStart it records the session's starting repository under the session key from stdin
// `session_id`, for the write router. When the plugin path file the `devchat` shim and the sync
// timer read names an older or unusable plugin, a main session's start adds one line asking for
// `admin activate`; the hook never writes that file.
//
// Once the switch flag moved this machine's guidance from Field Guide to devchat, it also injects
// guidance as Field Guide's hook did (R3.2): from the snapshot's guidance and this machine's local
// store, read from local files only, with `[confirmed]` only from `authority.json`. Before the
// switch it prints only that line, when due. Output is JSON on stdout, or nothing when there is nothing to say. It
// opens no socket and fails open: any error prints one stderr line and nothing on stdout.
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { codexSucceeded, commandFailed, toolEvents } from './devchat-events.mjs'

const pluginRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/u, '')

// Codex sets PLUGIN_ROOT for plugin hooks and Claude Code sets CLAUDE_PLUGIN_ROOT, as Field
// Guide's hook relies on. Without either the harness is unknown, so nothing is recorded.
const harness = () => (process.env.PLUGIN_ROOT ? 'codex' : process.env.CLAUDE_PLUGIN_ROOT ? 'claude' : null)
const sessionKeyOf = (input) => (harness() && typeof input.session_id === 'string' && input.session_id ? { harness: harness(), id: input.session_id } : null)

// The client modules load only when an event needs them, so most Bash calls exit before parsing them.
let devchat
const loadDevchat = async () => {
  const { hookGuidance, hookSession, hookWork, pluginVersion, recordSession, pluginPathNotice } = await import('../skills/devchat/scripts/devchat.mjs')
  const {
    appendExposures, confirmFromPrompt, eventInjection, isMainThread, lineRenderer, promptInjection, pruneExposures, sessionStartInjection, workLine,
  } = await import('../skills/devchat/scripts/devchat-inject.mjs')
  devchat = {
    appendExposures, confirmFromPrompt, eventInjection, hookGuidance, hookSession, hookWork, isMainThread, lineRenderer, pluginVersion,
    promptInjection, pruneExposures, recordSession, pluginPathNotice, sessionStartInjection, workLine,
  }
}
const mainThreadOf = (input) => devchat.isMainThread({ agentId: input.agent_id, env: process.env })

const captureDirection = 'Before your final response, privately choose capture, ask, or skip for durable learning. Capture a clear, durable user preference, correction, or independently repeated miss, as a short paraphrase in your own words. Ask when the intended behavior, durability, scope, or relationship to stored guidance is unclear. Skip temporary or task-specific details, rules already in current instructions, and sensitive content such as credentials, personal data, or proprietary code, even when asked to remember it. Preserve the normal task response for every decision. Skip uses no tools, writes nothing, and adds nothing. If capture is warranted, follow $devchat:devchat and append only its concise change notice. If ask is warranted, append one focused learning question and write no memory while awaiting the answer. Learning must not delay or replace the task result. Add no other lifecycle or storage text.'

// The hook's session state, `sessions/<digest>.hook.json`: which records are in context, whether
// the next prompt gets prompt-matched guidance, the merge keys already injected, and the global
// records a compaction injects again. A missing or unreadable state means nothing was injected yet.
const newState = () => ({ injectedRids: [], promptPending: true, eventKeys: [], sharedRids: [] })
const readState = (path) => {
  try {
    const state = JSON.parse(readFileSync(path, 'utf8'))
    if (['injectedRids', 'eventKeys', 'sharedRids'].every((key) => Array.isArray(state[key])) && typeof state.promptPending === 'boolean') return state
  } catch {
    // Missing or unreadable: a new state.
  }
  return newState()
}
const unique = (values) => [...new Set(values)]

// Written before any text is returned, so a failed write never repeats an injection; it suppresses it.
const writeState = (path, state) => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  // A symbolic link would send writes and pruning elsewhere.
  if (!lstatSync(dirname(path)).isDirectory()) throw new Error('sessions must be a local directory')
  // The rename replaces the path itself, so a planted link is never followed.
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600, flag: 'wx' })
  renameSync(temporary, path)
}

// State files, and the temporary files of an interrupted write, older than 7 days.
const hookStateName = /^[0-9a-f]{32}\.hook\.json(?:\.\d+\.[0-9a-f]{8}\.tmp)?$/u
const pruneStates = (dir) => {
  // A missing `sessions/`, or one that is a symbolic link, prunes nothing.
  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) return
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000
  for (const name of readdirSync(dir).filter((entry) => hookStateName.test(entry))) {
    try {
      const stats = lstatSync(join(dir, name))
      if (stats.isFile() && stats.mtimeMs < cutoff) unlinkSync(join(dir, name))
    } catch {
      // Another session may remove or replace the file first; pruning is best effort.
    }
  }
}

const linesFor = ({ view, mainThread }) => devchat.lineRenderer({ mainThread, stateDir: view.stateDir })

const logExposures = ({ view, digest, rids }) => {
  try {
    devchat.appendExposures({ stateDir: view.stateDir, digest, rids, repo: view.sessionRepo })
  } catch {
    // The log is for release 4's outcome signal; the guidance already in hand matters more.
  }
}

const output = (hookEventName, additionalContext, extra = {}) => ({ ...extra, hookSpecificOutput: { hookEventName, additionalContext } })

// Release 1: the session record for the router. Returns the plugin path notice for a main session,
// or null: only `setup` and `admin activate` write that file, so the hook only reads it.
const recordStart = (input) => {
  const key = sessionKeyOf(input)
  if (key && typeof input.cwd === 'string' && input.cwd) {
    // A subagent's hook carries an `agent_id` (Field Guide's isMainThread uses the same signal).
    const subagent = typeof input.agent_id === 'string' && input.agent_id.length > 0
    devchat.recordSession({ key, cwd: input.cwd, source: input.source, subagent })
  }
  const subagent = typeof input.agent_id === 'string' && input.agent_id.length > 0
  return subagent ? null : devchat.pluginPathNotice({ root: pluginRoot, version: devchat.pluginVersion(pluginRoot) })
}

/**
 * Injects project guidance, the subject index, and the devchat line at startup, clear, and after a
 * compaction. A compaction also injects the global records the session received, and keeps the
 * merge keys. A startup that finds state keeps it and injects nothing: Codex subagents reuse their
 * parent's session ID.
 */
const guidanceAtStart = (input) => {
  if (typeof input.cwd !== 'string') return null
  const key = sessionKeyOf(input)
  const view = devchat.hookGuidance({ cwd: input.cwd, key })
  if (!view) return null
  // Retention runs on every start after the switch, a resume included.
  pruneStates(join(view.stateDir, 'sessions'))
  devchat.pruneExposures({ stateDir: view.stateDir })
  if (!key || !['startup', 'clear', 'compact'].includes(input.source)) return null
  const { path, digest } = devchat.hookSession({ key })
  if (input.source === 'startup' && existsSync(path)) return null
  const kept = input.source === 'compact' ? readState(path) : newState()
  const mainThread = mainThreadOf(input)
  const work = mainThread ? devchat.hookWork({ cwd: input.cwd }) : null
  const injection = devchat.sessionStartInjection({
    records: view.records, repo: view.repo, lineFor: linesFor({ view, mainThread }), restoreRids: kept.sharedRids, workLine: work && devchat.workLine(work),
  })
  writeState(path, { injectedRids: injection?.rids ?? [], promptPending: true, eventKeys: kept.eventKeys, sharedRids: kept.sharedRids })
  if (!injection) return null
  logExposures({ view, digest, rids: injection.rids })
  return output('SessionStart', injection.text)
}

const sessionStart = (input) => {
  const notice = recordStart(input)
  const guidance = guidanceAtStart(input)
  if (!notice) return guidance
  return output('SessionStart', guidance ? `${guidance.hookSpecificOutput.additionalContext}\n\n${notice}` : notice)
}

/** Prompt-matched guidance, once per session start; later prompts get none. A failed state read or write injects nothing. */
const promptGuidance = ({ input, key, view, mainThread }) => {
  try {
    const { path, digest } = devchat.hookSession({ key })
    const state = readState(path)
    if (!state.promptPending) return null
    const injection = devchat.promptInjection({ records: view.records, repo: view.repo, prompt: input.prompt, excludeRids: state.injectedRids, lineFor: linesFor({ view, mainThread }) })
    writeState(path, {
      ...state,
      injectedRids: [...state.injectedRids, ...(injection?.rids ?? [])],
      promptPending: false,
      sharedRids: unique([...state.sharedRids, ...(injection?.sharedRids ?? [])]),
    })
    if (!injection) return null
    logExposures({ view, digest, rids: injection.rids })
    return injection.text
  } catch (error) {
    process.stderr.write(`devchat hook: no prompt guidance: ${error.message}\n`)
    return null
  }
}

/**
 * Every prompt gets the capture direction. An exact `confirm fg:<rid>` prompt gets only the confirm
 * result, so it neither receives nor uses up prompt guidance; a near miss adds a note for the agent.
 */
const userPrompt = (input) => {
  const key = sessionKeyOf(input)
  if (!key || typeof input.prompt !== 'string' || typeof input.cwd !== 'string') return null
  const view = devchat.hookGuidance({ cwd: input.cwd, key })
  if (!view) return null
  const mainThread = mainThreadOf(input)
  const confirmed = devchat.confirmFromPrompt({ prompt: input.prompt, mainThread, records: view.records, repo: view.repo, stateDir: view.stateDir })
  const parts = confirmed?.exact ? [confirmed.context] : [promptGuidance({ input, key, view, mainThread }), confirmed?.context, captureDirection]
  return output('UserPromptSubmit', parts.filter(Boolean).join('\n\n'), confirmed?.systemMessage ? { systemMessage: confirmed.systemMessage } : {})
}

// A merge's key names the event and the PR as host/owner/repo#number, so its number and URL forms match.
const eventKeyOf = ({ event, origin }) => createHash('sha256').update(`${event.event}\0${origin}#${event.pullRequest.number}`).digest('hex')

/**
 * Injects one block of event-tagged guidance, in a main thread only. A merge that names its PR
 * injects once per PR per session; a queued (`--auto`) merge leaves it pending, and other events
 * inject every time.
 */
const eventGuidance = ({ input, events }) => {
  const key = sessionKeyOf(input)
  if (!key || !mainThreadOf(input)) return null
  const view = devchat.hookGuidance({ cwd: events[0].dir, key })
  if (!view) return null
  const origin = view.repo ? `github.com/${view.repo}` : ''
  // A PR URL or `--repo` outside the directory's repo leaves the project unknown.
  if (events.some(({ repo }) => repo && repo.toLowerCase() !== origin)) return null
  const { path, digest } = devchat.hookSession({ key })
  const state = readState(path)
  const keyed = events.map((event) => ({ ...event, key: event.pullRequest && origin && !event.queuedMerge ? eventKeyOf({ event, origin }) : null }))
  const pending = keyed.filter(({ key: eventKey }, index) => eventKey === null || (!state.eventKeys.includes(eventKey) && keyed.findIndex((other) => other.key === eventKey) === index))
  if (pending.length === 0) return null
  const injection = devchat.eventInjection({
    records: view.records, repo: view.repo, events: unique(pending.map(({ event }) => event)), queuedMerge: pending.some(({ queuedMerge }) => queuedMerge), lineFor: linesFor({ view, mainThread: true }),
  })
  // With nothing tagged, the event records nothing, so a later one can still inject.
  if (!injection) return null
  writeState(path, {
    ...state,
    injectedRids: unique([...state.injectedRids, ...injection.rids]),
    eventKeys: [...state.eventKeys, ...pending.map(({ key: eventKey }) => eventKey).filter(Boolean)],
    sharedRids: unique([...state.sharedRids, ...injection.sharedRids]),
  })
  logExposures({ view, digest, rids: injection.rids })
  return output('PostToolUse', injection.text)
}

// The recognizer runs before any client module loads; most Bash calls stop at it.
const toolUse = async (input) => {
  const events = toolEvents(input)
  if (events.length === 0 || !harness()) return null
  if (harness() === 'codex' ? !codexSucceeded(input.tool_response) : commandFailed(input.tool_response)) return null
  await loadDevchat()
  return eventGuidance({ input, events })
}

const handlers = {
  SessionStart: async (input) => {
    await loadDevchat()
    return sessionStart(input)
  },
  UserPromptSubmit: async (input) => {
    await loadDevchat()
    return userPrompt(input)
  },
  PostToolUse: toolUse,
}

const run = async (input) => {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new Error('stdin is not a JSON object')
  const handler = Object.hasOwn(handlers, input.hook_event_name ?? '') ? handlers[input.hook_event_name] : null
  return handler ? handler(input) : null
}

const skip = (error) => {
  // stderr only: stdout reaches the model's context.
  process.stderr.write(`devchat hook skipped: ${error.message}\n`)
  process.exit(0)
}

// Stay inside the harness's 5 s budget even if stdin never closes.
setTimeout(() => skip(new Error('stdin did not close within 3 s')), 3000).unref()

let stdin = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  stdin += chunk
})
process.stdin.on('end', async () => {
  try {
    const result = await run(JSON.parse(stdin))
    if (result) process.stdout.write(`${JSON.stringify(result)}\n`)
  } catch (error) {
    skip(error)
  }
})
process.stdin.on('error', skip)
