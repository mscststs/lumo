import { useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, ChevronRight } from 'lucide-react';
import { cn } from '@/lib/shared/utils';
import { SettingsHeader } from '../components/SettingsHeader';
import { DocArticle } from './DocArticle';
import { groupArticles } from './groups';
import { isDocId, type DocId, type DocPage } from './types';
import { useDocs } from './useDocs';

/**
 * The manual is a sub-view of the options hash, like `#files/skills`:
 * `#docs` is the contents, `#docs/<id>` is one article. Keeping the article in
 * the hash is what makes the question-mark links in settings deep-link into the
 * right page, and what makes browser back/forward behave without any state of
 * our own.
 */
function readDocFromHash(): DocId | null {
  const [, second] = window.location.hash.replace('#', '').split('/');
  return isDocId(second) ? second : null;
}

/**
 * One entry on the contents page.
 *
 * Every article has exactly one form — title over summary, whole block clickable
 * — whether it is a guide's overview, a part of one, or an article on its own.
 * The arrow appears on hover/focus rather than sitting in every row: it is the
 * affordance, not information, and three permanent chevrons is what made the old
 * card list read as three boxes.
 */
function DocIndexLink({ article, nested = false }: { article: DocPage; nested?: boolean }) {
  return (
    <a
      href={`#docs/${article.id}`}
      className={cn(
        'group flex items-start gap-2 rounded-md px-2 transition-colors',
        nested ? 'py-1.5' : '-ms-2 py-2',
        'hover:bg-accent/50 focus-visible:bg-accent/50',
      )}
    >
      <span className="min-w-0 flex-1">
        <span
          className={cn(
            'block truncate text-foreground',
            nested ? 'text-sm font-medium' : 'text-sm font-semibold',
          )}
        >
          {article.title}
        </span>
        <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
          {article.summary}
        </span>
      </span>
      <ChevronRight
        aria-hidden="true"
        className="reveal-on-hover group-hover:opacity-100 group-focus-within:opacity-100 mt-[3px] h-3.5 w-3.5 shrink-0 text-muted-foreground rtl:-scale-x-100"
      />
    </a>
  );
}

/**
 * The contents page.
 *
 * Grouped, not carded: a multi-part guide is its overview (which names the
 * group) followed by its parts on a hairline, and the spacing between groups is
 * what separates them. The visible "Contents" label is gone — the groups say
 * what is here — but the string stays as the nav's accessible name.
 */
function DocsIndex() {
  const docs = useDocs();
  const groups = useMemo(() => groupArticles(docs.articles), [docs.articles]);

  return (
    <>
      <SettingsHeader title={docs.title} description={docs.description} />
      {/* `max-w-2xl`, not the full column: at the options page's widest the
          summaries would otherwise run past a comfortable measure and the row
          affordance would float far from the text it belongs to. */}
      <nav aria-label={docs.indexLabel} className="max-w-2xl space-y-8">
        {groups.map((group) => (
          <div key={group.head?.id ?? group.entries[0]?.id}>
            {group.head && <DocIndexLink article={group.head} />}
            {group.entries.length > 0 && (
              <ul
                className={cn(
                  'space-y-0.5',
                  // A hairline, not a box: it says "these belong to the entry
                  // above" without drawing another container.
                  group.head && 'mt-1 ms-1 border-s border-border/60 ps-4',
                )}
              >
                {group.entries.map((article) => (
                  <li key={article.id}>
                    <DocIndexLink article={article} nested={Boolean(group.head)} />
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
      </nav>
    </>
  );
}

export function DocsPage() {
  const docs = useDocs();
  const [docId, setDocId] = useState<DocId | null>(readDocFromHash);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onHashChange = () => setDocId(readDocFromHash());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const page = docId ? docs.articles.find((article) => article.id === docId) : undefined;

  // Switching articles is navigation, not a continuation: start at the top and
  // move focus to the new page. The options page scrolls its `<main>`, not the
  // window, and the question-mark links unmount themselves when they navigate —
  // without this, focus would fall back to the document body.
  useEffect(() => {
    document.getElementById('options-main')?.scrollTo({ top: 0 });
    rootRef.current?.focus({ preventScroll: true });
  }, [docId]);

  return (
    <div ref={rootRef} tabIndex={-1} className="max-w-3xl outline-none">
      {page ? (
        <>
          <nav aria-label={docs.title} className="mb-5 flex min-w-0 items-center gap-1.5 text-xs">
            <a
              href="#docs"
              className="inline-flex shrink-0 items-center gap-1 rounded text-muted-foreground transition-colors hover:text-foreground"
            >
              <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
              {docs.backLabel}
            </a>
            <ChevronRight
              aria-hidden="true"
              className="h-3 w-3 shrink-0 text-muted-foreground/60 rtl:-scale-x-100"
            />
            <span className="truncate font-medium text-foreground">{page.title}</span>
          </nav>
          <DocArticle page={page} docs={docs} />
        </>
      ) : (
        <DocsIndex />
      )}
    </div>
  );
}
