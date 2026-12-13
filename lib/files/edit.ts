/**
 * The anchored-replacement engine behind `file_edit`.
 *
 * One primitive, `replaceOnce`, plus `applyEdits`, which runs a batch and
 * writes nothing unless every edit applies. There is no diff layer: a unified
 * diff asks the model to count lines it cannot see, and the applier that trusted
 * those counts damaged files silently. Every coding agent that survives contact
 * with real models ended up at the same primitive — `str_replace(old, new)`,
 * with the anchor verified rather than assumed.
 *
 * Matching escalates instead of guessing: exact, then dedented, then per-line
 * whitespace-normalized (the case Aider calls "GPT outdents all of the code").
 * An anchor that is missing, or that appears more than once, is a failure
 * carrying the corrective action — never a best-guess write.
 */

/** A single anchored replacement, the `str_replace` primitive. */
interface ReplaceEdit {
  oldText: string;
  newText: string;
}

/** How `replaceOnce` located the anchor, surfaced so callers can warn. */
type MatchStrategy = 'exact' | 'trimmed-indent' | 'whitespace-normalized';

interface ReplaceSuccess {
  ok: true;
  text: string;
  /** Which fallback (if any) was needed to find the anchor. */
  strategy: MatchStrategy;
  /** 1-based line where the replacement landed, for reporting only. */
  line: number;
}

interface ReplaceFailure {
  ok: false;
  /** Model-facing explanation plus the corrective action to take. */
  error: string;
  /** Number of times the anchor matched: 0 (not found) or >1 (ambiguous). */
  occurrences: number;
}

type ReplaceResult = ReplaceSuccess | ReplaceFailure;

/** Longest run of leading whitespace shared by every non-blank line. */
function commonIndent(lines: string[]): string {
  let indent: string | null = null;
  for (const line of lines) {
    if (line.trim() === '') continue;
    const lead = line.slice(0, line.length - line.trimStart().length);
    if (indent === null) {
      indent = lead;
      continue;
    }
    let i = 0;
    while (i < indent.length && i < lead.length && indent[i] === lead[i]) i++;
    indent = indent.slice(0, i);
  }
  return indent ?? '';
}

/** Strip the shared leading indentation from a block. */
function dedent(text: string): string {
  const lines = text.split('\n');
  const indent = commonIndent(lines);
  if (!indent) return text;
  return lines.map((l) => (l.startsWith(indent) ? l.slice(indent.length) : l)).join('\n');
}

/** Re-apply an indent to every non-blank line of a block. */
function indentBlock(text: string, indent: string): string {
  if (!indent) return text;
  return text
    .split('\n')
    .map((l) => (l.trim() === '' ? l : indent + l))
    .join('\n');
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count++;
    from = at + needle.length;
  }
}

/** 1-based line number of a character index. */
function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text[i] === '\n') line++;
  return line;
}

/**
 * Find a block of lines by comparing them with whitespace collapsed.
 *
 * This is the last-resort strategy, for the case Aider calls "GPT outdents all
 * of the code": the anchor is textually right but its indentation was reflowed.
 * Matching per-line on `trim()` tolerates that without the false positives a
 * character-level fuzzy match would produce, because line *structure* still has
 * to line up exactly.
 */
function findByNormalizedLines(
  haystackLines: string[],
  needleLines: string[],
): { start: number; count: number } | null {
  if (needleLines.length === 0 || needleLines.length > haystackLines.length) return null;
  const norm = (s: string) => s.trim().replace(/\s+/g, ' ');
  const needle = needleLines.map(norm);
  let found: { start: number; count: number } | null = null;

  for (let i = 0; i + needle.length <= haystackLines.length; i++) {
    let matched = true;
    for (let j = 0; j < needle.length; j++) {
      if (norm(haystackLines[i + j]!) !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    // Ambiguity is a failure, not a coin flip.
    if (found) return null;
    found = { start: i, count: needle.length };
  }
  return found;
}

/**
 * Replace `oldText` with `newText`, exactly once, verified.
 *
 * Escalates through three strategies and stops at the first that yields a
 * *unique* match:
 *   1. `exact`                  — verbatim substring.
 *   2. `trimmed-indent`         — anchor dedented, match found in dedented
 *                                 space, replacement re-indented to the target.
 *   3. `whitespace-normalized`  — per-line `trim()` + collapsed inner runs.
 *
 * Returns a failure — never a partial or best-guess write — when the anchor is
 * missing or appears more than once. An ambiguous anchor is the one case where
 * "do something" is strictly worse than "ask for a longer anchor", because the
 * model has no way to tell which occurrence was hit.
 */
export function replaceOnce(source: string, edit: ReplaceEdit): ReplaceResult {
  const { oldText, newText } = edit;

  if (oldText === '') {
    return {
      ok: false,
      occurrences: 0,
      error:
        'oldText must not be empty. To create or overwrite a whole file use file_write; ' +
        'to insert text, anchor it on an adjacent line that already exists.',
    };
  }

  if (oldText === newText) {
    return {
      ok: false,
      occurrences: 0,
      error: 'oldText and newText are identical, so this edit would do nothing.',
    };
  }

  // --- 1. exact ---------------------------------------------------------
  const exactCount = countOccurrences(source, oldText);
  if (exactCount === 1) {
    const at = source.indexOf(oldText);
    return {
      ok: true,
      text: source.slice(0, at) + newText + source.slice(at + oldText.length),
      strategy: 'exact',
      line: lineAt(source, at),
    };
  }
  if (exactCount > 1) {
    return {
      ok: false,
      occurrences: exactCount,
      error:
        `oldText matches ${exactCount} places in the file, so the edit is ambiguous. ` +
        'Include more surrounding context in oldText so it identifies exactly one location.',
    };
  }

  // --- 2. dedented ------------------------------------------------------
  const dedentedOld = dedent(oldText);
  if (dedentedOld !== oldText) {
    const dedentedCount = countOccurrences(source, dedentedOld);
    if (dedentedCount === 1) {
      const at = source.indexOf(dedentedOld);
      return {
        ok: true,
        text: source.slice(0, at) + dedent(newText) + source.slice(at + dedentedOld.length),
        strategy: 'trimmed-indent',
        line: lineAt(source, at),
      };
    }
  }

  // --- 3. whitespace-normalized, line structured ------------------------
  const sourceLines = source.split('\n');
  const oldLines = oldText.split('\n');
  const hit = findByNormalizedLines(sourceLines, oldLines);
  if (hit) {
    const target = sourceLines.slice(hit.start, hit.start + hit.count);
    // Adopt the file's real indentation rather than the model's guess.
    const targetIndent = commonIndent(target);
    const rebuilt = indentBlock(dedent(newText), targetIndent);
    const next = [
      ...sourceLines.slice(0, hit.start),
      ...rebuilt.split('\n'),
      ...sourceLines.slice(hit.start + hit.count),
    ];
    return {
      ok: true,
      text: next.join('\n'),
      strategy: 'whitespace-normalized',
      line: hit.start + 1,
    };
  }

  return {
    ok: false,
    occurrences: 0,
    error:
      'oldText was not found in the file. Call file_read first and copy the exact text ' +
      'you want to replace, including indentation. Do not guess line numbers or reconstruct ' +
      'the text from memory.',
  };
}

/** Apply edits sequentially; the first failure aborts the whole batch. */
export function applyEdits(
  source: string,
  edits: ReplaceEdit[],
): { ok: true; text: string; applied: ReplaceSuccess[] } | { ok: false; error: string; index: number } {
  let text = source;
  const applied: ReplaceSuccess[] = [];

  for (let i = 0; i < edits.length; i++) {
    const result = replaceOnce(text, edits[i]!);
    if (!result.ok) {
      // All-or-nothing: a half-applied batch leaves the file in a state neither
      // side can reason about, and the model cannot tell which edits survived.
      return { ok: false, error: `edit[${i}]: ${result.error}`, index: i };
    }
    text = result.text;
    applied.push(result);
  }

  return { ok: true, text, applied };
}
