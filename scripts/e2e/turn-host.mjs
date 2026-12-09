#!/usr/bin/env node
/**
 * Real-browser E2E: the turn keeps running after its side panel is closed.
 *
 * This is the test the whole architecture exists for, and it can only be proven
 * in a browser:
 *
 *  1. a turn starts in the side panel and calls a built-in tool (`browser_tabs`),
 *     which now executes in the service worker on the offscreen host's behalf;
 *  2. the panel document is **closed** while the model is still streaming;
 *  3. the answer still completes, is persisted, and a completion notification is
 *     created;
 *  4. reopening the panel finds the finished reply (attaching, not restarting);
 *  5. with `closePanelBehavior: 'stop'`, the same close interrupts the turn and
 *     persists it as interrupted — the policy describes the side panel document,
 *     not the split view;
 *  6. a column squeezed out by the width, and a column closed with X, are *layout*
 *     events: both keep their turns, and the closed one gives up only its slot id.
 *     (`tests/turn-host.test.ts` covers adopting that parked reply back mid-stream;
 *     doing it here would mean driving the history list.)
 *
 * Prerequisites (same as the other E2E scripts):
 *   node scripts/e2e/turn-host-model.mjs --port 9321 &
 *   xvfb-run -a google-chrome --no-sandbox --enable-unsafe-extension-debugging \
 *     --remote-debugging-port=9222 --user-data-dir=/tmp/lumo-e2e about:blank &
 *   npm run build
 *   node scripts/e2e/turn-host.mjs --model-port 9321
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const arg = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : fallback;
};
const extensionPath = resolve(arg('--extension', '.output/chrome-mv3'));
const cdp = arg('--cdp', process.env.CDP_URL ?? 'http://127.0.0.1:9222');
const modelPort = Number(arg('--model-port', '9321'));
const logPath = `/tmp/lumo-turn-host-model-${modelPort}.json`;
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
const sendBrowser = (method, params = {}, sessionId) =>
  new Promise((r) => {
    const id = ++browserId;
    browserPending.set(id, r);
    browser.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });

/**
 * Attach to the offscreen document's console.
 *
 * Almost everything interesting now happens there, and an exception inside it is
 * otherwise completely silent: the panel just stops updating. Attaching makes
 * that visible in the E2E log instead of turning into a bare timeout.
 */
async function watchOffscreen(label = 'offscreen') {
  const find = async () => {
    const { result } = await sendBrowser('Target.getTargets');
    return result.targetInfos.find(
      (target) => target.url.includes(extensionId) && target.url.endsWith('/offscreen.html'),
    );
  };
  let target = null;
  for (let i = 0; i < 120 && !target; i += 1) {
    target = await find();
    if (!target) await sleep(500);
  }
  if (!target) {
    console.error(`[${label}] never appeared`);
    return;
  }
  const attached = await sendBrowser('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const sessionId = attached.result?.sessionId;
  if (!sessionId) return;
  await sendBrowser('Runtime.enable');
  const socket = new WebSocket(`ws://127.0.0.1:${new URL(cdp).port}/devtools/page/${target.targetId}`);
  await new Promise((r) => (socket.onopen = r));
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.method === 'Runtime.exceptionThrown') {
      console.error(`[${label}] exception`, message.params.exceptionDetails.exception?.description?.slice(0, 600));
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      console.error(`[${label}] console.error`, JSON.stringify(message.params.args).slice(0, 600));
    }
  };
  await new Promise((resolve) => {
    socket.send(JSON.stringify({ id: 1, method: 'Runtime.enable', params: {} }));
    setTimeout(resolve, 300);
  });
  console.log(`[${label}] watching console`);
}

const loaded = await sendBrowser('Extensions.loadUnpacked', { path: extensionPath });
if (loaded.error) fail(`loadUnpacked: ${JSON.stringify(loaded.error)}`);
const extensionId = loaded.result.id;
console.log('extension', extensionId);

/**
 * Close every document the extension already had open.
 *
 * A previous run leaves its side-panel tabs behind, and they share the same
 * browser window — so their panel ids collide with this run's, their clients
 * attach to the same host slots, and their persisted layout leaks into the next
 * run. Loading the unpacked extension again starts the isolation here.
 */
{
  const { result } = await sendBrowser('Target.getTargets');
  const stale = result.targetInfos.filter((target) =>
    target.url.startsWith(`chrome-extension://${extensionId}/`),
  );
  for (const target of stale) {
    await sendBrowser('Target.closeTarget', { targetId: target.targetId }).catch(() => {});
  }
  if (stale.length > 0) {
    console.log('closed', stale.length, 'stale extension documents');
    await sleep(600);
  }
}

async function open(path, label) {
  const target = await (
    await fetch(`${cdp}/json/new?${encodeURIComponent(`chrome-extension://${extensionId}/${path}`)}`, {
      method: 'PUT',
    })
  ).json();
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
      console.error(
        `[${label}] exception`,
        message.params.exceptionDetails.exception?.description?.slice(0, 400),
      );
    }
  };
  const send = (method, params = {}) =>
    new Promise((r) => {
      const next = ++id;
      pending.set(next, r);
      ws.send(JSON.stringify({ id: next, method, params }));
    });
  await send('Runtime.enable');
  return { ws, send, label, targetId: target.id };
}

async function evaluate(tab, expression, awaitPromise = false) {
  const response = await tab.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
  if (response.result?.exceptionDetails) {
    fail(`${tab.label}: ${JSON.stringify(response.result.exceptionDetails).slice(0, 600)}`);
  }
  return response.result?.result?.value;
}

async function waitFor(tab, expression, timeoutMs = 30_000, label = 'condition') {
  const value = await waitForSoft(tab, expression, timeoutMs);
  if (!value) fail(`timed out waiting for ${label}`);
  return value;
}

async function waitForSoft(tab, expression, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await evaluate(tab, expression);
    if (value) return value;
    await sleep(300);
  }
  return undefined;
}

/**
 * Evaluate inside the offscreen document.
 *
 * The turn host keeps no UI, so this is the only way to see what it thinks is
 * happening. `__lumoTurnHost` is exposed by `startTurnHost` for exactly this.
 */
let offscreenTarget = null;
async function offscreenEval(expression) {
  if (!offscreenTarget) {
    const { result } = await sendBrowser('Target.getTargets');
    offscreenTarget = result.targetInfos.find(
      (target) => target.url.includes(extensionId) && target.url.endsWith('/offscreen.html'),
    );
  }
  if (!offscreenTarget) return { error: 'no offscreen document' };
  const attached = await sendBrowser('Target.attachToTarget', {
    targetId: offscreenTarget.targetId,
    flatten: true,
  });
  const sessionId = attached.result?.sessionId;
  if (!sessionId) return { error: 'could not attach to the offscreen document' };
  const response = await sendBrowser(
    'Runtime.evaluate',
    { expression, awaitPromise: true, returnByValue: true },
    sessionId,
  );
  if (response.result?.exceptionDetails) {
    return { error: response.result.exceptionDetails.exception?.description };
  }
  return response.result?.result?.value;
}

async function closeTab(tab) {
  try {
    await sendBrowser('Target.closeTarget', { targetId: tab.targetId });
  } catch {
    // Already gone.
  }
  try {
    tab.ws.close();
  } catch {
    // Already closed.
  }
}

/** The toolbar badge text, read from any extension page. */
async function badgeText(page) {
  return await evaluate(page, 'chrome.action.getBadgeText({})', true);
}

/** Wait until the badge reads `expected` (the worker paints asynchronously). */
async function waitForBadge(page, expected, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < end) {
    last = await badgeText(page);
    if (last === expected) return;
    await sleep(250);
  }
  fail(`toolbar badge is "${last}", expected "${expected}"`);
}

const readRequests = () => {
  try {
    return JSON.parse(readFileSync(logPath, 'utf8'));
  } catch {
    return [];
  }
};

/** Configure the extension: one provider pointing at the fake model. */
async function configure(extraUiSettings = {}) {
  const page = await open('options.html', 'options');
  await waitFor(page, 'document.readyState === "complete"');
  await sleep(800);
  await evaluate(
    page,
    `(async () => {
      await chrome.storage.local.set({
        providers: [{ id: 'fake', name: 'Fake', type: 'openai-chat',
          baseUrl: 'http://127.0.0.1:${modelPort}/v1', apiKey: 'x',
          models: [{ id: 'fake', modelId: 'fake', displayName: 'Fake', isVision: false, contextWindow: 32768 }] }],
        selectedModel: { providerId: 'fake', modelId: 'fake' },
        uiSettings: {
          language: 'en', theme: 'system', fontSize: 14, maxSplitPanels: 1,
          sendKey: 'enter', busySend: 'steer', chatScrollMode: 'auto', pasteThreshold: 2000,
          maxSteps: 0, autoCollapseReasoning: true, ttftVisibility: 'streaming',
          throughputVisibility: 'streaming',
          messageToolbar: { copy: 'all', regenerate: 'show', delete: 'all', usage: 'show', time: 'all' },
          compaction: { enabled: false, reserve: { unit: 'tokens', value: 0 }, keepRecentTokens: 0 },
          programmaticTools: false, shellEngine: 'just-bash',
          turnNotification: 'always', closePanelBehavior: 'continue',
          ...${JSON.stringify(extraUiSettings)}
        },
      });
      return 'ok';
    })()`,
    true,
  );
  await closeTab(page);
}

/** Read this window's panel conversation pointer (null when blank). */
async function readPointer(page) {
  const session = await evaluate(page, 'chrome.storage.session.get(null)', true);
  const entries = Object.entries(session ?? {}).filter(([key]) =>
    /currentConversationId/.test(key),
  );
  if (entries.length === 0) return null;
  return entries.map(([, value]) => value ?? null).join('|');
}

/** Click a header button by its (localized) title. `pick` chooses among matches. */
async function clickTitle(page, title, pick = 'first') {
  const clicked = await evaluate(
    page,
    `(() => {
      const all = [...document.querySelectorAll('button')].filter(
        (button) => (button.title || '') === ${JSON.stringify(title)},
      );
      if (all.length === 0) return 'missing';
      const target = ${JSON.stringify(pick)} === 'last' ? all[all.length - 1] : all[0];
      target.click();
      return all.length;
    })()`,
  );
  if (clicked === 'missing') fail(`no button titled "${title}"`);
  return clicked;
}

/** Emulate a viewport width, so the split-view thresholds can be exercised. */
async function setViewport(page, width) {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(900);
}

/**
 * Type and send through one *visible* panel's composer.
 *
 * Only visible panels count: a tabbed column keeps every tab mounted, so a naive
 * `querySelectorAll('textarea')` would type into a `display:none` panel. The send
 * button is then chosen by proximity, because each panel has its own.
 */
async function sendInColumn(text, where = 'any') {
  await evaluate(
    lastPanel,
    `(async () => {
      const panels = [...document.querySelectorAll('textarea')]
        .filter((area) => area.offsetParent !== null)
        .map((area) => ({ area, rect: area.getBoundingClientRect() }))
        .sort((a, b) => a.rect.x - b.rect.x);
      const target = ${where === 'left' ? 'panels[0]' : 'panels[0]'};
      if (!target) return 'missing';
      const ta = target.area;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, ${JSON.stringify(text)});
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.focus();
      await new Promise((r) => setTimeout(r, 300));
      const centre = target.rect.x + target.rect.width / 2;
      const send = [...document.querySelectorAll('button')]
        .filter((b) => (b.getAttribute('aria-label') || '') === 'Send')
        .map((b) => ({ b, rect: b.getBoundingClientRect() }))
        .filter((entry) => entry.rect.width > 0)
        .sort((a, b) => Math.abs(a.rect.x - centre) - Math.abs(b.rect.x - centre))[0];
      if (!send) return 'no-send';
      send.b.click();
      return 'sent';
    })()`,
    true,
  );
}

/**
 * Start from a blank chat.
 *
 * Each scenario gets its own panel document, but the conversation pointer is per
 * window+slot and survives — so without this a scenario would continue the
 * previous scenario's conversation.
 */
async function startBlank(page) {
  await waitFor(page, 'document.querySelector("textarea") !== null', 30_000, 'the composer');
  await sleep(800);

  // Every scenario starts from one column. A leftover split view from an earlier
  // run (or an earlier scenario) would otherwise change what the scenario
  // measures, and the layout is persisted per profile.
  const columns = Number(
    await evaluate(page, 'document.querySelectorAll("[data-panel-column]").length'),
  );
  if (columns > 1) {
    await evaluate(
      page,
      'chrome.storage.local.set({ splitViewLayout: { order: [0] }, splitViewVisible: { order: [0] } })',
      true,
    );
    await page.send('Page.reload');
    await waitFor(page, 'document.querySelector("textarea") !== null', 30_000, 'the composer');
    await sleep(900);
  }

  if (await evaluate(page, 'document.querySelectorAll("[data-message-id]").length === 0')) return;
  await clickTitle(page, 'New Chat');
  const cleared = await waitForSoft(
    page,
    'document.querySelectorAll("[data-message-id]").length === 0',
    10_000,
  );
  if (!cleared) fail('could not start a blank chat');
}

/** Open the panel and send one message through the real composer. */
async function startTurn(text, label) {
  const panel = await open('sidepanel.html', label);
  await waitFor(panel, 'document.querySelector("textarea") !== null', 30_000, 'the composer');
  await sleep(1500);
  await startBlank(panel);
  const before = readRequests().length;
  await evaluate(
    panel,
    `(async () => {
      const ta = document.querySelector('textarea');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, ${JSON.stringify(text)});
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.focus();
      await new Promise((r) => setTimeout(r, 300));
      [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || '') === 'Send').click();
      return 'sent';
    })()`,
    true,
  );
  return { panel, before };
}

/** Wait until the fake model has answered once with a tool result in hand. */
async function waitForToolRoundTrip(before, expected) {
  const end = Date.now() + 60_000;
  while (Date.now() < end) {
    const requests = readRequests().slice(before);
    const toolResult = requests.find((entry) => {
      const messages = entry.body.messages ?? [];
      const last = messages[messages.length - 1];
      return last?.role === 'tool';
    });
    if (toolResult) {
      const content = JSON.stringify(toolResult.body.messages.at(-1));
      if (!content.includes(expected)) {
        fail(`the tool result did not reach the model: ${content.slice(0, 300)}`);
      }
      return toolResult;
    }
    await sleep(500);
  }
  fail('the tool round trip never happened');
}

const readLatestConversation = async (page) =>
  evaluate(
    page,
    `(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('lumo-chat');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const all = await new Promise((resolve, reject) => {
        const tx = db.transaction('conversations', 'readonly');
        const request = tx.objectStore('conversations').getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      db.close();
      all.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      return all[0] ?? null;
    })()`,
    true,
  );

// ── Scenario 1: closing the panel does not stop the turn ────────────────────
await configure();

// The badge is a user setting; it must be rendered and readable on the
// Execution page (the default lives there, not in code the UI cannot reach).
const execPage = await open('options.html#execution', 'options-execution');
await waitFor(execPage, 'document.readyState === "complete"', 30_000, 'the execution page');
const badgeSelect = await waitFor(
  execPage,
  `(() => {
    const el = [...document.querySelectorAll('[role="combobox"]')].find(
      (node) => (node.getAttribute('aria-label') || '') === 'Toolbar Badge',
    );
    return el ? el.textContent.trim() : null;
  })()`,
  10_000,
  'the toolbar badge select',
);
if (badgeSelect !== 'Background Only') {
  fail(`the badge setting is not rendered with its default (got ${JSON.stringify(badgeSelect)})`);
}
console.log('badge setting rendered:', badgeSelect);
await closeTab(execPage);

/**
 * The panel most recently opened, for helpers that act on the current one.
 */
let lastPanel = null;

const first = await startTurn('List my tabs', 'panel-continue');
lastPanel = first.panel;
void watchOffscreen();
await waitForToolRoundTrip(first.before, 'windowId');
console.log('built-in tool executed through the worker bridge');

// Close the panel while the final answer is still streaming (40s of chunks).
await closeTab(first.panel);
await sleep(1500);

// The toolbar claims the background work while the panel is gone. Read it from
// an extension page — reopening the panel would make the turn visible again and
// clear the badge, which is exactly what the next step asserts.
const badgeProbe = await open('options.html', 'badge-probe');
await waitFor(badgeProbe, 'document.readyState === "complete"', 30_000, 'the badge probe page');
await waitForBadge(badgeProbe, '1');
console.log('toolbar badge shows the background turn');
const tooltip = await evaluate(
  badgeProbe,
  "chrome.i18n.getMessage('actionRunningTitle', ['1'])",
  true,
);
if (!tooltip || tooltip.includes('$COUNT$') || !tooltip.includes('1')) {
  fail(`the running tooltip is not usable: ${JSON.stringify(tooltip)}`);
}
console.log('toolbar tooltip:', tooltip);
await closeTab(badgeProbe);

// Reopen before the answer is done: the panel must attach to the live turn.
const reopened = await open('sidepanel.html', 'panel-reopened');
lastPanel = reopened;
await waitFor(reopened, 'document.querySelector("textarea") !== null', 30_000, 'the composer');
const replayed = await waitForSoft(
  reopened,
  'document.body.innerText.includes("chunk-")',
  20_000,
);
if (!replayed) {
  const state = await evaluate(
    reopened,
    `(async () => {
      const session = await chrome.storage.session.get(null);
      return {
        pointers: Object.fromEntries(Object.entries(session).filter(([key]) => /currentConversationId/.test(key))),
        text: document.body.innerText.slice(0, 400),
      };
    })()`,
    true,
  );
  const hostState = await offscreenEval(
    `(globalThis.__lumoTurnHost?.debugState() ?? []).map((entry) => ({
      key: entry.key,
      attached: entry.attached,
      conversationId: entry.snapshot.conversationId,
      isStreaming: entry.snapshot.isStreaming,
      parts: entry.snapshot.parts.length,
      queued: entry.snapshot.queued.length,
    }))`,
  );
  console.error('reopened panel state', JSON.stringify(state).slice(0, 1500));
  console.error('turn host state', JSON.stringify(hostState).slice(0, 1500));
  fail('the reopened panel did not replay the live reply');
}
console.log('reopened panel is streaming the same turn');
// The turn is on screen again, so the toolbar stops claiming it.
await waitForBadge(reopened, '');
console.log('toolbar badge cleared on reopen');

await waitFor(
  reopened,
  'document.body.innerText.includes("DONE-FROM-FAKE-MODEL")',
  90_000,
  'the reply to finish in the background',
);
console.log('turn finished after the panel was closed');

const notifications = await evaluate(
  reopened,
  'chrome.notifications.getAll().then((all) => Object.keys(all))',
  true,
);
if (!notifications.includes('lumo-turn-complete')) {
  fail(`no completion notification: ${JSON.stringify(notifications)}`);
}
console.log('completion notification created by the worker bridge');

const stored = await readLatestConversation(reopened);
if (!stored) fail('no conversation was persisted');
const assistant = [...stored.messages].reverse().find((message) => message.role === 'assistant');
const assistantText = (assistant?.parts ?? [])
  .map((part) => (part.type === 'text' ? part.text : ''))
  .join('');
if (!assistantText.includes('DONE-FROM-FAKE-MODEL')) {
  fail(`the persisted reply is incomplete: ${assistantText.slice(0, 200)}`);
}
if (assistant?.interrupted) fail('the persisted reply was marked interrupted');
console.log('reply persisted in full');
await closeTab(reopened);

// ── Scenario 1b: `When Away` counts a closed side panel as away ────────────
/*
 * The mode answered "is the user watching?" from the panel document's own
 * visibility, which stopped being the whole truth once turns outlive the panel:
 * the document is gone, so its visibility answers nothing, and the decision is
 * made by the host. A panel that was closed *is* away — that is the case the
 * mode exists for — so the host reports its slot as invisible and `away` fires.
 */
await configure({ turnNotification: 'away' });
const awayProbe = await open('options.html', 'away-probe');
await waitFor(awayProbe, 'document.readyState === "complete"', 30_000, 'the away probe page');
await evaluate(awayProbe, "chrome.notifications.clear('lumo-turn-complete')", true);
await closeTab(awayProbe);

const away = await startTurn('List my tabs once more', 'panel-away');
lastPanel = away.panel;
await waitForToolRoundTrip(away.before, 'windowId');
// Closed mid-turn, exactly like closing the whole side panel: the default
// `closePanelBehavior` keeps the turn alive in the host.
await closeTab(away.panel);
await sleep(1200);

const awayWatch = await open('options.html', 'away-watch');
await waitFor(awayWatch, 'document.readyState === "complete"', 30_000, 'the away watch page');
let notified = false;
for (const end = Date.now() + 120_000; Date.now() < end; ) {
  const ids = await evaluate(
    awayWatch,
    'chrome.notifications.getAll().then((all) => Object.keys(all))',
    true,
  );
  if (Array.isArray(ids) && ids.includes('lumo-turn-complete')) {
    notified = true;
    break;
  }
  await sleep(500);
}
if (!notified) fail('away mode did not notify for a turn whose panel was closed');
console.log('away mode notified for a closed panel');
await closeTab(awayWatch);

// ── Scenario 2: `closePanelBehavior: 'stop'` keeps the old behaviour ────────
await configure({ closePanelBehavior: 'stop' });
const second = await startTurn('List my tabs again', 'panel-stop');
lastPanel = second.panel;
await waitForToolRoundTrip(second.before, 'windowId');
await sleep(2000);
await closeTab(second.panel);
await sleep(8000);

// Interrupted, so nothing is running and the badge stays empty.
const stopProbe = await open('options.html', 'badge-probe-stop');
await waitFor(stopProbe, 'document.readyState === "complete"', 30_000, 'the badge probe page');
await waitForBadge(stopProbe, '');
await closeTab(stopProbe);

const afterStop = await open('sidepanel.html', 'panel-after-stop');
await waitFor(afterStop, 'document.querySelector("textarea") !== null', 30_000, 'the composer');
await sleep(1500);
const stopped = await readLatestConversation(afterStop);
const stoppedAssistant = [...(stopped?.messages ?? [])]
  .reverse()
  .find((message) => message.role === 'assistant');
const stoppedText = (stoppedAssistant?.parts ?? [])
  .map((part) => (part.type === 'text' ? part.text : ''))
  .join('');
if (stoppedText.includes('DONE-FROM-FAKE-MODEL')) {
  fail('the turn kept running even though closePanelBehavior was "stop"');
}
if (!stoppedAssistant?.interrupted) {
  fail('the interrupted reply was not persisted as interrupted');
}
console.log('closePanelBehavior=stop interrupted the turn as configured');
await closeTab(afterStop);

// ── Scenario 3: the programmatic shell also runs in the host ────────────────
await configure({ programmaticTools: true, shellEngine: 'just-bash' });
const shellTurn = await startTurn('SHELL please', 'panel-shell');
lastPanel = shellTurn.panel;
await waitForToolRoundTrip(shellTurn.before, 'SHELL-FROM-HOST');
console.log('sh executed inside the offscreen host');
await waitFor(
  shellTurn.panel,
  'document.body.innerText.includes("DONE-FROM-FAKE-MODEL")',
  120_000,
  'the shell turn to finish',
);
await closeTab(shellTurn.panel);

// ── Scenario 4: `+` opens a blank chat and keeps it blank ───────────────────
await configure({ maxSplitPanels: 2 });
const plusPanel = await open('sidepanel.html', 'panel-plus');
lastPanel = plusPanel;
await startBlank(plusPanel);

const plusStart = readRequests().length;
await sendInColumn('plus one');
await waitForToolRoundTrip(plusStart, 'windowId');
await sleep(1500);
const pointerBefore = await readPointer(plusPanel);
if (!pointerBefore) fail('the first message produced no conversation');

const clickNewChatUntilBlank = async (page) => {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await clickTitle(page, 'New Chat');
    const cleared = await waitForSoft(
      page,
      'document.querySelectorAll("[data-message-id]").length === 0',
      4000,
    );
    if (cleared) return true;
  }
  return false;
};

const cleared = await clickNewChatUntilBlank(plusPanel);
if (!cleared) {
  const diagnostic = {
    pointer: await readPointer(plusPanel),
    messages: await evaluate(plusPanel, 'document.querySelectorAll("[data-message-id]").length'),
    text: String(await evaluate(plusPanel, 'document.body.innerText')).slice(0, 200),
    host: await offscreenEval(
      `(globalThis.__lumoTurnHost?.debugState() ?? []).map((entry) => ({
        key: entry.key,
        cid: entry.snapshot.conversationId,
        streaming: entry.snapshot.isStreaming,
      }))`,
    ),
    trace: await offscreenEval('(globalThis.__lumoTurnHost?.debugLog() ?? []).slice(-10)'),
  };
  fail(`"+" did not clear the transcript: ${JSON.stringify(diagnostic, null, 1)}`);
}
const pointerAfter = await readPointer(plusPanel);
if (pointerAfter) fail(`"+" kept the old conversation pointer: ${pointerAfter}`);
console.log('new chat opens blank and stays blank');

// The next message must start a NEW conversation, not continue the old one.
const secondStart = readRequests().length;
await sendInColumn('plus two');
await waitForToolRoundTrip(secondStart, 'windowId');
await sleep(1500);
const pointerSecond = await readPointer(plusPanel);
if (!pointerSecond || pointerSecond === pointerBefore) {
  fail(`"+" did not start a new conversation (pointer ${pointerSecond})`);
}
console.log('the message after "+" lands in a new conversation');
await closeTab(plusPanel);

// ── Scenario 5: narrowing stops the turns that no longer fit ────────────────
await configure({ maxSplitPanels: 3 });
const narrowPanel = await open('sidepanel.html', 'panel-narrow');
lastPanel = narrowPanel;
await startBlank(narrowPanel);
await setViewport(narrowPanel, 1250);
await clickTitle(narrowPanel, 'Split Window');
await sleep(700);
await clickTitle(narrowPanel, 'Split Window');
await sleep(900);

const wideColumns = await evaluate(
  narrowPanel,
  'document.querySelectorAll("[data-panel-column]").length',
);
if (wideColumns !== 3) fail(`expected three columns at 1250px, saw ${wideColumns}`);
console.log('three columns fit at 1250px');

// Start a turn in the leftmost column, then shrink the side panel until that
// column no longer fits.
const narrowStart = readRequests().length;
await evaluate(narrowPanel, `(() => {
  const areas = [...document.querySelectorAll('textarea')]
    .filter((area) => area.offsetParent !== null)
    .map((area) => area.getBoundingClientRect().x)
    .sort((a, b) => a - b);
  return areas.length;
})()`);
await sendInColumn('narrow one', 'left');
await waitForToolRoundTrip(narrowStart, 'windowId');

const narrowSlotsBefore = await offscreenEval(
  '(globalThis.__lumoTurnHost?.debugState() ?? []).length',
);
await setViewport(narrowPanel, 520);
await sleep(1600);

const narrowColumns = await evaluate(
  narrowPanel,
  'document.querySelectorAll("[data-panel-column]").length',
);
if (narrowColumns !== 1) fail(`expected one column at 520px, saw ${narrowColumns}`);

// A panel that no longer fits is a *detached view*, not a released slot: only one
// slot is attached, and every slot the layout took off screen is still in the host
// (its turn may have settled, but nothing was thrown away). Slot keys are stable
// under a detach, so a count is the honest assertion — an `interrupted` reply would
// be the old, destructive behaviour.
const narrowState = await offscreenEval(
  '(globalThis.__lumoTurnHost?.debugState() ?? []).map((slot) => ({ key: slot.key, attached: slot.attached }))',
);
const narrowAttachedAfter = narrowState.filter((slot) => slot.attached).length;
if (narrowAttachedAfter !== 1) {
  fail(`narrowing left ${narrowAttachedAfter} panels attached (expected 1)`);
}
if (narrowState.length < narrowSlotsBefore) {
  fail(`narrowing dropped slots (${narrowSlotsBefore} -> ${narrowState.length}) instead of detaching them`);
}
const narrowTrace = String(
  await offscreenEval('(globalThis.__lumoTurnHost?.debugLog() ?? []).join("\n")'),
);
if (!narrowTrace.includes('recv detach')) {
  fail('narrowing did not detach a view from the host');
}
console.log('narrowing detached the views that no longer fit, keeping their slots');

// Widening brings the columns back, on their own conversations, with the reply
// still whole: a resize must not truncate it.
await setViewport(narrowPanel, 1250);
await sleep(1200);
const restoredColumns = await evaluate(
  narrowPanel,
  'document.querySelectorAll("[data-panel-column]").length',
);
if (restoredColumns !== 3) fail(`widening restored ${restoredColumns} columns, not 3`);
const restoredText = String(await evaluate(narrowPanel, 'document.body.innerText'));
if (!restoredText.includes('narrow one')) {
  fail('widening lost the conversation that left the screen');
}
const restoredConversation = await readLatestConversation(narrowPanel);
const restoredReply = restoredConversation?.messages?.at(-1);
if (restoredReply?.interrupted) {
  fail('widening restored an interrupted reply: the resize cancelled the turn');
}
console.log('widening brought the columns back with the reply still whole');
await closeTab(narrowPanel);

// ── Scenario 6: closing a column keeps the turn and frees its slot id ───────
await configure({ maxSplitPanels: 3 });
const columnPanel = await open('sidepanel.html', 'panel-column');
lastPanel = columnPanel;
await startBlank(columnPanel);
await setViewport(columnPanel, 1250);
await clickTitle(columnPanel, 'Split Window');
await sleep(900);

const columnStart = readRequests().length;
await sendInColumn('column one', 'left');
await waitForToolRoundTrip(columnStart, 'windowId');
await sleep(1200);

// Both columns are on screen, so nothing is claimed yet. Read from the panel:
// a second page would hide it and change the answer.
await waitForBadge(columnPanel, '');

const slotsBefore = await offscreenEval(
  '(globalThis.__lumoTurnHost?.debugState() ?? []).length',
);
const closedColumn = await evaluate(
  columnPanel,
  `(() => {
    const buttons = [...document.querySelectorAll('button')]
      .filter((button) => /^close panel$/i.test(button.title || ''))
      .map((button) => ({ button, x: button.getBoundingClientRect().x }))
      .sort((a, b) => a.x - b.x);
    const target = buttons[0];
    if (!target) return 'missing';
    target.button.click();
    return 'clicked';
  })()`,
);
if (closedColumn === 'missing') fail('the left column offered no close button');
await sleep(1500);

// The close hands the slot *id* back — the layout recycles ids, so the key must not
// stay bound — and keeps the turn (parked if it was still working). Either way the
// key is gone and the conversation is still on disk.
const closeState = await offscreenEval(
  '(globalThis.__lumoTurnHost?.debugState() ?? []).map((slot) => slot.key)',
);
if (!Array.isArray(closeState)) fail(`could not read the host slot table: ${closeState}`);
if (closeState.some((key) => String(key).endsWith(':p1'))) {
  fail(`closing a column left its slot key bound: ${JSON.stringify(closeState)}`);
}
const closeTrace = String(
  await offscreenEval('(globalThis.__lumoTurnHost?.debugLog() ?? []).join("\n")'),
);
if (!closeTrace.includes('recv park')) {
  fail('closing a column did not park its host slot');
}
const closedConversation = await readLatestConversation(columnPanel);
if (!closedConversation) fail('closing a column lost its conversation record');
const closedReply = closedConversation.messages?.at(-1);
if (closedReply?.interrupted) {
  fail('closing a column cancelled the turn instead of parking it');
}
// One slot fewer at most: the parked turn may still be running under `#orphan`,
// which is background work, not a leak.
if (Number(closeState.length) < Number(slotsBefore) - 1) {
  fail(`closing a column dropped more than its own slot (${slotsBefore} -> ${closeState.length})`);
}
console.log('closing a column kept the turn and freed its slot id');
await closeTab(columnPanel);

console.log('E2E turn host: ok');
process.exit(0);
