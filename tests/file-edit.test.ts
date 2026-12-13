/**
 * File edit engine contract.
 *
 * `replaceOnce` is what `file_edit` runs on every anchor, and its failure modes
 * are the ones that damage files: an anchor that is missing, or that appears more
 * than once. Both must be reported, never resolved by guessing, and a batch must
 * stop at its first failure so the stored file stays byte-identical.
 */
import { describe, expect, it } from 'vitest';
import { replaceOnce, applyEdits } from '@/lib/files/edit';

const lines = (...l: string[]) => l.join('\n');

describe('replaceOnce', () => {
  it('replaces a unique exact match', () => {
    const result = replaceOnce(lines('a', 'b', 'c'), { oldText: 'b', newText: 'B' });
    expect(result).toMatchObject({ ok: true, text: lines('a', 'B', 'c'), strategy: 'exact' });
  });

  it('reports the 1-based line of the replacement', () => {
    const result = replaceOnce(lines('a', 'b', 'c'), { oldText: 'c', newText: 'C' });
    expect(result).toMatchObject({ ok: true, line: 3 });
  });

  it('rejects an anchor that is not present', () => {
    const result = replaceOnce(lines('a', 'b'), { oldText: 'zzz', newText: 'x' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.occurrences).toBe(0);
    expect(result.error).toMatch(/not found/i);
  });

  it('rejects an ambiguous anchor instead of guessing an occurrence', () => {
    const result = replaceOnce(lines('x', 'dup', 'y', 'dup'), { oldText: 'dup', newText: 'D' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.occurrences).toBe(2);
    expect(result.error).toMatch(/ambiguous/i);
  });

  it('rejects an empty anchor', () => {
    expect(replaceOnce('abc', { oldText: '', newText: 'x' }).ok).toBe(false);
  });

  it('rejects a no-op edit', () => {
    const result = replaceOnce('abc', { oldText: 'abc', newText: 'abc' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/identical/i);
  });

  it('matches a multi-line block', () => {
    const src = lines('function foo() {', '  return 1;', '}');
    const result = replaceOnce(src, {
      oldText: lines('  return 1;'),
      newText: lines('  return 2;'),
    });
    expect(result).toMatchObject({ ok: true, text: lines('function foo() {', '  return 2;', '}') });
  });

  it('recovers when the model outdents the anchor', () => {
    const src = lines('class A {', '    method() {', '        return 1;', '    }', '}');
    // Model reproduced the block with its shared indent stripped.
    const result = replaceOnce(src, {
      oldText: lines('method() {', '    return 1;', '}'),
      newText: lines('method() {', '    return 2;', '}'),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.strategy).toBe('whitespace-normalized');
    // The file's real indentation is preserved, not the model's.
    expect(result.text).toBe(lines('class A {', '    method() {', '        return 2;', '    }', '}'));
  });

  it('does not fuzzy-match across different line structure', () => {
    const src = lines('alpha', 'beta', 'gamma');
    const result = replaceOnce(src, { oldText: lines('alpha', 'GAMMA'), newText: 'x' });
    expect(result.ok).toBe(false);
  });
});

describe('applyEdits', () => {
  it('applies edits in sequence', () => {
    const result = applyEdits(lines('a', 'b', 'c'), [
      { oldText: 'a', newText: 'A' },
      { oldText: 'c', newText: 'C' },
    ]);
    expect(result).toMatchObject({ ok: true, text: lines('A', 'b', 'C') });
  });

  it('aborts the whole batch on the first failure, naming the index', () => {
    const result = applyEdits(lines('a', 'b'), [
      { oldText: 'a', newText: 'A' },
      { oldText: 'nope', newText: 'X' },
    ]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.index).toBe(1);
    expect(result.error).toMatch(/^edit\[1\]/);
  });

  it('lets a later edit target text an earlier edit produced', () => {
    const result = applyEdits('one', [
      { oldText: 'one', newText: 'two' },
      { oldText: 'two', newText: 'three' },
    ]);
    expect(result).toMatchObject({ ok: true, text: 'three' });
  });
});
