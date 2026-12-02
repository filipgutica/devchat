# Board layout

The package root exports the channel names, label keys, the intent schema, and the delivery ID parser.
The app is the only writer in `todos`, `work`, `msg`, and `sched`. Agents submit intents to `inbox`.

| Channel | Board records | Labels |
| --- | --- | --- |
| `inbox` | Intent roots and the app marker with ID `app` | `refused` on a rejected intent, `applied` on the app marker |
| `todos` | Todo roots | `rid`, `status`, `host`, `repo` or `work=1`, `kind=ask` for nightly questions |
| `work` | Work roots and their notes, questions, and answers | Root labels `rid`, `status`, `repo`, `issue`, `pr.<n>` and `pr.<n>.<k>`, `machine`, `env`, `thread`, `ask`, `turn`, `pushed`. Posts carry `by` and the applicable `kind`, `re`, `block`, `pr.<n>`, or `react`. |
| `msg` | Message threads | `rid`, `status`, `repo`, `kind=summary`, `fwd`, `ask`, `turn`, `dest` |
| `sched` | Schedule roots and replies | `rid`, `status`, `every`, `last`, `repo` |
| `out` | Delivery roots with ID `out:<delivery id>` | `rid` (the delivery ID), `kind`, `src`, `root`, `re`, `date`, `to`, `nonce`, the root's routing labels, `dest`, `done`, `fwd` |
| `sys` | Board marker with ID `board`, machine markers with ID `machine:<name>`, and from release 3 the migration source list and receipts (see Guidance) | `epoch`, `migrating` on the board marker. `mode`, `synced`, `private` on a machine marker. `kind=migration-sources` on the source list; `kind=migration-receipt`, `plan`, `sources`, `digest`, `listed`, `done` on a receipt. |
| `guide/global`, `guide/gh/<owner>/<repo>` | Guidance roots and observation replies | Root labels `rid`, `state`, `act`, `subject`, `origin`, `generic`, `created`, `linked`, `trigger.<event>`, `superseded-by`, `pin`, `edit`, `used.<machine>`, `mig.<n>`. Observation labels `signal`, `src`, `ctx`, `counts`. |
| `dream` | Nightly runs with ID `dream:<date>` and their replies | `run`, `done` |

## Intents

Submit one label-free root in `inbox`. Put the JSON intent in the post text and use the intent's `rid` as its Board client ID. Repeat the same ID and payload when you retry. A `rid` identifies a devchat post across Board restores. The app gives the canonical post the client ID `app:<rid>`.

Every intent has `v: 1`, its own `rid`, `kind`, `text`, and the sender's profile in `by`.
A `rid` uses 1 to 196 characters, leaving room for the `app:` prefix within Board's 200-character limit.
A new root has `channel`. A reply has `root`, the target root's `rid`.

| Kind | Target | Optional fields |
| --- | --- | --- |
| `todo` | `channel: "todos"` | `repo`, `machine`, `thread`; or, for a work-lane todo (release 3), `work: 1` with no `repo`, `thread`, or `machine` (so the app derives no `env`). The app writes `work=1` on the root. |
| `work` | `channel: "work"` | `repo`, `machine`, `thread`, `issue` |
| `note` | `root` | `re`, `pr` as a URL |
| `ask` | `root` | `re`, `block: 1` |
| `done`, `drop` | `root` | `re`. Use an empty string for `text`; the app writes the canonical reply with the fixed text `Resolved.` or `Dropped.`, because Board refuses a post with no text. Under a message root the coordinator's `done` may carry its closing text instead. |
| `msg` | `channel: "msg"` | `repo`, `summary: 1` for the morning summary. Only `by: "coordinator"`. |
| `queue` | `root`, a user's message root | `dest: "<owner>/<repo>"`. `text` is empty; the app writes `Queued.`. Only `by: "coordinator"`. |
| `ack` | `delivery`, a delivery ID | `nonce`, 32 lowercase hex characters, and `thread`, the T3 thread the ack comes from. No `text`. Only `by: "coordinator"`. |

`fixtures/intents.json` pins one accepted example of each kind with the post and root labels it yields, the refused examples with their reason, and the client command that sends each kind (one intent per call).

In `msg` only the coordinator posts, with one exception: once a thread holds a queue post, any profile may post a note, question, or resolve there, so the worker that picks the message up answers it. A queue applies only to a message root the user wrote (`by=user`); its `dest` must be allowlisted like a root's `repo`, and the root's own `repo` never changes. A reaction (`react`) is UI-only: an intent with that kind is `invalid`.

A `rid` uses letters, digits, and `.`, `_`, `:`, `-`, at most 196 characters (Board reads `|` in a label query as OR). Every field the app copies into a label (`by`, `repo`, `machine`, `thread`, `issue`, `pr`) is 1 to 256 characters with no control characters and no lone surrogates, Board's label-value rule. `text` is at most 10,000 characters, not blank, with no NUL and no lone surrogates, Board's message-text rule.

`re` names the post that the reply handles. For a new root, the router supplies any applicable provenance fields. The app derives `env` from `machine`. The schema refuses `env`, the reserved user profile, state fields such as `status`, and other fields outside the table. The app checks the target, the repo allowlist, and the pending-reply rule during ingest.

The app writes user answers with `by=user` and `kind=answer`.

## Ingest

The app's state writer reads `inbox` in log order from the app marker's `applied` label, every 15 s. For each intent it writes the canonical post, or sets `refused=<reason>` on the intent's `inbox` post and writes nothing. It validates each intent first, then looks for `app:<rid>`. When that post is this intent's canonical post, in the same channel, with the same parent root and labels, `digest` among them, the intent was already applied: a replay only folds that post's thread again and repeats no other check, such as the pending guard. A root's state labels and `env` are not compared, since they change after the root is written. Any other post with that ID refuses the intent as `rid`, and so do a deleted one, which keeps no labels to compare, and one without `digest`.

- Every canonical post, an intent's or a UI write's, carries `digest`: the SHA-256, in hex, of the exact text the app asked Board to write. Board rewrites a known `@handle` in the text it stores, so a replay compares `digest`, not the stored text. Only the app's canonical write sets it; no intent or UI write carries labels.
- A new root carries `rid`, `by`, and the routing labels `repo`, `machine`, `env`, and `thread`, set once; a work item also carries `issue`, and a work-lane todo `work=1`. The app sets `env` from the host's machine map (`devchat-host install --machine <name>=<T3 environment ID>`) and leaves it unset for a machine the map does not name.
- A reply carries `rid`, `by`, `kind`, and the applicable `re`, `block=1`, or `pr.<n>`, where `<n>` is the number at the end of the `pr` URL's `/pull/<n>` path.
- A message root carries `rid`, `by`, `repo`, and `kind=summary` for the morning summary. A queue reply carries `kind=queue` and `dest`.
- An ack writes no post: the app sets `done=1` on the record `out:<delivery>`, so a replay only sets it again.
- After each post, the app folds the thread from its root and writes `status`, `ask`, `turn`, `dest`, and the PR links on the root. A note's `pr.<n>` URL goes to `pr.<n>` on the root; a different URL with the same number, from another repo, goes to the next free `pr.<n>.2`, `pr.<n>.3`, in log order, and a URL the root already holds changes nothing. A root deleted on the board keeps no labels, so its fold writes nothing. The first pass of a release whose fold gives existing threads other labels folds every thread again, so a root from an earlier release gets every PR link its notes hold.
- After each page of `inbox` posts, the app sets `applied` on its marker to the message ID of the last post in the page: a decided intent, a refused one, or the marker itself. Every intent up to `applied` has its canonical post and root labels, or `refused`. A message ID is the board's log index (F2): to learn whether `applied` covers a post, compare the two IDs as integers, never as strings (`'9'` sorts after `'10'`).

| `refused` | Why |
| --- | --- |
| `reply` | The post is a reply; an intent is a root. |
| `json` | The text is not JSON. |
| `deferred` | Release 1 only: `kind` was `msg`, `queue`, `ack`, or `react`. Release 2 refuses none as deferred. |
| `invalid` | The intent does not match the schema: for example `kind=answer`, `kind=react`, `by=user`, a state field such as `status`, or text or a label value Board cannot store. Also a `done` with text outside `msg`, and an intent whose canonical post Board refuses with a 400. |
| `rid` | The `rid` already names another post: a different channel, parent, kind, text, or label, or a deleted post. Also a new post whose `rid` starts with `ui-`, ignoring case: the UI route's namespace. An intent whose own canonical post already exists still replays. Also a canonical post whose client ID Board reports another author holds (`409 duplicate_id`). |
| `repo` | `repo`, or a queue's `dest`, is not a name GitHub allows for `<owner>/<repo>` (so no space, `\|`, or `.` or `..` repo) with its owner on the host allowlist (`devchat-host install --allowlist <owner,...>`). An empty allowlist refuses every `repo`. |
| `root` | No todo, work, or message root has the `rid` that `root` names, or that root is deleted. A queue whose root is not a message the user wrote. |
| `profile` | A message root, queue, or ack from a profile other than `coordinator`, or a reply in `msg` from another profile while the thread holds no queue post. |
| `pr` | The `pr` URL does not end in `/pull/<n>`. |
| `pending` | A resolve while a user reply is pending, without `re` naming it (`turn`). |
| `ack` | The ack names no delivery record, or its `nonce` or `thread` differs from the record's `nonce` or `to`. |

The package root exports these reasons as `refusalReasons`.

```json
{"v":1,"rid":"ask-1","kind":"ask","root":"work-1","text":"Can we proceed?","by":"agent","block":1}
```

## UI route

The app serves the built web UI (`dist/ui`) at `/`. The web UI writes only through the app, under `/api/ui/` on the devchat origin. `tailscale serve` forwards the browser's `Host` unchanged, so the app answers a request only when it carries one `Host`, exactly `<host>:<https port>` (the bare `<host>` on port 443), and one `Tailscale-User-Login`, the configured login. A write is `POST /api/ui/posts` with `Sec-Fetch-Site: same-origin`, `Origin: https://` and that same authority, and a JSON body. The package root exports its schema as `userWriteSchema`. Every write carries `rid`, which the browser makes once per write: `ui-` and a lowercase UUID.

| `kind` | Fields | The app writes |
| --- | --- | --- |
| `todo`, `work`, `msg` | `text`; `repo` of the project channel in view as GitHub names it (`<owner>/<repo>`), or none in #global | A root in `todos`, `work`, or `msg` with `rid`, `by=user`, and `repo` |
| `answer` | `root`, a work item's or message's `rid`; `text`; `re`, the `turn` the UI showed while the root has `ask=open` | A reply with `kind=answer` and `re` |
| `done` | `root`, a todo's, work item's, or message's `rid` | A reply with `kind=done` and the text `Resolved.` |
| `react` | `root`; `re`, the root, or a reply in that thread the user did not write; `react`, `up` or `down` | A reply with `react` and `re`, and `react` set on the post `re` names to the newest reaction to it in the thread. On a question (`kind=ask`) the text is `The user reacted 👍: yes, do your recommendation` or `The user reacted 👎: no, not your recommendation`, else `👍` or `👎`. `kind=answer` when `re` is the question the root's `turn` names while `ask=open`, as the thread folds when the app writes it; else `kind=react`. |

The app sets `by=user`; the schema refuses `by`, labels, and state fields. It runs its copy of the text guard on every string the body writes, `repo` included, and refuses every write while the guard is missing. It makes the write between ingest passes, never during one, and folds the thread before it answers `201` with `{rid, state}`, the root's state labels.

A retry resends the same body with the same `rid`. When `app:<rid>` already is that post (by `by=user`, kind, channel, parent root, `re`, `repo`, and the `digest` of its text), the app writes nothing, folds the thread again, and answers `200` with the same `{rid, state}`. A reaction replays with the `kind` it was first written with, even when the thread has moved on since, so a retry is never a second tap. The `react` label is part of the thread's fold: each fold, a pass's recovery included, sets it on every post the user reacted to from the newest live reaction, and removes it when none is left. The `react` label a reaction sets on a post is not part of that post, so a retry of the post itself, an agent's intent or the user's message, still replays. So a retry after a lost answer, or after a write that stopped before its fold, posts once. The same `rid` with another body, or a `rid` whose client ID Board reports another author holds, answers `409` with `refused: conflict`. Other refusals: `422` `guard`; `400` `repo` (not a GitHub `<owner>/<repo>` name, or its owner is not allowlisted), `re` (for an answer, not a question in that thread; for a reaction, not the root or a reply in it the user did not write), or `invalid` (Board refused the post); `404` `root` (no such root for this kind); `503` while the guard is missing.

The reads `GET /api/ui/needs-you`, `channels`, `threads?channel=todos|work|msg[&repo=<owner>/<repo>][&resolved=1][&before=<older>]`, and `thread?rid=<root rid>`, and `search?q=<text>[&channel=todos|work|msg]` answer from `todos`, `work`, and `msg` only. A read answers `403` unless it sends one `Sec-Fetch-Site`, `same-origin` or `none`, or none at all, as curl does: another tailnet host's page is `same-site`, so it is refused too. Every answer under `/api/ui/`, an error too, sends `X-Content-Type-Options: nosniff`. Needs you lists `ask=open` or `status=blocked` first, then `ask=answered`; a thread with `ask=answered` shows only in the second list. Each Needs you thread also carries `turn`, the post its root's `turn` label names (the question, or the user's answer), or null. A root with no `status` yet counts as open. Page the open list by passing `older` back as `before` until it is null. Search uses the board's text filter on a thread's root and replies, open and resolved threads alike, and returns at most 50 threads from each channel; `q` is 1 to 200 characters.

## Shared fixtures

- `@filipgutica/devchat/fixtures/guard.json` contains cases with `name`, `text`, and two expectations: `general`, for the guard every new text passes (Field Guide's new-text patterns), and `workLane`, for the stricter work-lane guard of release 3, which also refuses URLs, file paths, code spans, and ticket keys. The fixture contains synthetic input.
- `@filipgutica/devchat/fixtures/intents.json` contains `allowlist`, the `board` the cases start from (posts with `channel` or `parent`, client `id`, `text`, and `labels`), `commands`, the client command behind each intent kind, and `cases`. A case has `name`, `intent`, and one outcome: `post`, the canonical post (`channel`, `root` as the root's `rid` or null, `text`, `labels` without `digest`), with `rootLabels` when the root changes; `record`, a delivery record's labels after an ack; or `refused`, the reason.
- `@filipgutica/devchat/fixtures/delivery.json` contains delivery IDs (`ids.valid`, `ids.invalid`), `records` (builder input and the record it gives), `envelope` (line 1 for an ID), and `verify` cases. A `verify` case has the `posts` to seed, the `delivery`, the caller's `thread` (null outside T3), this machine's `outbox` state for an ack (`none`, `queued`, `sent` and not decided by `applied`, or `refused`), `claimed` and `resume`, and the outcome: `exit`, the `reason` on exit 1, and on exit 0 the values `prints` names.
- `@filipgutica/devchat/fixtures/guide.json` contains the guidance contract (see Guidance): `limits`, `contract.minimum`, `channels` (repo to channel, or the refusal), `fingerprints` (input, channel, scope string, fingerprint, `rid`), `capture` (a record and its first observation; text refusals, a malformed text as `codeUnits`, its UTF-16 code units, so any JSON parser reads the file; recapture by state; and `edits`, UI edits with their requests, writes, and both records' labels after), `promotion`, `sources` (`src`, `counts`), `observations` (client IDs), `lifecycle` (`sequences`, each a record and its `steps` with `before`, `change`, and `after`; `races`; and `refused` steps), `lanes` (each lane request's field set and an example), `recordLabels`, and `bundles`, each with valid and invalid examples, and `migration`, how a client reads the source list and a plan's receipt, with the receipt's digest rule and examples, each migrated record's `rid`, and the rule for two outputs that share one.
- `@filipgutica/devchat/fixtures/fold.json` contains cases with `name`, `channel`, and ordered `steps`. Each step has a canonical `post` with `text` and Board `labels`. The first post is the root and later posts are replies to it. After each post, compare the full root label map against `rootLabels`. A key absent from that map must be unset.

An agent note opens a thread and clears `ask` and `turn`. An agent question opens an ask and points `turn` at the question. With `block=1`, it sets `status=blocked`. A user reply sets `ask=answered` and points `turn` at the reply; it leaves `status` as it is, unless the thread is resolved. While that answer is pending, an agent note or question changes the root only when its `re` equals `turn`. A resolve also needs that reference while an answer is pending.

A resolve clears `ask` and `turn` and sets `status` to `done` or `dropped`. The next note, question, or user reply reopens the thread before the app applies that post's state changes.

A morning summary root (`kind=summary`) starts as `status=done`. The coordinator's queue on a user's message root with no `ask` sets `ask=answered`, points `turn` at the root, sets `dest` as the queue post has it, and reopens a `done` or `dropped` root, since the queued work is still to do; the pending guard skips a queue while `ask=answered`. A worker's note with `re` naming the root clears `ask` and leaves `dest`. A reaction the app accepted is stored as `kind=answer` and folds as a user reply; any other reaction is `kind=react` and changes no root label.

## Guidance

From release 3 a client posts and labels in `guide/*` itself, as the tailnet login. The app does not write there yet; the Guidance tab (D3.2) adds the user's edits through the UI route, under the same rules. It does so only while `/devchat.json` reports `contract` 3 or more, and it queues a work-lane todo only then too. `@filipgutica/devchat/fixtures/guide.json` pins every rule below with examples, and `src/shared/guide.ts` is the code it is checked against.

**Channels.** `guide/global`, and `guide/gh/<owner>/<repo>` for an allowlisted repo. A project channel's name is the repo lowercased, so the case of a remote URL never splits a scope. Board 0.56.1 channel segments hold only `a-z`, `0-9`, `_`, and `-`, starting with a letter or digit, so a repo whose lowercase owner or name breaks that (a `.`, as in `example/project.docs`, or a leading `_` or `-`) has no project channel in release 3: its guidance, captured or migrated, is refused with that reason and stays local, as a record over the cap does. `guideChannelFor` and `guideRepoRefusal` in `src/shared/guide.ts` give the channel or the reason; `guide.json` pins the cases under `channels`.

**Record.** A root whose client ID is its `rid` and whose text is the learning, at most 400 UTF-16 code units (JavaScript's `text.length`, the unit of Board's own text limit; `fitsGuideText` in the package root). Labels:

| Label | Value |
| --- | --- |
| `rid` | `g-` and the first 32 hex characters of the fingerprint of a learning: a capture's text; a UI edit's edited text, with `origin=explicit`; a migrated record's planned text |
| `state` | `candidate`, `active`, `superseded`, `withdrawn`, or `archived` |
| `act` | A positive integer; unset reads as 0. A new active record has `act=1`; a candidate has none. |
| `subject` | A lowercase slug, `[a-z0-9]+(-[a-z0-9]+)*`, at most 128 characters |
| `origin` | `explicit` or `inferred` |
| `generic` | `1`, or unset |
| `created` | `YYYY-MM-DD` |
| `linked` | Up to 16 distinct subject slugs, comma-separated, at most 256 characters in all |
| `trigger.<event>` | `1`, with `<event>` a subject slug of at most 56 characters |
| `superseded-by` | The `rid` of the record that replaced it |
| `pin` | `1`, or unset |
| `edit` | The `ui-<uuid>` request ID of the UI edit that last wrote the record |
| `used.<machine>` | `YYYY-MM-DD`, the last day the machine showed it; `<machine>` is at most 59 of `a-z`, `0-9`, `.`, `_`, `-` |
| `mig.<n>` | The Field Guide ID (`guidance:v1:<64 hex>`) of the n-th migrated source |

Board 0.56.1 bounds every label, and these limits come from it: a key is 1 to 64 of `a-z`, `0-9`, `.`, `_`, and `-`, starting with a letter or digit, outside `board.`; a value is at most 256 UTF-16 code units, with no NUL, control character, or lone surrogate. Text holds no NUL and no lone surrogate. `boardLabelKey` and `isStorable` in the package root check them.

**Fingerprint.** Field Guide's formula: the SHA-256, in hex, of `JSON.stringify([1, <scope string>, <subject>, <normalized learning>])`. The scope string is `shared` for `guide/global`, and `project:remote:github.com/<owner>/<repo>`, lowercased, for a project channel. Normalizing applies NFC, lowercases, collapses whitespace to one space, trims, and strips trailing `.`, `!`, and `?`. Migration hashes an old record with the same scope string, its repo lowercased, so a migrated record and a fresh capture of the same learning get the same fingerprint.

**Capture.** A capture is refused when its text is over 400 UTF-16 code units, holds a NUL or a lone surrogate, holds the literal `[confirmed]`, is empty once normalized, or fails the strict `general` guard (`fixtures/guard.json`). When no record has its `rid`, it posts the root, then its first observation. A 2xx on that root post can be Board replaying an older record under the same `rid` (see the replay rule under the migration reads), so the client reads the returned labels and, when they are not its own new record, treats the capture as one that found an existing record. A `409 duplicate_id` means another profile holds the `rid`: the client reads the record by `rid` and goes on as below. When a record has the `rid`, the capture acts by that record's `state`, as Field Guide does:

| Existing `state` | Capture |
| --- | --- |
| `candidate`, `active` | Adds an observation; promotion decides an inferred capture's `state`. An explicit capture of a candidate, or of an active record that is not `origin=explicit`, then makes its explicit activation, below. |
| `withdrawn` | Refused with `<rid> was retired by the user; ask the user whether to restore it`. Restoring it is the user's action (`devchat guide undo <rid>`), which the agent does not run on its own |
| `superseded` | Refused; the refusal names the `superseded-by` record |
| `archived` | Refused, unless the capture is explicit: then the explicit activation below makes it active and explicit and raises `act` |

**Explicit activation.** Explicit means explicit on every path. When the user acts on an existing record (an explicit capture of a candidate, an inferred active record, or an archived record, or a UI edit that reaches it), one write makes it active and explicit: `set` `state=active`, `origin=explicit`, `act=<act+1>`; `unset` `superseded-by` when set; `if` the `state` and `act` read. A UI edit also sets `edit`. An explicit capture of an active record that is already `origin=explicit` only observes. When `recapture` returns `activate`, the client makes that write instead of a promotion write, never both.

**UI edit** (`uiEdit`). An edit does not rewrite the edited record: the edited text becomes a record of its own, in the same channel and subject. Its `rid` is the one a capture of the edited text gets; `ui-<uuid>` is the request ID of the UI write, which the edit also stores as `edit` on each record it writes. The request carries the edited record's `act` as the user saw it. The edit is explicit. In order, each write with `if` on the labels read:

1. When no record has that `rid`, post one: `state=active`, `act=1`, `origin=explicit`, `edit=<request ID>`, `created` the day of the edit, and the edited record's `subject`, `generic`, `linked`, and triggers. When one has it, post nothing and make its explicit activation with `edit=<request ID>`, whatever its state, unless its `edit` already is this request: also an active record, and a `withdrawn` or `superseded` one, which an agent's capture refuses, since the user is acting. So an edit back to an older wording reactivates the record the earlier edit superseded.
2. Supersede the edited record by that `rid`, with `edit=<request ID>`.

A retry of the same request reads both records again: a write that landed (its record holds `edit=<request ID>`) is not repeated, and once the edited record is superseded by that `rid` with this request's `edit`, the request is done and writes nothing. Before any write, an edit is a conflict, and writes nothing, when:

- the edited record's `act` is not the one the user saw: another write came first, such as a later edit. So a stale request, replayed after an edit back, cannot undo it.
- the record with that `rid` holds another learning than the edited text, compared after the fingerprint's normalization. A migrated record keeps the `rid` of its planned text after a preview edit rewords it, so an edit to the planned wording must not revive the reworded one.

Refused: an edit of a record that is not `active` or `candidate`; edited text a capture refuses; and an edit that changes only case, spacing, or trailing punctuation, whose `rid` is the edited record's own. `guide.json` pins the cases under `capture.edits`: each request (`id`, `act`), the edited record, the record with the `rid` (`text` and `labels`), the outcome, and both records' labels after the writes.

A promotion write at flush carries `if` on the `state` and `act` the client read, so a capture that races a retire answers 409 and changes nothing; the record stays withdrawn.

**Promotion,** in Field Guide's order: an active record stays active; an explicit capture is active at once, also when it refines or contradicts another; any other refine or contradict stays a candidate. An inferred project record turns active with 2 counted observations from distinct `src`; an inferred global record needs `generic` and counted observations from 2 distinct `ctx`. A counted observation is a `support` with `counts=1`.

**Observation.** A reply under its record. Labels: `signal` (`support` or `miss`), `src`, `ctx` (the lowercase repo, or `work` from a work lane), and `counts`. `src` is the first 32 hex characters of the SHA-256 of `JSON.stringify([1, "devchat-src", <kind>, ...identity])`: for a harness session (the router's session key), kind `session` and identity `<harness>, <session id>`, with `counts=1`; with no session key, kind `manual` and identity the source label after NFC, trim, and lowercase, with `counts=0`. Its client ID is `obs-` and the first 32 hex characters of the SHA-256 of `JSON.stringify([1, <record rid>, <signal>, <src>])`, so one source counts once per record and signal, and a rerun replays. A miss has the fixed text `miss`.

**Lifecycle.** Each step is one label write with Board's `if`, which holds on the labels the writer read; a write from a stale read answers 409 `label_conflict` and changes nothing.

| Step | From `state` | `set` | `unset` | `if` |
| --- | --- | --- | --- | --- |
| Promote | `candidate` | `state=active`, `act=<act+1>` | | `state`, `act` as read (`null` when unset) |
| Retire | `active`, `candidate` | `state=withdrawn`, `act=<act+1>` | | the same |
| Undo | `withdrawn`, `superseded`, `archived` | `state=active`, `act=<act+1>` | `superseded-by` when set | the same |
| Supersede | `active`, `candidate` | `state=superseded`, `superseded-by=<rid>`, `act=<act+1>` | | the same |
| Pin, unpin | any | `pin=1` | `pin` | none: a pin grants nothing and leaves `act` |

**Work lanes** (§5). From a non-allowlisted repo on a machine with lanes on, a client sends only these, with these fields and no others: a `guide/global` record with the labels `rid`, `state`, `act`, `subject`, `origin`, `generic`, `created`, `linked`, `trigger.<event>`; its observation with `ctx=work`; a `used.<machine>` label write; a miss reply; and a todo intent with `v`, `rid`, `kind`, `channel`, `text`, `by`, and `work: 1`. The client runs the work guard and the term list over every string it sends, `subject` and `linked` included.

**Migration.** `migrate collect` writes one bundle per machine: `{schema: 1, machine, digest, records, index}` and nothing else. A record is `{id, fingerprint, scope, subject, text, state, origin, created, triggers, repo?}`: `id` and `fingerprint` as Field Guide stores them, `scope` `shared` or `project`, `repo` (lowercase `<owner>/<repo>`) exactly on a project record, and `text` the old learning, which may be over 400 characters until `migrate plan` rewrites or rejects it. `index` lists `{id, fingerprint}`. `digest` hashes the ID, fingerprint, and state of every record in the old store; the client computes and compares it.

`devchat-host migrate` makes the three `sys` writes of §9 as the service account. Each runs one `sudo bash`; they share one sudo session, so a person types the password once, or three times with `timestamp_timeout=0`. All three hold one host lock (`flock` on `/var/lib/devchat/migrate.lock`, owned by the writing process itself, so only its exit frees it) for the whole write, so a plan's source write never interleaves with another plan's release and claim. Claim and release also keep Board's compare-and-set on `migrating`.

| Command | Does | Refuses (exit 1) |
| --- | --- | --- |
| `devchat-host migrate claim --plan <sha256>` | Sets `migrating=<sha256>` on the board marker, on the condition that `migrating` is unset. Exits 0 also when the marker already holds this hash, so an interrupted apply resumes. | Another hash holds the marker |
| `devchat-host migrate sources --plan <sha256> --file <ids>` | Posts the plan's receipt first, with the `digest` of its list, then adds each source ID not yet listed to the source list, then sets `listed=1` on the receipt. A rerun with the same list, in any order or with repeats, posts only what is missing, and nothing once complete; so an apply interrupted partway resumes. | The marker does not hold this hash; any line is not a Field Guide ID; the plan's receipt holds another list's digest (in each case nothing is posted); another post holds one of the plan's client IDs (the refusal names it) |
| `devchat-host migrate release --plan <sha256>` | Sets `done=1` on the plan's receipt, then unsets `migrating` on the condition that it holds this hash. Exits 0 when the receipt has `listed=1` and `done=1` and `migrating` is unset. | Another hash holds the marker; the plan's receipt lacks `listed=1` (no complete `sources` run yet); `migrating` is unset and the receipt lacks `listed=1` or `done=1` |

How a client reads them (pinned in `guide.json` under `migration`; only the service account writes in `sys`, so every root there is its own):

- **Source list:** `GET /threads?channel=sys&label=kind=migration-sources`, every page (`before` = the page's `older`). Board's label filter also matches a thread by a reply's labels, so keep only roots (`re` null) that carry the labels themselves, and take the oldest. Read its replies page by page: `GET /messages/<root id>?after=<root id>`, then `?after=<last reply id>`, until a page holds none. Each reply's text is one source ID. The list is one set for every plan, and has no plan identity: a later plan that lists a source already there adds nothing.
- **Receipt:** `GET /threads?channel=sys&label=kind=migration-receipt&label=plan=<sha256>`, every page, keeping only roots that carry the labels themselves; take the oldest. Labels `kind=migration-receipt`, `plan`, `sources` (the plan's count of distinct source IDs), `digest`, `listed=1` once the whole list is on the board, and `done=1` once released. `digest` is the SHA-256, in lowercase hex, of the plan's distinct source IDs sorted by UTF-16 code unit (byte order for these ASCII IDs) and joined by a newline, with no trailing newline; an empty list hashes the empty string (`sourceListDigest` in `src/host/migrate.ts`; `guide.json` pins examples under `migration.receipt.digests`). The first `sources` run posts the receipt before it appends anything, so the digest binds the plan to one list: a later run with another list is refused before it writes. A plan's apply finished when its receipt holds `listed=1`, `done=1`, and the digest of the plan's own list, and the board marker holds no `migrating`; `migrate local` requires that for its own plan hash. Two plans with the same list, or both empty, have two receipts.
- Readers find these posts by their labels, never by ID. Each post still has a stable client ID from the plan: `migration-receipt:<plan>` for its receipt, `migration-sources:<plan>` for the source list when this plan creates it, and `migration:<plan>:<source ID>` for each reply. So a writer that reads before an earlier writer's post has landed posts the same post again, which Board replays, and never a second one. Board 0.56.1's client posts each client ID as `key:<principal>:<32 hex>`, derived from it under the poster's own principal (the root's `thread` shows it), and Board refuses a `key:` ID from any other principal with `400`. So only the service account can hold these IDs: the tailnet login, which reads `migrating=<plan>` on the marker and may post in `dream` and `guide/*`, cannot post under one first, and its raw post of a plain client ID lands under that literal ID, which never collides. The IDs stay the same across runs as long as the service account and its Board profile do. On Board 0.56.1 a post under a client ID the same profile already holds replays the first post unchanged, whatever its text or labels, and a post from another profile, or with none, answers `409 duplicate_id`, even with identical text. Either way the writer checks the post that holds the ID and goes on only when it is the service account's own post of that kind in `sys` (the receipt for this plan, the source list root, or a reply in it with that source ID) and not deleted; any other post is never adopted, and the write is refused with a message that names the ID. Deleting a post does not free its ID, so the refusal offers no fix.

**Notes on the spec (Revision 9 records them).**

- Every guidance record's `rid` is `g-<32 hex>`, migrated records included, so a migrated record and a fresh capture of the same learning match. The spec's "a kept record keeps its Field Guide ID as `rid`" no longer holds; `mig.<n>` keeps the Field Guide IDs.
- `src` is the SHA-256 of a public domain constant and the session key, not a secret salt, so the fixture can pin it. It is linkable, not secret: anyone who knows a session ID can tell which observations came from that session. Session IDs never reach the board.
- A source-list reply's text is the Field Guide ID, since Board refuses empty text.
- A migrated record's `rid` is the one a fresh capture of its planned text gets in its channel (`migratedRid`): a kept record's text is its source's, and a merged or rewritten record's is the text the plan wrote for it. Field Guide's `shared` scope maps to `guide/global`, `project` to the repo's lowercase channel. So a later capture of the planned text dedupes to the migrated record, and a merged or rewritten record's sources stay linked through `mig.<n>` and the source list, not through its `rid`. A line edited in the migration preview keeps that `rid`, and only its text changes; a capture of the edited text is a new record. `guide.json` pins kept, merged, and rewritten cases under `migration.rids`. Two planned outputs of one plan can share a `rid` (the same learning after normalization). filip-stack's `migrate plan` refuses such a plan before the preview, and `migrate apply` before claim, with a message that names both lines and tells the user to merge them in the preview; `migratedRid` stays pure. `guide.json` pins the rule and a case under `migration.collisions`.
- Undoing a retire returns the record to `active`, also a retired candidate, as Field Guide does; `act` is raised, so no earlier confirmation applies again.
- **Residual risk, by design:** release 3 puts no server gate on `guide/*`. Any tailnet client can post there and write any label, so `origin` and `state` are as honest as the clients that write them. Authority does not depend on them: the hook never turns board text or labels into `[confirmed]`, which comes only from the user's own typed confirmation on each machine (§6).

## Deliveries

A delivery ID is a message's `rid`, `summary@<YYYY-MM-DD>` for a morning summary, or `<rid>@<YYYY-MM-DD>` for a schedule's occurrence (release 4). A `rid` holds no `@`, so no message's ID equals a summary's or a schedule's; a schedule's `rid` is at most 185 characters, so `out:<id>` fits Board's 200. `parseDeliveryId` and `deliveryId` are the one parser for the record, the envelope, and the ack.

The app writes the record root `out:<delivery id>` in `out` before each send (`deliveryRecord` in `@filipgutica/devchat/testing` builds it). Its text is `devchat delivery.`, or for a summary the one line `Post the morning summary: devchat msg post --summary "<text>" --for <id> --profile coordinator`. Its labels are `rid` (the delivery ID), `kind` (`order`, `answer`, `summary`), `src`, `root`, `re`, `date`, `to`, `nonce`, and copies of the root's `repo`, `machine`, `env`, `thread`, and `dest`; then `done=1` after an ack. The envelope's line 1 is exactly `[devchat delivery] id=<delivery id>`, and only that line is contract.

`devchat msg verify <id>` reads as the tailnet login and checks, in this order: a caller with no `T3CODE_THREAD_ID` (`no-thread`); exactly one root in `out` with `rid=<id>`, found by `GET /threads?channel=out&label=rid=<id>` (`unknown`); `to` is the caller's thread (`other-thread`); no `done` (`done`); no ack for it in this machine's outbox, queued or sent and not yet decided by `applied` (`ack-pending`); no claim from an earlier exit 0, unless `--resume` (`claimed`). A summary then passes. Otherwise it reads the thread whose root has `rid` equal to the record's `root`, in `work` or `msg`, with every reply, since a label query finds a thread only by its root and latest reply. `src` must be the user's post (`by=user`): the root itself, in `msg`, for an `order`, a `kind=answer` reply for an `answer`; `re`, when set, a question (`kind=ask`) in that thread. Any of those failing is `src`.

The `nonce` guards against agent error, as the spec's threat model does (§13): an ack sent with a delivery ID copied from an envelope, which never went through `verify`, carries no nonce and suppresses nothing. It is not a secret: every tailnet client can read the record.

Pickup scope: a root's `dest` when set, else its `repo`.

## `/devchat.json`

The app answers `GET /devchat.json` on loopback with `app`, `version`, `board.reachable`, `epoch`, `inboxSchedulesCanceled`, `contract` (the board contract: 2 from release 2, 3 from release 3; a client queues a release 2 write only under 2 or more, and a work-lane todo or any post or label write in `guide/*` only under 3), `t3.state` (`off`, `connected`, `not-connected`, or `mode-denied`, with `expiresAt` when connected), and `push.enabled`. `devchat-host verify` refuses any other field.

## Test helpers

Import `createMemoryBoard`, `startBoardServer`, the state writer (`createStateWriter`), the fold (`foldState`, `stateChange`, `isStateLabel`), or the delivery record builder (`deliveryRecord`, `envelopeLine`) from `@filipgutica/devchat/testing`. Call `close()` on the memory board or `stop()` on the server after each test. The server generates an owner token in its temporary config directory and provides a loopback HTTP client with a fake tailnet login.

Use Node 24 for Board integration tests, as CI does. The package requires Node 22.20 or later: Board 0.56.1 fails to write posts on the tested Node 22.18.0 and 22.19.0 releases because their SQLite binding rejects its numbered parameters. The Board integration tests pass on Node 22.20.0.
