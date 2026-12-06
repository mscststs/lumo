#!/usr/bin/env node
/**
 * Browser E2E for the offscreen host's MCP connections.
 *
 * Regression this covers (found in a user report, not in CI): turns run in the
 * offscreen document, whose registry mirrors the worker's built-ins and page
 * servers and registers every other server from settings — but nothing ever
 * called `connect()`. An extension provider therefore showed up in `mcp list` as
 * `disconnected 0` under its fallback name, and its tools were missing from the
 * model's tool set.
 *
 * The test double records *who* opened the session (`sender.url`), because the
 * worker and the options page legitimately connect providers too — asserting
 * "someone connected" would pass even with the bug. Only a `sender.url` ending in
 * `/offscreen.html` proves the host did.
 *
 * Usage (needs a Chrome with the extension-debugging CDP surface):
 *   google-chrome --headless=new --no-sandbox --enable-unsafe-extension-debugging \
 *     --remote-debugging-port=9222 --user-data-dir=/tmp/lumo-e2e about:blank &
 *   npm run build
 *   node scripts/e2e/mcp-extension-provider.mjs .output/chrome-mv3
 */

import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

const extensionPath = resolve(process.argv[2] ?? '.output/chrome-mv3');
const cdp = process.env.CDP_URL ?? 'http://127.0.0.1:9222';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const version = await (await fetch(`${cdp}/json/version`)).json().catch(() => null);
if (!version) {
  console.error(`No CDP endpoint at ${cdp}. Start Chrome with --remote-debugging-port.`);
  process.exit(1);
}

const browser = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((r) => (browser.onopen = r));
let browserId = 0;
const browserPending = new Map();
browser.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.id && browserPending.has(message.id)) {
    browserPending.get(message.id)(message);
    browserPending.delete(message.id);
  }
};
const sendBrowser = (method, params = {}) =>
  new Promise((r) => {
    const id = ++browserId;
    browserPending.set(id, r);
    browser.send(JSON.stringify({ id, method, params }));
  });

/** Load one unpacked extension and return its id. */
async function loadExtension(path) {
  const loaded = await sendBrowser('Extensions.loadUnpacked', { path });
  if (loaded.error) throw new Error(`loadUnpacked(${path}) failed: ${JSON.stringify(loaded.error)}`);
  return loaded.result.id;
}

/** Attach CDP to a target and evaluate an expression in it. */
async function evaluateIn(target, expression) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  };
  const send = (method, params = {}) =>
    new Promise((r) => {
      const next = ++id;
      pending.set(next, r);
      ws.send(JSON.stringify({ id: next, method, params }));
    });
  await send('Runtime.enable');
  const result = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  ws.close();
  const details = result.result?.exceptionDetails;
  if (details) throw new Error(details.exception?.description ?? details.text ?? 'evaluate failed');
  return result.result?.result?.value;
}

/** Open one of Lumo's own pages and wait for its document to settle. */
async function openExtensionPage(extensionId) {
  const page = await (
    await fetch(`${cdp}/json/new?chrome-extension://${extensionId}/options.html`, { method: 'PUT' })
  ).json();
  for (let i = 0; i < 60; i += 1) {
    const state = await evaluateIn(page, 'document.readyState').catch(() => undefined);
    if (state === 'complete') break;
    await sleep(250);
  }
  return page;
}

/** Find a target by predicate, polling while it spins up. */
async function findTarget(predicate, { attempts = 40, delay = 250 } = {}) {
  for (let i = 0; i < attempts; i += 1) {
    const targets = await (await fetch(`${cdp}/json/list`)).json();
    const hit = targets.find(predicate);
    if (hit) return hit;
    await sleep(delay);
  }
  return undefined;
}

// 1. Lumo first: its unpacked id is what the double has to allowlist.
const lumoId = await loadExtension(extensionPath);
console.log('lumo extension:', lumoId);

// 2. The provider double, with `externally_connectable.ids` pointed at Lumo.
const fixture = resolve('scripts/e2e/fixtures/fake-mcp-provider');
const providerPath = mkdtempSync(resolve(tmpdir(), 'lumo-fake-provider-'));
cpSync(fixture, providerPath, { recursive: true });
const manifestPath = resolve(providerPath, 'manifest.json');
writeFileSync(
  manifestPath,
  readFileSync(manifestPath, 'utf8').replaceAll('__LUMO_ID__', lumoId),
);
const providerId = await loadExtension(providerPath);
console.log('fake provider:', providerId);

// 3. Register the provider the way the settings page would. A Lumo page is used
//    rather than the worker because a worker target is not reliably evaluable
//    once it goes idle; the page's own probe is expected and distinguishable by
//    `senderUrl` (it is `/options.html`, not `/offscreen.html`).
const lumoPage = await openExtensionPage(lumoId);
console.log('lumo page opened:', lumoPage.url);

await evaluateIn(
  lumoPage,
  `(async () => {
    const stored = await chrome.storage.local.get('mcpSettings');
    const current = stored.mcpSettings ?? {};
    const next = {
      servers: Array.isArray(current.servers) ? current.servers : [],
      extensionProviders: [{ id: ${JSON.stringify(providerId)}, enabled: true }],
      webmcpEnabled: false,
      disabledBuiltins: Array.isArray(current.disabledBuiltins) ? current.disabledBuiltins : [],
    };
    await chrome.storage.local.set({ mcpSettings: next });
    return JSON.stringify(next);
  })()`,
);
console.log('registered provider in mcpSettings');

// 4. Create the real offscreen document. This is the production boot path:
//    bridge → brokered catalog → startMcpRuntime() → startTurnHost/startVmHost.
await evaluateIn(
  lumoPage,
  `(async () => {
    if (await chrome.offscreen.hasDocument()) return 'exists';
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['WORKERS'],
      justification: 'E2E: run the assistant turn runtime and the sandboxed Linux VM.',
    });
    return 'created';
  })()`,
);
console.log('offscreen document created');

// 5. Ask the double what it saw. Its own storage is the record, read through a
//    Lumo page (`fake:events`) so the harness never has to evaluate inside a
//    service-worker target.
let events = [];
let hostEvents = [];
for (let i = 0; i < 60; i += 1) {
  const raw = await evaluateIn(
    lumoPage,
    `chrome.runtime.sendMessage(${JSON.stringify(providerId)}, { channel: 'fake:events' })
      .then((r) => r, (e) => ({ err: String(e) }))`,
  );
  events = raw?.events ?? [];
  hostEvents = events.filter((event) =>
    String(event.senderUrl ?? '').endsWith('/offscreen.html'),
  );
  const hostPort = hostEvents.find((event) => event.kind === 'port');
  const hostTools = hostEvents.find(
    (event) => event.kind === 'request' && event.method === 'tools/list',
  );
  if (hostPort && hostTools) break;
  await sleep(500);
}

const otherEvents = events.filter((event) =>
  !String(event.senderUrl ?? '').endsWith('/offscreen.html'),
);
const hostPort = hostEvents.find((event) => event.kind === 'port');
const hostInitialize = hostEvents.find(
  (event) => event.kind === 'request' && event.method === 'initialize',
);
const hostTools = hostEvents.find(
  (event) => event.kind === 'request' && event.method === 'tools/list',
);

console.log('\nall events:');
for (const event of events) {
  console.log(`  ${event.kind}${event.method ? ` ${event.method}` : ''} <- ${event.senderUrl ?? '(none)'}`);
}
if (otherEvents.length > 0) {
  console.log(`\n(other contexts probed too, as expected: ${otherEvents.length} events)`);
}

const failures = [];
if (!hostEvents.some((event) => event.kind === 'lumo:probe')) {
  failures.push('the offscreen host never probed the provider (no connect pass on boot)');
}
if (!hostPort) failures.push('the offscreen host never opened a lumo:mcp port');
if (!hostInitialize) failures.push('the offscreen host never sent MCP initialize');
if (!hostTools) failures.push('the offscreen host never listed the provider tools');

browser.close();

if (failures.length > 0) {
  console.error('\nFAIL');
  for (const failure of failures) console.error(`  ✗ ${failure}`);
  process.exit(1);
}

console.log('\nPASS: the offscreen host probed, connected and listed the provider tools.');
process.exit(0);
