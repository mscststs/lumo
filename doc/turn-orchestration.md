# Turn orchestration

How one assistant turn is executed, and why the code is split this way.

## Layers

```
components/chat          UI only
store/useChatStream      React composition: conversations, engine client, UI glue
store/turn/host-client   panel side of the Port (snapshots + commands)
store/turn/engine        engine interface + inline engine (no offscreen document)
store/turn/host          offscreen side: slot table, snapshot publishing, detach policy
store/turn/slot          one panel slot's turns (queue, busy-send, retry, regenerate)
store/turn               React-free turn orchestration (runner, session, persistence)
store/stream-machine     pure streaming state machine
lib/turn-host            bridge to the worker, brokered tools, offscreen bootstrap
lib/*                    domain policies (compaction, sizing, failure policy, ...)
```

Dependency direction is one-way. `store/turn` never imports React or a
component; `lib/*` does not import `store/*` at all — persistence lives in
`lib/platform/storage`, so the domain layer never needs the state layer. The
machine-checked version of this rule is in [`architecture.md`](architecture.md)
and runs as `npm run check:deps`.

## Where a turn runs

A turn runs in the extension's **offscreen document**, not in the panel:

```
panel (view) ── Port `lumo:turn` ──► offscreen host ── sendMessage ──► service worker
   snapshot <──                     TurnSlot/TurnRunner                storage, tools,
   commands ──►                     queue, persistence                 identity, notify
```

- Closing the panel disconnects the view. The slot keeps running, and the next
  attach replays a full snapshot (so a reopened panel lands mid-stream).
- A slot is keyed by `(scope, slot)` — a window, or one tab when the panel
  follows the active tab (and holds that tab while the panel is hidden, in
  tab-owned mode; `doc/panel-scope.md`). A view leaving never stops a
  turn, whichever way it leaves: switching tabs, a column squeezed out by the
  width, and a column closed with X all leave the slot running. The engine tells
  the three apart only by what happens to the slot *key* — `detachAndClose` keeps
  it (the view comes back to the same slot), `park` gives the id back to the
  layout while the turn keeps going. Neither applies `closePanelBehavior`, which
  is a statement about the side panel document, not about a column.
- Switching to **another conversation** in the same panel parks the running slot
  rather than aborting it: the panel's key moves to a fresh slot, the running one
  becomes an un-attachable `#orphan` that keeps streaming (badge, notification and
  the history list's running dot keep tracking it). Opening that conversation
  again adopts the parked slot, so the reply is still there, mid-stream.
  `abandon` — the command that really stops a turn — is therefore sent only by
  delete and clear, never by navigation or by a layout gesture.
- `host-state` also reports `held`: the conversation each attached slot holds. A
  conversation has one writer (`saveConversation` replaces the record), so a panel
  sends the user to whoever holds it; only a race reaches the takeover, which moves
  the slot and tells the loser (`conversation-taken`).
- A parked slot is reported to every panel with `parked: true`. That flag is what
  makes the owning-tab affordance accurate: the tab is still open, but its panel
  shows the conversation the user moved to, so the reply has to be adopted instead
  of travelled to (`owningTabToFocus`).
- Every snapshot carries `instanceId` beside `seq`, and a client compares `seq` only
  within one instance. A panel's view can be re-keyed onto another `TurnSlot` (a
  parked conversation adopted back, a retired slot replaced), and each instance
  counts from its own base: comparing bare numbers threw the new conversation away
  and left the panel rendering the old one, rows included. The panel additionally gates every
  conversation-scoped field on the snapshot naming the conversation on screen
  (`lib/turn-host/snapshot-scope.ts`) — a switch is a storage write plus a Port
  round trip, and `appended` rows are appended, not matched by id.
- The conversation pointer has **one writer**: the panel. The host may only clear it
  (when a conversation moves scope, or is deleted). A second writer would put a
  parked slot's background compaction back into the panel's key and pull the view
  away from the open chat.
- The running list carries one visibility fact (`visible` = panel attached *and* on
  screen), because the badge and the completion notification used to ask two
  different questions and disagreed for a panel in a background window.
- The completion notification id encodes the window and tab that finished, so its
  click returns the user to that reply. One global id meant a second completion
  replaced the first and the click could only focus the window already in front.
- The running list is republished whenever its identity changes, and forced on
  attach and when a panel becomes visible. Those two forced paths are the
  reconciliation: `host-state` is event-driven, so a message lost to a dying port
  would otherwise leave a conversation marked as running (or unmarked) until the
  next unrelated change.
- `detachAndClose` (and `park`) post the command and disconnect once the host has
  answered, with a bounded fallback timer for a host that died mid-flight. The
  host's reply is the ordering point in both directions: Chrome delivers port
  messages asynchronously, so a disconnect the host sees first is indistinguishable
  from a closed panel — which under
  `closePanelBehavior: 'stop'` would abort the very turn these commands exist to
  keep running.
- `closePanelBehavior: 'stop'` restores the old behaviour: detach aborts the
  turn and persists it as interrupted.
- The worker owns everything the offscreen document cannot do: it only receives
  `chrome.runtime` (measured on Chrome 156), so storage, the built-in MCP tools,
  OAuth and notifications are brokered per call. The worker can be terminated
  between any two calls; `sendMessage` re-creates it.
- MCP sessions follow the same split, and the split is one predicate
  (`lib/mcp/execution-owner.ts`): the worker exports `builtin` + `webmcp` as a
  catalog, and the host opens its own session for every other transport
  (HTTP/SSE endpoints, extension providers) via `connectOwnedServers()`. A host
  has no `focus` event, so `TurnRunner.prepare` asks for those sessions at every
  turn start — that is where a provider installed or approved since the last turn
  is picked up.
- Platforms without an offscreen document (Firefox) use `InlineTurnEngine`,
  which drives the *same* `TurnSlot` in the panel document.

## Modules

| Module | Responsibility | Knows about |
|---|---|---|
| `stream-machine.ts` | Streaming state (`isStreaming`, `parts`, `turn`, `liveUsage`, retry/compaction flags, error) as pure transitions | nothing else |
| `useCompactionNotice.ts` | Transient compaction banner + timer/cleanup | React state |
| `turn/session.ts` | Abort controller, ownership/staleness, one pending retry timer | nothing |
| `turn/persistence.ts` | Turn snapshots, throttled/forced checkpoints, teardown flush, final save | conversation + part types |
| `turn/runner.ts` | The turn itself: prompt prep, `chatStream` wiring, retries, overflow recovery, pre-send and between-step compaction | `lib/*`, `store/storage`, session, persistence |
| `turn/slot.ts` | One panel slot: queue, busy-send policy, retry/regenerate/compact, runner lifetime | runner, persistence, the slot's ports |
| `turn/host.ts` | Offscreen: Port server, per-scope slot table, coalesced snapshots, attach/detach policy, adoption of a detached slot, running-turn broadcast | slot, `lib/host-storage`, `lib/turn-host` |
| `turn/host-storage.ts` | The conversation writes the host owns: authoritative vs durability-only, revision bump, window pointer | conversation-store, panel-storage |
| `turn/host-client.ts` | Panel: reconnect, `seq` ordering, command requests | protocol |
| `turn/engine.ts` | The contract both engines implement + the inline engine | slot |
| `useChatStream.ts` | Conversation selection, engine attach, conversation mutations (delete, variants), UI state | all of the above |
| `lib/turn-host/protocol.ts` | The wire: commands, events, `SlotSnapshot`, reply rules | turn/host types only |
| `lib/turn-host/bridge.ts` | Host ⇄ worker calls (storage, built-in tools, notifications, badge), tool budgets and cancellation | runtime messaging |
| `lib/turn-host/service.ts` | The worker's side of that bridge; owns the long-lived `chrome.*` work | `lib/mcp`, chrome APIs |
| `lib/turn-host/ensure.ts` | Creates (and reuses) the single offscreen document | chrome.offscreen |
| `lib/mcp/brokered-server.ts` | The host's stand-in for a worker-executed tool server (catalog + `getTool` by CLI name) | bridge, protocol |
| `lib/turn-host/badge.ts` | Toolbar badge from the slots that are running and not visible | running-badge |
| `lib/platform/runtime-storage.ts` / `runtime-identity.ts` | Host-side stand-ins for `chrome.storage` / `chrome.identity` | bridge |
| `lib/conversation/message-merge.ts` | The transcript the reader sees: stored rows + live reply + appended rows, pure | message types |
| `lib/settings/close-panel.ts`, `lib/settings/running-badge.ts` | Persisted policy/value objects for their settings | storage schema |

## Data flow

```
handleSend
  └─ useChatStream → engine.send(...)   (host: Port command; inline: direct)
       └─ TurnSlot: append user message, persist it,
                    apply turn/start { appended: [message], delivered: queuedId }
       └─ new TurnRunner(input, ports)
            ├─ prepare: system prompt, runtime context (request tail), settings, OCR
            ├─ execute: pre-send compaction (once), projection, fingerprint
            └─ chatStream
                 ├─ onUpdate        → persistence.setParts + dispatch parts + throttled checkpoint
                 ├─ onUsage         → dispatch liveUsage
                 ├─ onStepComplete  → resume snapshot + forced checkpoint
                 ├─ pullQueuedInput → the composer's queue, at a step boundary
                 ├─ onInputInjected → persistence.closeSegment + saveDraft
                 │                     + dispatch turn/steer (new identity, empty parts,
                 │                       tail = closed segment + message, delivered = queuedId)
                 ├─ onCompactBeforeStep → durable fold, dispatch compacting, return projection
                 ├─ onCompaction    → wire-fold lifecycle (fallback)
                 ├─ onFinish        → persist (open + save) + dispatch turn/settled
                 └─ onError         → decideStreamFailure:
                                        retry  → session.schedule(next attempt)
                                        overflow → fold once, then retry the turn
                                        fail   → dispatch failed, checkpoint, notify, invalidate
```

The reducer is the only place streaming state changes. The runner emits
`StreamAction`s through a port; it never calls `setState`.

### The command channel before the slot exists

`engine.send` is a fire-and-forget Port message, and the two things it depends on
are asynchronous: the offscreen document is created on demand, and the first
`snapshot` is what proves the host processed this view's `attach`. A command sent
before either is rejected by the host (`Cannot run "send" before attach`), so
`TurnHostClient` **holds user actions** — `send`, `enqueue`, `retry`, `compact`,
`regenerate`, `deleteMessage` — and replays them in order on the first snapshot. View state
(`attach`, `detach`, `visibility`, `select`, `park`) is convergent and keeps being
re-sent rather than held.

Without that, the window between "the panel document mounted" and "the slot was
bound" was a hole that swallowed actions silently: a right-click action (or a
message typed the instant the panel appeared) cleared the composer and started no
turn, with nothing logged. Held actions are discarded on `dispose`/`park`, because
they belong to a view that no longer exists.

## Steering (messages composed mid-turn)

A turn is one assistant message — until the user sends something while it is
streaming. That message waits in the panel's queue (it is not in the conversation
yet), and the loop delivers it at the first boundary it continues past: after a
step's tool results are folded into the prompt, before the next request. From
then on the turn has two segments:

```
user(1) → assistant(segment 1: complete, closed at the boundary)
        → user(2, the queued message)
        → assistant(segment 2, streaming under a new id)
```

- **The closed segment is not `interrupted`.** It ended where the model paused
  for its tools, so nothing was lost; the continuation is a new message.
- **The loop reports parts per segment.** `latestParts` stays cumulative (a
  resume snapshot replays the whole wire prompt) but every callback — stream
  updates, usage anchor, checkpoint, result — is relative to the open segment.
  Otherwise the UI would render the closed segment twice.
- **Delivery disables durable compaction for the rest of the run.** The injected
  message is persisted by `closeSegment`, so it is both stored transcript and
  live tail; a durable rebuild would append it twice. The in-memory fold rewrites
  the whole prompt instead.
- **The boundary is a view event, not only a write.** `closeSegment` returns the
  messages it added (the closed segment, then the user message) and the runner
  ships them with the `turn/steer` transition; the slot keeps them in
  `snapshot.appended`. The panel applies them through
  `mergeTranscript(persisted, streaming, appended)`, which replaces the
  interrupted checkpoint the reader may be holding *in place* and places the
  user message where the continuation will follow it. Reading the write back
  instead would race the segment reset: the view would show the stale checkpoint,
  then swap it for the closed copy, and the reply would appear to rewrite itself
  while the user's message stayed missing until the turn settled.
- **A queued message waits in the composer, not in the chat.** The strip above
  the input is the queue's place: the message the user will send next, resting
  where it will leave from. It is not a transcript row, because it has not been
  delivered — showing it inline made a *queued* message look *sent*.
- **The hand-off is one snapshot.** `pullQueuedInputs` peeks: the entry stays in
  the strip while the loop builds the prompt, and `turn/steer` carries both the
  rows it added and the id it delivered, so the slot trims the queue and appends
  the transcript row in the same publish. Taking it earlier left a window — an
  IndexedDB write wide — where the message was in neither place.
- **A sent message is a transcript row at once.** The slot publishes the outgoing
  message with the turn start (`snapshot.appended`), so the row does not wait for
  the record to be read back; the stored copy replaces it by id. This is also
  what makes the drain path (a queued message that becomes its own turn) gapless.
- **A transcript edit goes through the slot.** Deleting a message is a slot
  command (`deleteMessage`), not a panel write: the slot re-reads the record,
  trims from the message onward, shrinks `appended` to the surviving prefix (an
  id-miss row left there would be appended back by `mergeTranscript`), and
  persists the result — or removes the conversation when the prefix is empty.
- **A finished reply survives the hand-off to storage.** `turn/settled` clears
  the live parts synchronously while the stored copy arrives after an
  asynchronous re-read; `holdUnpersistedReply` keeps rendering the last live
  message until the record holds the same id (and never across a conversation
  switch, which is what `+` does). Without it the answer vanished for one
  IndexedDB round trip and came back.
- **`park` is final for the client.** Closing a column drops the host binding and
  latches `attach` off in the client: the close itself updates panel state, which
  re-runs the attach effect, and that used to recreate the slot the host had just
  forgotten under a recycled id. The turn is not part of that deal — it keeps
  running as a parked slot (see `doc/panel-scope.md`).
- **Anything still queued when the turn ends** is sent by `useChatStream` as its
  own turn.
- **The user can opt out of steering entirely.** `uiSettings.busySend` decides
  what a mid-turn send does: `steer` (default) delivers at the next boundary;
  `interrupt` aborts the turn, waits for its terminal write via
  `TurnRunner.whenSettled()` — the replacement must be ordered *after* the reply
  it interrupted — and then sends immediately. Nothing is queued in that mode.

## Invariants

1. **Soft stop vs hard abort.** `TurnSession.abort()` aborts the request but
   keeps ownership, because `chatStream` routes the abort into
   `onFinish('aborted')` and that callback must persist the partial reply and
   swap the streaming bubble for the saved message. `dispose()` (switch,
   teardown) drops ownership so the abort path cannot write into a newer turn.
   `isCurrent()` deliberately ignores the abort signal; only ownership counts.

2. **Settled turns are terminal.** `TurnRunner.persist` sets `settled` before
   saving; `stop()` and `flush()` become no-ops afterwards. Without this, a
   teardown after a finished turn could overwrite the saved message with an
   "interrupted" draft.

3. **Compaction never mixes bases.** A durable between-step fold replaces the
   stored prefix and keeps the live wire tail. Once an in-memory fold has
   rewritten the whole prompt — or a steered message was persisted mid-turn —
   the durable path is disabled for the rest of the run; otherwise a second
   durable rebuild would append the tail twice.

4. **The current turn is never summarized.** A between-step fold operates on the
   stored conversation (which excludes the in-flight assistant segment) and hands
   the loop a projection; the loop keeps the segment's wire messages as a tail.

5. **The hook owns no turn internals.** It keeps only the active runner handle,
   the resume snapshot mirror, the turn identity mirror and the notice. All
   per-turn mutable state lives in the runner and dies with it.

## Extension points

- **New turn lifecycle step**: add a method to `TurnRunner` and a `StreamAction`
  if it needs UI state; do not add setters to the hook.
- **New failure policy**: extend `lib/ai/stream-failure.ts`; the runner only
  dispatches the returned action.
- **New compaction trigger**: call `compactTurn` (or the runner's compactor)
  rather than duplicating plan/summarize/apply.
- **New persisted field**: `TurnPersistence` is the only place that builds the
  assistant message.
