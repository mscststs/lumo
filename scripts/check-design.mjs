#!/usr/bin/env node
/**
 * Design-contract checker: the rules a screenshot, a type-check and a jsdom
 * mount all fail to catch.
 *
 * These used to be six vitest files that read source text and asserted on it.
 * That is lint, not a test: nothing is executed, so what they pin is a property
 * of the repository, and the right place for a repository property is a gate
 * that reports every violation at once (`npm run check:design`, run from CI's
 * `gates` job — `npm test` is for behaviour and does not restate it).
 *
 * Every rule below was a verified defect in a browser, and each one states the
 * failure it catches. Rules are grouped by the surface they protect.
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');

const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

/** Source with comments stripped, so prose describing an old bug is not a hit. */
const code = (rel) =>
  read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');

function walk(dir, out = []) {
  for (const entry of readdirSync(join(ROOT, dir))) {
    const rel = join(dir, entry);
    if (statSync(join(ROOT, rel)).isDirectory()) walk(rel, out);
    else if (rel.endsWith('.tsx')) out.push(rel);
  }
  return out;
}

const TSX = [...walk('components'), ...walk('entrypoints')];
const css = () => code('assets/globals.css');

/** Offenders as `file:line`, which is what a reviewer needs to act on. */
function offenders(files, pattern) {
  const hits = [];
  for (const file of files) {
    const source = code(file);
    for (const match of source.matchAll(pattern)) {
      hits.push(`${file}:${source.slice(0, match.index).split('\n').length}`);
    }
  }
  return hits;
}

/** Body of an `@keyframes` / `@utility` block by name, braces balanced. */
function cssBlock(name, needle = `@keyframes ${name}`) {
  const text = css();
  const start = text.indexOf(needle);
  assert.ok(start > -1, `no \`${needle}\` in assets/globals.css`);
  const open = text.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return text.slice(open, i + 1);
  }
  throw new Error(`unterminated \`${needle}\``);
}

const failures = [];
let ruleCount = 0;
/** Run one rule; collect every failure instead of stopping at the first. */
function rule(name, fn) {
  ruleCount++;
  try {
    fn();
  } catch (error) {
    failures.push({ name, message: error.message.split('\n').slice(0, 12).join('\n') });
  }
}

// ---------------------------------------------------------------------------
// Typography and viewport units
//
// `text-[10px]` ignores the app's own font-size setting (`lib/font-size.ts`
// writes `html { font-size }` and every other size is rem); `h-screen` is
// `100vh`, the *large* viewport, which is taller than the visible area while
// browser chrome is showing.
// ---------------------------------------------------------------------------

rule('typography: no px font sizes', () => {
  assert.deepEqual(offenders(TSX, /text-\[\d+(\.\d+)?px\]/g), []);
});

rule('layout: no 100vh', () => {
  assert.deepEqual(offenders(TSX, /\bh-screen\b/g), []);
});

rule('typography: headings balanced, body copy pretty', () => {
  assert.match(css(), /h1,\s*h2,\s*h3,\s*h4,\s*h5,\s*h6\s*\{\s*text-wrap:\s*balance;/);
  assert.match(css(), /text-wrap:\s*pretty;/);
});

// ---------------------------------------------------------------------------
// Scrollbars
//
// `::-webkit-scrollbar` rules declared beside `scrollbar-color` are ignored by
// Blink; and a thumb at 25% alpha composites to ~1.8:1, below the 3:1 that
// WCAG 1.4.11 asks of a non-text affordance.
// ---------------------------------------------------------------------------

rule('scrollbars: standard properties drive, webkit gated behind @supports', () => {
  const utility = cssBlock('scrollbar-lumo', '@utility scrollbar-lumo');
  assert.ok(utility.includes('scrollbar-width: thin'));
  assert.ok(utility.includes('scrollbar-color: var(--color-scrollbar-thumb) transparent'));
  const supportsAt = utility.indexOf('@supports not (scrollbar-color: auto)');
  const webkitAt = utility.indexOf('&::-webkit-scrollbar');
  assert.ok(supportsAt > -1, 'no @supports guard around the webkit scrollbar');
  assert.ok(webkitAt > supportsAt, 'webkit scrollbar declared outside the @supports guard');
});

rule('scrollbars: thumb above the 3:1 contrast floor', () => {
  const thumb = /--color-scrollbar-thumb:\s*hsl\([^)]*\/\s*([\d.]+)\)/.exec(css());
  assert.notEqual(thumb, null, 'no hsl() alpha for the scrollbar thumb');
  assert.ok(Number(thumb[1]) >= 0.6, `thumb alpha ${thumb[1]} is below 0.6`);
});

rule('forced colours: system border and focus indicator', () => {
  const text = css();
  assert.match(text, /@media \(forced-colors: active\)/);
  const block = text.slice(text.indexOf('@media (forced-colors: active)'));
  assert.ok(block.includes('border-color: CanvasText'));
  assert.ok(block.includes('outline-color: Highlight'));
});

// ---------------------------------------------------------------------------
// Size-aware layout
//
// The side panel is resizable down to a narrow column, so panel interiors must
// query their own width; the options nav must collapse rather than overflow; the
// transcript must reserve its scrollbar gutter or the list shifts on every
// stream tick.
// ---------------------------------------------------------------------------

rule('layout: split-view panels are containers', () => {
  assert.ok(code('components/chat/SplitView.tsx').includes('@container/panel'));
});

rule('layout: options nav collapses to an icon rail', () => {
  const nav = code('entrypoints/options/OptionsNav.tsx');
  assert.ok(nav.includes('w-14 md:w-56'));
  assert.match(nav, /aria-label=\{label\}/);
  assert.match(nav, /aria-current=\{active \? 'page' : undefined\}/);
  assert.doesNotMatch(nav, /title=\{label\}/, 'native title tooltip instead of the shared one');
  assert.match(nav, /<TooltipContent side="right"/);
  assert.match(nav, /NAV_RAIL_QUERY = '\(width < 48rem\)'/);
});

rule('layout: transcript reserves the scrollbar gutter', () => {
  assert.ok(code('components/ai-elements/conversation.tsx').includes('[scrollbar-gutter:stable]'));
});

// ---------------------------------------------------------------------------
// Dialog motion and centring
//
// Tailwind v4 emits `-translate-x-1/2` as the standalone `translate` property,
// which CSS applies *in addition to* `transform`. A keyframe that translated as
// well displaced the panel by -100%/-100% for the length of the animation.
// ---------------------------------------------------------------------------

for (const name of ['lumo-dialog-in', 'lumo-dialog-out']) {
  rule(`dialog: ${name} does not translate`, () => {
    assert.doesNotMatch(cssBlock(name), /translate/);
  });
  rule(`dialog: ${name} animates opacity`, () => {
    assert.ok(cssBlock(name).includes('opacity'));
  });
}

rule('dialog: enter is a near-full-scale fade, not a zoom', () => {
  const scales = [...cssBlock('lumo-dialog-in').matchAll(/scale\(([\d.]+)\)/g)].map((m) =>
    Number(m[1]),
  );
  assert.ok(scales.length > 0, 'no scale() in lumo-dialog-in');
  for (const scale of scales) assert.ok(scale >= 0.9, `scale(${scale}) reads as a jump`);
});

rule('dialog: centred with flex, not translate utilities', () => {
  const dialog = code('components/ui/dialog.tsx');
  assert.match(dialog, /items-center/);
  assert.match(dialog, /justify-center/);
  for (const gone of ['-translate-x-1/2', '-translate-y-1/2', 'left-1/2', 'top-1/2']) {
    assert.ok(!dialog.includes(gone), `${gone} fights the keyframes`);
  }
});

rule('dialog: full-screen wrapper is click-through, panel opts back in', () => {
  const dialog = code('components/ui/dialog.tsx');
  assert.ok(dialog.includes('pointer-events-none'), 'wrapper would eat every click-outside');
  assert.ok(dialog.includes('pointer-events-auto'), 'panel controls would go dead');
});

rule('dialog: constrained in both axes', () => {
  const dialog = code('components/ui/dialog.tsx');
  assert.ok(dialog.includes('max-w-md'));
  assert.match(dialog, /max-h-\[calc\(100dvh/);
});

rule('dialog: panel keeps its own positioning context', () => {
  const panelClasses = /pointer-events-auto[^']*'/.exec(code('components/ui/dialog.tsx'))?.[0] ?? '';
  assert.ok(panelClasses.includes('relative'), 'absolute close button would escape to the viewport');
});

// ---------------------------------------------------------------------------
// Focus visibility
//
// `*:focus-visible { outline: none !important; box-shadow: none !important }`
// outranked every `ring-*` utility (a box-shadow), so no control had a keyboard
// indicator at all (WCAG 2.4.7).
// ---------------------------------------------------------------------------

rule('focus: nothing suppresses focus with !important', () => {
  const text = css();
  assert.doesNotMatch(text, /box-shadow:\s*none\s*!important/);
  assert.doesNotMatch(text, /\*\s*\{[^}]*outline:\s*none\s*!important/);
});

rule('focus: pointer focus silenced, keyboard indicator kept', () => {
  const text = css();
  assert.match(text, /:focus:not\(:focus-visible\)\s*\{\s*outline:\s*none;?\s*\}/);
  assert.match(text, /:where\(:focus-visible:not\(\[tabindex='-1'\]\)\)/);
  const block = text.slice(text.indexOf(':where(:focus-visible'));
  assert.ok(block.includes('outline: 2px solid var(--color-ring)'));
  assert.ok(block.includes("[tabindex='-1']"));
});

rule('focus: components do not restate the global ring', () => {
  assert.deepEqual(offenders(TSX, /focus(-visible)?:ring-/g), []);
});

// ---------------------------------------------------------------------------
// Hover-revealed controls
//
// `opacity-0 group-hover:opacity-100` is invisible on touch (no hover) and on
// keyboard (focus does not cancel opacity). `reveal-on-hover` defaults to
// visible and scopes hiding to fine pointers.
// ---------------------------------------------------------------------------

rule('reveal: hidden-until-hover is expressed with reveal-on-hover', () => {
  const found = [];
  for (const file of TSX) {
    const source = code(file);
    const pair = /(?:^|[^:a-z-])opacity-0[^'"`\n]*group-hover[:/][^'"`\n]*opacity-100/g;
    if (pair.test(source) && !source.includes('reveal-on-hover')) found.push(file);
    for (const match of source.matchAll(/reveal-on-hover[^'"`\n]*/g)) {
      if (!/(group-focus-within(\/[a-z-]+)?|focus-visible):opacity/.test(match[0])) {
        found.push(`${file}:${source.slice(0, match.index).split('\n').length} (no focus reveal)`);
      }
    }
  }
  assert.deepEqual(found, []);
});

rule('reveal: utilities are visible by default and hide only on fine pointers', () => {
  for (const [name, opacity] of [
    ['reveal-on-hover', /opacity:\s*1/],
    ['reveal-faint-on-hover', /opacity:\s*0\.6/],
  ]) {
    const block = cssBlock(name, `@utility ${name}`);
    assert.match(block, opacity);
    assert.match(block, /@media \(hover: hover\) and \(pointer: fine\)/);
  }
});

rule('reveal: the queued-message withdraw glyph survives off hover', () => {
  assert.match(code('components/chat/QueuedMessages.tsx'), /reveal-faint-on-hover group-hover:opacity-60/);
});

// ---------------------------------------------------------------------------
// Touch affordances
//
// A Radix tooltip is hover-only by design, so a `Tooltip` import in the chat
// surface is a control that does nothing on a phone; the split-view divider was
// `onMouseDown` + document `mousemove`, so two split panels could not be resized
// by touch.
// ---------------------------------------------------------------------------

rule('touch: chat panels never use a bare tooltip', () => {
  const chat = TSX.filter((file) => file.startsWith('components/chat'));
  const found = chat.filter((file) => /from '@\/components\/ui\/tooltip'/.test(code(file)));
  assert.deepEqual(found, []);
});

rule('touch: each panel has a named tap-mode dialog', () => {
  for (const file of [
    'components/chat/TokenUsageTooltip.tsx',
    'components/chat/ContextUsageRing.tsx',
    'components/chat/MessageTimestamp.tsx',
  ]) {
    assert.match(code(file), /<Hint\b/);
    assert.match(code(file), /contentLabel=/);
  }
});

rule('touch: the timestamp is a button in tap mode', () => {
  const source = code('components/chat/MessageTimestamp.tsx');
  assert.match(source, /mode === 'tap' \? \(\s*<button/);
  assert.match(source, /provider="inherit"/);
});

rule('touch: the split-view divider is pointer-driven', () => {
  const source = code('components/chat/SplitView.tsx');
  assert.match(source, /onPointerDown=\{\(e\) => handleDividerPointerDown/);
  for (const event of ['pointermove', 'pointerup', 'pointercancel']) {
    assert.match(
      source,
      new RegExp(`document\\.addEventListener\\('${event}'`),
      `a cancelled gesture must end the drag (${event})`,
    );
  }
  assert.doesNotMatch(source, /onMouseDown=/);
  assert.doesNotMatch(source, /addEventListener\('mousemove'/);
});

rule('touch: the divider claims the gesture and widens its hit area', () => {
  const source = code('components/chat/SplitView.tsx');
  const divider = source.slice(source.indexOf('cursor-col-resize'));
  assert.ok(divider.includes('touch-none'), 'the browser would scroll instead of resizing');
  assert.ok(divider.includes('before:-inset-x-1'));
});

rule('touch: sub-24px icon targets in the file row are enlarged', () => {
  const files = code('components/chat/ConversationFiles.tsx');
  assert.doesNotMatch(files, /className="h-5 w-5 rounded"/);
  assert.ok(files.includes('className="h-6 w-6 rounded"'));
});

// ---------------------------------------------------------------------------
// Interactive semantics
//
// A clickable div is neither focusable nor activatable from the keyboard.
// ---------------------------------------------------------------------------

rule('a11y: primary actions are not clickable divs', () => {
  const found = [];
  for (const file of TSX) {
    const source = code(file);
    for (const match of source.matchAll(/<div\b[^>]*?\bonClick=\{/g)) {
      // `=>` inside the handler truncates the opening-tag match, so the rest of
      // the line is inspected instead. A `stopPropagation` wrapper around a real
      // control is fine: the div is not the target of the user's intent.
      const openingLine = source.slice(match.index).split('\n')[0] ?? '';
      if (openingLine.includes('stopPropagation')) continue;
      found.push(`${file}:${source.slice(0, match.index).split('\n').length}`);
    }
  }
  assert.deepEqual(found, []);
});

// ---------------------------------------------------------------------------
// Tooltip surface
//
// Three files imported `@radix-ui/react-tooltip` directly, each with its own
// delay and its own `animate-in`/`fade-in-0` classes — and those belong to
// `tailwindcss-animate`, which this project does not compile, so tooltips were
// the only floating surface with no motion at all.
// ---------------------------------------------------------------------------

rule('tooltip: imported from exactly one module', () => {
  const found = TSX.filter((file) => /from '@radix-ui\/react-tooltip'/.test(code(file)));
  assert.deepEqual(found, ['components/ui/tooltip.tsx']);
});

rule('tooltip: no uncompiled animate classes', () => {
  assert.deepEqual(offenders(TSX, /\banimate-in\b|\bfade-in-0\b/g), []);
});

rule('tooltip: animates through the shared data-state keyframes', () => {
  const text = css();
  assert.match(text, /\.tooltip-panel\[data-state='(delayed-open|instant-open)'\]/);
  assert.match(text, /\.tooltip-panel\[data-state='closed'\]/);
  const reduced = text.slice(text.indexOf('@media (prefers-reduced-motion: reduce)'));
  assert.ok(reduced.includes('.tooltip-panel'));
});

rule('motion: honours the OS reduce-motion setting', () => {
  const provider = code('components/direction-provider.tsx');
  assert.ok(provider.includes('MotionConfig'));
  assert.ok(provider.includes('reducedMotion="user"'));
});

// ---------------------------------------------------------------------------
// Enter-to-commit and transcript images
//
// A handler that only looks at `key === 'Enter'` commits mid-composition (an IME
// confirms a candidate with Enter). Transcript `<img>`s without `decoding` decode
// synchronously on the main thread while a reply streams.
// ---------------------------------------------------------------------------

rule('ime: every numeric field routes Enter through commitOnEnter', () => {
  for (const file of [
    // The shared numeric box behind the context-window and max-output fields;
    // the two field components only supply their presets and copy.
    'entrypoints/options/components/PresetTokenField.tsx',
    'entrypoints/options/components/MaxStepsField.tsx',
    'entrypoints/options/components/PasteThresholdField.tsx',
    'entrypoints/options/components/TokenBudgetField.tsx',
  ]) {
    const source = read(file);
    assert.ok(source.includes('commitOnEnter'), `${file} bypasses commitOnEnter`);
    assert.doesNotMatch(source, /if \(e\.key === 'Enter'\) \{\s*e\.preventDefault\(\)/);
  }
});

rule('images: transcript images declare decoding', () => {
  for (const file of [
    'components/chat/MessagePartList.tsx',
    'components/chat/MessageBubble.tsx',
    'components/chat/AttachmentPreviews.tsx',
    'components/ai-elements/tool-primitives.tsx',
  ]) {
    // Markup built as strings (`dataTransfer.setData('text/html', …)`) is not JSX.
    const images = (code(file).match(/<img[\s\S]*?\/>/g) ?? []).filter(
      (tag) => !tag.includes('${'),
    );
    assert.ok(images.length > 0, `${file} has no <img> to check`);
    for (const image of images) {
      assert.ok(image.includes('decoding='), `an <img> in ${file} has no decoding=`);
    }
  }
});

// ---------------------------------------------------------------------------
// Settings-control geometry
//
// The personalisation column shipped three control widths, and each select panel
// sized itself to its longest option, so a menu with a keycap badge stuck out
// past every neighbour.
// ---------------------------------------------------------------------------

rule('select: panel pinned to the trigger width, items ellipsized by default', () => {
  const select = code('components/ui/select.tsx');
  assert.ok(select.includes('w-[var(--radix-select-trigger-width)]'));
  assert.match(select, /SelectItemProps[\s\S]*?wrap\?: boolean/);
  assert.match(select, /SelectPrimitive\.ItemText[\s\S]*?: 'truncate'/);
});

rule('select: content-width model menu stays capped to the page', () => {
  const header = code('components/chat/ChatHeader.tsx');
  assert.ok(header.includes('max-w-[calc(100vw-1rem)]'));
  assert.ok(header.includes('w-max'));
});

rule('select: one width for every control in the column', () => {
  const widths = [];
  for (const file of [
    'entrypoints/options/UISettings.tsx',
    'entrypoints/options/components/PasteThresholdField.tsx',
  ]) {
    for (const match of read(file).matchAll(/<SelectTrigger\b[^>]*className="([^"]+)"/g)) {
      const width = /\bw-[\w[\]().-]+/.exec(match[1] ?? '')?.[0];
      if (width) widths.push(width);
    }
  }
  assert.ok(widths.length > 10, `found only ${widths.length} select triggers`);
  assert.deepEqual([...new Set(widths)], ['w-40']);
});

rule('select: the language trigger matches its neighbours', () => {
  assert.ok(code('components/ui/language-picker.tsx').includes("'h-10 w-40 "));
});

// ---------------------------------------------------------------------------
// Content-script injection contract
//
// The page content script is registered at runtime, so the *only* thing that
// loads it is `sendToContent`'s inject-and-retry: the emitted file path and the
// WXT entrypoint type are real couplings that break on a user's page rather than
// in CI.
// ---------------------------------------------------------------------------

const PAGE_SERVER = 'lib/mcp/servers/page-interact.ts';

const sendToContent = () => {
  const server = read(PAGE_SERVER);
  return server.slice(
    server.indexOf('private async sendToContent'),
    server.indexOf('private async requestPage'),
  );
};

rule('injection: content script registered at runtime', () => {
  assert.ok(read('entrypoints/content.ts').includes("registration: 'runtime'"));
});

rule('injection: the emitted path is the one WXT writes', () => {
  assert.ok(read(PAGE_SERVER).includes("const CONTENT_SCRIPT_FILE = 'content-scripts/content.js'"));
});

rule('injection: retried after injecting, with the escape hatch named', () => {
  const body = sendToContent();
  assert.ok(body.includes('executeScript'));
  assert.ok(body.includes('CONTENT_SCRIPT_FILE'));
  assert.ok(body.includes('page_evaluate'), 'a bare "failed" makes the model retry blindly');
});

rule('injection: keyed off an absent response, not a thrown error', () => {
  const body = sendToContent();
  // `tabs.sendMessage` resolves as soon as *any* listener exists — the WebMCP
  // bridge always registers one — so a declining listener resolves `undefined`.
  assert.ok(body.includes('PageResponse | undefined'));
  assert.match(body, /if \(first\) return first/);
});

rule('injection: the content script cannot answer twice', () => {
  assert.ok(read('entrypoints/content.ts').includes('__lumoPageScriptReady'));
});

rule('injection: page protocol namespaced away from the WebMCP bridge', () => {
  assert.ok(read('lib/page/messages.ts').includes("PAGE_MESSAGE_PREFIX = 'lumo:page:'"));
  assert.ok(read('entrypoints/content.ts').includes('isPageRequest'));
});

for (const file of ['entrypoints/content-webmcp-bridge.ts', 'entrypoints/content-webmcp-main.ts']) {
  // Only `content.ts` / `*.content.ts` become content scripts. Declaring these
  // with `defineContentScript` compiles, type-checks, and then crashes on every
  // page when WXT calls `main()` with no arguments.
  rule(`entrypoint: ${file} is an unlisted script`, () => {
    const source = code(file);
    assert.ok(source.includes('defineUnlistedScript'), 'must be an unlisted script');
    assert.doesNotMatch(source, /defineContentScript/);
    assert.match(source, /defineUnlistedScript\(\(\) =>/);
    for (const key of ['matches:', 'registration:', 'runAt:', 'world:']) {
      assert.ok(!source.includes(key), `${key} is silently dropped for an unlisted script`);
    }
  });
}

rule('entrypoint: the page entrypoint is a real content script', () => {
  assert.ok(code('entrypoints/content.ts').includes('defineContentScript'));
});

rule('entrypoint: WebMCP scripts injected from their real output paths', () => {
  const manager = code('lib/mcp/webmcp-manager.ts');
  assert.ok(manager.includes("'content-webmcp-bridge.js'"));
  assert.ok(manager.includes("'content-webmcp-main.js'"));
  assert.ok(!manager.includes('content-scripts/content-webmcp'), 'unlisted scripts land at the root');
});

// ---------------------------------------------------------------------------
// Drag lift
//
// `whileDrag` animates back to `baseTarget`, which motion seeds only from
// `style`/`initial`; a `boxShadow` declared in `className` is invisible to it, so
// the inline shadow written during the drag was never removed.
// ---------------------------------------------------------------------------

rule('drag: the lift is a class toggled by drag state, not whileDrag', () => {
  const source = code('entrypoints/options/models/ModelRow.tsx');
  assert.ok(!source.includes('whileDrag'), 'whileDrag leaves a permanent shadow');
  assert.ok(!source.includes('zIndex'), 'Reorder.Item already drives zIndex');
});

// ---------------------------------------------------------------------------
// Documents name paths of the current tree
//
// `doc/` is the status quo, and its tables name modules by path. Moves during
// refactors left five dead paths behind: the document still read as fact.
// ---------------------------------------------------------------------------

rule('docs: every source path named in doc/ exists', () => {
  const missing = [];
  const files = readdirSync(join(ROOT, 'doc')).filter((name) => name.endsWith('.md'));
  for (const name of files) {
    const text = read(`doc/${name}`);
    for (const match of text.matchAll(/`((?:lib|store|components|entrypoints|types)\/[A-Za-z0-9_./-]+\.(?:ts|tsx))`/g)) {
      const rel = match[1];
      if (!statSync(join(ROOT, rel), { throwIfNoEntry: false })) missing.push(`doc/${name}: ${rel}`);
    }
  }
  assert.deepEqual(missing, []);
});

if (failures.length > 0) {
  console.error(`design contract: ${failures.length} rule(s) failed\n`);
  for (const failure of failures) console.error(`✗ ${failure.name}\n  ${failure.message}\n`);
  process.exit(1);
}

console.log(`design contract holds (${ruleCount} rules, ${TSX.length} .tsx files)`);
