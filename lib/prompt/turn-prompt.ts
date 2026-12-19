/**
 * Per-turn system prompt assembly.
 *
 * The user's prompt is *stable*: it is written once, snapshotted into the
 * conversation, and replayed for the rest of that conversation. Everything else
 * is derived fresh for every request by the section registry in
 * `lib/prompt/sections.ts` — the rules, the capability map (servers connect and
 * disconnect), the shell strategy (its backend is a setting), and the skills
 * index (a skill can be installed in another tab).
 *
 * The volatile facts (the clock and the active tab) are deliberately *not* here:
 * they ride the tail of the newest user message instead
 * (`buildTurnRuntimeContext` + `runAgentLoop`), so the system prompt stays
 * byte-identical between turns and a follow-up can hit the provider's prefix
 * cache for the whole stored history.
 *
 * Keeping that split in one function is what lets the runner stay an orchestrator
 * instead of a string builder, and it gives the tests a single seam: mocking
 * `buildTurnSystemPrompt` removes the whole prompt from a streaming test without
 * having to fake storage, the registry and `chrome.tabs`.
 *
 * Section order is the reading order — who you are → the rules → what the browser
 * can do → how to drive it → which skills exist.
 */

import { composeSystemPrompt } from '@/lib/prompt/system-prompt';
import { PROMPT_SECTIONS, type PromptContext } from '@/lib/prompt/sections';
import type { ShellEngine } from '@/lib/shell/engine';

interface TurnPromptInput {
  /** The user's prompt, or the conversation's snapshot of it. */
  base?: string;
  /** Which shell backend executes `sh`, as the prompt describes it. */
  shellEngine?: ShellEngine;
}

export async function buildTurnSystemPrompt(
  input: TurnPromptInput,
): Promise<string | undefined> {
  const context: PromptContext = {
    ...(input.shellEngine ? { shellEngine: input.shellEngine } : {}),
  };

  const sections = await Promise.all(
    PROMPT_SECTIONS.map((section) => section.render(context)),
  );

  return composeSystemPrompt(input.base, sections);
}
