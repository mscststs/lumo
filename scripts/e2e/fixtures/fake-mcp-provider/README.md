# Fake MCP provider (e2e fixture)

A deliberately minimal extension provider: one tool (`list_scripts`), the
`lumo:probe` / `lumo:authorize` channels, and a JSON-RPC MCP server over the
`lumo:mcp` Port.

It records every message it receives together with `sender.url`, which is the
whole point of the fixture: the worker and the options page legitimately connect
providers too, so "someone connected" cannot distinguish a fixed build from a
broken one. Only `…/offscreen.html` proves the turn host did.

`manifest.json` ships the literal placeholder `__LUMO_ID__`: an unpacked
extension's id is derived from its path, so the harness copies this directory to
a temp dir, substitutes the Lumo id it just loaded, and installs that copy.

Driven by `scripts/e2e/mcp-extension-provider.mjs` (`npm run e2e:mcp-provider`).
Not part of the extension bundle.
