/**
 * What a turn actually puts in front of the model.
 *
 * The prompt is the product's most expensive artefact per token and the one that
 * silently rots: a tool renamed in a server file disappears from the capability
 * index, a section duplicated in two modules doubles its weight in the model's
 * decision. These tests pin the three properties that matter — the index matches
 * the live servers, the assembled prompt keeps its section order, and the
 * shell payload stays inside its budget.
 */

import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { BrowserMcpServer } from '@/lib/mcp/servers/browser';
import { PageInteractMcpServer } from '@/lib/mcp/servers/page-interact';
import { FileMcpServer } from '@/lib/mcp/servers/file';
import { NetworkMonitorMcpServer } from '@/lib/mcp/servers/network-monitor';
import { DevToolsAdvancedMcpServer } from '@/lib/mcp/servers/devtools-advanced';
import { formatCapabilityIndex, CAPABILITY_INDEX_SKELETON, BUILTIN_SKELETON_TOOLS } from '@/lib/mcp/capability-index';
import { buildTurnSystemPrompt } from '@/lib/prompt/turn-prompt';
import type { McpServerState } from '@/lib/mcp/types';
import { SHELL_STRATEGY_PROMPT } from '@/lib/shell/prompt';
import { SHELL_TOOL_DESCRIPTION } from '@/lib/shell/descriptor';
import {
  composeSystemPrompt,
  resolveSystemPrompt,
  stripLegacyTimestamp,
  DEFAULT_SYSTEM_PROMPT,
  DEFAULT_SYSTEM_PROMPT_SETTINGS,
} from '@/lib/prompt/system-prompt';
import { PROMPT_SECTIONS } from '@/lib/prompt/sections';
import { CORE_RULES_PROMPT } from '@/lib/prompt/rules';
import {
  buildTurnRuntimeContext,
  formatRuntimeContext,
  formatTimestamp,
} from '@/lib/prompt/runtime-context';
import { findToolAcrossServers } from '@/lib/tools/resolve';

/**
 * The shell tool surface adds this much text to every request (system sections
 * plus the `sh` description, which also travels as a tool schema).
 *
 * A ceiling, not a target: it exists so a future paragraph is a decision instead
 * of an accident. The page-tool preference rule lives in the `## Rules` section
 * and the `node` advert in the shell section, so neither is duplicated
 * here. The dynamic inventory is unbounded by design because a silently
 * truncated server list is worse than a longer one.
 *
 * The shell ceiling moved 1100 → 1200 for one addition: a tool's output
 * is its own text, read with `jq`, and `--json` is the only form that wraps it.
 * That sentence is the second half of the `7eb7130` lesson — the first half was
 * the calling convention — so it is grounding, not filler.
 *
 * Trimming is allowed; trimming the *grounding* is not. `7eb7130` removed the
 * capability index's runnable `mcp call` examples as duplication of the `sh`
 * description's syntax and bought 21% of the prompt with a model that could no
 * longer place a tool name. The convention sentence in `renderBuiltinSection`
 * and the resolvability test below are the two halves of that lesson.
 */
const SHELL_PROMPT_BUDGET = 3400;

function state(
  overrides: Partial<McpServerState> & { id: string },
): McpServerState {
  return {
    info: {
      id: overrides.id,
      name: overrides.id,
      description: '',
      transport: 'builtin',
      builtin: false,
      enabled: true,
    },
    status: 'connected',
    tools: [],
    ...overrides,
  } as McpServerState;
}

describe('capability index', () => {
  it('names the tool of every built-in server', () => {
    const servers = [
      new BrowserMcpServer(),
      new PageInteractMcpServer(),
      new FileMcpServer(),
      new NetworkMonitorMcpServer(),
      new DevToolsAdvancedMcpServer(),
    ];

    for (const server of servers) {
      const id = server.getInfo().id;
      const live = Object.keys(server.getAITools()).sort();
      const declared = [...(BUILTIN_SKELETON_TOOLS[id] ?? [])].sort();
      expect(declared, `skeleton for ${id}`).toEqual(live);
      for (const name of live) {
        expect(CAPABILITY_INDEX_SKELETON).toContain(name);
      }
    }
  });

  it('makes every name it prints resolvable as a call', () => {
    // The regression this guards: 7eb7130 deleted the index's runnable
    // `mcp call` examples to save 21% of the prompt, leaving names that nothing
    // connected to a call. A name the index prints but a call cannot resolve is
    // the exact shape of `browser.page_read` — right tool, guessed server.
    const servers = [
      new BrowserMcpServer(),
      new PageInteractMcpServer(),
      new FileMcpServer(),
      new NetworkMonitorMcpServer(),
      new DevToolsAdvancedMcpServer(),
    ];
    const surface = {
      listServers: () => servers.map((server) => ({ id: server.getInfo().id, enabled: true })),
      listTools: (id: string) =>
        servers.find((server) => server.getInfo().id === id)?.getTools() ?? [],
    };

    for (const [id, names] of Object.entries(BUILTIN_SKELETON_TOOLS)) {
      for (const name of names) {
        const lookup = findToolAcrossServers(surface, name);
        expect(lookup.match, `${name} must resolve by its own name`).toBeDefined();
        // The row's server is where the name actually lives, so the grouping
        // the model reads is the grouping a lookup produces.
        expect(lookup.match?.server, name).toBe(id);
      }
    }
  });

  it('declares what every built-in tool returns', () => {
    // A shell caller sees text and nothing else, so a shape it cannot read is a
    // shape it guesses. The incident: a model took `--json` (the envelope) as
    // the norm on its first call, then spent six steps unwrapping data that has
    // no envelope. `mcp describe <tool>` prints these lines; this test keeps
    // them from disappearing one server at a time.
    const servers = [
      new BrowserMcpServer(),
      new PageInteractMcpServer(),
      new FileMcpServer(),
      new NetworkMonitorMcpServer(),
      new DevToolsAdvancedMcpServer(),
    ];

    for (const server of servers) {
      for (const tool of server.getTools()) {
        expect(tool.returns, `${server.getInfo().id}.${tool.name}`).toBeTruthy();
      }
    }
  });

  it('states the calling convention once, so a name is usable without a lookup', () => {
    // Names alone are not enough: the turn has to say how a name becomes a call.
    // This is the one sentence that does, and the one 7eb7130 removed.
    expect(CAPABILITY_INDEX_SKELETON).toContain('mcp call <tool>');
    expect(CAPABILITY_INDEX_SKELETON).toContain('mcp describe <tool>');
    expect(CAPABILITY_INDEX_SKELETON).toContain('mcp find <keyword>');
  });

  it('lists the built-ins once and the unknown servers after them', () => {
    const text = formatCapabilityIndex([
      state({ id: 'browser', tools: [{ name: 'browser_tabs' }] as never }),
      state({
        id: 'stripe',
        tools: [{ name: 'search_customers' }, { name: 'create_refund' }] as never,
      }),
    ]);

    // A built-in server is described by the skeleton, not repeated by the tail.
    expect(text.match(/^browser — /gm)?.length).toBe(1);
    expect(text).toContain('stripe — search_customers, create_refund');
    // Still no schemas.
    expect(text).not.toContain('inputSchema');
  });

  it('marks servers that are not usable yet', () => {
    const text = formatCapabilityIndex([
      state({ id: 'flaky', status: 'error', tools: [{ name: 'ping' }] as never }),
    ]);
    expect(text).toContain('flaky — ping [error]');
  });

  it('lists every server and every tool name without truncation', () => {
    const tools = Array.from({ length: 80 }, (_, index) => ({
      name: `tool_${String(index).padStart(2, '0')}`,
    }));
    const text = formatCapabilityIndex([state({ id: 'huge', tools: tools as never })]);

    // Names are cheap; schemas are not. A silent cap is what made a page with
    // tools look empty to the model.
    expect(text).toContain('tool_79');
    expect(text).not.toContain('more');
  });

  it('lists a page-scoped built-in with its page identity and tools', () => {
    const text = formatCapabilityIndex([
      state({
        id: 'webmcp:tab7',
        info: {
          id: 'webmcp:tab7',
          name: 'WebMCP',
          description: 'WebMCP tools for tab 7',
          transport: 'webmcp',
          builtin: true,
          enabled: true,
          page: {
            tabId: 7,
            url: 'https://example.test/video',
            title: 'Video page',
          },
        },
        tools: [{ name: 'video_info' }] as never,
      }),
    ]);

    expect(text).toContain('webmcp:tab7');
    expect(text).toContain('Video page');
    expect(text).toContain('https://example.test/video');
    expect(text).toContain('video_info');
  });

  it('keeps disabled and empty servers visible instead of dropping them', () => {
    const text = formatCapabilityIndex([
      state({
        id: 'off',
        info: {
          id: 'off',
          name: 'off',
          description: '',
          transport: 'builtin',
          builtin: false,
          enabled: false,
        },
        tools: [{ name: 'hidden_tool' }] as never,
      }),
      state({ id: 'empty' }),
    ]);

    expect(text).toContain('off — off — hidden_tool [disabled]');
    expect(text).toContain('empty — empty — (no tools)');
  });
});

describe('system prompt assembly', () => {
  it('orders the derived sections and leaves the volatile facts out', async () => {
    const text = await buildTurnSystemPrompt({ base: 'BASE' });

    expect(text).toBeDefined();
    expect(text!.startsWith('BASE')).toBe(true);
    expect(text).toMatch(/## Rules[\s\S]*## Capabilities[\s\S]*## Shell/);
    // The clock and active tab must not lead the request: a byte change there
    // would diverge the prefix cache for the entire conversation behind it.
    expect(text).not.toContain('## Runtime context');
  });

  it('renders the volatile facts for the request tail instead', async () => {
    const context = await buildTurnRuntimeContext({
      injectCurrentTime: true,
      now: new Date(2026, 0, 2, 3, 4, 5),
      readTab: async () => ({ id: 7, title: 'Docs', url: 'https://example.com' }),
    });
    expect(context).toContain('CurrentTime: 2026-01-02 03:04:05');
    expect(context).toContain('Active tab: 7 — Docs — https://example.com');
    expect(
      await buildTurnRuntimeContext({ injectCurrentTime: false, readTab: async () => undefined }),
    ).toBeUndefined();
  });

  it('keeps the rules and the tool surface when the user clears their prompt', async () => {
    const text = await buildTurnSystemPrompt({});

    // Nothing about the prompt is a mode: with no user prompt there is still a
    // shell to drive, so the derived sections are what the rules arrive with.
    expect(text).toContain('## Rules');
    expect(text).toContain('Never fabricate');
    expect(text).toContain('## Capabilities');
  });

  it('renders the section registry in order', () => {
    expect(PROMPT_SECTIONS.map((section) => section.id)).toEqual([
      'rules',
      'capabilities',
      'shell',
      'skills',
    ]);
    const orders = PROMPT_SECTIONS.map((section) => section.order);
    expect(orders).toEqual([...orders].sort((a, b) => a - b));
    expect(PROMPT_SECTIONS.every((section) => section.editable === false)).toBe(true);
  });

  it('keeps each section inside its budget', () => {
    // Ceilings, not targets: a future paragraph becomes a decision.
    expect(DEFAULT_SYSTEM_PROMPT.length).toBeLessThan(300);
    expect(CORE_RULES_PROMPT.length).toBeLessThan(700);
    expect(CAPABILITY_INDEX_SKELETON.length).toBeLessThan(1300);
    expect(SHELL_STRATEGY_PROMPT.length).toBeLessThan(1200);
    expect(SHELL_TOOL_DESCRIPTION.length).toBeLessThan(900);
  });

  it('keeps section order and drops the empty ones', () => {
    const text = composeSystemPrompt('base', ['## Capabilities', undefined, '## Runtime context']);
    expect(text).toBe('base\n\n## Capabilities\n\n## Runtime context');
    expect(composeSystemPrompt(undefined, [undefined])).toBeUndefined();
  });

  it('sends the user prompt verbatim', () => {
    expect(resolveSystemPrompt(DEFAULT_SYSTEM_PROMPT_SETTINGS)).toBe(
      DEFAULT_SYSTEM_PROMPT_SETTINGS.prompt,
    );
    expect(resolveSystemPrompt(undefined)).toBeUndefined();
    expect(resolveSystemPrompt({ enabled: false, prompt: 'x' })).toBeUndefined();
  });

  it('drops a timestamp frozen into an old conversation snapshot', () => {
    const legacy = 'CurrentTime: 2026-01-02 03:04:05\n\nYou are Lumo.';
    expect(stripLegacyTimestamp(legacy)).toBe('You are Lumo.');
    expect(stripLegacyTimestamp('You are Lumo.')).toBe('You are Lumo.');
    expect(stripLegacyTimestamp(undefined)).toBeUndefined();
    // A prompt that merely mentions the label is the user's own text.
    expect(stripLegacyTimestamp('CurrentTime: mention it once')).toBe(
      'CurrentTime: mention it once',
    );
  });

  it('keeps the volatile facts out of the prompt snapshot', () => {
    const prompt = resolveSystemPrompt(DEFAULT_SYSTEM_PROMPT_SETTINGS) ?? '';
    expect(prompt).not.toContain('CurrentTime');
  });

  it('stays inside the shell budget', () => {
    const payload = [
      formatCapabilityIndex([]),
      SHELL_STRATEGY_PROMPT,
      SHELL_TOOL_DESCRIPTION,
    ].join('\n\n');
    expect(payload.length).toBeLessThan(SHELL_PROMPT_BUDGET);
  });

  it('recommends a pipeline before a node program', () => {
    // The regression this guards: node was described in eight lines and a
    // pipeline in none, so the model wrote JavaScript for jq-shaped work.
    expect(SHELL_STRATEGY_PROMPT).toMatch(/pipeline before writing a program/i);
    expect(SHELL_STRATEGY_PROMPT).toMatch(/node is the fallback/i);
    expect(SHELL_TOOL_DESCRIPTION).toMatch(/node -e/);
  });

  it('routes text trimming to line/character flags, not byte flags', () => {
    // `head -c` cuts UTF-8 mid-character, and the interpreter's decoder used to
    // degrade the whole result to latin1. The description must name the flag
    // that belongs to text, and reserve the byte flags for binary data.
    expect(SHELL_TOOL_DESCRIPTION).toMatch(/use `head -n` or `cut -c` for text/);
    expect(SHELL_TOOL_DESCRIPTION).toMatch(/byte flags .* for binary data/);
  });
});

describe('runtime context', () => {
  it('reports the time and the actionable tab id', () => {
    const text = formatRuntimeContext({
      now: new Date(2026, 1, 14, 9, 5, 3),
      tab: { id: 42, title: 'Docs', url: 'https://example.com/docs' },
    });
    expect(text).toContain('CurrentTime: 2026-02-14 09:05:03');
    expect(text).toContain('Active tab: 42 — Docs — https://example.com/docs');
    // The tabId default is documented once, in the capability index.
    expect(text).not.toContain('tabId 42');
  });

  it('omits the time when it is switched off and nothing else is known', () => {
    expect(formatRuntimeContext({ tab: { id: 1 } })).toContain('Active tab: 1');
    expect(formatRuntimeContext({})).toBeUndefined();
  });

  it('formats local time without relying on locale', () => {
    expect(formatTimestamp(new Date(2026, 0, 2, 3, 4, 5))).toBe('2026-01-02 03:04:05');
  });
});
