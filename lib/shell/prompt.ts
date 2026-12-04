/**
 * System-prompt addendum for programmatic mode.
 *
 * Two rules shape this section:
 *
 *  - It carries *strategy*, never syntax. The `sh` tool description sits next to
 *    the schema and already lists the `mcp` subcommands; repeating them here cost
 *    ~250 characters of duplicated prompt for no behavioural gain.
 *  - It states the pipeline-first preference explicitly. The previous version
 *    spent eight lines enumerating what `node` can do and none recommending a
 *    pipeline, and the model did what the largest paragraph described: it wrote
 *    JavaScript to do what `jq` and `grep` already do inside the interpreter.
 *  - Output trimming is described once, in the `sh` tool description. Repeating
 *    `head`/`tail` here pushed the model toward byte flags (`head -c`), which
 *    truncate UTF-8 mid-character.
 *
 * The capability index (`lib/mcp/capability-index.ts`) is injected before this
 * section and is what removes the `mcp list` → `mcp tools` → `mcp describe`
 * warm-up.
 */

import { PROGRAMMATIC_FILE_TOOLS, SHELL_TOOL_NAME } from './descriptor';

const TOOL_LIST = [...PROGRAMMATIC_FILE_TOOLS, SHELL_TOOL_NAME].join(', ');

export const PROGRAMMATIC_TOOLS_PROMPT = `## Programmatic mode

You have four tools: ${TOOL_LIST}. They share one filesystem (\`/notes.md\` and \`notes.md\` are the same file); \`/skills\` is writable like any other directory.

- Reach for one pipeline before writing a program: it keeps the answer inside the result you read instead of asking you to relay it.
- Node is the fallback, not the default: \`node -e '<js>'\` runs in a QuickJS sandbox with top-level await, timers, \`fetch\`, Node-shaped \`fs\` (sync and async), \`import\`, \`await exec('…')\` and \`await tools['<server>']['<tool>'](params)\`. Use it for loops over many items, concurrency, retries, or JSON reshaping that jq makes clumsy.
- Page-scoped \`webmcp:tab<id>\` servers are the site's own API: prefer \`mcp call webmcp:tab<id>.<tool>\` over \`page_read\` / \`page_evaluate\`.
- Write large results to tmp/ and inspect them in place (\`grep\`, \`jq\`, \`file_read\`) instead of printing everything into the transcript.`;
