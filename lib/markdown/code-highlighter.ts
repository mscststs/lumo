import { createHighlighterCore, type HighlighterCore, type TokensResult } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
import githubDark from 'shiki/themes/github-dark.mjs';
import githubLight from 'shiki/themes/github-light.mjs';
import type {
  BundledLanguage,
  CodeHighlighterPlugin,
  HighlightOptions,
  ThemeInput,
} from 'streamdown';

/** Shiki's token result; structurally what streamdown calls a highlight result. */
type HighlightResult = TokensResult;

/**
 * Streamdown's code highlighter, cut down to the languages we actually ship.
 *
 * `@streamdown/code` imports `bundledLanguages` from the full `shiki` bundle to
 * answer `supportsLanguage()` and `getSupportedLanguages()`. That single import
 * emits one chunk per bundled grammar — 235 grammars, 7.3 MB — plus all 65
 * themes (1.3 MB) and the oniguruma engine with its 0.5 MB wasm, even though the
 * plugin passes its own JavaScript regex engine and therefore never touches
 * oniguruma. Roughly 9 MB of installed extension for output that only ever
 * loads the language in front of the user.
 *
 * This plugin keeps the same contract (`code-highlighter`) on a fine-grained
 * core: the two themes streamdown defaults to, a curated syntax table, one
 * dynamic import per grammar, and the same JavaScript engine. An unknown
 * language is reported as unsupported so streamdown renders the block as plain
 * text rather than failing.
 */

/** Grammars this build ships, keyed by their shiki id. */
const LANGUAGE_LOADERS = {
  javascript: () => import('shiki/langs/javascript.mjs'),
  typescript: () => import('shiki/langs/typescript.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  scss: () => import('shiki/langs/scss.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  java: () => import('shiki/langs/java.mjs'),
  c: () => import('shiki/langs/c.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs'),
  csharp: () => import('shiki/langs/csharp.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  php: () => import('shiki/langs/php.mjs'),
  ruby: () => import('shiki/langs/ruby.mjs'),
  swift: () => import('shiki/langs/swift.mjs'),
  kotlin: () => import('shiki/langs/kotlin.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  shellscript: () => import('shiki/langs/shellscript.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  toml: () => import('shiki/langs/toml.mjs'),
  xml: () => import('shiki/langs/xml.mjs'),
  diff: () => import('shiki/langs/diff.mjs'),
  dockerfile: () => import('shiki/langs/dockerfile.mjs'),
  graphql: () => import('shiki/langs/graphql.mjs'),
  vue: () => import('shiki/langs/vue.mjs'),
  svelte: () => import('shiki/langs/svelte.mjs'),
  lua: () => import('shiki/langs/lua.mjs'),
};

type LanguageId = keyof typeof LANGUAGE_LOADERS;

/** Fence labels people write, mapped onto the ids above. */
const LANGUAGE_ALIASES: Record<string, LanguageId> = {
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  node: 'javascript',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  jsx: 'jsx',
  tsx: 'tsx',
  jsonc: 'json',
  htm: 'html',
  sass: 'scss',
  md: 'markdown',
  py: 'python',
  'c#': 'csharp',
  cs: 'csharp',
  'c++': 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  h: 'c',
  hpp: 'cpp',
  golang: 'go',
  rs: 'rust',
  rb: 'ruby',
  kt: 'kotlin',
  kts: 'kotlin',
  sh: 'shellscript',
  bash: 'shellscript',
  zsh: 'shellscript',
  shell: 'shellscript',
  console: 'shellscript',
  yml: 'yaml',
  patch: 'diff',
  docker: 'dockerfile',
  gql: 'graphql',
};

const LIGHT_THEME = 'github-light';
const DARK_THEME = 'github-dark';

const DEFAULT_THEMES: [ThemeInput, ThemeInput] = [LIGHT_THEME, DARK_THEME];

const SUPPORTED_LANGUAGES = Object.keys(LANGUAGE_LOADERS) as BundledLanguage[];

function normalizeLanguage(language: string): LanguageId | null {
  const tag = language.trim().toLowerCase();
  if (tag in LANGUAGE_LOADERS) return tag as LanguageId;
  return LANGUAGE_ALIASES[tag] ?? null;
}

/** Theme names we hold; anything else falls back to the default pair. */
function themeName(input: ThemeInput, fallback: string): string {
  const name = typeof input === 'string' ? input : (input as { name?: string }).name;
  return name === LIGHT_THEME || name === DARK_THEME ? name : fallback;
}

/** Upper bound on remembered results; see `remember`. */
const CACHE_LIMIT = 200;

/**
 * Yield to the browser between code blocks.
 *
 * The first render of a long answer can contain a hundred-plus code blocks
 * (the "generate a game" chain of thought has 179), and tokenizing all of them
 * back to back was measured as one ~2.2 s main-thread task — enough to freeze
 * the side panel while a *history* message is opened. Running one block per
 * task lets input, scroll and paint in between, so highlighting arrives
 * progressively instead of in one block of unresponsiveness.
 */
function yieldToMain(): Promise<void> {
  const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (scheduler?.yield) return scheduler.yield();
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Cache key mirrors streamdown's own plugin: language, themes and code shape. */
function cacheKey(language: string, themes: [string, string], code: string): string {
  const head = code.slice(0, 100);
  const tail = code.length > 100 ? code.slice(-100) : '';
  return `${language}:${themes[0]}:${themes[1]}:${code.length}:${head}:${tail}`;
}

export function createCodeHighlighterPlugin(
  themes: [ThemeInput, ThemeInput] = DEFAULT_THEMES,
): CodeHighlighterPlugin {
  const cache = new Map<string, HighlightResult>();
  const pending = new Map<string, Set<(result: HighlightResult) => void>>();
  const loading = new Map<LanguageId, Promise<void>>();
  let highlighter: Promise<HighlighterCore> | null = null;
  // One code block per task: a queue rather than a fan-out of promises, so a
  // page of 179 blocks is sliced across frames instead of blocking one.
  const jobs = new Map<string, { language: LanguageId | null; code: string; pair: [string, string] }>();
  const queue: string[] = [];
  let draining = false;

  const getHighlighter = (): Promise<HighlighterCore> => {
    highlighter ??= createHighlighterCore({
      themes: [githubLight, githubDark],
      langs: [],
      engine: createJavaScriptRegexEngine({ forgiving: true }),
    }).catch((error: unknown) => {
      // Same reason as a failed grammar load: a rejected promise must not be
      // cached as the session's highlighter.
      highlighter = null;
      throw error;
    });
    return highlighter;
  };

  const ensureLanguage = (language: LanguageId): Promise<void> => {
    let task = loading.get(language);
    if (!task) {
      task = (async () => {
        const module = await LANGUAGE_LOADERS[language]();
        await (await getHighlighter()).loadLanguage(module.default);
      })().catch((error: unknown) => {
        // Do not cache a rejected load: one flaky chunk fetch must not disable
        // the language for the rest of the session.
        loading.delete(language);
        throw error;
      });
      loading.set(language, task);
    }
    return task;
  };

  /**
   * Caches a token result and evicts the oldest past `CACHE_LIMIT`.
   *
   * A streaming code block asks for a new key on every render (the code grows),
   * so without a bound a long session would retain every intermediate result —
   * each one a full token matrix. Insertion order is the LRU here: a hit does
   * not refresh the entry, which is fine because a rendered block asks once.
   */
  const remember = (key: string, result: HighlightResult): void => {
    cache.set(key, result);
    if (cache.size <= CACHE_LIMIT) return;
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  };

  const deliver = async (
    key: string,
    language: LanguageId | null,
    code: string,
    pair: [string, string],
  ): Promise<void> => {
    if (language) await ensureLanguage(language);
    const hl = await getHighlighter();
    const result = hl.codeToTokens(code, {
      lang: language ?? 'text',
      themes: { light: pair[0], dark: pair[1] },
    });
    remember(key, result);
    const callbacks = pending.get(key);
    pending.delete(key);
    for (const callback of callbacks ?? []) callback(result);
  };

  const drain = async (): Promise<void> => {
    try {
      while (queue.length > 0) {
        const key = queue.shift();
        if (key === undefined) break;
        const job = jobs.get(key);
        if (!job) continue;
        // Keep the job registered until `deliver` has cached the result: a
        // request for the same code arriving during the await finds either the
        // job (joins its callback set) or the cache, never a second job.
        try {
          await deliver(key, job.language, job.code, job.pair);
        } catch (error: unknown) {
          pending.delete(key);
          console.error('[Lumo] Code highlighting failed:', error);
        } finally {
          jobs.delete(key);
        }
        // Yield even after the last job so its state update gets a frame.
        await yieldToMain();
      }
    } finally {
      draining = false;
      // A job enqueued while the loop was unwinding must not be stranded.
      if (queue.length > 0) {
        draining = true;
        void drain();
      }
    }
  };

  return {
    name: 'shiki',
    type: 'code-highlighter',

    getSupportedLanguages: () => SUPPORTED_LANGUAGES,

    getThemes: () => themes,

    supportsLanguage: (language) => normalizeLanguage(language) != null,

    highlight(options: HighlightOptions, callback?: (result: HighlightResult) => void) {
      const language = normalizeLanguage(options.language);
      const pair: [string, string] = [
        themeName(options.themes?.[0] ?? themes[0], LIGHT_THEME),
        themeName(options.themes?.[1] ?? themes[1], DARK_THEME),
      ];
      const key = cacheKey(language ?? 'text', pair, options.code);

      const cached = cache.get(key);
      if (cached) return cached;

      if (callback) {
        let callbacks = pending.get(key);
        if (!callbacks) pending.set(key, (callbacks = new Set()));
        callbacks.add(callback);
      }

      // Streamdown renders once synchronously and again from the callback; the
      // load itself must not be awaited here or the code block freezes the tree.
      // The job is queued and drained one block per task — see `yieldToMain`.
      if (!jobs.has(key)) {
        jobs.set(key, { language, code: options.code, pair });
        queue.push(key);
      }
      if (!draining) {
        draining = true;
        void drain();
      }
      return null;
    },
  };
}

/** The shared instance the chat and preview renderers hand to streamdown. */
export const code = createCodeHighlighterPlugin();
