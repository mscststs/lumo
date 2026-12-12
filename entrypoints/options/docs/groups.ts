/**
 * Grouping for the manual's contents page.
 *
 * The page is a product manual's table of contents, not a list of files: the
 * order a reader meets the product — start here, then what it can do, then
 * where it stops — is editorial, so it lives in the bundle's `sections` and not
 * in a rule the component has to infer. This module turns that declaration into
 * rows, and is the only place that decides what happens when the declaration and
 * the article list disagree.
 *
 * Data-only — no React — so the degrade rules can be unit-tested and the page
 * component stays a mapping from groups to markup.
 */

import type { DocPage, DocsSectionRef } from './types';

export interface DocsContentsGroup {
  /** The section heading, or `null` for articles no section claimed. */
  title: string | null;
  entries: DocPage[];
}

/**
 * Turn a bundle's articles into the contents page's groups.
 *
 * A bundle from before `sections` existed (any language still on the previous
 * manual edition) has no declaration at all; it degrades to one untitled group
 * in bundle order, which is what that edition's page looked like.
 *
 * A declared id this bundle does not ship is skipped, and an article no section
 * names is still listed — in a trailing untitled group. Both cases are content
 * mistakes that `scripts/i18n/docs-check.mjs` rejects at build time; the runtime
 * rule exists so a stale bundle can never hide an article from the reader.
 */
export function groupBySections(
  articles: readonly DocPage[],
  sections: readonly DocsSectionRef[] | undefined,
): DocsContentsGroup[] {
  const listed = articles.filter((article) => !article.landing);
  const byId = new Map(listed.map((article) => [article.id, article]));
  const claimed = new Set<string>();

  const groups: DocsContentsGroup[] = [];
  for (const section of sections ?? []) {
    const entries: DocPage[] = [];
    for (const docId of section.docIds) {
      const article = byId.get(docId);
      // First claim wins: a duplicate id in one bundle is a content bug, and
      // rendering the same row twice is worse than dropping the second.
      if (!article || claimed.has(docId)) continue;
      claimed.add(docId);
      entries.push(article);
    }
    if (entries.length > 0) groups.push({ title: section.title, entries });
  }

  const unclaimed = listed.filter((article) => !claimed.has(article.id));
  if (unclaimed.length > 0) groups.push({ title: null, entries: unclaimed });
  return groups;
}
