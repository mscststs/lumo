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
import type { ShellEngine } from './engine';

const TOOL_LIST = [...PROGRAMMATIC_FILE_TOOLS, SHELL_TOOL_NAME].join(', ');

const JUST_BASH_PROMPT = `## Programmatic mode

You have four tools: ${TOOL_LIST}. They share one filesystem (\`/notes.md\` and \`notes.md\` are the same file); \`/skills\` is writable like any other directory.

- Reach for one pipeline before writing a program: it keeps the answer inside the result you read instead of asking you to relay it.
- A tool prints its own text, so read JSON with \`jq\`: \`mcp call page_read '{"tabId":N}' | jq -r .markdown\`. \`mcp describe <tool>\` prints the shape; \`--json\` and node's \`tools.*\` are the only forms that wrap it.
- Node is the fallback, not the default: \`node -e '<js>'\` runs in a QuickJS sandbox with top-level await, timers, \`fetch\`, Node-shaped \`fs\` (sync and async), \`import\`, \`await exec('…')\` and \`await tools['<server>']['<tool>'](params)\`. Use it for loops over many items, concurrency, retries, or JSON reshaping that jq makes clumsy.
- Page-scoped \`webmcp:tab<id>\` servers are the site's own API: prefer \`mcp call webmcp:tab<id>.<tool>\` over \`page_read\` / \`page_evaluate\`.
- Write large results to tmp/ and inspect them in place (\`grep\`, \`jq\`, \`file_read\`); tool images land there too, so read one with \`file_read <path>\`.`;

const UNKERNEL_PROMPT = `## Programmatic mode

You have four tools: ${TOOL_LIST}. The shell is a real Linux VM; the shared file library is \`$HOME\` (\`/home/lumo\`). **Paths from the skills index and the file tools are relative to that root**: pass \`skills/wttr-weather/SKILL.md\` to file_read, and run \`sh skills/wttr-weather/wttr.sh\` (cwd is \`$HOME\`) or \`sh ~/skills/...\`. \`~\` expands to \`$HOME\` in the shell. Never prefix a library path with \`/\`: \`/\` is the machine's own root and \`/skills\` is not a library path. \`/tmp\` is the library's \`tmp/\`.

- Reach for one pipeline before writing a program: it keeps the answer inside the result you read instead of asking you to relay it.
- A tool prints its own text, so read JSON with \`jq\`: \`mcp call page_read '{"tabId":N}' | jq -r .markdown\`. \`mcp describe <tool>\` prints the shape; \`--json\` and node's \`tools.*\` are the only forms that wrap it.
- Node is the fallback, not the default: \`node -e '<js>'\` runs in a QuickJS sandbox with top-level await, timers, \`fetch\`, Node-shaped \`fs\` (sync and async), \`import\`, \`await exec('…')\` and \`await tools['<server>']['<tool>'](params)\`. Use it for loops over many items, concurrency, retries, or JSON reshaping that jq makes clumsy.
- The VM is shared by every Lumo window and has no guest network: \`curl\`/\`wget\` use the browser, and \`apk add\` is refused: the image already ships what a script needs. Background processes are stopped when the script ends.
- Page-scoped \`webmcp:tab<id>\` servers are the site's own API: prefer \`mcp call webmcp:tab<id>.<tool>\` over \`page_read\` / \`page_evaluate\`.
- Write large results to tmp/ and inspect them in place (\`grep\`, \`jq\`, \`file_read\`); tool images land there too, so read one with \`file_read <path>\`.`;

/** The programmatic-mode strategy section for a backend. */
export function programmaticToolsPrompt(engine: ShellEngine = 'just-bash'): string {
  return engine === 'unkernel' ? UNKERNEL_PROMPT : JUST_BASH_PROMPT;
}

/** The shipped just-bash prompt, kept as a named export for callers. */
export const PROGRAMMATIC_TOOLS_PROMPT = JUST_BASH_PROMPT;
