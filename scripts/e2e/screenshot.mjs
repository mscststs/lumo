#!/usr/bin/env node
/**
 * Real-browser E2E: a screenshot survives being asked for twice in a row.
 *
 * `chrome.tabs.captureVisibleTab` is rate limited, and it answers a busy caller
 * with `MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND` — a *rate limit*, not a
 * verdict. Nothing above `page_screenshot` absorbed it, so the second capture of
 * a turn (context screenshot + the one the user asked for, or a model retrying)
 * failed with a sentence that reads like a broken tool. A unit test cannot prove
 * the fix: the limit lives in Chrome.
 *
 * What is asserted here, all from one `sh` inside a real turn:
 *  1. five captures inside one second all succeed and all produce a PNG;
 *  2. a screenshot of `about:blank` names the page, not the manifest;
 *  3. a screenshot of a closed tab names the command that recovers the id.
 *
 * Prerequisites (same as the other E2E scripts):
 *   npm run build
 *   node scripts/e2e/screenshot.mjs        # launches its own Chrome + fake model
 *
 * Chrome runs under `xvfb-run` because `captureVisibleTab` needs a real window;
 * the fake model answers the turn with the `sh` call to run.
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const arg = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : fallback;
};
const MODEL_PORT = Number(arg('--model-port', '9331'));
const PAGE_PORT = Number(arg('--page-port', '9400'));
const CDP_PORT = Number(arg('--cdp-port', '9333'));
const PROFILE = arg('--profile', '/tmp/lumo-e2e-screenshot');
const LOG = '/tmp/lumo-e2e-screenshot-model.json';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (message) => {
  console.error(`E2E failed: ${message}`);
  process.exit(1);
};

/** What the turn runs. Every assertion below reads this transcript back. */
const SCRIPT = `
TID=$(mcp call browser_tabs '{"action":"list"}' | jq -r '[.[] | select(.url|test("9400"))][0].id')
echo "TID=$TID"
i=1
while [ $i -le 5 ]; do
  jq -nc --argjson t "$TID" '{tabId:$t}' | mcp call page_screenshot --output tmp/q$i.png >/dev/null
  echo "shot$i=$?"
  i=$((i+1))
done
ls -la tmp/q*.png
BID=$(mcp call browser_tabs '{"action":"list"}' | jq -r '[.[] | select(.url=="about:blank")][0].id')
jq -nc --argjson t "$BID" '{tabId:$t}' | mcp call page_screenshot; echo "blank=$?"
jq -nc '{tabId:1}' | mcp call page_screenshot; echo "gone=$?"
`;

const page = createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(`<!doctype html><html><body style="margin:0;background:#0b0b0f;color:#f5f5f7;
    font:16px/1.6 system-ui;padding:48px"><h1>Design Reference</h1>
    <p style="color:#9b9ba3">A page with pixels, so a capture has something to return.</p>
    </body></html>`);
});
await new Promise((r) => page.listen(PAGE_PORT, '127.0.0.1', r));

const requests = [];
rmSync(LOG, { force: true });
writeFileSync(LOG, '[]');
const model = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => (body += chunk));
  request.on('end', () => {
    let json = {};
    try { json = JSON.parse(body || '{}'); } catch { /* keep the empty body */ }
    requests.push({ body: json });
    writeFileSync(LOG, JSON.stringify(requests, null, 2));
    if (!request.url.endsWith('/chat/completions')) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{}');
      return;
    }
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    const base = { id: 'chatcmpl-shot', object: 'chat.completion.chunk', created: 0, model: 'fake' };
    const send = (delta, finish = null) =>
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if ((json.messages ?? []).at(-1)?.role === 'tool') {
      send({ role: 'assistant' }); send({ content: 'SCREENSHOT-DONE' }); send({}, 'stop');
    } else {
      send({ role: 'assistant' });
      send({ tool_calls: [{ index: 0, id: 'call_1', type: 'function',
        function: { name: 'sh', arguments: JSON.stringify({ command: SCRIPT }) } }] });
      send({}, 'tool_calls');
    }
    response.write('data: [DONE]\n\n');
    response.end();
  });
});
await new Promise((r) => model.listen(MODEL_PORT, '127.0.0.1', r));

rmSync(PROFILE, { recursive: true, force: true });
const chrome = spawn('xvfb-run', ['-a', 'google-chrome', '--no-sandbox', '--no-first-run',
  '--no-default-browser-check', '--enable-unsafe-extension-debugging',
  `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${PROFILE}`,
  '--window-size=1280,900',
  `http://127.0.0.1:${PAGE_PORT}/`, `http://127.0.0.1:${PAGE_PORT}/two`, 'about:blank'],
{ stdio: ['ignore', 'ignore', 'inherit'] });

let version = null;
for (let i = 0; i < 160 && !version; i += 1) {
  version = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`).then((r) => r.json()).catch(() => null);
  if (!version) await sleep(250);
}
if (!version) fail('no CDP endpoint');

const browser = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((r) => (browser.onopen = r));
let browserId = 0;
const pending = new Map();
browser.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.id && pending.has(message.id)) {
    pending.get(message.id)(message);
    pending.delete(message.id);
  }
};
const sendBrowser = (method, params = {}) =>
  new Promise((r) => {
    const id = ++browserId;
    pending.set(id, r);
    browser.send(JSON.stringify({ id, method, params }));
  });

const loaded = await sendBrowser('Extensions.loadUnpacked', { path: resolve('.output/chrome-mv3') });
if (loaded.error) fail(`loadUnpacked: ${JSON.stringify(loaded.error)}`);
const extensionId = loaded.result.id;
console.log('extension', extensionId);

async function open(path) {
  const target = await (await fetch(
    `http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(`chrome-extension://${extensionId}/${path}`)}`,
    { method: 'PUT' })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const pairs = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pairs.has(message.id)) {
      pairs.get(message.id)(message);
      pairs.delete(message.id);
    }
  };
  const send = (method, params = {}) => new Promise((r) => {
    const next = ++id;
    pairs.set(next, r);
    ws.send(JSON.stringify({ id: next, method, params }));
  });
  await send('Runtime.enable');
  return { ws, send, targetId: target.id };
}

async function evaluate(tab, expression, awaitPromise = false) {
  const response = await tab.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
  if (response.result?.exceptionDetails) {
    fail(`evaluate: ${JSON.stringify(response.result.exceptionDetails).slice(0, 400)}`);
  }
  return response.result?.result?.value;
}

async function waitFor(tab, expression, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await evaluate(tab, expression)) return true;
    await sleep(300);
  }
  return false;
}

const options = await open('options.html');
if (!(await waitFor(options, 'document.readyState === "complete"'))) fail('options page never loaded');
await sleep(700);
await evaluate(options, `(async () => {
  await chrome.storage.local.set({
    providers: [{ id: 'fake', name: 'Fake', type: 'openai-chat',
      baseUrl: 'http://127.0.0.1:${MODEL_PORT}/v1', apiKey: 'x',
      models: [{ id: 'fake', modelId: 'fake', displayName: 'Fake', isVision: false, contextWindow: 32768 }] }],
    selectedModel: { providerId: 'fake', modelId: 'fake' },
    uiSettings: { language: 'en', theme: 'system', fontSize: 14, maxSplitPanels: 1,
      sendKey: 'enter', busySend: 'steer', chatScrollMode: 'auto', pasteThreshold: 2000,
      maxSteps: 0, autoCollapseReasoning: true, ttftVisibility: 'streaming',
      throughputVisibility: 'streaming',
      messageToolbar: { copy: 'all', regenerate: 'show', delete: 'all', usage: 'show', time: 'all' },
      compaction: { enabled: false, reserve: { unit: 'tokens', value: 0 }, keepRecentTokens: 0 },
      programmaticTools: true, shellEngine: 'just-bash',
      turnNotification: 'never', closePanelBehavior: 'continue' },
  });
  return 'ok';
})()`, true);

const panel = await open('sidepanel.html');
if (!(await waitFor(panel, 'document.querySelector("textarea") !== null'))) fail('the composer never appeared');
await sleep(1500);
const sent = await evaluate(panel, `(async () => {
  const ta = document.querySelector('textarea');
  if (!ta) return 'no-composer';
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
  setter.call(ta, 'SCREENSHOT');
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  ta.focus();
  await new Promise((r) => setTimeout(r, 300));
  const send = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || '') === 'Send');
  if (!send) return 'no-send';
  send.click();
  return 'sent';
})()`, true);
if (sent !== 'sent') fail(`could not send the turn: ${sent}`);

let toolResult = null;
for (const end = Date.now() + 120_000; Date.now() < end && !toolResult; ) {
  for (const entry of JSON.parse(readFileSync(LOG, 'utf8') || '[]')) {
    const last = (entry.body.messages ?? []).at(-1);
    if (last?.role === 'tool') toolResult = last;
  }
  if (!toolResult) await sleep(400);
}
if (!toolResult) fail('the tool never returned');

const raw = typeof toolResult.content === 'string'
  ? toolResult.content
  : (toolResult.content ?? []).map((part) => part.text ?? '').join('');
let summary = raw;
try {
  summary = JSON.parse(JSON.parse(raw)[0].text ?? '{}');
} catch {
  // A shape change here means the shell result is no longer JSON; the asserts
  // below would then read the wrong thing, so say so instead of passing.
  fail(`unexpected tool result shape: ${raw.slice(0, 300)}`);
}

/** Every failure below prints the transcript: the assertions are about text. */
const expectIn = (haystack, needle, what) => {
  if (!String(haystack).includes(needle)) {
    console.error('transcript:\n' + summary.stdout + '\n' + summary.stderr);
    fail(`${what} — expected ${JSON.stringify(needle)}`);
  }
};

for (let index = 1; index <= 5; index += 1) {
  expectIn(summary.stdout, `shot${index}=0`, `capture ${index} of five in one second`);
}
for (let index = 1; index <= 5; index += 1) {
  expectIn(summary.stdout, `tmp/q${index}.png`, `the file capture ${index} wrote`);
}
expectIn(`${summary.stdout}${summary.stderr}`, 'about:blank and has no pixels', 'about:blank names the page');
if (`${summary.stdout}${summary.stderr}`.includes('manifest must request permission')) {
  fail('about:blank still leaks the manifest wording');
}
expectIn(`${summary.stdout}${summary.stderr}`, 'browser_tabs', 'a closed tab names the recovering command');
if (`${summary.stdout}${summary.stderr}`.includes('MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND')) {
  fail('the capture quota still reaches the caller');
}
console.log('five captures in one second: ok');
console.log('about:blank and closed tab: named');
console.log('screenshot E2E passed');

try { browser.close(); } catch { /* closed */ }
chrome.kill('SIGKILL');
model.close();
page.close();
process.exit(0);
