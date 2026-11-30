/**
 * Grouping for the manual's contents page.
 *
 * The contents page used to be a flat list, which read as three unrelated
 * entries even though two of them are the same guide split in two. Grouping is
 * derived here, from `DocPage.group`, rather than hand-maintained in the
 * component: the article bundles stay the single source of truth, and adding a
 * part to a guide is one field on one article.
 *
 * Data-only like `types.ts` — no React, so the rule can be unit-tested and the
 * page component stays a mapping from groups to markup.
 */

import type { DocId, DocPage } from './types';

export interface DocGroup {
  /**
   * The cluster's overview article, whose `title` names the group. `null` for a
   * standalone article: nothing to head, nothing to indent.
   */
  head: DocPage | null;
  /** Rows rendered under the head, in bundle order. Never contains `head`. */
  entries: DocPage[];
}

/**
 * Turn the bundle's article list into the contents page's clusters.
 *
 * Order follows the bundle: a cluster appears at the position of its overview
 * article, and clusters keep the authored order of their parts. A cluster of one
 * collapses to a standalone article, and a `group` pointing at an article this
 * bundle does not ship degrades to standalone entries instead of inventing a
 * heading — the runtime must never depend on content being well formed, even
 * though `scripts/i18n/docs-check.mjs` rejects that case at build time.
 */
export function groupArticles(articles: readonly DocPage[]): DocGroup[] {
  const byId = new Map(articles.map((article) => [article.id, article]));
  const clusters = new Map<string, DocPage[]>();

  for (const article of articles) {
    const key = article.group ?? article.id;
    const members = clusters.get(key);
    if (members) members.push(article);
    else clusters.set(key, [article]);
  }

  return [...clusters.entries()].map(([key, members]) => {
    const head = byId.get(key as DocId) ?? null;
    if (!head || members.length < 2) {
      // Nothing to head: a guide of one is just an article, and a `group` this
      // bundle does not ship collapses to the entries it named.
      return { head: null, entries: members };
    }
    // The overview leads its own cluster even when the bundle lists a part
    // first, so the contents page never starts a guide with part two.
    return {
      head,
      entries: members.filter((member) => member.id !== head.id),
    };
  });
}
