/**
 * The derived sections of the system prompt, in render order.
 *
 * The user's own prompt is not a section: it is snapshotted into the conversation
 * and replayed, while everything here is derived per request (the registry can
 * reconnect, the mode can be toggled, a skill can be installed in another tab).
 * The clock and active tab are volatile every turn, so they are deliberately not
 * part of the system prompt at all: they ride the request tail instead
 * (`lib/prompt/runtime-context.ts`). Keeping the order in one place gives the
 * tests one seam for ordering and per-section budgets.
 *
 * Sections render in parallel. `composeSystemPrompt` drops the empty ones.
 */

import { formatCapabilityIndex } from '@/lib/mcp/capability-index';
import { shellStrategyPrompt } from '@/lib/shell/prompt';
import type { ShellEngine } from '@/lib/shell/engine';
import { skillsPromptSection } from '@/lib/skills';
import { CORE_RULES_PROMPT } from '@/lib/prompt/rules';

/** Everything a section may read while rendering. */
export interface PromptContext {
  /** Which shell backend executes `sh`, as the prompt describes it. */
  shellEngine?: ShellEngine;
}

interface PromptSection {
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
    render: () => formatCapabilityIndex(),
  },
  {
    id: 'shell',
    order: 30,
    editable: false,
    render: (context) => shellStrategyPrompt(context.shellEngine ?? 'just-bash'),
  },
  {
    id: 'skills',
    order: 40,
    editable: false,
    render: () => skillsPromptSection(),
  },
];
