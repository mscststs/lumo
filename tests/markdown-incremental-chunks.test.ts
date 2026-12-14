/**
 * Chunk planning for a growing Markdown stream.
 *
 * The point of the planner is that a message that is only ever appended to can
 * be split at a point that will not move: everything before the cut is rendered
 * once and never re-parsed. A cut that lands inside a code fence, or inside a
 * list, would change what the Markdown means, and a cut that moves between frames
 * would remount the frozen React subtree — both are worse than the cost it saves.
 */
import { describe, expect, it } from 'vitest';
import {
  CHUNK_TARGET_CHARS,
  planMarkdownChunks,
  type ChunkPlan,
} from '@/lib/markdown/incremental-chunks';

const paragraph = 'A paragraph of prose that repeats for length. '.repeat(8);

/** Enough prose to cross the freeze threshold several times over. */
function proseBlocks(count: number): string {
  return Array.from({ length: count }, (_, i) => `${paragraph} #${i}`).join('\n\n') + '\n\n';
}

/** A fenced block is self-contained: an even number of fence lines. */
function fenceLines(content: string): number {
  return content.split('\n').filter((line) => line.trimStart().startsWith('```')).length;
}

describe('markdown incremental chunks', () => {
  it('leaves a short text whole: one parse is cheaper than splitting it', () => {
    const text = 'short answer\n\nsecond paragraph\n';
    const plan = planMarkdownChunks(text, null);

    expect(plan.frozen).toEqual([]);
    expect(plan.tail).toBe(text);
    expect(plan.carry).toBeNull();
  });

  it('freezes complete paragraphs and never cuts inside a code fence', () => {
    const prose = proseBlocks(30);
    // The unclosed fence starts before the target and contains blank lines; a
    // naive blank-line split would cut inside it.
    const text = `${prose}\`\`\`js\nconst a = 1;\n\n\nconst b = 2;\n`;

    const plan = planMarkdownChunks(text, null);

    expect(plan.frozen.length).toBeGreaterThan(0);
    const frozenText = plan.frozen.map((chunk) => chunk.content).join('');
    expect(frozenText.endsWith('\n\n') || frozenText.endsWith('```\n')).toBe(true);
    // Every frozen chunk closes what it opens.
    for (const chunk of plan.frozen) {
      expect(fenceLines(chunk.content) % 2, chunk.content.slice(-40)).toBe(0);
    }
    // The still-open fence is in the tail, untouched.
    expect(plan.tail).toContain('```js\nconst a = 1;');
    expect(frozenText + plan.tail).toBe(text);
  });

  it('keeps frozen chunks and their keys stable as more text arrives', () => {
    const first = planMarkdownChunks(proseBlocks(30), null);
    expect(first.frozen.length).toBeGreaterThan(0);
    expect(first.carry).not.toBeNull();

    const grown = `${proseBlocks(30)}${proseBlocks(30)}`;
    const second = planMarkdownChunks(grown, first.carry);

    // What was frozen stays byte-identical and keyed identically: React sees the
    // same memoised chunk and does not even call it.
    for (let i = 0; i < first.frozen.length; i += 1) {
      expect(second.frozen[i]).toEqual(first.frozen[i]);
    }
    expect(second.frozen.length).toBeGreaterThan(first.frozen.length);
    expect(second.frozen.map((c) => c.content).join('') + second.tail).toBe(grown);
  });

  it('does not cut in front of a list item, quote or table row', () => {
    // Low target so the planner is forced to look at every candidate boundary.
    const text = [
      'leading paragraph',
      '',
      'second paragraph',
      '',
      '- item one',
      '',
      '- item two',
      '',
      '> a quote line',
      '',
      '| a | b |',
      '',
      'closing paragraph',
      '',
    ].join('\n');

    const plan = planMarkdownChunks(text, null, 10);

    // The last safe cut is in front of the closing paragraph, not in front of
    // the list item / quote / table row where a new block would be started.
    expect(plan.tail.startsWith('closing paragraph')).toBe(true);
    const frozen = plan.frozen.map((chunk) => chunk.content).join('');
    expect(frozen).toContain('- item two');
    expect(frozen).toContain('> a quote line');
    expect(frozen).toContain('| a | b |');
  });


  it('does not cut inside a multi-line $$ display math block', () => {
    const text = `${proseBlocks(30)}$$\na = b\n\nc = d\n$$\n\nclosing\n`;

    const plan = planMarkdownChunks(text, null);

    const frozen = plan.frozen.map((c) => c.content).join('');
    expect(frozen).toContain('$$\na = b\n\nc = d\n$$');
    expect(plan.tail.startsWith('closing')).toBe(true);
  });

  it('does not cut inside an open raw HTML block', () => {
    const text = `${proseBlocks(30)}<div class="x">\np1\n\np2\n</div>\n\nclosing\n`;

    const plan = planMarkdownChunks(text, null);

    const frozen = plan.frozen.map((c) => c.content).join('');
    expect(frozen).toContain('<div class="x">\np1\n\np2\n</div>');
    expect(plan.tail.startsWith('closing')).toBe(true);
  });

  it('withdraws frozen chunks when a reference definition arrives later', () => {
    const prefix = proseBlocks(30);
    const first = planMarkdownChunks(prefix, null);
    expect(first.frozen.length).toBeGreaterThan(0);

    const withDefinition = `${prefix}See [ref].\n\n[ref]: https://example.com\n`;
    const second = planMarkdownChunks(withDefinition, first.carry);

    expect(second.frozen).toEqual([]);
    expect(second.tail).toBe(withDefinition);
    expect(second.blocked).toBe(true);
  });

  it('stops freezing once the document defines a Markdown reference', () => {
    const withReference = `${proseBlocks(30)}See [this][ref].\n\n[ref]: https://example.com\n`;

    const plan = planMarkdownChunks(withReference, null);

    // A definition in a frozen chunk would be invisible to links in the tail.
    expect(plan.frozen).toEqual([]);
    expect(plan.tail).toBe(withReference);
  });

  it('restarts when the text is replaced instead of appended to', () => {
    const first = planMarkdownChunks(proseBlocks(30), null);
    expect(first.carry).not.toBeNull();

    const replaced: ChunkPlan = planMarkdownChunks('Different message\n\nrest', first.carry);

    expect(replaced.frozen).toEqual([]);
    expect(replaced.tail).toBe('Different message\n\nrest');
    expect(replaced.carry).toBeNull();
  });

  it('falls back to a line break when one unbroken block exceeds the tail cap', () => {
    // No blank lines at all, but the text is far past the tail cap: keeping it
    // whole would put the entire message back on the per-frame parse path.
    const longLines = Array.from({ length: 3000 }, (_, i) => `line ${i}`).join('\n');
    expect(longLines.length).toBeGreaterThan(CHUNK_TARGET_CHARS * 3);

    const plan = planMarkdownChunks(longLines, null);

    expect(plan.frozen.length).toBeGreaterThan(0);
    expect(plan.tail.length).toBeLessThanOrEqual(CHUNK_TARGET_CHARS);
    expect(plan.frozen.map((c) => c.content).join('') + plan.tail).toBe(longLines);
  });
});
