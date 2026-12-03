// The cases the Field Guide oracle covers. `record.mjs` runs them through Field Guide's real CLI
// and hook; guide.test.mjs, hook.test.mjs, and migrate.test.mjs run them through devchat and
// compare with the recordings. Each recording keeps the inputs it was made from, and each test
// asserts they equal these, so a case edited here without a new recording fails.

/** The owner of the hook tests' two checkouts, `tools` (here) and `notes` (elsewhere). */
export const owner = 'example-owner'

/** guide.test.mjs: capture sequences whose promotion states devchat must match. */
export const promotionCases = {
  'a project record: a repeated source counts once, a second source promotes it': [
    { learning: 'Verify keyboard behavior.', source: 'turn-1' },
    { learning: 'Verify keyboard behavior.', source: 'turn-1' },
    { learning: ' verify   keyboard behavior! ', source: 'turn-2' },
  ],
  'manual notes never count': [
    { learning: 'Keep helpers small.', source: 'local note one', manual: true },
    { learning: 'Keep helpers small.', source: 'local note two', manual: true },
  ],
  'a generic shared record needs sources in two repos': [
    { learning: 'Keep PR descriptions concise.', scope: 'shared', source: 'turn-1', generic: true },
    { learning: 'Keep PR descriptions concise.', scope: 'shared', source: 'turn-2', generic: true },
    { learning: 'Keep PR descriptions concise.', scope: 'shared', source: 'turn-3', repo: 'two' },
  ],
  'a shared record that is not generic stays a candidate': [
    { learning: 'Name branches by issue.', scope: 'shared', source: 'turn-1' },
    { learning: 'Name branches by issue.', scope: 'shared', source: 'turn-2', repo: 'two' },
  ],
  'an explicit capture is active at once': [
    { learning: 'Run the linter first.', source: 'turn-1', explicit: true },
  ],
  'a refining capture stays a candidate, unless it is explicit': [
    { learning: 'Extract every helper.', source: 'turn-1', explicit: true },
    { learning: 'Extract helpers used twice.', source: 'turn-2', relationship: 'refines', target: 0 },
    { learning: 'Keep single-use code inline.', source: 'turn-3', relationship: 'contradicts', target: 0, explicit: true },
  ],
}

/** guide.test.mjs: a capture in the repo whose origin is mixed case. */
export const mixedCaseSteps = [{ learning: 'Verify keyboard behavior.', source: 'turn-1', repo: 'mixed' }]

/** guide.test.mjs: the ranking store, all explicit captures in repo `one`, and the retrievals. */
export const rankingCaptures = [
  { learning: 'Run the keyboard tests before a release.', subject: 'testing', linked: ['release'] },
  { learning: 'Tag each release from main.', subject: 'release' },
  { learning: 'Check keyboard focus order in dialogs.', subject: 'accessibility' },
  { learning: 'Prefer small keyboard handlers in dialogs.', subject: 'components', scope: 'shared' },
  { learning: 'Run the keyboard tests before a release.', subject: 'testing', scope: 'shared' },
]
export const rankingQueries = [['testing', undefined], ['accessibility', 'keyboard dialogs'], ['nothing', 'keyboard dialogs release']]

/**
 * hook.test.mjs: one Field Guide store, about 24 captures in two github.com repos, with project and
 * global records, a global copy of a project learning, linked subjects, all three triggers, a
 * candidate, and a retired record (withdrawn after capture). `cwd: 'elsewhere'` captures in `notes`.
 */
export const selectionCaptures = [
  ...Array.from({ length: 10 }, (_, index) => ({ subject: `project-${index % 4}`, text: `Project rule ${index}: check the release notes and the keyboard tests.` })),
  { subject: 'git-branching', text: 'Delete the branch after the release merge.', trigger: 'pr-merged' },
  { subject: 'review', text: 'Ask for review after the release checklist passes.', trigger: 'pr-created', linked: ['release'] },
  { scope: 'shared', subject: 'release', text: 'Tag each release from main after the keyboard tests.' },
  { scope: 'shared', subject: 'handoff', text: 'Write a handoff note with the open questions.', trigger: 'handoff' },
  { scope: 'shared', subject: 'pr-merge', text: 'Delete the remote branch once the release merge lands.', trigger: 'pr-merged' },
  { scope: 'shared', subject: 'project-1', text: 'Project rule 1: check the release notes and the keyboard tests.' },
  { scope: 'shared', subject: 'testing', text: 'Run the keyboard tests before each release.' },
  { scope: 'shared', subject: 'dialogs', text: 'Keep keyboard focus inside a dialog.' },
  { scope: 'shared', subject: 'naming', text: 'Name branches after the issue they close.', explicit: false },
  { scope: 'shared', subject: 'retired', text: 'Squash every release merge.' },
  { cwd: 'elsewhere', subject: 'notes', text: 'Notes rule: keep release notes short.' },
  { cwd: 'elsewhere', subject: 'notes', text: 'Notes rule: link the keyboard tests.', trigger: 'pr-merged' },
  { cwd: 'elsewhere', subject: 'notes-review', text: 'Notes review waits for the release.' },
  { scope: 'shared', subject: 'commits', text: 'Write each commit message for the release log.', trigger: 'handoff' },
]

/**
 * hook.test.mjs T3: the hook events in order, each in the `here` checkout. A step with `compare`
 * is asserted under that name; the others only advance both hooks' session state. A `retrieve`
 * step runs each plugin's handoff retrieve command as the Bash call.
 */
export const selectionSteps = [
  { compare: 'startup', event: 'SessionStart', key: 'main' },
  ...['check the release notes before tagging', 'keyboard focus in the dialog', 'tests and branches for the release'].flatMap((text, index) => [
    { event: 'SessionStart', key: `prompt-${index}` },
    { compare: `first prompt ${index}`, event: 'UserPromptSubmit', key: `prompt-${index}`, text },
  ]),
  { compare: 'gh pr merge', event: 'PostToolUse', key: 'main', command: 'gh pr merge 5' },
  { compare: 'gh pr create', event: 'PostToolUse', key: 'main', command: 'gh pr create --fill' },
  { compare: 'handoff retrieve', event: 'PostToolUse', key: 'main', command: '', retrieve: true },
  { event: 'UserPromptSubmit', key: 'main', text: 'write a handoff note with the open questions' },
  { compare: 'compaction', event: 'SessionStart', key: 'main', source: 'compact' },
]

/** hook.test.mjs T4: Bash calls as the agent runs them; `RETRIEVE` stands for each plugin's handoff retrieve command. */
export const commandCorpus = ({ here, elsewhere }) => [
  'gh pr merge 5', 'gh pr merge 5', 'gh pr merge #5', `gh pr merge https://github.com/${owner}/tools/pull/5`, 'gh pr merge 6 --squash --delete-branch',
  'gh pr merge 7 --auto', 'gh pr merge 7', `gh pr merge 8 --repo ${owner}/tools`, 'gh pr merge 9 --repo other-owner/service', `gh pr merge https://github.com/other-owner/service/pull/9`,
  'gh pr merge', 'gh stack merge', 'gh pr create --fill', 'gh pr create --title "x" --body "y"', 'gh pr merge 10 --help', 'gh pr create --web', 'gh pr merge 11 --dry-run',
  `bash -c 'gh pr merge 12'`, `zsh -i -c "gh pr merge 13"`, `sh -n -c 'gh pr merge 14'`, `cd ${here} && gh pr merge 15`, `cd ${elsewhere} && gh pr merge 16`, 'cd - && gh pr merge 17',
  'gh pr merge 18 || true', 'gh pr merge 19 && echo done', 'echo start; gh pr merge 20', 'gh pr merge 21; echo after', 'gh pr merge 22 &', 'echo "gh pr merge 23"',
  'GH_REPO=other-owner/service gh pr merge 24', 'env GH_HOST=example.com gh pr merge 25', 'gh pr merge $(cat number.txt)', 'gh pr merge 26 # merged', 'git status',
  `gh pr create --body "$(cat <<'EOF'\nBody text.\nEOF\n)"`, 'RETRIEVE', 'RETRIEVE', 'command gh pr merge 27', 'gh pr merge -R other-owner/service 28', 'gh pr create && gh pr merge 29',
]

/** hook.test.mjs T4: the corpus with its tool responses, then three responses that are not a plain success. */
export const corpusCases = (paths) => [
  ...commandCorpus(paths).map((command) => ({ command, response: { stdout: '', interrupted: false } })),
  { command: 'gh pr merge 30', response: { stdout: '', is_error: true } },
  { command: 'gh pr merge 31', response: { stdout: '', interrupted: true } },
  { command: 'gh pr merge 32', response: { stdout: '', backgroundTaskId: 'b1' } },
]

/** The placeholders recordings use for the hook tests' scratch checkouts. */
export const recordedPaths = { here: '<here>', elsewhere: '<elsewhere>' }

/** migrate.test.mjs M0: two captures in a repo at `git@github.com:Example-Owner/Tools.git`; the first gets two triggers. */
export const storeCaptures = [
  { scope: 'shared', learning: 'Run the tests before you open a pull request.', explicitPreference: true },
  { scope: 'project', learning: 'Name the migration in the release notes.' },
]
export const storeTriggers = 'pr-merged,handoff'

/**
 * migrate-board.test.mjs M12, the rollback drill (R3.4c): three shared records in the old store, a
 * kept one and two a merge joins, as Field Guide captures them. After the switch devchat retires
 * both records, keeps a project capture for a repo off the allowlist on this machine, and holds a
 * shared capture in outbox/guide/. `admin export --rollback` then prints these two submissions and
 * a withdrawal of each of the three sources, and `record.mjs` runs them, in that command form, with
 * Field Guide's CLI against a copy of the old store.
 */
export const drillRepo = 'other-owner/thing'
export const drillStore = [
  { scope: 'shared', learning: 'Run the drill before you switch a machine.', explicitPreference: true },
  { scope: 'shared', learning: 'Keep the old store until the drill passes.', explicitPreference: true },
  { scope: 'shared', learning: 'Copy the old store before a drill.', explicitPreference: true },
]
const drillEvidence = { summary: 'Replayed from devchat by its rollback list.', pointers: [{ kind: 'manual', sourceLabel: 'devchat-rollback' }] }
export const drillSubmissions = [
  {
    where: drillRepo,
    input: { schemaVersion: 1, decision: 'capture', confidence: 'high', scope: 'project', subjectKey: 'testing', learning: 'Name the drill in the handoff.', explicitPreference: true, evidence: drillEvidence },
  },
  {
    where: 'shared',
    input: { schemaVersion: 1, decision: 'capture', confidence: 'high', scope: 'shared', subjectKey: 'testing', learning: 'Queue a capture while the board is away.', evidence: drillEvidence },
  },
]
/** The input of a `retire` line: Field Guide's withdrawal of one source. */
export const drillWithdrawal = (targetId) => ({ schemaVersion: 1, action: 'withdraw', targetId, reason: 'Retired in devchat, replayed by its rollback list.', source: 'devchat-rollback' })
