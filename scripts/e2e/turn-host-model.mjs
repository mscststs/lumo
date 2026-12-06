#!/usr/bin/env node
/**
 * Fake model for the turn-host E2E.
 *
 * Two shapes, because the test needs both halves of the bridge:
 *
 * 1. First request of a turn → answers with a `browser_tabs` tool call. That tool
 *    is a built-in MCP server: after the architecture change it must execute in
 *    the service worker on the offscreen host's behalf, so a successful round
 *    trip is the proof that brokering works.
 * 2. Once the tool result is back → streams text slowly (one chunk per second)
 *    and ends with DONE-FROM-FAKE-MODEL. Slow on purpose: the E2E closes the side
 *    panel while this is still streaming.
 *
 * Writes every request to /tmp/lumo-turn-host-model-<port>.json.
 *
 * Usage: node scripts/e2e/turn-host-model.mjs [--port 9321]
 */
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';

const portArg = process.argv.indexOf('--port');
const port = Number(portArg >= 0 ? process.argv[portArg + 1] : 9321);
const logPath = `/tmp/lumo-turn-host-model-${port}.json`;
const requests = [];
const save = () => writeFileSync(logPath, JSON.stringify(requests, null, 2));
save();

/** How many one-second text chunks the final answer streams. */
const CHUNKS = 12;
const MARKER = 'DONE-FROM-FAKE-MODEL';

createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => (body += chunk));
  request.on('end', () => {
    let json = {};
    try {
      json = JSON.parse(body || '{}');
    } catch {
      // keep the empty body
    }
    requests.push({ url: request.url, body: json, at: Date.now() });
    save();

    if (!request.url.endsWith('/chat/completions')) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'not found' } }));
      return;
    }

    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    const base = { id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 0, model: 'fake' };
    const send = (delta, finish = null) =>
      response.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`,
      );

    const messages = json.messages ?? [];
    const last = messages[messages.length - 1];
    const answered = last?.role === 'tool';
    // Only the newest instruction decides, not the whole history: a conversation
    // that once asked for SHELL would otherwise request `sh` on every later turn.
    const lastUser = [...messages].reverse().find((message) => message.role === 'user');
    const userText =
      typeof lastUser?.content === 'string'
        ? lastUser.content
        : (lastUser?.content ?? [])
            .map((part) => (typeof part?.text === 'string' ? part.text : ''))
            .join(' ');
    // "SHELL" drives the programmatic `sh` tool, which exercises the in-process
    // interpreter inside the offscreen host (WASM + the shared file library).
    const wantsShell = /SHELL/.test(userText);

    if (!answered) {
      send({ role: 'assistant' });
      send({
        tool_calls: [
          {
            index: 0,
            id: wantsShell ? 'call_shell' : 'call_tabs',
            type: 'function',
            function: wantsShell
              ? { name: 'sh', arguments: JSON.stringify({ command: 'echo SHELL-FROM-HOST' }) }
              : { name: 'browser_tabs', arguments: JSON.stringify({ action: 'list' }) },
          },
        ],
      });
      send({}, 'tool_calls');
      response.write('data: [DONE]\n\n');
      response.end();
      return;
    }

    send({ role: 'assistant' });
    let index = 0;
    const timer = setInterval(() => {
      index += 1;
      const final = index >= CHUNKS;
      send({ content: final ? `${MARKER}\n` : `chunk-${index} ` });
      if (final) {
        clearInterval(timer);
        send({}, 'stop');
        response.write('data: [DONE]\n\n');
        response.end();
      }
    }, 1000);
    // `response.on('close')`, not `request.on('close')`: the latter fires when
    // the request body has been consumed (i.e. immediately), which would cancel
    // the stream before the first chunk.
    response.on('close', () => clearInterval(timer));
  });
}).listen(port, '127.0.0.1', () => {
  console.log(`turn-host fake model on http://127.0.0.1:${port}/v1`);
});
