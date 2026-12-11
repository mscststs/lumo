# Lumo

AI-powered browser sidebar assistant — a browser extension that puts an agent in your browser.

Lumo connects to third-party LLM APIs and gives the model deep browser access through the
Model Context Protocol (MCP): it can read pages, drive tabs, inspect network traffic, run
DevTools commands, manage files and execute scripts, all from the side panel.

Some things people ask it to do:

- “Summarize this page and pull out the links I need.”
- “Fill in this form across three tabs and check the confirmation.”
- “Why is that request failing? Inspect it and retry with the right header.”
- “Read this CSV, draft a summary and save it as `notes.md`.”

## Installation

### Chrome Web Store (stable)

**[Install Lumo from the Chrome Web Store](https://chromewebstore.google.com/detail/lumo/cgfnadidpooocnkalljpdmelmaponefa)**

### Microsoft Edge Add-ons (stable)

**[Install Lumo from Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/lumo/ngbkkjamclloepccimlbfffkcablpahh)**

Both listings are the same codebase, each auto-updates, and they install as separate
extensions with their own settings and data. Store builds lag behind `main`, because every
release waits for review.

### Latest build from GitHub Actions

Every push to `main` is built by the [Build & Upload Extension](../../actions/workflows/build.yml)
workflow:

1. Open the [latest successful run](../../actions/workflows/build.yml?query=is%3Asuccess).
2. Download the `lumo-chrome-mv3` artifact (GitHub sign-in required).
3. Unzip it and load the inner directory from `chrome://extensions` → Developer mode →
   **Load unpacked**.

This route does not auto-update, shows the developer-mode warning and installs separately
from the store versions. Builds from `main` are unreleased code.

You can also [build from source](#getting-started).

## Features

### AI Chat Sidebar

- Streaming conversations across multiple providers, with image input for vision models
- Multi-turn tool calling: the model uses the browser tools below on its own
- Conversation history with search and management
- Streaming Markdown with code highlighting and math
- Stop, retry, regenerate, and queue a message while a turn is running
- Turns keep running when the panel closes: the reply is waiting when you come back, and
  finishing raises a notification. `Settings → Execution` controls the close behaviour and
  the toolbar badge for running replies.

### Built-in MCP Servers (Browser Tools)

| Server | Capabilities |
|--------|-------------|
| **Browser Core** | Tabs, windows, bookmarks, history, cookies, downloads, navigation |
| **Page Interaction** | DOM reading/querying, clicking, form filling, screenshots, JS execution |
| **Network Monitor** | Request capture, URL blocking/redirecting, header modification |
| **DevTools Advanced** | CDP-based input simulation, accessibility tree, full-page screenshots, device/network emulation |
| **File Manager** | Read, write, patch, and preview files stored in the extension (IndexedDB) |

### Agent Skills

A skill is a directory holding a `SKILL.md` with YAML frontmatter, following the
[Agent Skills specification](https://agentskills.io/specification). Only the index — name,
description and path — goes into the system prompt; the instructions are read on demand with
`file_read`, so an installed skill costs a few dozen tokens until it is used.

- `/skill:<name>` loads a skill explicitly when the model would not route to it on its own.
- Import from a `.zip`, a folder, a drop, or a GitHub repository URL.
- `Settings → Files → Skills` lists every installed skill with its description, trigger,
  license and validation diagnostics, and imports are reviewed before anything is written.

### External MCP Server Support

- Connect to remote MCP servers over **HTTP Streamable** or **SSE**
- Add, remove, enable and disable servers, with live connection status
- Tools are discovered from each server automatically
- **OAuth 2.1** for protected servers: metadata discovery, dynamic client registration,
  PKCE and rotating refresh tokens. Static `Authorization` headers still work and take
  precedence over the automatic flow.

### Programmatic Tools (experimental)

`Settings → Execution → Experimental → Programmatic tools` replaces the flat MCP tool list
with four tools:

| Tool | Purpose |
|------|---------|
| `file_read` | Read a file; images come back as images |
| `file_write` | Create or replace a file |
| `file_edit` | Patch a file in place |
| `sh` | Run a bash-like script |

`sh` is one execution surface for everything the other servers expose: pipes, redirections,
variables, functions, loops and globs, plus `grep`, `sed`, `awk`, `jq`, `find`, `xargs`,
`curl`, `node`, `tar` and `zip`. Every MCP tool is a command, and the shell shares one
filesystem with the file tools:

```bash
mcp list
mcp call page_snapshot '{}' | jq -r .snapshot | head -20
mcp call page_screenshot '{"scope":"viewport"}' --output tmp/shot.png
```

`node -e` runs in QuickJS/WASM with `fetch`, `fs` and the same `tools.*`. Output is capped
and spilled to `tmp/` when long. Turning the switch off restores the previous per-tool list.

### Linux Shell (experimental)

With Programmatic tools on, `Settings → Execution → Experimental → Shell engine` can switch
`sh` from the built-in interpreter to a shared Alpine VM:

- One VM per browser profile, shared by every panel; a call's process group ends with the call
- Real bash and GNU coreutils, `rg`, `jq`, `yq`, `tar`, `zip` — `node` and `mcp` still work
- The file library is mounted at `$HOME`, and `/tmp` maps to its `tmp/`
- Chrome/Edge 137+ (needs an offscreen document and JSPI)

It is opt-in; the default `just-bash` path is unchanged. See
[`doc/shell-unkernel.md`](doc/shell-unkernel.md) for the command surface and image build.

### Multi-Provider Model Support

- OpenAI-compatible API (Chat Completions)
- OpenAI Responses API
- Anthropic Claude API
- Google Gemini API
- Any OpenAI-compatible gateway (OpenRouter, Azure, local proxies)

### Settings & Customization

- Model and provider configuration, with per-model context and reasoning settings
- Custom system prompts
- Light / dark theme
- 55 UI languages
- File manager with a separate Skills view, and a chat debug inspector
- Execution settings: tool step cap, notifications, context compaction, what happens to a
  running reply when the panel closes, and the toolbar badge

## Tech Stack

| Category | Technologies |
|----------|-------------|
| Framework | [WXT](https://wxt.dev) (MV3; MV2 for Firefox) |
| UI | React 19, Tailwind CSS 4, shadcn/ui, Radix UI |
| AI | [Vercel AI SDK](https://ai-sdk.dev) (`ai` + provider packages) |
| Animation | Motion (Framer Motion) |
| i18n | i18next + react-i18next |
| State | React hooks, Chrome Storage API |
| Markdown | Streamdown (streaming Markdown renderer) |
| Build | Vite 7, TypeScript 5.9 |
| Shell (experimental) | just-bash, QuickJS (WASM), unkernel |

## Getting Started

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

WXT starts in development mode with hot reload. Load `.output/chrome-mv3` from
`chrome://extensions` (Developer mode → Load unpacked).

### Build

```bash
npm run build
```

The production build goes to `.output/chrome-mv3`.

### Package for Distribution

```bash
npm run zip
```

### Type Check

```bash
npm run compile
```

## Project Structure

Dependency rules and layer ownership live in [`doc/architecture.md`](doc/architecture.md).

```
├── entrypoints/   # side panel, options, preview, offscreen host, service worker, content scripts
├── components/    # UI: shadcn atoms, AI conversation rendering, chat composition
├── lib/           # domain: ai, mcp, shell, files, prompt, platform, turn-host, …
├── store/         # React state and turn orchestration
├── i18n/          # 55 locales
├── types/
└── assets/
```

## Browser Support

- Chrome and other Chromium browsers (MV3) — [Chrome Web Store](https://chromewebstore.google.com/detail/lumo/cgfnadidpooocnkalljpdmelmaponefa)
- Microsoft Edge (MV3) — [Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/lumo/ngbkkjamclloepccimlbfffkcablpahh)
- Firefox (MV2) via `npm run build:firefox`. There is no offscreen document, so a turn runs
  in the panel and stops when the panel closes; everything else works the same.

## License

[MIT](LICENSE) © mscststs
