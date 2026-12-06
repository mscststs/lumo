/**
 * The e2e double for an extension provider.
 *
 * It records *who* asked — `sender.url` — because the point of the test is not
 * "somebody connected" but "the offscreen host connected": the worker and the
 * options page probe providers too, and before the fix the host never did.
 */

const EVENTS_KEY = 'events';
const MAX_EVENTS = 60;

const TOOLS = [
  {
    name: 'list_scripts',
    description: 'List the userscripts this fake provider manages.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

/**
 * Serialised append.
 *
 * The worker, the options page and the host all probe within the same few
 * milliseconds, so a naive read-modify-write loses events to itself — which is
 * exactly how the first version of this fixture hid the very event it was built
 * to observe.
 */
let queue = Promise.resolve();

function record(event) {
  queue = queue.then(async () => {
    try {
      const stored = await chrome.storage.local.get(EVENTS_KEY);
      const events = Array.isArray(stored[EVENTS_KEY]) ? stored[EVENTS_KEY] : [];
      events.push({ at: Date.now(), ...event });
      await chrome.storage.local.set({ [EVENTS_KEY]: events.slice(-MAX_EVENTS) });
    } catch (error) {
      console.error('[fake-provider] record failed:', error);
    }
  });
  return queue;
}

function statusResponse() {
  return {
    ok: true,
    service: { namespace: 'fake', name: 'Fake Provider', version: '1.0.0' },
    status: { enabled: true, authorized: true, ready: true },
  };
}

chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  const channel = message && typeof message === 'object' ? message.channel : undefined;
  // Test-only read path: the harness asks for the log through a Lumo page, which
  // avoids evaluating inside a service-worker target.
  if (channel === 'fake:events') {
    void chrome.storage.local.get(EVENTS_KEY).then((stored) => {
      sendResponse({ ok: true, events: Array.isArray(stored[EVENTS_KEY]) ? stored[EVENTS_KEY] : [] });
    });
    return true;
  }
  if (channel !== 'lumo:probe' && channel !== 'lumo:authorize') return false;
  void record({
    kind: channel,
    senderUrl: sender.url ?? null,
    senderId: sender.id ?? null,
    senderTab: sender.tab?.id ?? null,
    senderDocumentId: sender.documentId ?? null,
  });
  sendResponse(statusResponse());
  return false;
});

chrome.runtime.onConnectExternal.addListener((port) => {
  if (port.name !== 'lumo:mcp') return;
  const senderUrl = port.sender?.url ?? null;
  void record({ kind: 'port', senderUrl });

  port.onMessage.addListener((message) => {
    const method = message && typeof message === 'object' ? message.method : undefined;
    const id = message && typeof message === 'object' ? message.id : undefined;
    const params = message && typeof message === 'object' ? message.params : undefined;
    // Notifications carry no id and expect no answer.
    if (id === undefined) return;
    void record({ kind: 'request', method: method ?? null, senderUrl });

    if (method === 'initialize') {
      port.postMessage({
        jsonrpc: '2.0',
        id,
        result: {
          // Echoing the client's version keeps the handshake version-neutral.
          protocolVersion: params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'fake-provider', version: '1.0.0' },
        },
      });
      return;
    }
    if (method === 'tools/list') {
      port.postMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      port.postMessage({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: '[]' }] },
      });
      return;
    }
    if (method === 'ping') {
      port.postMessage({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    port.postMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Unknown method: ${String(method)}` },
    });
  });
});
