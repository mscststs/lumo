/**
 * The derived sections of the system prompt, in render order.
 *
 * The user's own prompt is not a section: it is snapshotted into the conversation
 * and replayed, while everything here is derived per request (the registry can
 * reconnect, the mode can be toggled, a skill can be installed in another tab,
 * the clock and active tab change). Keeping the order in one place is what lets
 * the runtime context stay last — the only section that differs between two
 * otherwise identical requests — and gives the tests one seam for ordering and
 * per-section budgets.
 *
 * Sections render in parallel. `composeSystemPrompt` drops the empty ones.
 */

import { formatCapabilityIndex } from '@/lib/mcp/capability-index';
import { programmaticToolsPrompt } from '@/lib/shell/prompt';
import type { ShellEngine } from '@/lib/shell/engine';
import { skillsPromptSection } from '@/lib/skills';
import { formatRuntimeContext, type ActiveTabInfo } from '@/lib/prompt/runtime-context';
import { CORE_RULES_PROMPT } from '@/lib/prompt/rules';

/** Everything a section may read while rendering. */
export interface PromptContext {
  /** Whether the shell tool set replaced the flat MCP tool list. */
  programmatic: boolean;
  /** Which shell backend executes `sh`; only consulted in programmatic mode. */
  shellEngine?: ShellEngine;
  /** Whether to report the clock in the runtime section. */
  injectCurrentTime: boolean;
  /** Clock override, for tests and callers that already read the time. */
  now?: Date;
  /** Tab reader. Defaults to the active tab of the focused window. */
  readTab: () => Promise<ActiveTabInfo | undefined>;
}

export interface PromptSection {
  /** Stable name, used by tests and budget checks. */
  id: string;
  /** Lower renders first. */
  order: number;
  /** Derived content is never user-editable; only the identity prompt is. */
  editable: false;
  render(context: PromptContext): string | undefined | Promise<string | undefined>;
}

export const PROMPT_SECTIONS: readonly PromptSection[] = [
  {
    id: 'rules',
    order: 10,
    editable: false,
    render: () => CORE_RULES_PROMPT,
  },
  {
    id: 'capabilities',
    order: 20,
    editable: false,
    render: (context) => (context.programmatic ? formatCapabilityIndex() : undefined),
  },
  {
    id: 'programmatic',
    order: 30,
    editable: false,
    render: (context) =>
      context.programmatic ? programmaticToolsPrompt(context.shellEngine ?? 'just-bash') : undefined,
  },
  {
    id: 'skills',
    order: 40,
    editable: false,
    render: () => skillsPromptSection(),
  },
  {
    id: 'runtime',
    order: 50,
    editable: false,
    render: async (context) => {
      const tab = await context.readTab();
      return formatRuntimeContext({
        ...(context.injectCurrentTime ? { now: context.now ?? new Date() } : {}),
        ...(tab ? { tab } : {}),
      });
    },
  },
];
