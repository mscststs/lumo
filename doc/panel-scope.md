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

The panel document is deliberately **not** tab-specific (`path` stays global).
A tab-specific path would make every tab switch reload the document — the bundle
re-parsed, React state lost — and Chromium does not promise that a hidden
per-tab instance stays alive. One document that re-renders for another scope costs
nothing and depends on nothing undocumented.

## Identity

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
| loses its slot (split column closed, panel too narrow) | `release()` — stopped, partial reply persisted as `interrupted` |

The order in the middle row matters: Chrome delivers port messages
asynchronously, so the client posts `detach` and only disconnects ~50 ms later.
A disconnect the host sees first is indistinguishable from a closed panel and
would apply `closePanelBehavior` to a turn the user merely navigated away from.

Switching back re-attaches to the same binding key and replays a full snapshot, so
the panel lands mid-stream rather than restarting it.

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
- **Retirement.** A slot displaced by an adoption is disposed if idle, or moved to
  `#orphanN` (un-attachable) if it is still working, so it finishes rather than
  being cancelled.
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
Deleting a conversation, clearing history, or closing its split column still
stops the turn; navigation never does.

## Background work in the UI

The host publishes `host-state` (`RunningTurnInfo[]`) to every attached panel, which
`lib/platform/background-turns.ts` and `useBackgroundTurns()` expose. It covers
every scope, so the list marks conversations that are running **in another tab, in
another window, or parked behind another chat in this very panel**. The
conversation list marks those conversations with a running dot.

### Two independent questions

A running slot carries two separate facts, and conflating them is what makes the
history list jump to the wrong chat:

| fact | field | meaning |
|---|---|---|
| identity | `scope`, `slot` | which tab/window and which panel slot |
| ownership | `parked` | whether it still owns that scope's conversation pointer |
| presentation | `visible` | whether the user can see it (panel attached *and* on screen) |

`visible: false` means two opposite things: the user switched *tabs* (the slot
still owns that tab's pointer, so returning shows the reply), or the user switched
*conversations* in that same panel (the pointer now names another chat, so
returning shows the wrong one). `parked` is the difference. `visible` is one field
on purpose: the badge and the completion notification used to ask two different
questions ("is a panel attached?" vs "is the panel on screen?") and disagreed for a
panel in a background window.

So selecting a running conversation follows one rule
(`owningTabToFocus`, `lib/platform/background-turns.ts`):

| slot state | what the user expects | action |
|---|---|---|
| `visible` | it is on screen somewhere | go to that tab/window (`lib/platform/focus-tab.ts`) |
| detached, not parked | that tab restores it from its pointer | go to that tab |
| parked | that tab is showing a different chat | **do not travel** — adopt it here |
| tab gone | nowhere to go | adopt it here |

Adoption (`host.attach` → `adoptable`) is what makes the last two rows work: the
live slot is re-keyed into this panel, so the reply keeps arriving mid-stream.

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
- **A pointer may name a deleted conversation.** The restore path clears it instead
  of re-reading a missing record on every mount, and `forget` clears every scope
  that pointed at the deleted conversation.
