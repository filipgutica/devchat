// What devchat's guidance hook injects (release 3, R3.2), ported from Field Guide's hook: the same
// selection, budgets, and headers, over the snapshot's guidance and this machine's local store.
// Two changes from Field Guide: a line carries no trigger marker, since triggers are board labels
// and a label reaches hook output only as its subject (spec §6); and `[confirmed]` comes only from
// `authority.json`, through `lineRenderer`. Every function here takes the records it reads.
// `isMainThread` repeats Field Guide's, copied from Field Guide at filip-stack a11347b2.

import { closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { confirmEntry, isConfirmed, readAuthority } from './devchat-authority.mjs'
import { applicableGuidance, eventTagged, fitWholeRecords, isProject, matchRid, newestFirst, promptQuery, rankGuidance } from './devchat-guide.mjs'
import { printable } from './devchat.mjs'

const byteLength = (value) => Buffer.byteLength(value, 'utf8')

/** The events the hook acts on. A header names only these, never a label or a command's words. */
const hookEvents = ['handoff', 'pr-created', 'pr-merged']

// fallow-ignore-next-line code-duplication
const delegateThreadPrefixes = ['thread:delegated-task:', 'mcp:launch:']

/**
 * Field Guide's `isMainThread`: a hook input with no `agent_id`, outside a T3 Code delegate thread
 * (a `T3CODE_THREAD_ID` with a delegate prefix). Only a main thread sees `[confirmed]`, the devchat
 * line, and event guidance, and only its prompt can confirm.
 */
export const isMainThread = ({ agentId, env }) => !(typeof agentId === 'string' && agentId.length > 0)
  && !delegateThreadPrefixes.some((prefix) => (env.T3CODE_THREAD_ID ?? '').startsWith(prefix))

// Stored text never reads as the marker: every `[confirmed]`, in any case, gets a backslash.
const unmarked = (value) => value.replace(/\[(confirmed)\]/giu, '\\[$1]')

/**
 * Renders one guidance line: `- `, `[confirmed] ` when the caller says so, `[<subject>] `, then
 * the text on one line with every control and line-breaking character escaped. A subject or text
 * holding the marker, and text that starts with `[`, get a backslash.
 */
const injectionLine = ({ record, confirmed }) => {
  const subject = unmarked(`[${printable(record.labels.subject, 128)}]`)
  const text = unmarked(printable(record.text, 400)).replace(/^\[/u, '\\[')
  return `- ${confirmed ? '[confirmed] ' : ''}${subject} ${text}`
}

/**
 * The line renderer for one hook run: `[confirmed]` only in a main thread, only when `isConfirmed`
 * holds for an entry in `authority.json` as it is now. A malformed file confirms nothing.
 */
export const lineRenderer = ({ mainThread, stateDir }) => {
  const entries = mainThread ? readAuthority(stateDir).entries ?? [] : []
  return (record) => injectionLine({ record, confirmed: mainThread && isConfirmed({ record, entries }) })
}

/**
 * Fits whole lines after `header` within the budget, measured as the JSON array of the lines, an
 * upper bound on the rendered bytes. Returns the injected rids, the global ones among them, and the
 * text, which is null when no line fits.
 */
const fitLines = ({ header, candidates, lineFor, maxRecords, maxBytes }) => {
  // Each record keeps its own line through fitting: two records can render the same line.
  const { records: fitted } = fitWholeRecords({
    records: candidates.map((record) => ({ record, line: lineFor(record) })), measure: ({ line }) => line, maxRecords, maxBytes: maxBytes - byteLength(header),
  })
  return {
    rids: fitted.map(({ record }) => record.rid),
    sharedRids: fitted.filter(({ record }) => !isProject(record)).map(({ record }) => record.rid),
    text: fitted.length > 0 ? [header, ...fitted.map(({ line }) => line)].join('\n') : null,
  }
}

const indexPrefix = 'Other stored Field Guide subjects: '
const indexSuffix = '. Retrieve one with `devchat guide get --subject <subject>` when the task touches it.'
const moreText = (count) => (count > 0 ? ` and ${count} more` : '')

// The subject index and the devchat line, in 1 KB together.
const indexSection = ({ subjects, workLine }) => {
  const lineRoom = workLine === null ? 0 : byteLength(workLine) + 1
  const fitted = fitWholeRecords({ records: subjects, maxRecords: 64, maxBytes: 1024 - lineRoom - byteLength(`${indexPrefix}${moreText(subjects.length)}${indexSuffix}`) })
  const lines = [
    ...(subjects.length > 0 ? [`${indexPrefix}${fitted.records.join(', ')}${moreText(fitted.omittedCount)}${indexSuffix}`] : []),
    ...(workLine === null ? [] : [workLine]),
  ]
  return lines.length > 0 ? lines.join('\n') : null
}

/**
 * Session-start context: this repo's project records, newest first, then the global records the
 * session received before a compaction (`restoreRids`), 8 records in 1.5 KB; then the subjects of
 * every other applicable record and the devchat line. Null when there is nothing to say.
 */
export const sessionStartInjection = ({ records, repo, lineFor, restoreRids = [], workLine = null }) => {
  const applicable = applicableGuidance({ records, repo })
  const project = applicable.filter(isProject).sort(newestFirst)
  // Retired records are not applicable, so a restored record has its current text and state.
  const restored = applicable.filter((record) => !isProject(record) && restoreRids.includes(record.rid)).sort(newestFirst)
  const header = restored.length > 0
    ? 'Field Guide: stored user guidance for this repository, and shared guidance this session received before compaction. Follow it when it applies.'
    : 'Field Guide: stored user guidance for this repository. Follow it when it applies.'
  const injected = fitLines({ header, candidates: [...project, ...restored], lineFor, maxRecords: 8, maxBytes: 1536 })
  const subjects = [...new Set(applicable.filter(({ rid }) => !injected.rids.includes(rid)).map(({ labels }) => labels.subject))].sort()
  const sections = [injected.text, indexSection({ subjects, workLine })].filter(Boolean)
  return sections.length > 0 ? { rids: injected.rids, text: sections.join('\n\n') } : null
}

/** Up to three applicable records that match the prompt's terms and were not injected yet, in 2 KB. Null when none. */
export const promptInjection = ({ records, repo, prompt, excludeRids, lineFor }) => {
  const query = promptQuery(prompt)
  if (query.length === 0) return null
  const candidates = rankGuidance({ records, repo, query }).filter(({ rid }) => !excludeRids.includes(rid))
  const header = 'Field Guide: stored user guidance that may apply to this request. Follow it when it applies.'
  const injected = fitLines({ header, candidates, lineFor, maxRecords: 3, maxBytes: 2048 })
  return injected.text === null ? null : injected
}

/**
 * Up to three applicable records tagged with any of `events`, project first, in 1.5 KB.
 * `queuedMerge` adds that an `--auto` merge may only be queued. Null when nothing is tagged.
 */
export const eventInjection = ({ records, repo, events, queuedMerge = false, lineFor }) => {
  const known = events.filter((event) => hookEvents.includes(event))
  if (known.length === 0) return null
  const queued = queuedMerge ? ' The merge used --auto, so it may only be queued: confirm the PR merged before acting on this guidance.' : ''
  const header = `Field Guide: stored user guidance tagged ${known.map((event) => `[${event}]`).join(' or ')}. Follow it when it applies.${queued}`
  const injected = fitLines({ header, candidates: eventTagged({ records, repo, events: known }), lineFor, maxRecords: 3, maxBytes: 1536 })
  return injected.text === null ? null : injected
}

const counted = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`

/**
 * The devchat line, at most 200 bytes: this checkout's open work items and the messages waiting for
 * an answer (on a work item or a message root), naming the oldest by its rid when `oldest` holds one
 * (`hookWork` checks it) and it fits. `devchat work show` reads either kind; `devchat work start`
 * lists every waiting one. Null when nothing is open or waiting.
 */
export const workLine = ({ open, pending, oldest }) => {
  if (open === 0 && pending === 0) return null
  const head = `devchat: ${counted(open, 'open work item')} in this repo.`
  if (pending === 0) return head
  const waiting = `${counted(pending, 'message')} from devchat for this repo`
  const named = `${head} ${waiting}: devchat work show ${oldest}${pending > 1 ? '; the rest show when you start work' : ''}`
  return oldest !== null && byteLength(named) <= 200 ? named : `${head} ${waiting}: ${pending === 1 ? 'it shows' : 'they show'} when you start work`
}

const confirmPromptPattern = /^confirm fg:(\S+)$/u
const notConfirmed = (reason) => {
  const text = `Field Guide: nothing confirmed; ${reason}.`
  return { exact: true, systemMessage: text, context: text }
}

// Why the first visible copy of the named rid cannot be confirmed here, or null. Only a record
// this checkout's guidance shows can be confirmed: active, and global or of this repo.
const confirmRefusal = ({ record, records, repo }) => {
  if (record.labels.state !== 'active' || record.labels.act === undefined) return 'that guidance is not active, so it cannot be confirmed'
  return applicableGuidance({ records, repo }).includes(record) ? null : 'that guidance does not apply in this checkout'
}

/**
 * Handles a prompt that mentions `confirm fg:` (spec §6). A trimmed prompt that is exactly
 * `confirm fg:<rid or prefix>`, in a main thread, confirms the one rid it names when that rid's
 * first visible copy is active and applies in this checkout (`repo`): it writes one `authority.json` entry and renders the record's line
 * through `lineRenderer`, as every injection does. Anything else confirms nothing and says why. A
 * near miss, such as a pasted report, only tells the agent. Returns null for any other prompt.
 */
export const confirmFromPrompt = ({ prompt, mainThread, records, repo, stateDir }) => {
  const reference = confirmPromptPattern.exec(prompt.trim())?.[1]
  if (reference === undefined) {
    if (!/confirm fg:/iu.test(prompt) || !mainThread) return null
    return { exact: false, context: 'Field Guide: nothing confirmed; a confirmation is a prompt that is exactly `confirm fg:<rid>`, typed by the user' }
  }
  if (!mainThread) return notConfirmed('only a prompt the user types in a main thread can confirm guidance')
  const { entries, problem } = readAuthority(stateDir)
  if (problem) return notConfirmed(problem)
  const match = matchRid({ prefix: reference, records })
  if (match.problem) return notConfirmed(match.problem)
  const [record] = match.found
  const refusal = confirmRefusal({ record, records, repo })
  if (refusal) return notConfirmed(refusal)
  if (isConfirmed({ record, entries })) return { exact: true, systemMessage: `Field Guide: already confirmed ${record.rid}`, context: `Field Guide: already confirmed ${record.rid}` }
  confirmEntry({ stateDir, entries, record })
  // A fresh renderer reads the file back, so the acknowledgment shows the marker only when the entry is on disk.
  const line = lineRenderer({ mainThread, stateDir })(record)
  return {
    exact: true,
    systemMessage: `Field Guide confirmed ${record.rid}`,
    context: `Field Guide: the user confirmed this guidance with an exact confirm prompt, so it now carries the [confirmed] marker:\n${line}\nAcknowledge the confirmation in one line. The prompt asks for nothing else.`,
  }
}

// Exposures (spec §3): one line per injected record, kept 7 days, for release 4's outcome signal.
const exposuresDir = (stateDir) => join(stateDir, 'exposures')
const exposureName = /^(\d{4}-\d{2}-\d{2})\.jsonl$/u
const dayOf = (time) => time.toISOString().slice(0, 10)
// A symbolic link would send the log, or its pruning, elsewhere.
const isLocalDirectory = (dir) => {
  try {
    return lstatSync(dir).isDirectory()
  } catch {
    return false
  }
}

/**
 * Appends `{v, s, at, rid, repo}` for each injected rid to today's `exposures/<UTC date>.jsonl`
 * (mode 600, in a directory of mode 700): `s` is the session record's digest, `repo` the trusted
 * starting repo, `work` for a work session while the work lanes are open, or `-`. No prompt,
 * directory, session ID, or record text.
 */
export const appendExposures = ({ stateDir, digest, rids, repo, now = new Date() }) => {
  if (rids.length === 0) return
  const dir = exposuresDir(stateDir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!isLocalDirectory(dir)) throw new Error('exposures must be a local directory')
  const at = now.toISOString()
  const lines = rids.map((rid) => `${JSON.stringify({ v: 1, s: digest, at, rid, repo: repo ?? '-' })}\n`).join('')
  const descriptor = openSync(join(dir, `${dayOf(now)}.jsonl`), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
  try {
    writeSync(descriptor, lines)
  } finally {
    closeSync(descriptor)
  }
}

/**
 * Deletes each `YYYY-MM-DD.jsonl` file dated more than 7 days before today (UTC); other names stay.
 * An `exposures` that is missing, a symbolic link, or not a directory prunes nothing.
 */
export const pruneExposures = ({ stateDir, now = new Date() }) => {
  const dir = exposuresDir(stateDir)
  if (!isLocalDirectory(dir)) return
  const cutoff = dayOf(new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000))
  let names
  try {
    names = readdirSync(dir)
  } catch {
    // An unreadable directory prunes nothing and must not stop the injection.
    return
  }
  for (const name of names) {
    const day = exposureName.exec(name)?.[1]
    if (day === undefined || day >= cutoff) continue
    try {
      if (lstatSync(join(dir, name)).isFile()) unlinkSync(join(dir, name))
    } catch {
      // Another session may remove it first; pruning is best effort.
    }
  }
}
