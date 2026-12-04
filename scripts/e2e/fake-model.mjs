#!/usr/bin/env node
/**
 * A minimal OpenAI-compatible chat endpoint for the real-turn E2E.
 *
 * The first request of a turn answers with a `sh` tool call; once the tool
 * result is appended (the last message is `tool`) it answers with text. That is
 * enough to drive Lumo's agent loop and assert which backend executed the tool.
 *
 * Usage: node scripts/e2e/fake-model.mjs [--port 9310]
 * Writes every request body to /tmp/lumo-fake-model-<port>.json.
 */
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';

const portArg = process.argv.indexOf('--port');
const port = Number(portArg >= 0 ? process.argv[portArg + 1] : 9310);
const logPath = `/tmp/lumo-fake-model-${port}.json`;
const script =
  'echo FROM-GUEST; uname -m; jq --version; echo written > /home/lumo/from-turn.txt';
const requests = [];
const save = () => writeFileSync(logPath, JSON.stringify(requests, null, 2));
save();

createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => (body += chunk));
  request.on('end', () => {
    let json = {};
    try { json = JSON.parse(body || '{}'); } catch { /* keep the empty body */ }
    requests.push({ url: request.url, body: json });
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
    const send = (choices) => response.write(`data: ${JSON.stringify({ ...base, choices })}\n\n`);
    const messages = json.messages ?? [];
    // The tool result is the last message only after the tool returned; looking
    // at any history tool message would make every later turn answer with text.
    const answered = messages.length > 0 && messages[messages.length - 1].role === 'tool';
    if (!answered) {
      send([{ index: 0, delta: { role: 'assistant' }, finish_reason: null }]);
      send([{
        index: 0,
        delta: {
          tool_calls: [{
            index: 0,
            id: 'call_1',
            type: 'function',
            function: { name: 'sh', arguments: JSON.stringify({ command: script }) },
          }],
        },
        finish_reason: null,
      }]);
      send([{ index: 0, delta: {}, finish_reason: 'tool_calls' }]);
    } else {
      for (const piece of ['DONE-', 'FROM-', 'FAKE-', 'MODEL']) {
        send([{ index: 0, delta: { content: piece }, finish_reason: null }]);
      }
      send([{ index: 0, delta: {}, finish_reason: 'stop' }]);
    }
    response.write('data: [DONE]\n\n');
    response.end();
  });
}).listen(port, '127.0.0.1', () => console.log(`fake model on http://127.0.0.1:${port} (log ${logPath})`));
