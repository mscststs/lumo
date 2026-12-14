/**
 * Turns a growing Markdown string into renderable chunks.
 *
 * Streamdown re-parses the whole document on every frame it receives: `remend`
 * patches the text and `marked` lexes it from top to bottom, so a 120 KB chain
 * of thought costs O(n) on every 32 ms snapshot. The content, however, only ever
 * *appends*; everything before the live tail is already final and never needs to
 * be parsed again.
 *
 * This module finds where the written text has become complete — paragraph
 * breaks outside fenced code — and freezes it into chunks with content-addressed
 * keys. The caller renders each frozen chunk once with a static renderer and
 * only re-parses the tail, which is bounded by {@link CHUNK_TARGET_CHARS}.
 *
 * The rules are deliberately conservative: a cut is only taken on a blank line
 * outside a code fence, and never before a list item, blockquote, table row, or
 * an indented/HTML line, so a chunk boundary cannot split one Markdown block in
 * half and change how it reads.
 */

/** Once the live tail reaches this many characters, freeze it up to the last safe cut. */
export const CHUNK_TARGET_CHARS = 8_000;

/** A tail this large is worth cutting at a plain line break even without a blank line. */
const MAX_TAIL_CHARS = 24_000;

const ANCHOR_CHARS = 32;

interface MarkdownChunk {
  /** Content-addressed: identical text always gets the same React key, so nothing remounts. */
  key: string;
  content: string;
}

/**
 * What the previous frame already froze. Held by the renderer across frames so
 * a frame only scans the characters added since the last cut.
 */
export interface ChunkCarry {
  /** Length of the prefix already emitted as frozen chunks. Always at a safe cut. */
  frozenLength: number;
  /** Last few characters of that prefix, used to detect a text replacement. */
  anchor: string;
  /** First few characters of the text the carry belongs to. */
  head: string;
  frozen: MarkdownChunk[];
}

export interface ChunkPlan {
  frozen: MarkdownChunk[];
  tail: string;
  /** `null` until something has been frozen. */
  carry: ChunkCarry | null;
  /**
   * The text defines a Markdown reference, so nothing can be frozen: a
   * definition in one chunk is invisible to references in another. The whole
   * text stays in `tail` so the final render can resolve every reference.
   */
  blocked: boolean;
}

/** Opening fence: up to three spaces, then ``` or ~~~. */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/**
 * Lines that continue a block started earlier. A cut in front of one of these
 * would start a new list / blockquote / table / indented code block instead of
 * continuing the one above it.
 */
const CONTINUATION_LINE = /^(?: {0,3}(?:[-*+][ \t]|\d{1,9}[.)][ \t]|>|\|)| {4}|\t|<)/;

interface Fence {
  char: string;
  length: number;
}

function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function markdownChunkKey(content: string): string {
  return `md-${content.length.toString(36)}-${fnv1a(content).toString(36)}`;
}

function openingFence(line: string): Fence | null {
  const match = FENCE_OPEN.exec(line);
  const marker = match?.[1];
  if (!marker) return null;
  // A backtick fence's info string may not contain a backtick.
  if (marker[0] === '`' && line.slice((match?.[0] ?? '').length).includes('`')) return null;
  return { char: marker[0] ?? '`', length: marker.length };
}

function closesFence(line: string, fence: Fence): boolean {
  const marker = FENCE_CLOSE.exec(line)?.[1];
  return marker !== undefined && marker[0] === fence.char && marker.length >= fence.length;
}

interface CutScan {
  /** Starts of complete paragraphs: after a blank line, outside a fence. */
  safe: number[];
  /** Starts of ordinary lines outside a fence — the emergency fallback. */
  lines: number[];
  /**
   * The text defines a Markdown reference (`[label]: url` / `[^1]:` note).
   * A reference in a frozen chunk cannot be seen by a later chunk, so nothing
   * may be frozen once one exists.
   */
  blocked: boolean;
}

/** A reference link or footnote definition at the start of a line. */
const REFERENCE_DEFINITION = /^ {0,3}\[[^\]]+\]:/;

/** Block-level raw HTML: a line that opens a tag whose content may span blank lines. */
const HTML_BLOCK_START = /^ {0,3}<([a-zA-Z][\w-]*)(?=[\s>/])/;
const VOID_HTML_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

function countTag(line: string, tag: string): number {
  const open = new RegExp(`<${tag}(?=[\\s>/])`, 'gi');
  const close = new RegExp(`</${tag}(?=[\\s>])`, 'gi');
  const opens = line.match(open)?.length ?? 0;
  const closes = line.match(close)?.length ?? 0;
  // A tag that closes on the same line (`<div>x</div>`) has no depth left.
  const selfClosing = line.match(new RegExp(`<${tag}[^>]*/>`, 'gi'))?.length ?? 0;
  return opens - closes - selfClosing;
}

function countOccurrences(line: string, needle: string): number {
  let count = 0;
  let index = line.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = line.indexOf(needle, index + needle.length);
  }
  return count;
}

interface MultilineState {
  fence: Fence | null;
  htmlTag: string | null;
  htmlDepth: number;
  inDollarMath: boolean;
  inBracketMath: boolean;
}

/** Eats a line that belongs to a multi-line construct. Returns `true` when eaten. */
function consumeMultiline(state: MultilineState, line: string): boolean {
  if (state.fence) {
    if (closesFence(line, state.fence)) state.fence = null;
    return true;
  }
  if (state.htmlTag) {
    state.htmlDepth += countTag(line, state.htmlTag);
    if (state.htmlDepth <= 0) {
      state.htmlTag = null;
      state.htmlDepth = 0;
    }
    return true;
  }
  if (state.inDollarMath) {
    if (countOccurrences(line, '$$') % 2 === 1) state.inDollarMath = false;
    return true;
  }
  if (state.inBracketMath) {
    if (line.includes('\\]')) state.inBracketMath = false;
    return true;
  }
  return false;
}

/** Opens a multi-line construct on this line. Returns `true` when the line opens one. */
function enterMultiline(state: MultilineState, line: string): boolean {
  const fence = openingFence(line);
  if (fence) {
    state.fence = fence;
    return true;
  }
  const htmlTag = HTML_BLOCK_START.exec(line)?.[1]?.toLowerCase();
  if (htmlTag && !VOID_HTML_TAGS.has(htmlTag)) {
    const depth = countTag(line, htmlTag);
    if (depth > 0) {
      state.htmlTag = htmlTag;
      state.htmlDepth = depth;
      return true;
    }
  }
  if (countOccurrences(line, '$$') % 2 === 1) {
    state.inDollarMath = true;
    return true;
  }
  if (line.trimStart().startsWith('\\[') && !line.includes('\\]')) {
    state.inBracketMath = true;
    return true;
  }
  return false;
}

function scanCuts(text: string, from: number): CutScan {
  const safe: number[] = [];
  const lines: number[] = [];
  let blocked = false;
  const state: MultilineState = {
    fence: null,
    htmlTag: null,
    htmlDepth: 0,
    inDollarMath: false,
    inBracketMath: false,
  };
  let afterBlank = -1;
  let lineStart = from;

  while (lineStart <= text.length) {
    const newline = text.indexOf('\n', lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const line = text.slice(lineStart, lineEnd);
    const nextStart = newline === -1 ? text.length + 1 : newline + 1;

    if (!consumeMultiline(state, line)) {
      if (line.trim() === '') {
        // Keep the latest blank line so the cut lands right before the next content.
        afterBlank = nextStart;
      } else {
        if (afterBlank !== -1) {
          const candidate = afterBlank;
          afterBlank = -1;
          if (lineStart > from && !CONTINUATION_LINE.test(line)) safe.push(candidate);
        }
        if (REFERENCE_DEFINITION.test(line)) blocked = true;
        if (!enterMultiline(state, line) && lineStart > from && !CONTINUATION_LINE.test(line)) {
          lines.push(lineStart);
        }
      }
    }

    if (newline === -1) break;
    lineStart = nextStart;
  }

  return { safe, lines, blocked };
}

function resetCarry(): ChunkCarry {
  return { frozenLength: 0, anchor: '', head: '', frozen: [] };
}

/** A carry survives only if the text still starts with the prefix it froze. */
function resumeCarry(text: string, carry: ChunkCarry | null): ChunkCarry {
  if (!carry || carry.frozenLength <= 0 || carry.frozenLength > text.length) return resetCarry();
  if (carry.head.length > 0 && !text.startsWith(carry.head)) return resetCarry();
  const anchorStart = carry.frozenLength - carry.anchor.length;
  if (carry.anchor.length > 0 && text.slice(anchorStart, carry.frozenLength) !== carry.anchor) {
    return resetCarry();
  }
  return carry;
}

/**
 * Plans the chunks for `text`, reusing `carry` from the previous frame.
 *
 * Pure: the same `(text, carry)` always yields the same plan, and a plan is
 * safe to throw away (a discarded React render leaves no state behind).
 */
export function planMarkdownChunks(
  text: string,
  carry: ChunkCarry | null,
  targetChars: number = CHUNK_TARGET_CHARS,
): ChunkPlan {
  const base = resumeCarry(text, carry);
  const tailLength = text.length - base.frozenLength;
  const unchanged: ChunkPlan = {
    frozen: base.frozen,
    tail: text.slice(base.frozenLength),
    carry: base.frozen.length > 0 ? base : null,
    blocked: false,
  };
  if (tailLength <= 0) return unchanged;

  // The tail is what the last cut left behind, so scanning it is bounded by the
  // chunk target in normal operation and cheap enough to do on every frame —
  // which is what lets a late reference definition withdraw an earlier freeze.
  const scan = scanCuts(text, base.frozenLength);
  if (scan.blocked) {
    return { frozen: [], tail: text, carry: null, blocked: true };
  }
  if (tailLength < targetChars) return unchanged;
  const usable = (cuts: number[]): number => {
    for (let i = cuts.length - 1; i >= 0; i -= 1) {
      const cut = cuts[i];
      if (cut !== undefined && cut > base.frozenLength && cut < text.length) return cut;
    }
    return -1;
  };

  let cut = usable(scan.safe);
  if (cut === -1 && tailLength > MAX_TAIL_CHARS) cut = usable(scan.lines);
  if (cut === -1) return unchanged;

  const content = text.slice(base.frozenLength, cut);
  const frozen = [...base.frozen, { key: markdownChunkKey(content), content }];
  const next: ChunkCarry = {
    frozenLength: cut,
    anchor: text.slice(Math.max(0, cut - ANCHOR_CHARS), cut),
    head: text.slice(0, ANCHOR_CHARS),
    frozen,
  };
  return { frozen, tail: text.slice(cut), carry: next, blocked: false };
}
