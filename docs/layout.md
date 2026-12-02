# Board layout

The package root exports the channel names, label keys, the intent schema, and the delivery ID parser.
The app is the only writer in `todos`, `work`, `msg`, `sched`, and `out`. Agents submit intents to `inbox`.

| Channel | Board records | Labels |
| --- | --- | --- |
| `inbox` | Intent roots and the app marker with ID `app` | `refused` on a rejected intent, `applied` on the app marker |
| `todos` | Todo roots | `rid`, `status`, `host`, `repo` or `work=1`, `kind=ask` for nightly questions |
| `work` | Work roots and their notes, questions, and answers | Root labels `rid`, `status`, `repo`, `issue`, `pr.<n>` and `pr.<n>.<k>`, `machine`, `env`, `thread`, `ask`, `turn`, `pushed`. Posts carry `by` and the applicable `kind`, `re`, `block`, `pr.<n>`, or `react`; the user's answer carries `fwd` once the bridge forwarded it. |
| `msg` | Message threads | `rid`, `status`, `repo`, `kind=summary`, `ask`, `turn`, `dest`; `fwd` on the user's root and answers once forwarded |
| `sched` | Schedule roots and replies | `rid`, `status`, `every`, `last`, `repo` |
| `out` | Delivery roots with ID `out:<delivery id>` | `rid` (the delivery ID), `kind`, `src`, `root`, `re`, `date`, `to`, `nonce`, the root's routing labels, `dest`, `done`, `fwd`, `undeliverable`, `unconfirmed` |
| `sys` | Board marker with ID `board` and machine markers with ID `machine:<name>` | `epoch`, `migrating` on the board marker. `mode`, `synced`, `private` on a machine marker. |
| `guide/global`, `guide/gh/<owner>/<repo>` | Guidance roots and observation replies | Root labels `rid`, `state`, `act`, `subject`, `origin`, `generic`, `created`, `linked`, `trigger.<event>`, `superseded-by`, `pin`, `used.<machine>`, `mig.<n>`. Observation labels `signal`, `src`, `ctx`, `counts`. |
| `dream` | Nightly runs with ID `dream:<date>` and their replies | `run`, `done` |

## Intents

Submit one label-free root in `inbox`. Put the JSON intent in the post text and use the intent's `rid` as its Board client ID. Repeat the same ID and payload when you retry. A `rid` identifies a devchat post across Board restores. The app gives the canonical post the client ID `app:<rid>`.

Every intent has `v: 1`, its own `rid`, `kind`, `text`, and the sender's profile in `by`.
A `rid` uses 1 to 196 characters, leaving room for the `app:` prefix within Board's 200-character limit.
A new root has `channel`. A reply has `root`, the target root's `rid`.

| Kind | Target | Optional fields |
| --- | --- | --- |
| `todo` | `channel: "todos"` | `repo`, `machine`, `thread`. Work-lane todos (`work: 1`) arrive in release 3. |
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
- A new root carries `rid`, `by`, and the routing labels `repo`, `machine`, `env`, and `thread`, set once; a work item also carries `issue`. The app sets `env` from the host's machine map (`devchat-host install --machine <name>=<T3 environment ID>`) and leaves it unset for a machine the map does not name.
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
| `resend` | `delivery`, the `rid` of the user's message whose delivery the bridge holds | No post. The bridge sends that delivery again, once, with a new try (Send again). The bridge binds the latest taken request's `rid` to its delivery: a retry of it asks for nothing more, and a click while one is queued joins it and keeps no `rid`. `201` when it will; `200` with `state` `resend` while it is queued, `used` once the bridge has sent it, or `sent` when the message already carries `fwd`; `409` `refused: conflict` when the `rid` names another delivery's request, `409` `refused: delivery` when the delivery is not held or no T3 connection is configured. No intent can ask for it. |
| `stop` | `delivery`, the `rid` of the user's message whose send T3 refuses | No post. Stop trying: the bridge sets `undeliverable=given-up` on the record, with `unconfirmed=1` in the same update while a try is unresolved, and the message's thread goes on. It can't be undone; the user can copy the text by hand. The bridge binds the request's `rid` to the delivery. `201` when it stops it; `200` with `state` `replay` once it is given up, or `sent` when the message already carries `fwd`; `409` `refused: conflict` when the `rid` names another delivery's Stop trying or Send again request, and `409` `refused: delivery` when T3 is not refusing it or no T3 connection is configured. No intent can ask for it. |
| `react` | `root`; `re`, the root, or a reply in that thread the user did not write; `react`, `up` or `down` | A reply with `react` and `re`, and `react` set on the post `re` names to the newest reaction to it in the thread. On a question (`kind=ask`) the text is `The user reacted 👍: yes, do your recommendation` or `The user reacted 👎: no, not your recommendation`, else `👍` or `👎`. `kind=answer` when `re` is the question the root's `turn` names while `ask=open`, as the thread folds when the app writes it; else `kind=react`. |

The app sets `by=user`; the schema refuses `by`, labels, and state fields. It runs its copy of the text guard on every string the body writes, `repo` included, and refuses every write while the guard is missing. It makes the write between ingest passes, never during one, and folds the thread before it answers `201` with `{rid, state}`, the root's state labels.

A retry resends the same body with the same `rid`. When `app:<rid>` already is that post (by `by=user`, kind, channel, parent root, `re`, `repo`, and the `digest` of its text; the `fwd` the bridge sets later is not part of it), the app writes nothing, folds the thread again, and answers `200` with the same `{rid, state}`. A reaction replays with the `kind` it was first written with, even when the thread has moved on since, so a retry is never a second tap. The `react` label is part of the thread's fold: each fold, a pass's recovery included, sets it on every post the user reacted to from the newest live reaction, and removes it when none is left. The `react` label a reaction sets on a post is not part of that post, so a retry of the post itself, an agent's intent or the user's message, still replays. So a retry after a lost answer, or after a write that stopped before its fold, posts once. The same `rid` with another body, or a `rid` whose client ID Board reports another author holds, answers `409` with `refused: conflict`. Other refusals: `422` `guard`; `400` `repo` (not a GitHub `<owner>/<repo>` name, or its owner is not allowlisted), `re` (for an answer, not a question in that thread; for a reaction, not the root or a reply in it the user did not write), or `invalid` (Board refused the post); `404` `root` (no such root for this kind); `503` while the guard is missing.

`GET /api/ui/deliveries?rid=<rid>[&rid=…]`, 1 to 50 of the user's message rids, answers `{deliveries, resends}`. `resends` gives, for each held delivery, how many resends the bridge has tried for it, retries of a refused resend included, so the UI makes a new request once its earlier one went even if no poll saw it queued. `deliveries` gives, for each message the bridge took up, `waiting` (not sent yet: its record is written, a retry of it waits, or a run that stopped early has not reached it), `confirming` (a try is sent and T3 has not answered yet), `uncertain` (held), `sending` (Send again asked), `checking` (Send again asked, and the last read for the earlier tries failed, so the resend waits until T3 can check them), `refused` (T3 refuses its send; the bridge retries each run), `undeliverable`, `unconfirmed` (the thread is gone, and a try T3 may have shown before then was never confirmed), `given-up`, or `given-up-unconfirmed` (the user stopped trying); a message it never took up, such as one from before it was on, is left out, and with no T3 connection configured the map is empty. A forwarded or deleted message has no state. The read and Send again use the bridge's state file only under the board's current `epoch`. After a restore, until the next run starts a state for the new `epoch`, the read answers empty `deliveries` and `resends`, and Send again answers `409` `refused: delivery`, or `200` `sent` when the message already carries `fwd`. A record alone never reads `waiting`. The map also holds every held, resent, or refused delivery and the undeliverable ones among the newest 100 records marked undeliverable (a deleted or forwarded message drops out, so fewer can show), asked for or not, so an older one shows even when the UI asks about the newest 50 messages; the UI asks about the open thread's messages first. A message without a record reads `waiting` only from a pending retry or from a bounded scan of at most 500 posts per channel past the bridge's cursor; one beyond the scan gets no state. The UI's delivery lines come from it and from `fwd`: `fwd` reads Sent to the coordinator, `confirming` reads Waiting for T3 to confirm, `uncertain` reads Delivery uncertain with a Send again button, the only state that offers it, `sending` reads Sending again, `checking` reads Waiting for T3 to check the earlier send, `refused` reads Paused: T3 refuses this send with a Stop trying button that asks once more, `given-up` reads Stopped: T3 refused this send, `given-up-unconfirmed` reads Stopped: T3 refused this send; delivery could not be confirmed, `undeliverable` reads Not delivered: thread is gone, `unconfirmed` reads Thread is gone; delivery could not be confirmed, and `waiting` reads Not delivered to the coordinator once it is 10 minutes old while T3 is connected. A message the bridge never took up never reads as not delivered.

The reads `GET /api/ui/needs-you`, `channels`, `threads?channel=todos|work|msg[&repo=<owner>/<repo>][&resolved=1][&before=<older>]`, and `thread?rid=<root rid>`, and `search?q=<text>[&channel=todos|work|msg]` answer from `todos`, `work`, and `msg` only. A read answers `403` unless it sends one `Sec-Fetch-Site`, `same-origin` or `none`, or none at all, as curl does: another tailnet host's page is `same-site`, so it is refused too. Every answer under `/api/ui/`, an error too, sends `X-Content-Type-Options: nosniff`. Needs you lists `ask=open` or `status=blocked` first, then `ask=answered`; a thread with `ask=answered` shows only in the second list. Each Needs you thread also carries `turn`, the post its root's `turn` label names (the question, or the user's answer), or null. A root with no `status` yet counts as open. Page the open list by passing `older` back as `before` until it is null. Search uses the board's text filter on a thread's root and replies, open and resolved threads alike, and returns at most 50 threads from each channel; `q` is 1 to 200 characters.

## Shared fixtures

- `@filipgutica/devchat/fixtures/guard.json` contains cases with `name`, `text`, and two expectations: `general`, for the guard every new text passes (Field Guide's new-text patterns), and `workLane`, for the stricter work-lane guard of release 3, which also refuses URLs, file paths, code spans, and ticket keys. The fixture contains synthetic input.
- `@filipgutica/devchat/fixtures/intents.json` contains `allowlist`, the `board` the cases start from (posts with `channel` or `parent`, client `id`, `text`, and `labels`), `commands`, the client command behind each intent kind, and `cases`. A case has `name`, `intent`, and one outcome: `post`, the canonical post (`channel`, `root` as the root's `rid` or null, `text`, `labels` without `digest`), with `rootLabels` when the root changes; `record`, a delivery record's labels after an ack; or `refused`, the reason.
- `@filipgutica/devchat/fixtures/delivery.json` contains delivery IDs (`ids.valid`, `ids.invalid`), `records` (builder input and the record it gives), `envelope` (line 1 for an ID; an example with `attempt` also gives the envelope's `lastLine`), and `verify` cases. A `verify` case has the `posts` to seed, the `delivery`, the caller's `thread` (null outside T3), this machine's `outbox` state for an ack (`none`, `queued`, `sent` and not decided by `applied`, or `refused`), `claimed` and `resume`, and the outcome: `exit`, the `reason` on exit 1, and on exit 0 the values `prints` names.
- `@filipgutica/devchat/fixtures/fold.json` contains cases with `name`, `channel`, and ordered `steps`. Each step has a canonical `post` with `text` and Board `labels`. The first post is the root and later posts are replies to it. After each post, compare the full root label map against `rootLabels`. A key absent from that map must be unset.

An agent note opens a thread and clears `ask` and `turn`. An agent question opens an ask and points `turn` at the question. With `block=1`, it sets `status=blocked`. A user reply sets `ask=answered` and points `turn` at the reply; it leaves `status` as it is, unless the thread is resolved. While that answer is pending, an agent note or question changes the root only when its `re` equals `turn`. A resolve also needs that reference while an answer is pending.

A resolve clears `ask` and `turn` and sets `status` to `done` or `dropped`. The next note, question, or user reply reopens the thread before the app applies that post's state changes.

A morning summary root (`kind=summary`) starts as `status=done`. The coordinator's queue on a user's message root with no `ask` sets `ask=answered`, points `turn` at the root, sets `dest` as the queue post has it, and reopens a `done` or `dropped` root, since the queued work is still to do; the pending guard skips a queue while `ask=answered`. A worker's note with `re` naming the root clears `ask` and leaves `dest`. A reaction the app accepted is stored as `kind=answer` and folds as a user reply; any other reaction is `kind=react` and changes no root label.

## Deliveries

A delivery ID is a message's `rid`, `summary@<YYYY-MM-DD>` for a morning summary, or `<rid>@<YYYY-MM-DD>` for a schedule's occurrence (release 4). A `rid` holds no `@`, so no message's ID equals a summary's or a schedule's; a schedule's `rid` is at most 185 characters, so `out:<id>` fits Board's 200. `parseDeliveryId` and `deliveryId` are the one parser for the record, the envelope, and the ack.

The app writes the record root `out:<delivery id>` in `out` before each send (`deliveryRecord` in `@filipgutica/devchat/testing` builds it). Its text is `devchat delivery.`, or for a summary the one line `Post the morning summary: devchat msg post --summary "<text>" --for <id> --profile coordinator`. Its labels are `rid` (the delivery ID), `kind` (`order`, `answer`, `summary`), `src`, `root`, `re`, `date`, `to`, `nonce`, and copies of the root's `repo`, `machine`, `env`, `thread`, and `dest`; then `done=1` after an ack, or `undeliverable=to-missing` when a read confirms the `to` thread is gone, with `unconfirmed=1` in the same update when T3 may have taken a try first, or `undeliverable=given-up` when the user chose Stop trying for a send T3 refuses, with `unconfirmed=1` on the same terms. A reader ignores `unconfirmed`, and `verify` reads a given-up record as any other. The app also sets `digest`, as on every post it writes, so a reader must accept it. The envelope's line 1 is exactly `[devchat delivery] id=<delivery id>`, and only that line is contract for `verify`. Its last line is `devchat-attempt: <key>`, a random 32-hex key the bridge makes before each send. The key is not a secret and grants nothing: it only lets the bridge find its own send again, and `verify` and `ack` never read it.

`devchat msg verify <id>` reads as the tailnet login and checks, in this order: a caller with no `T3CODE_THREAD_ID` (`no-thread`); exactly one root in `out` with `rid=<id>`, found by `GET /threads?channel=out&label=rid=<id>` (`unknown`); `to` is the caller's thread (`other-thread`); no `done` (`done`); no ack for it in this machine's outbox, queued or sent and not yet decided by `applied` (`ack-pending`); no claim from an earlier exit 0, unless `--resume` (`claimed`). A summary then passes. Otherwise it reads the thread whose root has `rid` equal to the record's `root`, in `work` or `msg`, with every reply, since a label query finds a thread only by its root and latest reply. `src` must be the user's post (`by=user`): the root itself, in `msg`, for an `order`, a `kind=answer` reply for an `answer`; `re`, when set, a question (`kind=ask`) in that thread. Any of those failing is `src`.

The `nonce` guards against agent error, as the spec's threat model does (§13): an ack sent with a delivery ID copied from an envelope, which never went through `verify`, carries no nonce and suppresses nothing. It is not a secret: every tailnet client can read the record.

Pickup scope: a root's `dest` when set, else its `repo`.

### Bridge

The app's bridge forwards the user's messages to the coordinator. It runs after each state writer pass once the app has a T3 connection; until then `/devchat.json` says `t3.state: off`. It reads `work` and `msg` in log order from its own cursor, kept in the app's state directory beside the writer's.

| Post in `work` or `msg` | Forwarded | Record `kind` |
| --- | --- | --- |
| The user's root in `msg` | yes | `order` |
| The user's typed answer (`kind=answer`) | yes | `answer`, with `re` when the app bound one |
| An accepted reaction (`kind=answer`, `react`) | yes | `answer`, `re` the question |
| A resolve (`kind=done`), any other reaction (`kind=react`), the user's root in `work` or `todos` | no | |
| A post without `by=user`, a post with `fwd`, a schedule's root | no | |

- **First enable.** With no bridge state, or under a new `epoch`, the cursor starts at the head of `work` and `msg`: nothing older is forwarded, so a reply written before the bridge was on gets no record and a pending root stays pending.
- **Per message.** The bridge writes the record `out:<rid>` once, with a new `nonce`, `to` the day's coordinator thread, and `date` the host's date. It then sends the envelope to the record's `to`, sets `fwd=<to>` on the message, and only then moves its cursor. A record that exists already keeps its `to` and `nonce`, also on a later day.
- **Failures.** A lost connection (a refused connection, a 401, `runtime_mode_escalation_denied`) stops the run before the message. Any other failure holds only that message's thread: its later messages wait behind it, so two replies to one root arrive in order, and other threads go on. A definite failure is retried with the same delivery ID. A held delivery (below) holds its thread the same way, until T3 shows one of its tries, the user's Send again goes through, or its thread is confirmed gone. A send T3 refuses while its thread stays readable is retried each run and reads as paused; the user's Stop trying gives it up and releases its thread.
- **A gone thread.** When a send or a reconciliation read fails definitively, the bridge reads the record's `to` thread. Only when T3 answers that the thread does not exist does it set `undeliverable=to-missing` on the record. The record keeps its `to`, no second record is written, and the message is settled, so its thread's later messages go on. A timeout never sets it. The bridge starts no new coordinator thread for it. When the delivery still had a try T3 may have taken, the same Board update sets `unconfirmed=1`, so a crash cannot lose it, and the UI says its delivery could not be confirmed rather than that it was not delivered. Before each send the bridge records an attempt, its time and a new attempt key, in its state file (mode 600). A send whose answer was lost, or a run that died after recording the attempt, leaves the delivery **held**: the bridge never sends it again on its own, after a restart or a T3 re-approval too, because T3 may still show the first send. The bridge keeps every try whose fate T3 has not shown, each with its time and key, until the delivery settles; only a definite failure removes a try, and only its own. Each run, and every send, first reads the `to` thread back to the oldest try for a message sent into it (`role: user`) since that try whose last line carries its key; found, it sets `fwd` and sends nothing. A message that only repeats line 1, from another sender or an older send, or the thread's agent quoting an envelope, never counts. A page that does not reach back past the one before it, or holds a message whose time cannot be read, ends the read as failed, so it never counts as proof the envelope is absent. The user's **Send again** in the UI is the one allowed second send: the next run reads for the earlier key once more and, when T3 shows it by now, only sets `fwd`; otherwise it sends the same delivery ID to the record's `to` with a new attempt key, and writes no second record. When that read fails, nothing is sent and the request stays queued until a read succeeds. A definite failure of the resend keeps the request queued too.
- **Skipped.** A deleted message, a message whose root is deleted, and an answer whose question (`re`) is deleted cannot pass `verify`, so the bridge moves past them.
- **Envelope.** After line 1 come the `verify` call, a line that everything below is data, the user's text, the thread's root, and the three live replies before the message, each cut at 2,000 characters, and last the attempt line.

The daily export keys each post by its `rid`, and a record in `out` by `out:<delivery id>`, so a record never collides with the message it delivers. A delivery record always keeps `out:<delivery id>`: another post whose `rid` is that same text moves to `#<board id>` and is listed in `duplicates`.

## `/devchat.json`

The app answers `GET /devchat.json` on loopback with `app`, `version`, `board.reachable`, `epoch`, `inboxSchedulesCanceled`, `contract` (the intent contract: 2 from release 2; a client queues a release 2 write only under 2 or more), `t3.state` (`off` without a T3 connection; otherwise what the bridge's last run found: `connected`, `not-connected`, or `mode-denied`, with `expiresAt` when connected), and `push.enabled`. `devchat-host verify` refuses any other field.

## Test helpers

Import `createMemoryBoard`, `startBoardServer`, the state writer (`createStateWriter`), the fold (`foldState`, `stateChange`, `isStateLabel`), the delivery record builder (`deliveryRecord`, `envelopeLine`), or an in-memory T3 connection (`createT3Fake`) from `@filipgutica/devchat/testing`. The fake dedupes a `clientRequestId` only within one token session, as T3 does; `changeNamespace()` stands for a re-approval. Call `close()` on the memory board or `stop()` on the server after each test. The server generates an owner token in its temporary config directory and provides a loopback HTTP client with a fake tailnet login.

Use Node 24 for Board integration tests, as CI does. The package requires Node 22.20 or later: Board 0.56.1 fails to write posts on the tested Node 22.18.0 and 22.19.0 releases because their SQLite binding rejects its numbered parameters. The Board integration tests pass on Node 22.20.0.
