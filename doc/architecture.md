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

Three contexts with different capabilities, so "can this code run here?" is a
real question rather than a stylistic one:

| Context | Has | Owns |
|---|---|---|
| side panel / options / preview | full `chrome.*` | UI, settings, its own MCP registry |
| offscreen document | `chrome.runtime` **only**, and not even `getManifest` | turns, the Linux VM, external MCP + extension providers |
| service worker | everything privileged | storage, built-in MCP servers, OAuth window, notifications, collectors |

## 2. Layers

`lib/` is organised by **what the code knows**, not by file type. Dependencies may
only point rightwards:

```
shared → platform → { settings, files } → { ai, conversation, prompt, mcp, shell, tools, skills, page, backup, turn-host } → hooks → components → entrypoints
```

| Folder | Rule | Examples |
|---|---|---|
| `lib/shared` | a **leaf**: no import of any other layer | `utils`, `encoding`, `hash`, `csv`, `frontmatter`, `abort`, `constants`, `image-payload` |
| `lib/platform` | extension runtime adapters; may import a domain's **types** only | `storage`, `storage-schema`, `theme`, `runtime-bridge/-storage/-identity`, `event-bus`, `panel-order`, `panel-scope`/`panel-scope-store`/`panel-ownership`/`active-tab`, `background-turns`, `extension-info`, `page-bootstrap` |
| `lib/settings` | persisted preferences as value objects + their normalizers | `max-steps`, `busy-send`, `chat-scroll`, `close-panel`, `panel-scope-mode`, `paste-threshold`, `running-badge`, `turn-notification`, `storage-usage` |
| `lib/files` | the file library: storage, edits, MIME, preview tab, zip | `storage`, `edit`, `image-types`, `preview-tab`, `zip-download`, `maintenance` |
| `lib/ai` | providers and the turn pipeline | `chat` (entry), `agent-loop`, `compaction-summary`, `model-images`, `provider-*`, `ocr*`, `image-projection` |
| `lib/conversation` | transcripts, drafts, attachments | `store`, `message-*`, `draft-store`, `file-import`, `drop-content` |
| `lib/prompt` | what the model is told, and the composer's vocabulary | `system-prompt`, `sections`, `rules`, `size`, `turn-prompt`, `slash-commands`, `quick-actions`, `context-menu` |
| `lib/mcp` | the MCP feature: registry, transports, servers | `registry`, `register`, `connect`, `broker-state`, `execution-owner`, `servers/`, `transports/`, `oauth/` |
| `lib/shell` | programmatic mode | `descriptor`, `vfs`, `mcp-cli`, `unkernel/` |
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
| `lib/ai/image-projection.ts` | the single prompt-side gate: `normalizeImagesForVision` (vision models) or `projectImagesForNonVision` (the rest), so no `streamText` call carries an undecodable image part |
| `lib/mcp/registry.ts` (`mcpToModelOutput`) | a tool's `image` part is normalised or downgraded to text before it becomes a model file part |

`components/chat/ChatInput.tsx` applies the same rule at paste/upload time, so an
unusable paste never becomes a thumbnail the model cannot see. `image-types.ts`
remains the *policy* list (which formats may be attached); `image-payload.ts` is
the *fact* (what the bytes are).

### Tool arguments

A tool's `inputSchema` is the model-facing declaration, not a runtime gate. The
host advertises brokered tools as plain JSON Schema without a validator, and the
worker calls `execute` with the arguments it received, so a built-in tool's zod
schema is never parsed on that path.

`lib/mcp/argument-normalization.ts` is the one recovery layer, applied wherever
arguments enter a tool: the registry's model-facing wrapper (`getAllAITools`,
which also covers turns that run outside the worker), `invokeTool` in
`lib/turn-host/service.ts`, and `McpToolGateway.invoke` in
`lib/tools/gateway.ts`.

- a decimal string in an `integer` / `number` field becomes the number it spells;
- `"true"` / `"false"` in a `boolean` field become booleans;
- everything else is left untouched, so a genuinely wrong value is rejected by
the tool that knows what it means (`getTargetTabId` names `tabId` and the value
it received instead of forwarding it to Chrome's IDL validation).

The declaration sent to the model stays strict, and a conversion is logged
(`[Lumo MCP] coerced tool arguments: …`) so model-formatting regressions are
visible rather than silent.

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
`npm run check:deps` (this document, mechanically) and `npm run i18n:check` all run
in CI before a package is built. Browser-only paths have their own scripts under
`scripts/e2e/` (turn host, unkernel VM, extension-provider MCP).
