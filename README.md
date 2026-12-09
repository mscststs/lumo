# Lumo

AI-powered browser sidebar assistant — a browser extension that brings a full-featured AI agent directly into your browser.

Lumo connects to third-party LLM APIs and provides deep browser integration through the Model Context Protocol (MCP), enabling the AI to interact with tabs, pages, network, DevTools, and more.

## Installation

### Chrome Web Store (stable)

**[Install Lumo from the Chrome Web Store](https://chromewebstore.google.com/detail/lumo/cgfnadidpooocnkalljpdmelmaponefa)**

### Microsoft Edge Add-ons (stable)

**[Install Lumo from Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/lumo/ngbkkjamclloepccimlbfffkcablpahh)**

The two listings are the same codebase published twice, so either is the easiest
way to install and both auto-update. Note that **store versions lag behind the
code in this repository** — each release has to pass that store's review, so
recently merged features and fixes are usually not in them yet. Each listing is
also a separate extension from the other, with its own settings and data.

### Latest build from GitHub Actions (up to date)

Every push to `main` is built by the [Build & Upload Extension](../../actions/workflows/build.yml) workflow, which publishes the packed extension as an artifact:

1. Open the [latest successful workflow run](../../actions/workflows/build.yml?query=is%3Asuccess).
2. Download the `lumo-chrome-mv3` artifact from the run's **Artifacts** section (requires being signed in to GitHub).
3. Unzip it — GitHub wraps artifacts in a zip, and inside you get the unpacked extension directory.
4. Go to `chrome://extensions` (or `edge://extensions`), enable **Developer mode**, click **Load unpacked**, and select the unzipped directory.

Caveats of this route: it does **not** auto-update (repeat the steps to upgrade), the browser will show a "disable developer mode extensions" warning on startup, artifacts expire after GitHub's retention period, and it installs as a separate extension from either store version. Builds from `main` are unreleased code and may be unstable.

You can also [build from source](#getting-started) yourself.

## Features

### AI Chat Sidebar
- Stream-based conversations with multi-model support
- Image input for vision-capable models
- Multi-turn tool-calling agent loop (AI autonomously uses browser tools)
- Conversation history with search and management
- Streaming Markdown rendering with code highlighting and math support
- Stop generation / retry on failure
- Turns keep running after the side panel is closed: the reply is waiting when
  you come back, and finishing raises the completion notification. Choose
  "Interrupt" in `Settings → Execution → When the Side Panel Closes` to restore
  the previous stop-on-close behaviour
- Toolbar badge showing how many replies are running while you cannot see them
  (`Settings → Execution → Toolbar Badge`: background only / always / off)

### Built-in MCP Servers (Browser Tools)

| Server | Capabilities |
|--------|-------------|
| **Browser Core** | Tabs, windows, bookmarks, history, cookies, downloads, navigation |
| **Page Interaction** | DOM reading/querying, clicking, form filling, screenshots, JS execution |
| **Network Monitor** | Request capture, URL blocking/redirecting, header modification |
| **DevTools Advanced** | CDP-based input simulation, accessibility tree, full-page screenshots, device/network emulation |
| **File Manager** | Read, write, patch, and preview files stored in the extension (IndexedDB) |

### Agent Skills

A skill is a directory under `skills/` holding a `SKILL.md` with YAML frontmatter,
following the [Agent Skills specification](https://agentskills.io/specification):

```markdown
---
name: pdf-tools
description: Extract text and tables from PDFs. Use when reading or converting one.
---

Read `references/formats.md` before converting a document.
```

- Only the index — name, description and path — is added to the system prompt. The
  instructions are read on demand with `file_read`, so a skill costs a few dozen
  tokens until it is actually used.
- `/skill:pdf-tools extract report.pdf` loads a skill explicitly, for the cases
  where the model does not route to it on its own. The instructions arrive as a
  **skill attachment** on the message — the composer keeps only your request, and
  the chip can be removed, dragged to another panel, or re-sent like any other
  attachment.
- **Settings → Files → Skills** is the management view: every installed skill with
  its routing description, `/skill:<name>` trigger, license, file count, and the
  validation diagnostics that explain why a skill does not load — plus delete for
  the whole skill.
- Skills are imported from a `.zip`, a folder, a drop, or a **GitHub repository
  URL**. A repository is listed first — one API request for its tree, then only the
  manifests, so the review can show descriptions and sizes before anything is
  downloaded — and only the skills you pick have their files fetched. If that
  listing is blocked, rate limited or too large to list, the whole archive is
  downloaded instead; only when both paths fail is the import reported as failed.
  Every import is reviewed before anything is written: the package's skills are
  listed with the same metadata the Skills tab shows, new ones arrive selected,
  already-installed ones are listed but unchecked (ticking one is how an update
  happens), and manifests that cannot load are shown with the reason. **Files** is the
  document view: upload, search, preview, download, and drop a folder to import
  its files. Nested directories are preserved, an archive holding several skills
  installs all of them, and every `SKILL.md` inside becomes one skill. Files under
  `skills/` are kept when the file manager is cleared.

### External MCP Server Support
- Connect to remote MCP servers via **HTTP Streamable** or **SSE** transport
- Add/remove/enable/disable servers from the settings UI
- Real-time connection status (connecting, connected, sign-in needed, error)
- Auto-discovery of tools provided by external servers
- **OAuth 2.1 authorization** per the MCP authorization spec: protected-resource
  metadata discovery, dynamic client registration, authorization code + PKCE,
  and rotating refresh tokens. A connection never starts the browser flow by
  itself — it sends the stored token, refreshes once when the server rejects it,
  and otherwise waits for the user to sign in from the server card. Credentials
  are bound to the server and its URL, and are never part of a config export.
  Servers that authenticate with a static secret keep working through the
  `Authorization` header field — a manual header always takes precedence over the
  automatic flow.

### Programmatic Tools (experimental)

Settings → Execution → Experimental → **Programmatic tools** replaces the flat MCP tool
list with four tools:

| Tool | Purpose |
|------|---------|
| `file_read` | Read a file; images come back as images |
| `file_write` | Create or replace a file |
| `file_edit` | Patch a file in place |
| `sh` | Run a bash-like script |

`sh` is one execution surface for everything the other servers expose. It
supports pipes, redirections, variables, functions, loops and globs, plus `grep`,
`sed`, `awk`, `jq`, `find`, `xargs`, `curl`, `node`, `tar`, `zip`/`unzip`,
`yq` and `iconv`.

A tool is addressed by **its own name** — the server is a lookup, not something
you have to remember. `<server>.<tool>` is accepted too, and is the only form that
can settle a name two servers share (WebMCP pages expose short names per tab).

What a call prints is the **tool's own text**. `--raw` is the same thing, and
`--json` is the only form that wraps it in `{content, isError}` — which is also
what `node`'s `tools.*` returns. `mcp describe <tool>` prints the return shape
above the schema, so a script knows it can read `page_read`'s `markdown` field
without a discovery call.

```bash
# Every MCP server — built-in, external, WebMCP and extension providers — is a
# shell command. Discover the return shape before calling it.
mcp list
mcp tools browser
mcp describe page_snapshot
mcp call page_snapshot '{}' | jq -r .snapshot | head -20

# Look at the head of a result without cutting a document in half: --peek counts
# characters and says how many remain, which `head -c` cannot do.
mcp call page_read '{"tabId":N}' --peek 200

# `--output` writes image bytes whenever the path names an image (or the
# result is image-only), so a screenshot tool that also returns a caption
# still produces a real PNG. `--quiet` keeps the payload out of stdout.
mcp call page_screenshot '{"scope":"viewport"}' --output tmp/shot.png --quiet
ls -l tmp/shot.png

# Batched calls: one JSON request per line, run in parallel.
printf '%s\n' '{"target":"browser_tabs","params":{}}' | mcp batch
```

A name that cannot be placed answers with the next command instead of a verdict:
a tool under the wrong server names the server that has it, an ambiguous name lists
the qualified addresses, and an unknown name points at `mcp find <keyword>`.

- **One filesystem.** The shell's `/` is the same IndexedDB store the file tools
  and the Files view use, so `echo hi > notes.md` and `file_read notes.md` name
  the same file. `skills/` is writable like any other directory.
- **Locale.** `TZ` is set from the browser's time zone, so `date` and date
  arithmetic match the user's clock instead of UTC.
- **Full network.** `curl` and JavaScript `fetch` use the extension's host fetch
  with no allow-list, matching what an MCP server can already reach.
- **JavaScript.** `node -e '<script>'` runs in QuickJS/WASM with top-level
  `await` (also in `-p` expressions and ES module syntax), Node-shaped timers,
  `Buffer`, `AbortController`/`AbortSignal`, `Headers`/`Response`,
  `TextEncoder`/`TextDecoder` (including `gbk`/`big5`/`shift_jis` decoding and
  `fatal`/BOM rules), `crypto` hashes and HMACs, `zlib`, `stream`,
  `structuredClone`, `tools.<server>.<tool>()` (images it returns are written
  to `tmp/` and attached to the shell result, exactly like `mcp call`), `mcp.*`,
  the whole `fs` surface (async **and** `*Sync`) and unrestricted `fetch`.
  `require` resolves builtins (`path`, `path/posix`, `path/win32`, `os`, `util`,
  `events`, `fs`, `fs/promises`, `crypto`, `buffer`, `child_process`, `url`,
  `timers`, `zlib`, `stream`, `stream/promises`, `readline`, `querystring`,
  `string_decoder`, `perf_hooks`, `module`, `assert`) plus relative
  `.js`/`.json` files from the VFS. `module`, `exports`, `__filename` and
  `__dirname` exist in the entry script; static `import`/`export` is downgraded
  to the CommonJS shims and `import()` resolves through the same loader, so
  `const fs = await import('fs')` returns the ESM namespace.
- **Locales.** QuickJS ships without ICU, so `Intl` (and `toLocaleString`,
  `localeCompare`) is delegated to the extension's own ICU through the bridge:
  dates, numbers, currencies, collation and plural rules match the browser
  instead of falling back to engine defaults.
- **Shell from JavaScript.** `child_process.exec` runs a command in the same
  interpreter and captures stdout/stderr/exit code:

  ```js
  const { stdout } = await exec('mcp call browser_tabs');
  exec('exit 3', (error, stdout, stderr) => console.log(error?.code));
  ```

  `execFile`/`spawn` quote their argv and call `exec`, with `stdout`/`stderr`
  exposed as event streams. `execSync` cannot exist on a WASM-bridged VFS: it
  fails with a message naming the `await` replacement.
- **Synchronous fs.** `fs.*Sync` works because the VFS is snapshotted into
  memory before the script starts: metadata always (the host index is already
  in memory) and file contents when the script reads synchronously. Mutations
  are journalled and replayed into the store when the script ends — even when
  it fails or times out — and the journal is flushed before `exec`/`tools.*`,
  so a subprocess sees the script's writes and vice versa. Async and sync `fs`
  share that one view, so mixing them inside a script stays consistent.
  Bounds worth knowing: a synchronous read of a file created by something else
  mid-script asks for `await fs.readFile`, and a file library above 64 MiB is
  not snapshotted at all (same message).
  Likewise there is no `node_modules` resolution, no socket-level
  `http`/`net`, no Python and no SQLite. `Intl` is not in the engine, but the
  shim above provides it.
- **Bounded output.** stdout/stderr are capped at 2000 lines / 50 KB for the
  model; anything longer is written to `tmp/` and the path is reported. That
  path is clickable in the tool card, because the spill file is hidden from the
  file library.
- **Scratch files stay scratch.** `tmp/` is readable from both the shell and
  `file_read`, but it is hidden from the Files page, the preview's file list,
  `@` mentions and backups, and entries older than seven days are pruned at
  startup together with their now-empty directory records.
- **Lazy runtime.** The interpreter (just-bash + QuickJS) is a separate chunk
  loaded on the first `sh` call, so turning the mode off costs nothing at
  startup. Scripts run in the side panel itself: a CPU-bound loop can block the
  UI, and an infinite loop never yields the thread back — not even to the
  turn's abort signal. Pass `timeoutMs` for anything that might not finish.
- **Isolated scripts.** Guest code cannot reach `chrome.*`; it only gets the
  bridge the shell exposes. Network access is unrestricted by design, so review
  destructive commands the same way you would review a tool call.

There is no configurable structural budget: the interpreter's command/loop/
output counters are deliberately unbounded, QuickJS has no fixed memory ceiling
(it grows until the browser heap does), and the only bound on the script itself
is the `timeoutMs` the model passes. A single `mcp call` inherits exactly the
same rule: no implicit deadline, so it runs until the tool returns or the turn
is aborted, plus whatever ceiling the tool imposes on itself (a page wait, a tab
load, an external server's own response time). There is no separate VFS quota
either: the shell writes to the same file library as the file tools, and the
browser's IndexedDB quota is the real limit.

Turning the switch off restores the previous per-tool MCP list exactly; history
from both modes stays readable.

### Linux Shell (experimental)

With **Programmatic tools** enabled, Settings → Execution → Experimental →
**Shell engine** (`内核实现`) selects how `sh` runs: the default `just-bash`
interpreter, or the shared Alpine VM `unkernel`. It is opt-in and parallel: with
`just-bash` selected, every path above is unchanged.

- **One VM, shared.** The kernel runs in a single offscreen document per browser
  profile, so every side panel and every open window sees the same machine,
  files, processes and page cache. A script's process group is terminated when
  its call returns, so background work cannot leak into another window.
- **Files.** The shared library is mounted at `$HOME` (`/home/lumo`):
  `notes.md`, `$HOME/notes.md` and file_read's `notes.md` are the same file.
  Paths from the skills index are relative to that root, so
  `sh skills/<name>/<script>` (or `sh ~/skills/...`) works without a leading
  slash; `/skills` is kept as a compatibility alias. `/` is the machine's own
  root, and `/tmp` is the library's `tmp/`, so spilled shell output is readable
  with `file_read` and vice versa.
- **Tools.** Real bash and GNU coreutils/grep/sed/awk, `rg`, `tar`, `gzip`,
  `zip`/`unzip`, `jq`, `yq` and `iconv`; `node -e` still runs in QuickJS and
  `mcp` still reaches every server.
- **Network policy.** Only `curl`/`wget` and JavaScript `fetch` reach the
  network, through the extension's host fetch. Package managers (`apk`, `apt`,
  `npm`, `pip`, …) and direct network clients (`ssh`, `nc`, …) are blocked on
  `PATH`; `apk` still answers queries (`apk info`, `apk list --installed`), and
  the entry points are stubbed at their absolute paths, so nothing can install or
  open a socket by accident.
- **Requirements.** Chrome/Edge 137+ (offscreen document + JSPI). The select
  only appears while Programmatic tools is on, and only where the host can run
  the VM.
- **Build.** The kernel and the base Alpine image are vendored assets, and the
  image the extension ships is assembled from them: `npm run vendor:unkernel`
  (about 27 MB, not committed — 43 MB of the old layout was a trimmed Debian
  image alone). The build cross-installs bash, GNU coreutils/grep/sed/find/diff,
  gawk, jq and ripgrep into Alpine with `apk --root`, then removes what a script
  cannot use; see [`doc/shell-unkernel.md`](doc/shell-unkernel.md) for the
  package list and the busybox-versus-GNU evidence behind it.
- **Test.** `npm run e2e:unkernel` boots the offscreen host in a real Chrome;
  `scripts/e2e/unkernel-turn.mjs` drives a real turn against a local fake model
  and asserts both backends (see the script header for the two launch commands).

See [`doc/shell-unkernel.md`](doc/shell-unkernel.md) for the runtime shape, the
command surface and the known limits.

### Multi-Provider Model Support
- OpenAI-compatible API (Chat Completions)
- OpenAI Responses API
- Anthropic Claude API
- Google Gemini API
- Any OpenAI-compatible gateway (e.g. OpenRouter, Azure, local proxies)

### Settings & Customization
- Model & provider configuration
- Custom system prompts
- Light / Dark theme
- Internationalization (English & Chinese)
- File manager for AI-generated files, with a separate Skills view for installed
  capabilities (metadata, diagnostics, import, delete)
- Chat debug inspector
- Execution settings: tool step cap, completion notifications, context
  compaction, what happens to a running reply when the panel closes, and the
  toolbar badge

## Tech Stack

| Category | Technologies |
|----------|-------------|
| Framework | [WXT](https://wxt.dev) (Chromium Extension MV3) |
| UI | React 19, Tailwind CSS 4, shadcn/ui, Radix UI |
| AI | [Vercel AI SDK](https://ai-sdk.dev) (`ai`, `@ai-sdk/openai`, `@ai-sdk/anthropic`, `@ai-sdk/mcp`) |
| Animation | Motion (Framer Motion) |
| i18n | i18next + react-i18next |
| State | Zustand, Chrome Storage API |
| Markdown | Streamdown (streaming markdown renderer) |
| Build | Vite 7, TypeScript 5.9 |
| Shell (experimental) | just-bash, QuickJS (WASM) |

## Getting Started

### Prerequisites

- Node.js >= 18
- npm

### Install

```bash
npm install
```

### Development

```bash
npm run dev
```

This starts WXT in development mode with hot reload. Load the extension from `.output/chrome-mv3` in Chrome or Edge (`chrome://extensions` / `edge://extensions` → Developer mode → Load unpacked).

### Build

```bash
npm run build
```

Production build output goes to `.output/chrome-mv3`.

### Package for Distribution

```bash
npm run zip
```

### Releasing to the Chrome Web Store

Publishing is tag-driven and does not run on ordinary pushes to `main`:

1. Bump `version` in `package.json`.
2. Commit the change.
3. Push a matching tag, e.g. `git tag v1.0.24 && git push origin v1.0.24`.

The [Publish workflow](../../actions/workflows/publish.yml) then builds the package once, verifies that the tag, `package.json`, and the zip manifest all agree, and publishes that same zip to both the Chrome Web Store and the Microsoft Edge Add-ons listing. The version must also be greater than the one already published on each store.

Manual runs from the Actions tab support `publish`, `upload` (no review submission), and `status` (read-only); `skip_upload` is a recovery switch for retrying only the publish step after an upload succeeded. The same checks are available locally without consuming a submission:

```bash
npm run zip
node scripts/release/cws-publish.mjs --mode check
node scripts/release/cws-publish.mjs --mode status   # needs the CHROME_* env vars
node scripts/release/cws-publish.mjs --mode publish --skip-upload  # recovery only
```

### Releasing to the Microsoft Edge Add-ons

The same tag publishes the same zip to Microsoft Edge Add-ons right after the
Chrome submission, through the Edge Add-ons v1.1 API (`ApiKey` + `X-ClientID`).
It reads three more repository secrets:

| Secret | Where it comes from |
| --- | --- |
| `EDGE_API_KEY` | Partner Center → Microsoft Edge → **Publish API** → API keys |
| `EDGE_CLIENT_ID` | Same page, the Client ID shown next to the keys |
| `EDGE_PRODUCT_ID` | Partner Center → Microsoft Edge → **Overview** → Product ID (a GUID) |

`EDGE_PRODUCT_ID` must be the Partner Center product GUID. The 32-character id
in the store URL is the extension id, not the product id: the script reads
`EDGE_CRX_ID` only as a fallback and refuses it, because the endpoint accepts
nothing but a GUID. Edge has
no read-only status endpoint, so the manual `status` mode degrades to the local
package check there. `skip_upload` still applies: it re-submits the draft the
store already holds.

```bash
npm run zip
node scripts/release/edge-publish.mjs --mode check
EDGE_API_KEY=… EDGE_CLIENT_ID=… EDGE_PRODUCT_ID=… \
  node scripts/release/edge-publish.mjs --mode upload --expected-version v1.0.31
EDGE_API_KEY=… EDGE_CLIENT_ID=… EDGE_PRODUCT_ID=… \
  node scripts/release/edge-publish.mjs --mode publish --skip-upload  # recovery only
```

### Type Check

```bash
npm run compile
```

## Project Structure

Dependency rules, layer ownership and the tooling that enforces them live in
[`doc/architecture.md`](doc/architecture.md). The short version:

```
├── entrypoints/
│   ├── sidepanel/       # Chat UI (a view: turns run in the offscreen host)
│   ├── options/         # Settings (hash-routed, one folder per feature)
│   ├── preview/         # File preview page
│   ├── offscreen/       # Background runtime: turn host + Linux VM
│   ├── background.ts    # Service worker (privileged broker + collectors)
│   └── content*.ts      # Content scripts (injected on demand)
├── components/
│   ├── ui/              # shadcn atoms
│   ├── ai-elements/     # AI conversation rendering
│   └── chat/            # Chat-specific composition
├── lib/
│   ├── shared/          # Leaf helpers (no other layer)
│   ├── platform/        # Runtime adapters: storage, theme, messaging, tabs
│   ├── settings/        # Persisted preferences as value objects
│   ├── files/           # File library: storage, edits, preview, zip
│   ├── ai/              # Providers + the turn pipeline (chat, loop, compaction)
│   ├── conversation/    # Transcripts, drafts, attachments
│   ├── prompt/          # System prompt assembly + composer vocabulary
│   ├── mcp/             # MCP registry, transports, servers, WebMCP, OAuth
│   ├── shell/           # Programmatic mode: VFS, sh, mcp/node commands
│   ├── tools/           # Tool-access port + history conversion catalogue
│   ├── hooks/           # The only React under lib/
│   └── turn-host/       # Offscreen host ⇄ worker bridge
├── store/               # React state (hooks) + turn orchestration (turn/)
├── i18n/                # Internationalization (55 locales)
├── types/               # Shared types (leaf: type-only imports)
└── assets/              # Global styles and static assets
```

## Browser Support

- Chrome and other Chromium-based browsers (MV3) — available on the [Chrome Web Store](https://chromewebstore.google.com/detail/lumo/cgfnadidpooocnkalljpdmelmaponefa)
- Microsoft Edge (MV3) — available on [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/lumo/ngbkkjamclloepccimlbfffkcablpahh)
- Firefox support available via `npm run dev:firefox` / `npm run build:firefox`.
  Firefox has no offscreen document, so a turn runs inside the panel document
  there: closing the panel still stops it. Everything else works the same.

## Architecture note: where a turn runs

A turn (the model stream, the tool loop, retries, compaction) executes in the
extension's offscreen document, not in the side panel:

- the panel is a **view**: it sends commands and renders snapshots over a
  `chrome.runtime` Port (`lumo:turn`);
- the **offscreen document** owns the turn, the queue and the conversation
  writes, so closing the panel detaches a view instead of cancelling an answer;
- the **service worker** executes what the offscreen document cannot: settings
  (`chrome.storage`), the built-in MCP tools (tabs, scripting, debugger, …), the
  OAuth window and notifications. Offscreen documents only receive
  `chrome.runtime`, which is what forces this split.

Measured constraints behind that choice: a service worker is terminated after
~30s idle and a single message handler is cut at ~6 minutes, while an offscreen
document stays alive indefinitely with normal timers. See
[`doc/turn-orchestration.md`](doc/turn-orchestration.md).

## License

[MIT](LICENSE) © mscststs
