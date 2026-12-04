#!/usr/bin/env node
/**
 * Browser E2E for the Linux shell's offscreen host.
 *
 * It loads the built extension into an existing Chrome (started with
 * `--enable-unsafe-extension-debugging --remote-debugging-port=9222`), opens an
 * extension page, creates the real offscreen document, and drives one `exec`
 * over the real `lumo:vm` port. That covers the production glue the Node
 * integration cannot: `chrome.offscreen`, the vendored browser bundle, OPFS
 * image delivery, the kernel worker and the port protocol.
 *
 * Usage (Linux CI/local):
 *   xvfb-run -a google-chrome --no-sandbox --enable-unsafe-extension-debugging \
 *     --remote-debugging-port=9222 --user-data-dir=/tmp/lumo-e2e about:blank &
 *   npm run build
 *   node scripts/e2e/unkernel-host.mjs .output/chrome-mv3
 */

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

const loaded = await sendBrowser('Extensions.loadUnpacked', { path: extensionPath });
if (loaded.error) {
  console.error('loadUnpacked failed:', JSON.stringify(loaded.error));
  process.exit(1);
}
const extensionId = loaded.result.id;
console.log('extension', extensionId);

const page = await (await fetch(`${cdp}/json/new?chrome-extension://${extensionId}/options.html`, { method: 'PUT' })).json();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
ws.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.id && pending.has(message.id)) {
    pending.get(message.id)(message);
    pending.delete(message.id);
  }
  if (message.method === 'Runtime.exceptionThrown') {
    console.error('page exception', message.params.exceptionDetails.exception?.description?.slice(0, 500));
  }
};
const send = (method, params = {}) =>
  new Promise((r) => {
    const next = ++id;
    pending.set(next, r);
    ws.send(JSON.stringify({ id: next, method, params }));
  });
await send('Runtime.enable');

// Wait for the extension page's own bundle; the eval only needs chrome.*.
for (let i = 0; i < 60; i += 1) {
  const ready = await send('Runtime.evaluate', {
    expression: 'document.readyState',
    returnByValue: true,
  });
  if (ready.result?.result?.value === 'complete') break;
  await sleep(250);
}

const expression = `(async () => {
  const has = await chrome.offscreen.hasDocument();
  if (!has) {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['WORKERS'],
      justification: 'E2E: run the sandboxed Linux VM that executes shell tools.',
    });
  }
  const exec = (command) => new Promise((resolve, reject) => {
    const port = chrome.runtime.connect({ name: 'lumo:vm' });
    const timer = setTimeout(() => { try { port.disconnect(); } catch {} ; reject(new Error('exec timeout')); }, 180000);
    port.onMessage.addListener((message) => {
      if (message.type === 'exec-result' && message.id === 'e2e') {
        clearTimeout(timer);
        resolve(message);
        try { port.disconnect(); } catch {}
      }
      if (message.type === 'exec-error' && message.id === 'e2e') {
        clearTimeout(timer);
        reject(new Error(message.message));
        try { port.disconnect(); } catch {}
      }
    });
    port.postMessage({
      type: 'exec',
      id: 'e2e',
      command,
      surface: { servers: [], tools: {} },
    });
  });
  const first = await exec('echo port-ok; uname -m; jq --version');
  const second = await exec('cat /proc/uptime | cut -d" " -f1');
  return JSON.stringify({
    first: { stdout: first.stdout, stderr: first.stderr, exitCode: first.exitCode },
    second: { stdout: second.stdout, exitCode: second.exitCode },
    offscreen: await chrome.offscreen.hasDocument(),
  });
})()`;

const result = await send('Runtime.evaluate', {
  expression,
  awaitPromise: true,
  returnByValue: true,
});
const value = result.result?.result?.value;
if (!value) {
  console.error('eval failed:', JSON.stringify(result.result?.exceptionDetails ?? result));
  process.exit(1);
}
const parsed = JSON.parse(value);
console.log(JSON.stringify(parsed, null, 2));

try {
  await send('Runtime.evaluate', { expression: 'chrome.offscreen.closeDocument()', awaitPromise: true });
} catch {
  // Optional cleanup.
}

ws.close();
browser.close();
const ok =
  parsed.offscreen &&
  parsed.first.exitCode === 0 &&
  parsed.first.stdout.includes('port-ok') &&
  parsed.first.stdout.includes('aarch64') &&
  parsed.first.stdout.includes('jq-1.7.1') &&
  parsed.second.exitCode === 0;
process.exit(ok ? 0 : 1);
