/**
 * `defineCommand` without the interpreter.
 *
 * just-bash's helper only tags a handler with a name and a `trusted` flag; the
 * interpreter itself supplies the context and calls `execute`. Lumo's command
 * implementations are also reused by the experimental Linux host (which has no
 * just-bash runtime in its bundle), so the wrapper lives here as a type-only
 * dependency. A command built here is structurally a just-bash `Command`, so the
 * shipped backend accepts it unchanged.
 */

import type { Command, ExecResult, ResolvedCommandContext } from 'just-bash/browser';

export function defineCommand(
  name: string,
  execute: (args: string[], ctx: ResolvedCommandContext) => Promise<ExecResult>,
  options?: { trusted?: boolean },
): Command {
  return { name, trusted: options?.trusted !== false, execute } as Command;
}
