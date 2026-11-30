/**
 * The manual's content model.
 *
 * Docs are content, not interface copy: they are long, they change with the
 * product, and they are authored in the two languages this project writes
 * documentation in. Keeping them in typed data means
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
  'extension-service',
  'extension-service-dev',
  'programmatic-tools',
] as const;

export type DocId = (typeof DOC_IDS)[number];

/**
 * A block of documentation.
 *
 * Text fields may use three inline forms, parsed by `InlineText`:
 * `[label](url)`, `` `code` `` and `**strong**`. Nothing else is interpreted,
 * which is why the content never has to escape HTML or Markdown.
 */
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
    };

export interface DocSection {
  heading?: string;
  blocks: DocBlock[];
}

export interface DocPage {
  id: DocId;
  title: string;
  summary: string;
  /**
   * The article that names this one's cluster on the contents page.
   *
   * A cluster is a multi-part guide: `extension-service-dev` is the second part
   * of `extension-service`, so it points at it, and the contents page then draws
   * one heading instead of two unrelated entries. The referenced article is the
   * cluster's overview — it is rendered first, at the cluster's own level — and
   * its `title` is what names the group: an article title is already translated
   * in every bundle, so grouping costs no new copy.
   *
   * Absent means "stands on its own". `scripts/i18n/docs-check.mjs` rejects a
   * value that does not name an article in the same bundle.
   */
  group?: DocId;
  sections: DocSection[];
  /** Sibling articles offered at the end, resolved to titles at render time. */
  related?: DocId[];
}

/** Every string the manual chrome needs, in one language. */
export interface DocsBundle {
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
  articles: DocPage[];
}

export function isDocId(value: unknown): value is DocId {
  return typeof value === 'string' && (DOC_IDS as readonly string[]).includes(value);
}

export function getDoc(bundle: DocsBundle, id: DocId): DocPage {
  const page = bundle.articles.find((article) => article.id === id);
  // `DOC_IDS` and `articles` are both authored here; a missing article is a
  // coding error, not a runtime condition a reader should ever see.
  if (!page) throw new Error(`Missing doc article: ${id}`);
  return page;
}
