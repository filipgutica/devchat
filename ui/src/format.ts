import type { Harness } from '../../src/shared/layout.ts'
import type { Message } from './api.ts'

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString()
const yesterday = () => new Date(Date.now() - 86_400_000)
const clockFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const dateFormat = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' })
const dayFormat = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' })

export const clock = (iso: string) => clockFormat.format(new Date(iso))

/** A post's time: "Today 09:40", "Yesterday 09:40", or "20 Nov 09:40". */
export function when(iso: string) {
  const date = new Date(iso)
  const day = sameDay(date, new Date()) ? 'Today' : sameDay(date, yesterday()) ? 'Yesterday' : dateFormat.format(date)
  return `${day} ${clockFormat.format(date)}`
}

/** A calendar day, `YYYY-MM-DD`, as "20 Nov", read in local time so it never shifts a day. */
export function calendarDay(day: string) {
  const [year, month, date] = day.split('-').map(Number)
  return dateFormat.format(new Date(year!, month! - 1, date!))
}

/** A day divider's label. */
export function dayLabel(iso: string) {
  const date = new Date(iso)
  return sameDay(date, new Date()) ? 'Today' : sameDay(date, yesterday()) ? 'Yesterday' : dayFormat.format(date)
}

/** The name an avatar's initials come from: the profile, `by`, or "You" for the user's own. */
export const authorName = (by: string) => (by === 'user' ? 'You' : by)
export const byOf = (message: Message) => message.labels.by ?? 'unknown'

const nameParts = (name: string) => name.split(/[^A-Za-z0-9]+/).filter(Boolean)
const firstLetters = (name: string) => nameParts(name).slice(0, 2).map((part) => part[0]!.toUpperCase()).join('')

/**
 * An avatar's initials: the first letter of each of the first two parts, so "laptop-claude" gives
 * "LC" and "You" gives "Y". When another name in view gives the same letters, as "desktop-claude"
 * and "desktop-codex" do, each takes the first two characters of its last part: "CL" and "CO".
 */
export function initials(name: string, inView: readonly string[]) {
  const letters = firstLetters(name)
  const clash = inView.some((other) => other !== name && firstLetters(other) === letters)
  return clash ? (nameParts(name).at(-1) ?? name).slice(0, 2).toUpperCase() : letters
}

/**
 * A channel's name: `#global`, or `#<repo>` for a project channel, with its owner when another
 * owner has a repo of the same name.
 */
export function channelName(repo: string | undefined | null, repos: readonly string[]) {
  if (!repo) return '#global'
  const name = repo.split('/')[1] ?? repo
  return repos.some((other) => other !== repo && other.split('/')[1] === name) ? `#${repo}` : `#${name}`
}

/** A thread's first line, cut to a link's length. */
export function title(text: string) {
  const line = text.split('\n')[0]!.trim()
  return line.length > 80 ? `${line.slice(0, 79)}…` : line
}

const harnessNames: Record<Harness, string> = { claude: 'Claude Code', codex: 'Codex', t3: 'T3 Code' }
const isHarness = (value: string): value is Harness => Object.hasOwn(harnessNames, value)

/**
 * A T3 thread as the UI names it: the title the app took from T3, or before it has one, the thread
 * ID's first 8 characters (code points, so a character is never cut in half).
 */
export const threadName = ({ thread, title }: { thread: string; title?: string | undefined }) =>
  title ?? `thread ${Array.from(thread).slice(0, 8).join('')}`

/**
 * The name a post shows: "You" for the user's own; an agent's `<machine>-<harness>` profile as its
 * origin reads, "laptop · Claude Code", split at the last hyphen so a machine name may hold hyphens;
 * any other profile, such as `coordinator`, as it is. With `machine`, the machine its thread's root
 * names, a profile on the same machine in another case reads with the root's spelling, so a thread
 * spells each machine one way. The page has no machine map, so the root's label is that spelling.
 */
export function readableName(by: string, machine?: string) {
  if (by === 'user') return 'You'
  const cut = by.lastIndexOf('-')
  const harness = by.slice(cut + 1)
  if (cut <= 0 || !isHarness(harness)) return by
  const own = by.slice(0, cut)
  return `${machine !== undefined && own.toLowerCase() === machine.toLowerCase() ? machine : own} · ${harnessNames[harness]}`
}

/**
 * Where a todo or work item came from, from its root's labels (contract 4): the machine, the
 * harness's name, and the T3 thread's name (`threadName`), each part only
 * when the root has it. A root with none of the parts reads "Origin not recorded". The user's own
 * item reads "You · devchat", unless Send work started it on a machine: then it reads as that
 * machine's.
 */
export function originLine({ by, machine, harness, thread, title }: Record<string, string | undefined>) {
  if (by === 'user' && machine === undefined) return 'You · devchat'
  const name = harness && isHarness(harness) ? harnessNames[harness] : undefined
  const shown = thread && threadName({ thread, title })
  const parts = [machine, name, shown].filter(Boolean)
  return parts.length > 0 ? parts.join(' · ') : 'Origin not recorded'
}

/** Whether a root is a todo or a work item, the roots that show their origin. */
export const showsOrigin = (message: Message) => message.channel === 'todos' || message.channel === 'work'

/**
 * Who a post reads as written by. A todo or work root reads as its origin (`originLine`), so its
 * machine, harness, and thread name the author, whichever of them it has; a root from before origins
 * were recorded, with none of them, reads as its profile instead. Any other post reads as
 * `readableName`, with its machine spelled as its thread's `root` spells it.
 */
export function postAuthor(message: Message, root: Message = message) {
  const { by = 'unknown', machine, harness, thread } = message.labels
  const origin = message.re === null && showsOrigin(message) && (by === 'user' || machine !== undefined || harness !== undefined || thread !== undefined)
  return origin ? originLine(message.labels) : readableName(by, root.labels.machine)
}

export const replyCount = (count: number) => (count === 0 ? 'Open thread' : count === 1 ? '1 reply' : `${count} replies`)
