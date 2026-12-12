# Lumo

A browser sidebar with an AI agent. It talks to third-party LLM APIs and drives the browser
over MCP: reading pages, switching tabs, watching network traffic, running DevTools
commands, managing files, executing scripts.

Things people ask it to do:

- “Summarize this page and list the links I need.”
- “Fill in this form across three tabs, then check the confirmation.”
- “Why is this request failing? Inspect it and retry with the right header.”
- “Read this CSV, draft a summary, save it as `notes.md`.”

## Installation

### Chrome Web Store

**[Install from the Chrome Web Store](https://chromewebstore.google.com/detail/lumo/cgfnadidpooocnkalljpdmelmaponefa)**

### Microsoft Edge Add-ons

**[Install from Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/lumo/ngbkkjamclloepccimlbfffkcablpahh)**

Both listings are the same codebase and update on their own. They install as separate
extensions, each with its own settings and data. Store builds trail `main` while a release
sits in review.

### Latest build from GitHub Actions

Every push to `main` runs the [Build & Upload Extension](../../actions/workflows/build.yml)
workflow:

1. Open the [latest successful run](../../actions/workflows/build.yml?query=is%3Asuccess).
2. Download the `lumo-chrome-mv3` artifact (GitHub sign-in required).
3. Unzip it and load the inner folder from `chrome://extensions` → Developer mode →
   **Load unpacked**.

This one does not update itself, shows the developer-mode warning, and installs separately
from the store builds. It is unreleased code.

You can also [build from source](#getting-started).

## Features

### Sidebar chat

- Streaming chat across providers; vision models accept images
- The model calls the browser tools below on its own, across turns
- Conversation history with search
- Streaming Markdown with code highlighting and math
- Stop, retry, regenerate, or queue a message while a reply is streaming
- Replies keep running when the panel closes: come back and the answer is there, and a
  notification says when it finished. Close behaviour and the running badge live in
  `Settings → Execution`

### Built-in MCP servers

| Server | What it does |
|--------|--------------|
| **Browser Core** | Tabs, windows, bookmarks, history, cookies, downloads, navigation |
| **Page Interaction** | DOM reading and querying, clicking, form filling, screenshots, JS execution |
| **Network Monitor** | Request capture, URL blocking and redirects, header edits |
| **DevTools Advanced** | CDP input simulation, accessibility tree, full-page screenshots, device and network emulation |
| **File Manager** | Read, write, patch and preview files kept in the extension (IndexedDB) |

### Skills

A skill is a folder with a `SKILL.md` (YAML frontmatter), following the
[Agent Skills specification](https://agentskills.io/specification). Only the index goes
into the system prompt: name, description, path. The instructions are read on demand with
`file_read`, so an installed skill costs a handful of tokens until it is used.

- `/skill:<name>` loads one explicitly, for when the model would not pick it on its own
- Import from a `.zip`, a folder, a drop, or a GitHub repository URL
- `Settings → Files → Skills` lists installed skills with description, trigger, license and
  validation results. You approve an import before anything is written

### External MCP servers

- Remote servers over **HTTP Streamable** or **SSE**
- Add, remove, enable and disable servers; connection status is live
- Tools are discovered from each server
- **OAuth 2.1** for protected servers: metadata discovery, dynamic client registration,
  PKCE, rotating refresh tokens. A static `Authorization` header still works and wins over
  the automatic flow

### The tool surface

Four tools instead of one declaration per capability:

| Tool | Purpose |
|------|---------|
| `file_read` | Read a file; images come back as images |
| `file_write` | Create or replace a file |
| `file_edit` | Patch a file in place |
| `sh` | Run a bash-like script |

`sh` covers everything the other servers expose: pipes, redirection, variables, functions,
loops, globs, plus `grep`, `sed`, `awk`, `jq`, `find`, `xargs`, `curl`, `node`, `tar` and
`zip`. Every MCP tool is a command, and the shell shares one filesystem with the file tools:

```bash
mcp list
mcp call page_snapshot '{}' | jq -r .snapshot | head -20
mcp call page_screenshot '{"scope":"viewport"}' --output tmp/shot.png
```

`node -e` runs in QuickJS/WASM with `fetch`, `fs` and the same `tools.*`. Long output is
capped and spilled to `tmp/`. There is no second tool mode to switch to.

### Linux shell (experimental)

`Settings → Execution → Experimental → Shell engine` swaps `sh` from the built-in
interpreter for a shared Alpine VM:

- One VM per browser profile, shared by every panel. A call's process group ends with the call
- Real bash and GNU coreutils, plus `rg`, `jq`, `yq`, `tar`, `zip`; `node` and `mcp` still work
- The file library is mounted at `$HOME`, and `/tmp` is its `tmp/`
- Chrome/Edge 137+ (an offscreen document and JSPI are required)

The VM is opt-in and just-bash stays the default. [`doc/shell-unkernel.md`](doc/shell-unkernel.md)
has the command surface and how the image is built.

### Providers

- OpenAI-compatible API (Chat Completions)
- OpenAI Responses API
- Anthropic Claude API
- Google Gemini API
- Any OpenAI-compatible gateway (OpenRouter, Azure, local proxies)

### Settings

- Providers and models, with per-model context and reasoning settings
- Custom system prompt
- Light and dark theme
- 55 UI languages
- File manager with a separate Skills view, and a chat debug inspector
- Execution: tool step cap, notifications, context compaction, close behaviour, running badge

## Tech stack

| Category | Technologies |
|----------|--------------|
| Framework | [WXT](https://wxt.dev) (MV3; MV2 for Firefox) |
| UI | React 19, Tailwind CSS 4, shadcn/ui, Radix UI |
| AI | [Vercel AI SDK](https://ai-sdk.dev) (`ai` + provider packages) |
| Animation | Motion (Framer Motion) |
| i18n | i18next + react-i18next |
| State | React hooks, Chrome Storage API |
| Markdown | Streamdown (streaming Markdown renderer) |
| Build | Vite 7, TypeScript 5.9 |
| Shell | just-bash, QuickJS/WASM, optional unkernel VM |

## Getting started

### Prerequisites

- Node.js `20.19+` or `22.12+`
- npm

### Install

```bash
npm install
```

### Development

```bash
npm run dev
```

WXT starts in dev mode with hot reload. Load `.output/chrome-mv3` from `chrome://extensions`
(Developer mode → Load unpacked).

### Build

```bash
npm run build
```

The production build lands in `.output/chrome-mv3`.

### Package for distribution

```bash
npm run zip
```

### Type check

```bash
npm run compile
```

## Project structure

Dependency rules and layer ownership are in [`doc/architecture.md`](doc/architecture.md).

```
├── entrypoints/   # side panel, options, preview, offscreen host, service worker, content scripts
├── components/    # UI: shadcn atoms, AI conversation rendering, chat composition
├── lib/           # domain: ai, mcp, shell, files, prompt, platform, turn-host, …
├── store/         # React state and turn orchestration
├── i18n/          # 55 locales
├── types/
└── assets/
```

## Browser support

- Chrome and other Chromium browsers (MV3) — [Chrome Web Store](https://chromewebstore.google.com/detail/lumo/cgfnadidpooocnkalljpdmelmaponefa)
- Microsoft Edge (MV3) — [Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/lumo/ngbkkjamclloepccimlbfffkcablpahh)
- Firefox (MV2) via `npm run build:firefox`. There is no offscreen document there, so a turn
  runs in the panel and stops when the panel closes. Everything else works the same.

## License

[MIT](LICENSE) © mscststs
