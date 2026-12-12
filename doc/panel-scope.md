# Panel scope

What one side panel document is *about*, and what changes when it is about a tab
instead of a window.

## The constraint

Chrome gives a window **one** side panel surface: `sidePanel.setOptions({ tabId })`
switches what that surface shows per tab, it does not open a second panel. Two
side panels are therefore only ever possible in two windows.

So "follow the active tab" is not a second panel — it is a different **scope** for
the one panel. Everything per-panel (conversation pointer, split layout, drafts,
model choice, the turn host's slot table) is keyed by `(scope, slot)`.

The panel document is deliberately **not** tab-specific (`path` stays global) in
both shipped modes. A tab-specific path would make every tab switch reload the
document — the bundle re-parsed, React state lost — and Chromium does not promise
that a hidden per-tab instance stays alive. One document that re-renders for
another scope costs nothing and depends on nothing undocumented.

## Who owns the surface

`uiSettings.panelScope` decides what the panel is *about*; `uiSettings.panelNewTab`
decides what opening a tab does to it (`'sync'` or `'isolated'`). Only the pair
`tab` + `isolated` changes the surface itself, and
`lib/platform/panel-ownership.ts` is the one place that tells Chrome about it:

| mode | registration | a new tab | coming back |
|---|---|---|---|
| `window` (default) | extension-wide entry enabled | panel stays open, showing the window's chat | unchanged |
| `tab` + `isolated` (default) | extension-wide entry **disabled**; a tab gets its own entry as it is activated | panel closes | panel reappears, same document |
| `tab` + `sync` | extension-wide entry enabled | panel stays open on the new tab's own blank chat | unchanged |

Leaving `tab` + `isolated` is the one direction that is not live: those entries
cannot be removed, so the switch restores the window-wide entry and reloads the
extension (see the boundaries below). The settings page asks before writing that
change, because the reload is destructive; cancelling leaves the stored pair and
the control untouched. It also asks before the *other* change — entering tab-owned
panels closes the panel that is open right now — but only while a panel is on
screen, since otherwise there is nothing to see happen
(`panelChangeEffect` in `lib/settings/panel-scope-mode.ts`).

A tab is registered when it is created, when it is activated, and when it is
replaced (`chrome.tabs.onReplaced`): a prerendered or BFCache-restored tab arrives
under a new id, and Chrome hands the old entry to nobody.

Tab-owned mode uses Chrome's own per-tab panel state instead of any call of ours
(`lib/platform/panel-ownership.ts` is the only writer):
`sidePanel.open()` needs a user gesture, so "close it on the new tab and open it
again on the way back" cannot be written as a pair of API calls. Measured on
Chrome 156 — the same behaviour the extension relies on, not a documented
promise:

| observation | result |
|---|---|
| switch to a tab with no entry | panel closes; its document stays alive, `visibilityState: 'hidden'` |
| switch back to a tab whose panel was open | panel reappears, same `documentId` (no reload) |
| register a tab, never open it | no panel on that tab |
| user closes the panel (X, `/exit`), then returns | stays closed — Chrome clears that tab's state |
| `setOptions({ enabled: false })` | closes the open panel immediately |
| toolbar action click | still opens/toggles the panel (Chrome's `openPanelOnActionClick`) |
| `setOptions({ tabId, path: '' })` | the tab has no panel; its document is destroyed |

Everything per-tab (conversation pointer, layout, drafts, host slot) is unchanged:
the key is still `(scope, slot)`, and a tab-owned document simply resolves its
scope to its own tab. Two rules make that safe:

- **A hidden document keeps its tab** (`observeActiveTab` in `panel-scope.ts`). It
  is only on screen when its own tab is active, so following the strip while
  hidden would repoint it — and the host slot its turn is attached to — at another
  tab. Frozen, several tab-owned documents coexist without ever claiming the same
  `(scope, slot)`; they also tell the host `panelVisible: false` while hidden, so
  the badge and the completion notification stay honest.
- **`sidepanel:opened`/`closed` mean on screen, not merely alive**
  (`entrypoints/sidepanel/App.tsx` emits them on `visibilitychange`). Presence
  itself still asks the browser (`runtime.getContexts`, which counts hidden
  documents) and treats these events as triggers, so the two do not contradict
  each other — see the presence boundary below.
- **A hidden document does not claim the host slot.** The view registers its attach
  payload either way, but only attaches while it is on screen; coming back
  re-attaches unconditionally (`TurnEngine.reclaim`), because the host gives a slot
  to the last view that attached and a plain re-attach there would be folded into a
  visibility update.

The document stays the same one for every mode: `sidepanel.html`, one bundle, and
in tab-owned mode one instance per tab that ever opened the panel.

## The page a new chat starts with

`uiSettings.attachTabToInput` (`'always'`, the default, or `'never'`) decides
whether a blank chat in a tab-scoped panel opens with its page already in the
composer. It is the same `page-context` chip the `@` picker adds: `tabId`,
`title` and `url`, so `page_*` / `browser_*` act on this tab instead of on
whichever tab happens to be active when the request lands. The row is only
rendered in tab scope, and the runtime gate is the scope itself — a
window-scoped panel has no page of its own, so the stored value is inert there
(`lib/settings/tab-attach.ts`).

Seeding happens when a tab-scoped panel shows a **blank chat**: first mount
(`/exit` then re-open, a new tab, a new window), `+`, and `/new`. Not when a
conversation is opened — and not during the moment a restore is still in flight,
which is why the decision waits for `useChatStream`'s `isConversationReady` and
for the composer to mount (`isDraftReady`). `lib/hooks/use-tab-attach-autofill.ts`
owns the machinery:

- **One chip per tab.** The composer itself replaces an existing `page-context`
  for the same tab (`mergePageContextAttachment`), so a quick action, a restored
  draft and this seed converge on one chip instead of stacking three.
- **Removing it sticks.** A blank chat is seeded once (a "new chat epoch" is
  claimed before the tab is read), so a chip the user deleted does not come back
  on the next render — only the next new chat earns a new seed.
- **Unreadable tab, no chip.** A tab closed between the scope resolving and the
  read is an ordinary race: the composer is left alone.
- The chip is a **snapshot**, like a `@` mention. Navigating afterwards leaves the
  old `title`/`url` on it; `tabId` still points at the right tab.

## Identity

A quick action is addressed to a **panel**, not to the extension. Chrome gives
several tab-owned documents the same `chrome.storage.session`, so the worker stores
the action under that panel's scope key — `contextMenuPending:w12` for a
window-scoped panel, `contextMenuPending:w12.t34` for a tab-scoped one
(`contextMenuPendingKey` in `lib/prompt/context-menu.ts`, derived with `scopeForMode`
from `uiSettings.panelScope` alone). Each document reads, watches and clears only its
own key, and a payload whose own `pageContext.tabId` disagrees with the address is
discarded: a tab id is unique only within a session, so an unconsumed action can
outlive its tab and a later tab inherit the id. A single global key was both wrong
addresses (the first document to react claimed it, in a background tab) and lost
actions (a second click overwrote one not yet consumed).

```ts
PanelScope = { windowId: number; tabId: number | null }   // null = window scope
```

`lib/platform/panel-scope.ts` owns the whole derivation (pure functions, no React
and no `chrome.*`), so the side panel, the offscreen host and the options page
agree by construction:

| | window scope | tab scope |
|---|---|---|
| `scopeKey` | `w12` | `w12.t34` |
| conversation pointer (session) | `w12_currentConversationId_1` | `w12.t34_currentConversationId_1` |
| model choice (session) | `w12_selectedModel_1` | `w12.t34_selectedModel_1` |
| visible layout (session) | `w12_splitViewVisible` | `w12.t34_splitViewVisible` |
| intended order (session) | — (global `splitViewLayout` in local) | `w12.t34_splitViewOrder` |
| draft (IndexedDB) | `12:1` | `12.t34:1` |
| host slot | `w12:p1` | `w12.t34:p1` |

Window-scope strings are byte-identical to the ones earlier builds write, so
default users need no migration. Tab ids are only valid inside a browser session,
which is why tab-scoped pointers live in `chrome.storage.session` — a restart
clears them, and a reused tab id can never inherit them.

## Resolution

`usePanelScopeSync` (mounted once in `entrypoints/sidepanel/App.tsx`) resolves

1. the window id (`chrome.windows.getCurrent`),
2. the `panelScope` setting (`uiSettings.panelScope`, default `'window'`; offered
   on the Personalization page under "Sidebar & Chat" — it describes the panel's
   workspace, not what the agent is allowed to do),
3. in tab mode, the window's active tab (`lib/platform/active-tab.ts`),

and publishes the result through `lib/platform/panel-scope-store.ts`. The value is
written **synchronously from the tab event**, before React renders, because
`useChatStream`'s unmount cleanup decides between "keep the turn running" and
"stop it" by comparing the scope it mounted with the current one — a React value
would still hold the old one at that point.

Unresolved (`null`) is a distinct state: nothing renders until the scope is known,
so a panel can never mount against a guessed scope. Platforms without
`chrome.sidePanel` (Firefox's window-level sidebar) degrade to window scope.

## Where a turn lives

| the panel… | what happens to its turn |
|---|---|
| loses the document (panel closed, window closed, extension reloaded) | `detach(closePanelBehavior === 'stop')` |
| **loses its scope** (user switched tabs) | `detachAndClose(false)` — the turn keeps running; only the view leaves |
| **leaves the screen** (panel too narrow, or its column closed) | `detachAndClose(false)` on the unmount, `park()` on an explicit close — both keep the turn running |

A view leaving is never a cancel. `+` already worked that way (it parks the running
slot); a column that the window squeezed out, and a column closed with X, follow the
same rule. Nothing about a split-view gesture is destructive on its own.

The engine keeps two things apart, and neither of them is "stop":

- **`detachAndClose(false)`** — the view is gone but the slot stays: the scope moved,
  or the layout took the column off screen. The slot waits at its key, so the panel
  re-attaches to it when it comes back and lands mid-stream.
- **`park()`** — the slot *id* is given up (the layout recycles ids, so a surviving
  binding would hand the next panel on that id a turn it never started) while the
  turn keeps running as a parked slot, reachable through the running list and
  adopted back when its conversation is opened. Idle slots are simply dropped.

The ordering matters in both: Chrome delivers port messages asynchronously, so the
client posts the command and only disconnects once the host has answered (with a
bounded fallback timer if the host died mid-flight). A disconnect the host sees first
is indistinguishable from a closed panel and would apply `closePanelBehavior` to a
turn the user merely navigated away from.

Switching back re-attaches to the same binding key and replays a full snapshot, so
the panel lands mid-stream rather than restarting it. The pointer is never written by
the host, and a narrowed column keeps its pointer, which is what makes the return
identical rather than merely similar.

## Host slot table

`bindings: Map<bindingKey, Binding>` in the offscreen host, one slot per
`(scope, slot)`. Only the current scope's slots hold a port (only its panels are
mounted), so the port count stays at the split-view maximum. Everything else is a
detached slot — possibly still streaming.

- **Adoption.** When a panel attaches with a conversation that a *detached* slot
  already owns, the view takes over that slot: the turn moves
  with the conversation instead of being duplicated or restarted. This is what
  makes the `panelScope` switch seamless and what makes a background turn
  retrievable after its tab was closed, or the user came back to a chat it parked.
  Constraints: no live port on the source, and exactly one candidate — a candidate
  in the same window, then the same slot index, wins.
- **Parking and retirement.** Two events take a slot out of reach of its key without
  cancelling it: a column close (`park`) and a slot displaced by an adoption. Both go
  through `host.clearSlot`: an idle slot is dropped, a working one moves to
  `#orphanN` — a key nothing can attach to by name — and keeps publishing, so the
  badge and the running list stay honest. The difference is `Binding.orphaned`: a
  `park`ed slot is exactly what adoption is for, a retired one is only alive to
  finish its turn and is skipped by `adoptable`.
- **Retention.** Detached, idle slots are dropped after 30 minutes; running slots
  are never collected. Closing a tab needs no signal: its slots are already
  detached, and the conversation is durable. The parked set is additionally bounded
  (`MAX_PARKED_SLOTS = 6`): when it grows past that, the parked slots with nothing
  left to do are dropped first — reopening one loads it from disk — and a slot that
  is still streaming is never chosen.

## Leaving a conversation

Switching to another conversation (history, `+`, `/new`) **parks** the running
slot instead of aborting it: the panel's key gets a fresh slot, and the reply keeps
streaming in an un-attachable `#orphan` binding. Its queued messages stay with it —
they were written for that conversation, and its turn still delivers them.
Returning to the conversation adopts the parked slot, so the user lands mid-stream.
Only two things stop a turn the user did not stop: deleting the conversation (or
clearing history) and `closePanelBehavior: 'stop'` when the whole documented panel
goes away. Closing a column is not one of them — it parks, like `+` does.

## Background work in the UI

The host publishes `host-state` (`RunningTurnInfo[]`) to every attached panel, which
`lib/platform/background-turns.ts` and `useBackgroundTurns()` expose. It covers
every scope, so the list marks conversations that are running **in another tab, in
another window, or parked behind another chat in this very panel**. The
conversation list marks those conversations with a running dot.

### Three independent questions

A running slot carries three separate facts, and conflating them is what makes the
history list jump to the wrong chat:

| fact | field | meaning |
|---|---|---|
| identity | `scope`, `slot` | which tab/window and which panel slot |
| reachability | `attached` | whether a panel view is still bound to it (the scope's panel document exists) |
| ownership | `parked` | whether it still owns that scope's conversation pointer |
| presentation | `visible` | whether the user can see it (`attached` *and* on screen) |

`visible: false` covers three different situations: the user switched *tabs* (the
slot still owns that tab's pointer and still has a view, so returning shows the
reply), the user switched *conversations* in that same panel (`parked`: the pointer
now names another chat, so returning shows the wrong one), or the panel itself is
**gone** (in `tab + isolated` mode closing a tab's panel destroys its document and
Chrome clears that tab's entry, so returning shows nothing at all). `visible` is
still one field on purpose: the badge and the completion notification used to ask
two different questions ("is a panel attached?" vs "is the panel on screen?") and
disagreed for a panel in a background window. The two halves are reported
separately — `visible` stays the presentation, `attached` is the reachability —
because only the second one decides whether travelling is worth it.

So selecting a running conversation follows one rule
(`owningTabToFocus`, `lib/platform/background-turns.ts`):

| slot state | what the user expects | action |
|---|---|---|
| `visible` | it is on screen somewhere | go to that tab/window (`lib/platform/focus-tab.ts`) |
| attached, not parked, not in front | that tab restores it from its pointer | go to that tab |
| detached, not parked | its panel document is gone (`tab + isolated`, panel closed) | **do not travel** — adopt it here |
| parked | that tab is showing a different chat | **do not travel** — adopt it here |
| tab gone | nowhere to go | adopt it here |

Adoption (`host.attach` → `adoptable`) is what makes the last three rows work: the
live slot is re-keyed into this panel, so the reply keeps arriving mid-stream.

`attached` is part of `host-state`'s change key (`collectRunning` →
`publishRunning`) as well as of the payload: a *hidden* panel going away moves
neither `visible` nor `parked`, so `attached` is the only field that describes what
changed. (`held` happens to move with the port too, so that publish would occur
even without it — it is in the key so the rule does not rest on that coincidence.)

The completion notification asks the same question from the worker side. It cannot
adopt anything — there is no panel there — so its click reopens the panel
(`sidePanel.open`) before activating the tab, while the click's user gesture is
still valid (`entrypoints/background.ts`).

Whichever row applies, choosing a conversation in the history list closes the
list (`ChatPanel`'s select handler, before it navigates): the row has been
picked, so the overlay has done its job. It is not closed by the local open path
alone — travelling to another tab or window leaves this panel's document, and in
window scope this panel, exactly as it was, so a close that only happened on
opening would still show the list on return.

The dot itself is deliberately one visual: the user asks "where is my reply", and
both answers to that — travel to the tab, or adopt it here — end with the reply on
screen. Splitting the dot into two states would say more than the question needs.

The dots and the toolbar badge are two renderings of the same collection
(`TurnHost.collectRunning`), so they cannot disagree: the dots mark every running
conversation, the badge counts the ones the user cannot see, one per conversation
(not per slot). `runningBadge: 'background'` is the default for the same reason the
dot exists at all — a reply being watched already has its own spinner.

A parked slot has stopped owning its scope's pointer, which is why adopting one
must **not** clear that pointer (`forgetPointer` is skipped for parked slots): it
names the conversation the other panel is showing, and clearing it would blank
that panel on its next restore.

## Vocabulary

Three ids describe a panel, and they are not interchangeable:

| name | what it is | where it lives |
|---|---|---|
| **slot** | the panel's identity: the suffix on its storage keys and the second half of the host's binding key | `panel-storage.ts`, `ChatPanel`'s `slot` prop, `scopeModelKey(scope, slot)` |
| **position** | where it sits on screen, left to right | `PanelLayout.order` |
| **logical index** | "how many panels from the right", i.e. `N-1-position` — the UI-facing numbering that gives the rightmost panel its role flags | `panel-order.ts` |
| **instance** | one `TurnSlot` object, which outlives a view: `SlotSnapshot.instanceId` names it so a re-keyed view does not drop the next snapshot as "older" | `host-binding.ts`, `protocol.ts` |

Everything above the layout speaks **slot**; nothing calls it a "panel id" any more.
The protocol used to (`panelId`), and `ChatPanel`'s prop was `panelIndex` while
carrying the slot — the same word meaning three things is how a comparison against
`held.panelId` nearly went wrong.

## One writer per conversation

`saveConversation` replaces the whole record, so two slots checkpointing one
conversation erase each other's messages. Two things now keep it to one:

- **The panel is told who holds a conversation.** `host-state` carries `held` (every
  *attached* slot's conversation); selecting one that another panel holds activates
  that tab — or focuses that window — instead of opening it here.
- **The host refuses to duplicate.** A genuine race (both panels opening it before
  either saw the other) is resolved by a takeover: the slot moves to the panel that
  asked, and the other is told (`conversation-taken`) so it moves to a blank chat.
  The loser ends with no binding at all, which is what makes a second writer
  impossible rather than merely unlikely.

## Observability

`TurnHost.debugBackground()` reports `{ parked, orphaned, idleSweeps, running }`, the
bounded summary of this machinery. It exists because the only other view of it is a
string log in an offscreen document nobody opens devtools on.

## Known boundaries

- **Page tools — and the prompt — follow the scope.** A tab-scoped turn passes its
  tab as `ToolInvokeContext.tabId` / `McpToolExecutionContext.tabId`
  (`lib/ai/chat.ts` → `lib/mcp/brokered-server.ts` → the built-in page servers), so
  `page_*` acts on the conversation's tab even if the user switched away. The same
  id overrides the system prompt's runtime-context reader
  (`store/turn/runner.ts` → `readTab`), so the "current page" section and the tools
  always describe the same tab. Window scope leaves the field unset and keeps the
  active-tab behaviour. The tool descriptions and the capability index say so
  (`lib/mcp/descriptions.ts`: "this conversation's tab, or the active tab").
- **New tab, new chat.** A tab with no pointer shows a blank conversation and no
  record is written until the first send. A tab that has one restores it.
- **New tab, one panel.** Tab scope restores its own intended order
  (`w…#splitViewOrder`) and defaults to a single panel, which is the "a new tab
  behaves like a new window" contract.
- **Setting switch mid-stream.** `copyScopeState` carries the pointers to the new
  scope (never overwriting values it already has) and the host adopts the running
  slot, so the reply keeps arriving.
- **Tab ids are session-scoped.** A closed tab's scope state is cleared as soon as a
  panel sees the tab close (`clearScopeState`), and everything else is session-scoped
  and inert; composer drafts are additionally pruned when their tab is gone.
- **Tab-owned panels are one document per owned tab.** Chrome keeps a hidden
  tab-specific panel document alive, which is what makes the return instant and
  mid-stream; it also means one full app instance per tab that ever opened the
  panel. There is no eviction: dropping a tab's registration (`path: ''`) is
  permanent, and would cost that tab its panel for good. A session that opens the
  panel on many tabs therefore holds many documents.
- **Leaving tab-owned mode reloads the extension.** Chrome has no API to remove a
  tab's entry (navigation, reload, discard and moving a tab between windows all
  keep it), and only reloading the extension drops the whole set — measured: after
  a reload, `getOptions({ tabId })` no longer carries a `tabId`. So switching back
  restores the window-wide entry and reloads. That is deliberate: the alternative
  is a window holding both models at once, which shows up as one chat rendered by
  several documents that disagree about progress. The settings page asks for
  confirmation first, and the dialog names the cost: the offscreen host goes with
  the reload, so a reply that is streaming right now stops. Cancelling writes
  nothing — the previous pair stays stored and the control returns to it.
- **Changing the mode closes the open panel.** Disabling the extension-wide entry
  is what turns the surface per-tab, and Chrome applies it immediately. Nothing
  reopens it for you: `open()` needs a user gesture, so the next action click (or
  the next visit to a tab that owns a panel) is the one that brings it back. The
  way back does not even have that option: the reload closes every panel, and the
  window-owned one returns on the next click. Both directions ask first: the reload
  one is destructive, and the entering one closes a panel the user can see.
- **Presence is "a panel document exists".** `runtime.getContexts` counts hidden
  tab-owned documents, so the options page's drag-to-panel affordance can be
  offered while the panel is not on screen. Being permissive there only leaves an
  affordance unused (see `lib/platform/side-panel-presence.ts`). The
  `sidepanel:opened`/`closed` events are on-screen facts and are used as re-probe
  triggers only; a consumer that needs "visible right now" has to combine the two
  rather than read either as the answer.
- **Window scope ignores `panelNewTab`.** With one shared workspace, "which tab
  owns the panel" has no meaning; the control is hidden and the stored value is
  kept for whenever the panel returns to tab scope.
- **A pointer may name a deleted conversation.** The restore path clears it instead
  of re-reading a missing record on every mount, and `forget` clears every scope
  that pointed at the deleted conversation.
- **A turn can run with nothing on screen to stop it.** That is the price of "a view
  leaving never cancels a turn", and it is why the running list exists: the
  conversation's dot adopts the reply back into a visible panel, and the toolbar
  badge counts it. Widening the panel brings the column — and the stream — back.
- **`tabId` scope, another tab, and a reply in a column that still does not fit.**
  Clicking the dot travels to that tab first (`owningTabToFocus`), where the same
  reply may still be in a column the width hides; a second click adopts it there.
  The list cannot know the other tab's width, and guessing would be worse.
- **Platforms without an offscreen document (Firefox).** The inline engine's slot
  lives in the panel document, so it has nothing to detach *to*: `detachAndClose` and
  `park` both abandon there, and a narrowed or closed column keeps the old
  destructive behaviour. This is a capability boundary, not a policy — see
  `store/turn/engine.ts`.
