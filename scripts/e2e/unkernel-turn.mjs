#!/usr/bin/env node
/**
 * Real-turn E2E: drive Lumo's agent loop against a fake model and assert which
 * shell backend executed `sh`.
 *
 * It configures a local OpenAI-compatible provider in `chrome.storage.local`,
 * sends one message in the side panel, and reads the fake model's request log:
 *
 *  - with the experiment on, the `sh` description/result must be the Linux VM's
 *    (`aarch64`, `jq-1.7.1`) and the file must land in the shared library;
 *  - after selecting just-bash in the engine select, the next turn must use it
 *    (`x86_64`, `jq-1.7.1-lumo`).
 *
 * Prerequisites:
 *   node scripts/e2e/fake-model.mjs --port 9311 &
 *   xvfb-run -a google-chrome --no-sandbox --enable-unsafe-extension-debugging \
 *     --remote-debugging-port=9222 --user-data-dir=/tmp/lumo-e2e about:blank &
 *   npm run build
 *   node scripts/e2e/unkernel-turn.mjs --model-port 9311
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const arg = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : fallback;
};
const extensionPath = resolve(arg('--extension', '.output/chrome-mv3'));
const cdp = arg('--cdp', process.env.CDP_URL ?? 'http://127.0.0.1:9222');
const modelPort = Number(arg('--model-port', '9310'));
const logPath = `/tmp/lumo-fake-model-${modelPort}.json`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fail = (message) => {
  console.error(`E2E failed: ${message}`);
  process.exit(1);
};

const version = await (await fetch(`${cdp}/json/version`)).json().catch(() => null);
if (!version) fail(`no CDP endpoint at ${cdp}`);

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

/**
 * Follow the offscreen document's console.
 *
 * Turns execute there now (`store/turn/host.ts`), so an exception inside the
 * host or the VM no longer shows up in the side panel's console — without this
 * the only symptom is a timeout.
 */
async function watchOffscreen() {
  let target = null;
  for (let i = 0; i < 120 && !target; i += 1) {
    const { result } = await sendBrowser('Target.getTargets');
    target = result.targetInfos.find((entry) => entry.url.endsWith('/offscreen.html'));
    if (!target) await sleep(500);
  }
  if (!target) return;
  const attached = await sendBrowser('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const sessionId = attached.result?.sessionId;
  if (!sessionId) return;
  const socket = new WebSocket(`ws://127.0.0.1:${new URL(cdp).port}/devtools/page/${target.targetId}`);
  await new Promise((r) => (socket.onopen = r));
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.method === 'Runtime.exceptionThrown') {
      console.error('[offscreen] exception', message.params.exceptionDetails.exception?.description?.slice(0, 500));
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      console.error('[offscreen] console.error', JSON.stringify(message.params.args).slice(0, 500));
    }
  };
  await new Promise((resolve) => {
    socket.send(JSON.stringify({ id: 1, method: 'Runtime.enable', params: {} }));
    setTimeout(resolve, 300);
  });
  console.log('[offscreen] watching console');
}

const loaded = await sendBrowser('Extensions.loadUnpacked', { path: extensionPath });
if (loaded.error) fail(`loadUnpacked: ${JSON.stringify(loaded.error)}`);
const extensionId = loaded.result.id;
console.log('extension', extensionId);

async function open(path, label) {
  const target = await (await fetch(`${cdp}/json/new?${encodeURIComponent(`chrome-extension://${extensionId}/${path}`)}`, { method: 'PUT' })).json();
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
    if (message.method === 'Runtime.exceptionThrown') {
      console.error(`[${label}] exception`, message.params.exceptionDetails.exception?.description?.slice(0, 400));
    }
  };
  const send = (method, params = {}) =>
    new Promise((r) => {
      const next = ++id;
      pending.set(next, r);
      ws.send(JSON.stringify({ id: next, method, params }));
    });
  await send('Runtime.enable');
  return { ws, send, label };
}

async function evaluate(tab, expression, awaitPromise = false) {
  const response = await tab.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
  if (response.result?.exceptionDetails) {
    fail(`${tab.label}: ${JSON.stringify(response.result.exceptionDetails).slice(0, 600)}`);
  }
  return response.result?.result?.value;
}

async function waitFor(tab, expression, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await evaluate(tab, expression);
    if (value) return value;
    await sleep(300);
  }
  return undefined;
}

const options = await open('options.html#execution', 'options');
await waitFor(options, 'document.readyState === "complete"');
await sleep(1500);
await evaluate(options, `(async () => {
  await chrome.storage.local.set({
    providers: [{ id: 'fake', name: 'Fake', type: 'openai-chat', baseUrl: 'http://127.0.0.1:${modelPort}/v1', apiKey: 'x',
      models: [{ id: 'fake', modelId: 'fake', displayName: 'Fake', isVision: false, contextWindow: 32768 }] }],
    selectedModel: { providerId: 'fake', modelId: 'fake' },
    uiSettings: { language: 'en', theme: 'system', fontSize: 14, maxSplitPanels: 1, sendKey: 'enter',
      busySend: 'steer', pasteThreshold: 2000, maxSteps: 0, autoCollapseReasoning: true,
      ttftVisibility: 'streaming', throughputVisibility: 'streaming',
      messageToolbar: { copy: 'all', regenerate: 'show', delete: 'all', usage: 'show', time: 'all' },
      compaction: { enabled: false, reserve: 0, keepRecentTokens: 0 },
      programmaticTools: true, shellEngine: 'unkernel', turnNotification: 'never' },
    currentConversationId: null,
  });
  return 'ok';
})()`, true);
await options.send('Page.enable');
await options.send('Page.reload', { ignoreCache: false });
await sleep(2500);

const triggerText = await waitFor(options, `(() => {
  const el = [...document.querySelectorAll('[role="combobox"]')].find((n) => (n.getAttribute('aria-label') || '').includes('Shell engine'));
  return el ? el.textContent.trim() : null;
})()`);
if (triggerText !== 'unkernel') fail(`the engine select is not rendered with unkernel (got ${triggerText})`);
console.log('engine select:', triggerText);

const readEngine = () =>
  evaluate(options, `chrome.storage.local.get('uiSettings').then((r) => r.uiSettings?.shellEngine ?? null)`, true);

const clickAt = async (point) => {
  await options.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await options.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
  await options.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
};

/** Drive the real Radix select: open it with a mouse click, pick an option. */
const selectEngine = async (engine) => {
  const scrolled = await evaluate(options, `(() => {
    const el = [...document.querySelectorAll('[role="combobox"]')].find((n) => (n.getAttribute('aria-label') || '').includes('Shell engine'));
    if (!el) return false;
    el.scrollIntoView({ block: 'center' });
    return true;
  })()`);
  if (!scrolled) fail('the engine select disappeared');
  await sleep(400);
  const trigger = await evaluate(options, `(() => {
    const el = [...document.querySelectorAll('[role="combobox"]')].find((n) => (n.getAttribute('aria-label') || '').includes('Shell engine'));
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (!trigger) fail('the engine select disappeared');
  await clickAt(trigger);
  const opened = await waitFor(options, `!!document.querySelector('[role="listbox"]')`, 5000);
  if (!opened) fail('the engine select did not open');
  const option = await evaluate(options, `(() => {
    const el = [...document.querySelectorAll('[role="option"]')].find((n) => n.textContent.trim() === ${JSON.stringify(engine)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (!option) fail(`the engine option ${engine} is missing`);
  await clickAt(option);
  await sleep(700);
  return readEngine();
};

if ((await selectEngine('just-bash')) !== 'just-bash') fail('the select did not persist just-bash');
console.log('engine select: just-bash');
if ((await selectEngine('unkernel')) !== 'unkernel') fail('the select did not persist unkernel');
console.log('engine select: unkernel');

void watchOffscreen();
const side = await open('sidepanel.html', 'side');
await waitFor(side, 'document.querySelector("textarea") !== null');
await sleep(1500);

const send = async (text) => {
  const doneCount = async () =>
    Number(await evaluate(side, '(document.body.innerText.match(/DONE-FROM-FAKE-MODEL/g) || []).length'));
  const target = (await doneCount()) + 1;
  await evaluate(side, `(async () => {
    const ta = document.querySelector('textarea');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, ${JSON.stringify(text)});
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.focus();
    await new Promise((r) => setTimeout(r, 300));
    [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || '') === 'Send').click();
    return 'sent';
  })()`, true);
  const end = Date.now() + 120_000;
  while (Date.now() < end) {
    if ((await doneCount()) >= target) return;
    await sleep(500);
  }
  fail('the model turn did not finish');
};

const readRequests = () => JSON.parse(readFileSync(logPath, 'utf8'));
const descriptionOf = (entry) =>
  (entry.body.tools ?? []).find((tool) => tool.function?.name === 'sh')?.function?.description ?? '';
const lastToolOf = (entry) => {
  const messages = entry.body.messages ?? [];
  const last = messages[messages.length - 1];
  return last?.role === 'tool' ? String(last.content) : '';
};

const before = readRequests().length;
await send('Run the Linux shell test');
const linuxRequests = readRequests().slice(before);
const linuxFirst = linuxRequests.find((entry) => descriptionOf(entry).includes('Linux VM'));
const linuxResult = linuxRequests.find((entry) => lastToolOf(entry).includes('FROM-GUEST'));
if (!linuxFirst) fail('the Linux turn did not advertise the Linux description');
if (!linuxResult) fail('the Linux turn returned no tool result');
const linuxTool = lastToolOf(linuxResult);
if (!linuxTool.includes('aarch64') || !linuxTool.includes('jq-1.7.1')) {
  fail(`unexpected Linux tool result: ${linuxTool.slice(0, 200)}`);
}
console.log('linux turn ok: aarch64 / jq-1.7.1');

const check = await evaluate(side, `(async () => {
  const port = chrome.runtime.connect({ name: 'lumo:vm' });
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), 60000);
    port.onMessage.addListener((m) => {
      if (m.type === 'exec-result' && m.id === 'check') { clearTimeout(timer); resolve(m); port.disconnect(); }
      if (m.type === 'exec-error' && m.id === 'check') { clearTimeout(timer); reject(new Error(m.message)); port.disconnect(); }
    });
    port.postMessage({ type: 'exec', id: 'check', command: 'cat /home/lumo/from-turn.txt', surface: { servers: [], tools: {} } });
  });
  return result.stdout;
})()`, true);
if (!String(check).includes('written')) fail(`shared library file missing: ${check}`);
console.log('shared library file ok');

if ((await selectEngine('just-bash')) !== 'just-bash') fail('could not select just-bash for the fallback turn');
const fallbackStart = readRequests().length;
await send('Run the just-bash test');
const fallbackRequests = readRequests().slice(fallbackStart);
const fallbackFirst = fallbackRequests.find((entry) => descriptionOf(entry).includes('filesystem is shared with file_read'));
const fallbackResult = fallbackRequests.find((entry) => lastToolOf(entry).includes('FROM-GUEST'));
if (!fallbackFirst) fail('the fallback turn did not advertise the just-bash description');
if (!fallbackResult) fail('the fallback turn returned no tool result');
const fallbackTool = lastToolOf(fallbackResult);
if (!fallbackTool.includes('x86_64') || !fallbackTool.includes('jq-1.7.1-lumo')) {
  fail(`unexpected just-bash tool result: ${fallbackTool.slice(0, 200)}`);
}
console.log('just-bash turn ok: x86_64 / jq-1.7.1-lumo');

await selectEngine('unkernel');
options.ws.close();
side.ws.close();
browser.close();
console.log('unkernel-turn: ok');
process.exit(0);
