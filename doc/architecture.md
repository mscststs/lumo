# Architecture

Where code lives, which direction dependencies may point, and the two rules that
are enforced by tooling rather than by review. The runtime design (panel / offscreen
host / service worker) has its own documents: [`turn-orchestration.md`](turn-orchestration.md)
and [`shell-unkernel.md`](shell-unkernel.md).

## 1. Runtime shape (why the folders are split the way they are)

```
side panel (view) ──Port lumo:turn──► offscreen document ──sendMessage──► service worker
   one document, one scope per tab     turn host + Linux VM               chrome.* + built-ins
```

Three contexts with different capabilities. Whether a piece of code can run in a given
context is a constraint, not a preference:

| Context | Has | Owns |
|---|---|---|
| side panel / options / preview | full `chrome.*` | UI, settings, its own MCP registry |
| offscreen document | `chrome.runtime` **only**, and not even `getManifest` | turns, the Linux VM, external MCP + extension providers |
| service worker | everything privileged | storage, built-in MCP servers, OAuth window, notifications, collectors |

One capability is missing by design, and it shapes the code that must run there:
**a service worker cannot `import()`.** Chrome rejects it on
`ServiceWorkerGlobalScope` (w3c/ServiceWorker#1356), so any code reachable from
`entrypoints/background.ts` has to be a static import — page-only lazy loading,
including the per-language bundles in `i18n/locales/`, is invisible to it. What
the worker renders (right-click menu labels, completion notification copy) is
therefore generated into one small static table by
`lib/build/worker-copy-plugin.ts` and read through `lib/platform/worker-copy.ts`,
and `npm run check:background` fails the build if a dynamic import reappears in
the worker's import closure.

## 2. Layers

`lib/` is organised by **what the code knows**, not by file type. Dependencies may
only point rightwards:

```
shared → platform → { settings, files } → { ai, conversation, prompt, mcp, shell, tools, skills, page, backup, turn-host } → hooks → components → entrypoints
```

| Folder | Rule | Examples |
|---|---|---|
| `lib/shared` | a **leaf**: no import of any other layer | `utils`, `encoding`, `hash`, `csv`, `frontmatter`, `abort`, `constants`, `image-payload` |
| `lib/platform` | extension runtime adapters; may import a domain's **types** only | `storage`, `storage-schema`, `theme`, `runtime-bridge/-storage/-identity`, `event-bus`, `panel-order`, `panel-scope`/`panel-scope-store`/`panel-ownership`/`active-tab`, `background-turns`, `extension-info`, `page-bootstrap`, `blob-ref`/`file-ref` (the sentinel URL schemes a transcript can carry) |
| `lib/settings` | persisted preferences as value objects + their normalizers | `max-steps`, `busy-send`, `chat-scroll`, `close-panel`, `panel-scope-mode`, `paste-threshold`, `running-badge`, `turn-notification`, `storage-usage` |
| `lib/files` | the file library: storage, edits, MIME, preview tab, zip, message attachments | `storage`, `edit`, `image-types`, `attachment`, `preview-tab`, `zip-download`, `maintenance` |
| `lib/ai` | providers and the turn pipeline | `chat` (entry), `agent-loop`, `compaction-summary`, `provider-*` (including `provider-endpoints`, the brand catalogue — provider → protocols → addresses, see [`provider-catalog.md`](provider-catalog.md) — that the provider form and the model-list lookup all read from), `ocr*`, `image-support`, `image-capability`, `image-resize`, `wire-profile`, `prompt-images`, `prompt-image-surgery` |
| `lib/conversation` | transcripts, drafts, what a dropped file becomes | `store`, `message-*`, `draft-store`, `file-import`, `drop-content` |
| `lib/prompt` | what the model is told, and the composer's vocabulary | `system-prompt`, `sections`, `rules`, `size`, `turn-prompt`, `slash-commands`, `quick-actions`, `context-menu` (the worker's half: it renders the right-click menu from the statically bundled labels and hands the panel an action id, never copy) |
| `lib/mcp` | the MCP feature: registry, transports, servers | `registry`, `register`, `connect`, `broker-state`, `execution-owner`, `builtin-catalog`（内置服务器的 id、工具名、返回形状与 i18n 键的唯一清单）, `servers/`, `transports/`, `oauth/` |
| `lib/shell` | the shell tool: one `sh` over the MCP surface | `descriptor`, `vfs`, `mcp-cli`, `engine`, `unkernel/` |
| `lib/tools` | the tool-access port used by the shell and history conversion | `gateway`, `resolve`, `catalog` |
| `lib/hooks` | the only React-dependent layer under `lib` | `use-now`, `use-media-query`, `use-mention-resolver`, … |
| `store` | React state + the turn orchestration (`store/turn`) | hooks, `stream-machine`, `turn/` |
| `components` | `ui` (shadcn atoms) → `ai-elements` → `chat` (business) | never imports `entrypoints` |
| `entrypoints` | WXT entry points; **may import anything** | `background`, `content*`, `offscreen/`, `sidepanel/`, `options/`, `preview/` |
| `types` | a **leaf**: type-only imports of `lib`, never runtime | enums/unions shared across layers |

Three rules follow from the table and are checked by `npm run check:deps`
(`scripts/check-deps.mjs`, also run by `tests/architecture.test.ts`):

1. `lib/**` never imports `store/**`, `components/**` or `entrypoints/**`.
2. `store/**` never imports `components/**` or `entrypoints/**`; `components/**`
   never imports `entrypoints/**`; `types/**` never runtime-imports `lib/**`.
3. `lib/shared/**` depends on nothing; `lib/platform/**` reaches a domain only for
   **types**; a folder's `index.ts` is for consumers outside it — internal modules
   import siblings by path; and there are no runtime import cycles.

### Image payloads

A `mimeType` is a claim; only bytes are evidence. Every image the app sends is
recognised by its leading bytes in `lib/shared/image-payload.ts`
(`sniffImageMimeBytes`, `normalizeImagePayload`) — a `.png` whose content is a
tool error body is what a provider answers with `400102: The image or video
format is not supported`, a failure that reads like "the model cannot see
images".

The check sits at each trust boundary rather than at one of them:

| Point | What it guarantees |
|---|---|
| `lib/files/storage.ts` (`writeFile`) | the recorded `mimeType` matches the bytes, so a text body written to `shot.png` is stored as `text/plain` |
| `lib/mcp/servers/file.ts` (`file_read`) | a path returns an `image` part only when its header decodes; this also covers rows written before the store reconciled types |
| `lib/shell/mcp-cli.ts` (`--output`) and `lib/shell/images.ts` (spill) | `mcp call --output shot.png` refuses to write text to an image path, and spilled files are named after the real format |
| `lib/mcp/registry.ts` (`mcpToModelOutput`) | a tool's `image` part is normalised or downgraded to text before it becomes a model file part; a stored reference (`lumo-blob:`) is passed through untouched for the projection to resolve |
| `lib/files/attachment.ts` (`storeAttachedImage`) | an attached image is written only if its bytes decode; the message keeps the path, never a copy of the payload |
| `lib/ai/prompt-images.ts` | the single prompt-side gate — `projectPromptImages` — so no `streamText` call carries an image the model cannot consume or the protocol cannot place. It matches both media-type spellings the SDK accepts (`image/png` and a bare `image`), because the latter is resolved from the bytes at send time and would otherwise skip every check |

#### How an image reaches the model

Three facts decide it, and each has exactly one owner:

| Fact | Owner | Values |
|---|---|---|
| what the turn can consume | `lib/ai/image-capability.ts`, resolved once per turn by `image-support.ts` | `vision` (the model decodes bytes), `ocr` (a vision model is configured to describe them) |
| what the protocol can carry | `lib/ai/wire-profile.ts` | `tool-result` (Anthropic, Responses) or `following-user-message` (Chat Completions, whose `tool` messages are text-only) |
| where each image goes | `lib/ai/prompt-images.ts` | kept and re-typed, moved into a user message after the tool run, or replaced by text |

`projectPromptImages` is idempotent and runs on the whole prompt at every request
boundary (turn start, each loop step, a durable compaction rebuild, a steered
message), so history and the live tail follow one rule. Three decisions meet it
there:

- **References.** Two kinds are stored as references rather than bytes, and one
  reader (`readStoredImage`, injected by the turn host) resolves both: a tool
  image is `lumo-blob:<id>` in the transcript, and a user attachment is
  `lumo-file:<path>` — a real file in the shared library (see below). Only the
  images inside the retention window are re-read.
- **Paths are permanent, pixels are not.** A user attachment is one file in the
  shared library, written by `lib/files/attachment.ts` under `tmp/attach-…` — the
  one directory both shell engines expose at `/tmp`, so the path the model reads
  in the prompt is the path it can hand to `file_read`, `ls` or `node -e`. The
  projection appends `[image: /tmp/attach-…png]` to every outcome for it, so an
  image that is scaled, replaced by OCR, over budget, or behind a file the user
  deleted or renamed still leaves the model an addressable path. This is why the
  transcript holds no copy of the bytes: one image is one stored thing, and the
  retention window below never makes an attachment unreachable.
- **Window.** Only the most recent completed turn keeps its tool images; older
  ones become one line of text. Screenshots are the largest thing a prompt
  carries, and a conversation that re-sent all of them would grow without bound.
  User attachments are outside the window: they are replayed on every turn, which
  is what `[image: …]` exists to make safe to revisit later.
- **Budget.** An image over the byte budget **or** over the edge limit is
  downscaled (`lib/ai/image-resize.ts`, `createImageBitmap` + `OffscreenCanvas`,
  EXIF orientation honoured) instead of being dropped: providers reject the whole
  request, not just the image. Both limits are answered from the image header, so
  an image that already fits is never decoded, and a 2811x1907 screenshot is
  scaled even when its PNG compressed under the byte budget — the model pays
  vision tokens per pixel, not per byte. The resize leaves one line in the prompt
  (`[Image resized from 3840x2560 to 2000x1333]`) because a scaled screenshot's
  pixels no longer map onto the page, and a model clicking coordinates would
  otherwise miss. Where those browser APIs are missing the image degrades to a
  text note instead — the resize never throws.
- **Once per turn.** The retention window is decided by the turn's first
  projection (the stored history) and by a durable rebuild, and by nothing in
  between: the loop's incremental passes opt out, because the prompt only grows
  at the end and re-deriving the boundary from a growing array would move it — a
  message the user sends mid-turn would otherwise evict the previous turn's
  screenshots. The mechanics of finding and rewriting images live in
  `lib/ai/prompt-image-surgery.ts`; `prompt-images.ts` holds only the policy, in
  the order scope → budget → capability → protocol.

A model that cannot consume an image gets text in its place: OCR output when a
vision model is configured, a placeholder otherwise. Tools are shaped the same
way: a tool declares what its result may contain (`metadata.outputs`), and
`filterToolsByImageCapability` plus the shell's `ToolGateway` use that one
declaration to hide an image-only tool from a turn that cannot read it.

Attaching is deliberately *not* gated on that capability. `components/chat/ChatInput.tsx`
accepts whatever is pasted, dragged in, or picked from the composer's attach
button, and `lib/conversation/file-import.ts` stores every non-image type it is
handed — an upload is not the moment to guess what a model will do with the
bytes, and the projection above plus `file_read`'s binary report are where the
answer belongs. `image-types.ts` remains the *policy* list (which formats may be
attached); `image-payload.ts` is the *fact* (what the bytes are).

#### Attachment storage

An attached image is written once, by `lib/files/attachment.ts`, and every surface
reaches it through the same path:

| Surface | How it addresses the image |
|---|---|
| the message part | `{ type: 'file', url: 'lumo-file:/tmp/attach-…png' }` — a reference, not the bytes |
| the composer, the transcript | `lib/hooks/use-image-ref-url.ts` reads the file back into an object URL for the thumbnail, so a deleted or renamed file shows as a placeholder instead of a stale copy |
| the model | the bytes, when the turn can use them, plus `[image: <path>]` |
| `file_read`, the shell, any MCP tool | the library path itself |
| the summarizer | `[image: <path>]` (`lib/ai/compaction.ts`), so a fold does not lose the location |

Because the file is the source of truth, renaming or deleting it is a real edit
to the conversation's view of the image — the bubble degrades rather than showing
a second copy that no longer matches the library. Attachments sit in `tmp/`, which
is invisible to the file manager, `@` mentions and backups; they are excluded from
the scratch retention pass (`isAttachmentPath`), since a week-old conversation
still needs its images. Two boundaries follow from that, both accepted: a backup
restores the conversation's paths without the files (the `files` group skips
`tmp/` by design), and deleting a conversation does not collect the attachments
it owned.

Records written before this rule hold an inline data URL instead, and keep
working: `normalizeMessage` reads them as file parts and the projection treats
inline bytes as it always did. There is no migration, so a legacy image is the
one case where an image is stored twice.

### Tool arguments

A tool's `inputSchema` is a contract, and `lib/mcp/argument-normalization.ts` is
where it is enforced: `parseToolCallArguments` coerces, then parses with the
tool's own schema, and every execution boundary calls it — the registry's
model-facing wrapper (`getAllAITools`, which also covers turns that run outside the
worker), `invokeTool` in `lib/turn-host/service.ts`, and `McpToolGateway.invoke`
in `lib/tools/gateway.ts`. The AI SDK already parses on the `streamText` path;
doing it again there is idempotent, and it is what makes the other two paths
behave the same.

Two stages, for two different faults:

- **coerce** — a decimal string in an `integer` / `number` field becomes the
  number it spells, `"true"` / `"false"` become booleans. Only conversions that
  are lossless and mechanically decidable, and each is logged
  (`[Lumo MCP] coerced tool arguments: …`) so model-formatting regressions stay
  visible;
- **parse** — `.default()`s are applied and a value the tool cannot run is
  rejected with one message naming the field and echoing the arguments, which is
  what lets the model fix its own call.

Why both: coercion alone accepts objects a tool cannot use, and parsing alone
rejects calls that only differ by JSON spelling. The paths that skipped parsing
are how `mcp call page_screenshot '{"tabId":N}'` lost the schema's
`default('viewport')`, matched no switch case, returned `undefined`, and had that
turned into a *successful* empty answer by `normalizeToCallToolResult` — four
retried steps for a call one missing field away from working. `page_screenshot`
also keeps a local `?? 'viewport'` guard, and an empty or absent tool result is
now reported explicitly rather than as an empty text part.

External MCP tools declare plain JSON Schema, which validates but does not
transform: their `default`s remain their server's business. The guarantee here is
that a built-in tool's zod contract holds on every path.

### Platform limits are the tool's to absorb

`chrome.tabs.captureVisibleTab` is rate limited, and a refusal is a rate limit
rather than a verdict — the same call succeeds a moment later. `page_screenshot`
waits out `MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND` (`250 / 500 / 900ms`), so a
turn that takes one screenshot for context and another for the user no longer
depends on where the one-second boundary falls. Two other platform answers are
translated instead of forwarded, because the caller can act on the page but not
on the sentence Chrome wrote: a tab with no pixels (`about:blank`, `chrome://*`,
an extension page) is named as such rather than as a missing host permission,
and a closed tab names `browser_tabs` — the command that recovers the ids.
`scripts/e2e/screenshot.mjs` pins all three in a real browser, because the limit
lives in Chrome and a unit test can only mock it.

`mcp call --output` has the same shape of obligation: a path that names an image
refuses text, and the text it refused is written to `<path>.txt` instead of
being discarded, so the caller still gets the reason its call produced text.

### Model requests

Every request to a model — the turn stream, the durable summarizer, the
between-step fold and OCR — starts from the same resolved shape.
`createProvider` turns a stored provider/model pair into a `ResolvedModel`
(provider options such as Responses' `store: false`, the unified reasoning
level, the normalized output budget, the Chat-Completions raw-reasoning flag,
and the Responses raw-tool-input flag), and `modelRequest(resolved)` yields the
SDK-facing options. Call sites
spread it instead of picking fields: OCR once read only `model`, which silently
dropped `providerOptions` and made the Responses provider keep the user's image.
`lib/ai/wire-compaction.ts` takes the same `ModelRequest` object, and
`RunAgentLoopOptions` extends it, so a new request option is added once.

### Storage normalization

`lib/platform/storage-schema.ts` is the one registry of a stored key's type,
default and normalizer. `lib/platform/storage.ts` applies that normalizer to
every path — single reads, writes, export and import — so a value the forms
write and a hand-edited bundle carry the same repaired shape.

### One-time data migrations

Repairs of this install's stored state live in `lib/platform/migrations.ts` and
run from the background entrypoint before any page reads what they repair. The
pass is gated on `migrationVersion` in `chrome.storage.local`, so a start with
nothing to do costs one read instead of the `remove`/`get`/`set` sequence each
migration used to run on every worker cold start.

| Fact | Owner |
|---|---|
| which repairs exist, and in what order | `MIGRATIONS` in `lib/platform/migrations.ts` |
| whether they already ran | `migrationVersion` (not exportable) |
| when a repair may be deleted | its `version` is more than three releases behind the current one |

Every migration is idempotent and a failure leaves the stamp unwritten, so the
next start retries the set. Read-path normalisers (`storage-schema.ts`,
`mcp/settings.ts`, `prompt/system-prompt.ts`) are **not** migrations and are not
version-gated: a configuration bundle exported by any build can be imported at
any time, so they are the import contract rather than a step in one install's
upgrade path.

### Quick actions and the composer

Three things compete for one composer: the page chip a tab-scoped panel seeds into
its blank chat, the draft the user is writing, and a right-click action. The
precedence is fixed — `新对话 < 草稿 < 右键拉起` — and a click resolves to exactly
one of two outcomes, decided in this order:

| Condition (in order) | Outcome |
|---|---|
| the action carries no prompt ("Ask about this page") | **prefill**: the page identity / selection becomes a chip, nothing is sent |
| the panel is executing (`isBusy`: streaming **or** compacting) | **prefill**: the prompt and its chips are written into the input, where the user sends them when the panel is free |
| nothing can accept a turn (no model selected) | **prefill**: same, so the click never ends in silence; the panel's own empty state explains what is missing |
| otherwise — idle, including a panel that is not open yet | **send**: the prompt, page identity and selection go to the turn as one message, then the composer is emptied |

"Emptied" is part of the send, not a follow-up: text, images, every chip and the
stored draft go, because anything left behind would attach itself to the user's
next message as though it were still pending, and the seeded page chip in
particular is a second copy of an identity the action already carried.

| Fact | Owner | Rule |
|---|---|---|
| does the click run now | `lib/prompt/quick-action-routing.ts` (`routeQuickAction`) | only `isBusy` stops an immediate send; input content never does |
| which panel | same | the rightmost idle one; a prefill prefers an input with no user content |
| what "busy" means | `ChatPanel.getRoutingState` | `isStreaming \|\| isCompacting` — and re-checked at delivery, because an image fetch is enough time for a turn to start |
| where the click lands | `components/chat/ChatPanel.tsx` (`runQuickAction`) | sent, or written into the composer — there is no third outcome |
| what a send takes with it | `ChatInput.clearComposer` | the whole composer, draft included |
| may the seam seed a chip | `lib/settings/tab-attach.ts` (`shouldAutoAttachTab`) | lowest priority: only on a blank chat with no draft |
| may a send clear the box | `onSend`'s return value | only when the panel accepted it |

Delivery itself is guaranteed rather than best-effort: `store/useContextMenuPending.ts`
holds a click while the layout is still being restored, but only until a 2 s
deadline, retries instead of dropping when no panel has mounted yet, and
deduplicates by payload identity so two clicks in the same millisecond are two
clicks.

## 3. Known exceptions and debt

The checker prints these as advisories on every run, so they cannot silently grow:

| Advisory | Why it exists | How to pay it down |
|---|---|---|
| `settings-hub edges` (10) | `lib/platform/storage-schema.ts` knows every domain's persisted shape and defaults — that is what a storage schema is | invert it: each domain registers its `key → normalize → default` slice, and the schema composes a registry |
| `lib/mcp ⇄ lib/turn-host` | the worker's `tools:catalog` is produced from the MCP registry, and `lib/mcp/brokered-server` executes through the turn-host bridge | move the bridge protocol into `lib/platform` (it is a transport, not a host feature) |
| `lib/tools ⇄ lib/shell` | `tools/catalog` needs `shell/descriptor` to describe the `sh` tool in history conversion | let callers supply extra descriptors, or move the shell descriptor into `lib/tools` |
| `lib/prompt ⇄ lib/skills` | skills contributes one system-prompt section, and commands are parsed with the prompt vocabulary | pass the section text in, instead of letting `prompt` reach into `skills` |

`lib/ai/chat.ts` is the streaming entry point (~300 lines); the loop, image
handling and summary arithmetic were split out of it. The loop itself
(`lib/ai/agent-loop.ts`) is still the largest single behaviour in the repo — it is
also the one with the densest test coverage, so it moves only with a dedicated
refactor.

## 4. Gates

`npm run compile` (tsc), `npm test` (2,400+ unit/integration cases),
`npm run check:deps` (this document, mechanically), `npm run i18n:check` and — after
a build — `npm run check:background` (no dynamic import in the service worker's
import closure) all run in CI before a package is built. Browser-only paths have
their own scripts under `scripts/e2e/` (turn host, unkernel VM, extension-provider
MCP).
