// The shell-command recognizer of devchat's guidance hook: which successful Bash calls stand for
// the events `pr-merged` (gh pr merge, gh stack merge), `pr-created` (gh pr create), and the event
// a `devchat guide get --event <event>` names. Ported from Field Guide's hook unchanged except for
// the retrieve command, and copied from Field Guide at filip-stack a11347b2; each copy is marked for
// fallow's duplicate check. Pure: it loads no module beyond Node's own.

import { basename, resolve } from 'node:path'

// The two command substitutions the hook reads past: `$(cat <<'EOF'` with its body up to the
// first delimiter line and a `)` on the next, and a one-line `$(…)` with no quotes, parentheses,
// expansions, redirects, or separators. Each becomes the word `$_`, which is never a literal
// path or PR; any other heredoc, substitution, or backtick makes the command unrecognized.
// fallow-ignore-next-line code-duplication
const heredocSubstitution = /\$\([^\S\n]*cat[^\S\n]+<<[^\S\n]*(['"]?)([A-Za-z_]\w*)\1[^\S\n]*\n(?:(?!\2\n)[^\n]*\n)*\2\n[^\S\n]*\)/gu
const plainSubstitution = /\$\([^'"()`$<>;&|\n]*\)/gu
// One separator run or one word. A word joins plain characters, escapes, quoted spans, and a
// redirect's `>&`, so `echo "gh pr merge"` has the words `echo` and `gh pr merge`. A parenthesis
// matches neither, so a subshell stops the scan.
const shellToken = /[^\S\n]*(?:(?<separator>[;&|\n][;&|\s]*)|(?<word>(?:'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S]|[<>]&|[^\s'"\\;&|()])+))/uy
const unquote = (word) => word.replace(
  /'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|\\([\s\S])/gu,
  (_, single, double, escaped) => single ?? double?.replace(/\\([\s\S])/gu, '$1') ?? escaped,
)

/**
 * Splits a shell command into simple commands, each with its unquoted words and the separator
 * after it without whitespace ('' for a newline, null at the end). Returns null for text it
 * cannot split, including a comment and any substitution it does not read past. This recognizes
 * commands; it is not a shell parser.
 */
const simpleCommands = (command) => {
  const text = command.replace(heredocSubstitution, '$$_').replace(plainSubstitution, '$$_')
  if (/<<|\$\(|`/u.test(text)) return null
  const commands = [{ words: [], next: null }]
  let end = 0
  shellToken.lastIndex = 0
  for (let match = shellToken.exec(text); match; match = shellToken.exec(text)) {
    end = shellToken.lastIndex
    if (match.groups.word?.startsWith('#')) return null
    if (match.groups.word !== undefined) commands.at(-1).words.push(unquote(match.groups.word))
    else {
      commands.at(-1).next = match.groups.separator.replace(/\s/gu, '')
      commands.push({ words: [], next: null })
    }
  }
  if (text.slice(end).trim() !== '') return null
  // A trailing newline or `;` ends the command; a trailing `&` stays and fails the `&&` check.
  if (commands.at(-1).words.length === 0 && commands.length > 1) {
    commands.pop()
    if (['', ';'].includes(commands.at(-1).next)) commands.at(-1).next = null
  }
  return commands.filter(({ words }) => words.length > 0)
}

// Drops leading `NAME=value` assignments and `env` or `command` prefixes.
const withoutPrefixes = (words) => {
  const start = words.findIndex((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/u.test(word) && !['env', 'command'].includes(basename(word)))
  return start < 0 ? [] : words.slice(start)
}

// Returns the script of `bash -c '…'`, `zsh -i -c '…'`, and similar wrappers, or null. Every word
// before the script must be an option, and none may be `-n` or `-o`, which can stop it running.
const wrappedScript = (command) => {
  if (!['sh', 'bash', 'zsh'].includes(basename(command[0] ?? ''))) return null
  const script = command.findIndex((word, index) => index > 0 && !word.startsWith('-'))
  const options = command.slice(1, script)
  if (script < 0 || !options.some((word) => /^-[A-Za-z]*c/u.test(word)) || options.some((word) => /^-[A-Za-z]*[no]/u.test(word))) return null
  return command[script]
}

// A path the hook can resolve without the shell: no expansion, globbing, or `cd -`.
const literalPath = (word) => word !== undefined && !/^[-~]|[$*?[\]{}]/u.test(word)

// Only `cd <literal path> &&` changes the directory; any other `cd`, `pushd`, or `popd` makes it unknown.
const directoryAfter = ({ command, next, dir }) => {
  if (!['cd', 'pushd', 'popd'].includes(command[0])) return dir
  const literal = command[0] === 'cd' && command.length === 2 && next === '&&' && literalPath(command[1])
  return dir !== null && literal ? resolve(dir, command[1]) : null
}

/**
 * Lists a script's simple commands with the directory each runs in, opening shell wrappers one
 * level. A wrapper's last command takes the wrapper's separator, because its exit status is the
 * wrapper's. A wrapper's `cd` stays inside the wrapper; an unknown directory is null.
 */
const chainOf = ({ script, cwd, nested = false }) => {
  const commands = simpleCommands(script)
  if (commands === null) return null
  const chain = []
  let dir = cwd
  for (const { words, next } of commands) {
    const command = withoutPrefixes(words)
    const inner = nested ? null : wrappedScript(command)
    if (inner !== null) {
      const innerChain = chainOf({ script: inner, cwd: dir, nested: true })
      if (!innerChain?.length) return null
      innerChain.at(-1).next ??= next
      chain.push(...innerChain)
      continue
    }
    chain.push({ command, next, dir })
    dir = directoryAfter({ command, next, dir })
  }
  return chain
}

// A cheap check that runs before any parsing: every recognized command names gh or devchat.
const mayNameEvent = /\bgh\b|devchat/u
// The `devchat` shim on PATH, or the launcher or script run directly.
// fallow-ignore-next-line code-duplication
const devchatCommand = /^devchat(?:\.sh|\.mjs)?$/u
const ghEvents = new Map([['pr merge', 'pr-merged'], ['stack merge', 'pr-merged'], ['pr create', 'pr-created']])
// Help, a dry run, a browser form, and turning off auto-merge create or merge nothing.
const nonActions = ['--help', '-h', '--dry-run', '--web', '-w', '--disable-auto']
const pullRequestUrl = /^https?:\/\/([^/\s]+\/[^/\s]+\/[^/\s]+)\/pull\/(\d+)(?:[/?#]\S*)?$/u

// The `gh pr merge` options that take a separate value, from `gh pr merge --help`.
const valueOptions = ['-A', '--author-email', '-b', '--body', '-F', '--body-file', '--match-head-commit', '-t', '--subject', '-R', '--repo']

// The positional PR of a `gh pr merge` by number or URL; null for the current branch.
const positionalOf = (words) => words.slice(3).find((word, index, rest) => !word.startsWith('-') && !valueOptions.includes(rest[index - 1]))
const pullRequestOf = (words) => {
  const target = positionalOf(words) ?? ''
  const url = pullRequestUrl.exec(target)
  if (url) return { repo: url[1], number: url[2] }
  return /^#?\d+$/u.test(target) ? { repo: null, number: target.replace(/^#/u, '') } : null
}

// The `-R`, `--repo`, or `--repo=` value as host/owner/repo, or null.
const repoFlagOf = (words) => {
  const index = words.findIndex((word) => word === '-R' || word === '--repo')
  const repo = index >= 0 ? words[index + 1] : words.find((word) => word.startsWith('--repo='))?.slice('--repo='.length)
  return repo === undefined ? null : repo.split('/').length === 2 ? `github.com/${repo}` : repo
}

// Option spellings the hook does not read: a short-option cluster or attached value that includes
// a value option, and `--flag=value` for a flag that takes no value.
const unreadOption = (word) => (/^-[^-]./u.test(word) && /[AFRbt]/u.test(word.slice(1)))
  || (/^--[^=]+=/u.test(word) && !valueOptions.includes(word.slice(0, word.indexOf('='))))

const ghEventFor = ({ command, dir }) => {
  const event = ghEvents.get(command.slice(1, 3).join(' '))
  if (!event || command.some(unreadOption)) return null
  const merge = command[1] === 'pr' && event === 'pr-merged'
  // A substitution or variable in the PR position can name another PR or repository.
  if (merge && positionalOf(command)?.includes('$')) return null
  const pullRequest = merge ? pullRequestOf(command) : null
  const repo = pullRequest?.repo ?? repoFlagOf(command)
  return { event, dir, repo, pullRequest, queuedMerge: event === 'pr-merged' && command.includes('--auto') }
}

// A retrieve has no PR: the agent asked for that output, so it gets the tagged lines every time.
// fallow-ignore-next-line code-duplication
const retrieveEventFor = ({ command, dir }) => {
  // devchat runs directly, or as a node, sh, or bash script; elsewhere it is only an argument.
  const script = devchatCommand.test(basename(command[0])) ? 0
    : ['node', 'sh', 'bash'].includes(basename(command[0])) && /^devchat\.(?:sh|mjs)$/u.test(basename(command[1] ?? '')) ? 1 : -1
  if (script < 0 || command[script + 1] !== 'guide' || command[script + 2] !== 'get') return null
  const event = command.includes('--event') ? command[command.indexOf('--event') + 1] : undefined
  return typeof event === 'string' ? { event, dir, pullRequest: null, queuedMerge: false } : null
}

// Returns the event a simple command stands for, or null.
const eventFor = ({ command, dir }) => {
  if (command.length === 0 || command.some((word) => nonActions.includes(word))) return null
  return basename(command[0]) === 'gh' ? ghEventFor({ command, dir }) : retrieveEventFor({ command, dir })
}

/**
 * Lists the events in a PostToolUse Bash call that a zero exit proves ran and
 * succeeded: no `||` anywhere, and only `&&` after the event's command. Returns none when the
 * events' repository is unknown or differs. Loads no module.
 */
// fallow-ignore-next-line code-duplication
export const toolEvents = (input) => {
  const command = input.tool_input?.command
  if (typeof command !== 'string' || typeof input.cwd !== 'string' || !mayNameEvent.test(command)) return []
  // A background command returns when it starts, so its result proves nothing.
  if (input.tool_input.run_in_background === true || input.tool_response?.backgroundTaskId !== undefined) return []
  // GH_REPO and GH_HOST change the repository gh acts on.
  if (/\bGH_(?:REPO|HOST)=/u.test(command)) return []
  const chain = chainOf({ script: command, cwd: input.cwd }) ?? []
  if (chain.some(({ next }) => next === '||')) return []
  const events = chain
    .map((entry, index) => (chain.slice(index).every(({ next }) => next === '&&' || next === null) ? eventFor(entry) : null))
    .filter(Boolean)
  return events.every(({ dir }) => dir !== null && dir === events[0].dir) ? events : []
}

// Claude reports failures as PostToolUseFailure; these checks cover the other result shapes.
// fallow-ignore-next-line code-duplication
export const commandFailed = (response) => {
  if (typeof response === 'string') return /^(?:Exit code:|Process exited with code) *[1-9]/mu.test(response)
  if (!response || typeof response !== 'object') return false
  return response.interrupted === true || response.is_error === true || response.isError === true
    || [response.exit_code, response.exitCode].some((code) => typeof code === 'number' && code !== 0)
    || (typeof response.error === 'string' && response.error.length > 0)
}

// Codex sends a failed command to PostToolUse too, with a response of any type, so a Codex event
// needs a zero exit: the first exit line of the output text, which precedes the command's own
// output, or a numeric exit code field.
export const codexSucceeded = (response) => (typeof response === 'string'
  ? /^(?:Exit code:|Process exited with code) *(\d+)/mu.exec(response)?.[1] === '0'
  : [response?.exit_code, response?.exitCode, response?.metadata?.exit_code].includes(0))
