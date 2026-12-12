/**
 * The manual's content model.
 *
 * Docs are content, not interface copy: they are long, they change with the
 * product, and they are authored language by language. Keeping them in typed
 * data means
 *   - the 55 locale bundles stay interface-only and the `i18n:check` contract
 *     keeps its meaning,
 *   - every block renders through one component instead of 55 translated
 *     Markdown strings that can drift apart,
 *   - a code sample cannot accidentally be treated as an i18next template.
 *
 * Rendering lives in `DocArticle.tsx`; this file is deliberately data-only so
 * the content modules stay readable.
 */

export const DOC_IDS = [
  'overview',
  'quick-start',
  'daily-flow',
  'read-the-page',
  'drive-the-browser',
  'tools',
  'skills-and-commands',
  'limits',
  'extension-service',
  'extension-service-dev',
] as const;

export type DocId = (typeof DOC_IDS)[number];

/**
 * The content revision this build renders.
 *
 * A manual is rewritten language by language, and a 55-language product cannot
 * make every bundle switch on the same afternoon. `version` (absent = 1) lets a
 * language keep the previous edition while the new one is written, instead of
 * either shipping a half-translated mixture or blocking the rewrite on 55
 * translators. The contents page states the age in words rather than silently
 * showing old content, and `scripts/i18n/docs-check.mjs` validates each version
 * group against its own reference bundle.
 */
export const DOCS_CURRENT_VERSION = 2;

/** A block of documentation. */
export type DocBlock =
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; items: string[]; ordered?: boolean }
  | { kind: 'steps'; items: { title: string; detail?: string }[] }
  | { kind: 'code'; code: string; caption?: string }
  | { kind: 'table'; head: string[]; rows: string[][] }
  | { kind: 'note'; tone: 'info' | 'warn'; title?: string; text: string }
  /**
   * A provider from `lib/mcp/extension-catalog.ts`. The brand name and the
   * store links are read from the catalog rather than duplicated here, so a
   * listing change cannot leave the manual pointing at a stale extension ID.
   */
  | {
      kind: 'provider';
      providerKey: string;
      capabilities: string[];
      note?: string;
      repoUrl?: string;
    }
  /**
   * The landing page's opening statement: what this is, in one line, and the
   * two things a first-time reader can do about it. It exists because a manual
   * that opens with a spec has already lost the reader who arrived from the
   * store listing.
   */
  | {
      kind: 'hero';
      eyebrow?: string;
      title: string;
      subtitle: string;
      actions: { label: string; href: string; primary?: boolean }[];
    }
  /**
   * The capability map: what Lumo can do, in the user's verbs, each row naming
   * the article that teaches it. Titles and blurbs are the manual's own words;
   * `docId` is resolved against the bundle at render time, so a card whose
   * article this language does not ship yet simply loses its link.
   */
  | { kind: 'features'; items: { title: string; text: string; docId?: DocId }[] }
  /**
   * Sentences a reader can actually say to the model. Rendered as quoted,
   * copyable cards: a manual for a chat product is only as useful as its
   * examples, and the alternative — prose describing what a prompt could look
   * like — is the thing this manual was rewritten to stop doing.
   */
  | { kind: 'prompts'; items: { label: string; text: string }[] }
  /** Questions asked before reading the rest, answered in place. */
  | { kind: 'faq'; items: { question: string; answer: string }[] };

export interface DocSection {
  heading?: string;
  blocks: DocBlock[];
}

export interface DocPage {
  id: DocId;
  title: string;
  summary: string;
  /**
   * The article that opens the manual instead of being a row in its contents.
   *
   * Exactly one article may carry it, it must come first in the bundle, and it
   * is never rendered as an article of its own: `#docs` renders it, and its
   * blocks are written for that surface. `scripts/i18n/docs-check.mjs` enforces
   * the first two rules.
   */
  landing?: true;
  sections: DocSection[];
  /** Sibling articles offered at the end, resolved to titles at render time. */
  related?: DocId[];
}

/**
 * One heading on the contents page, with the articles under it.
 *
 * Sections replaced the old per-article `group`: a guide's parts and the
 * guide's own overview are now told apart by the heading they sit under, which
 * is the shape a reader already expects from a product manual, and which keeps
 * the contents page from having to nest three levels for one two-part guide.
 */
export interface DocsSectionRef {
  id: string;
  title: string;
  docIds: DocId[];
}

/** Every string the manual chrome needs, in one language. */
export interface DocsBundle {
  /** Content revision; absent means the first edition. See `DOCS_CURRENT_VERSION`. */
  version?: number;
  navLabel: string;
  title: string;
  description: string;
  indexLabel: string;
  backLabel: string;
  relatedLabel: string;
  capabilitiesLabel: string;
  installLabel: string;
  storeChrome: string;
  storeEdge: string;
  sourceLabel: string;
  /** Copy affordance for a prompt card. Added in version 2. */
  copyLabel?: string;
  copiedLabel?: string;
  /**
   * Shown when this bundle is older than `DOCS_CURRENT_VERSION`.
   *
   * A language whose manual is one edition behind is a normal state during a
   * rewrite, but the reader has to be told rather than left to notice missing
   * articles. Bundles from before version 2 carry no string of their own, so
   * the renderer falls back to English for them.
   */
  versionNotice?: string;
  sections?: DocsSectionRef[];
  articles: DocPage[];
}

export function isDocId(value: unknown): value is DocId {
  return typeof value === 'string' && (DOC_IDS as readonly string[]).includes(value);
}

/**
 * The article with this id, or `undefined`.
 *
 * A language bundle at an older content version legitimately lacks the newer
 * ids, and a settings question mark or a deep link must not throw because of
 * that — it degrades to "this page is not in this edition".
 */
export function findDoc(bundle: DocsBundle, id: DocId): DocPage | undefined {
  return bundle.articles.find((article) => article.id === id);
}
