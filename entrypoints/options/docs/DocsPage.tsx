import { useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, ChevronRight } from 'lucide-react';
import { cn } from '@/lib/shared/utils';
import { SettingsHeader } from '../components/SettingsHeader';
import { DocArticle } from './DocArticle';
import { groupBySections } from './groups';
import { DOCS_CURRENT_VERSION, findDoc, isDocId, type DocId, type DocPage } from './types';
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
 * Shown for a language whose manual is still on the previous edition.
 *
 * The string lives in the bundle from version 2 onwards; a bundle written before
 * this notice existed cannot translate it, so English is the fallback rather
 * than no notice at all — the reader has to be told, not left to notice missing
 * articles.
 */
const VERSION_NOTICE_FALLBACK =
  'This manual is one edition behind — the rewritten version is being translated.';

/**
 * One entry on the contents page.
 *
 * Every article has exactly one form — title over summary, whole block clickable
 * — whether it sits under a section heading or in the trailing group of
 * articles no section claimed. The arrow appears on hover/focus rather than
 * sitting in every row: it is the affordance, not information.
 */
function DocIndexLink({ article }: { article: DocPage }) {
  return (
    <a
      href={`#docs/${article.id}`}
      className={cn(
        'group flex items-start gap-2 rounded-md px-2 py-2 -ms-2',
        'transition-colors hover:bg-accent/50 focus-visible:bg-accent/50',
      )}
    >
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-semibold text-foreground">{article.title}</span>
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
 * A bundle that ships a landing article opens with it — the pitch, the
 * capability map, the examples, the questions — and then lists the articles
 * underneath. That order is the whole point: the reader who arrives from a store
 * listing needs to know what this thing does before they need a table of
 * contents. Bundles without a landing article (any edition before version 2)
 * render the header and the rows exactly as they used to.
 */
function DocsIndex() {
  const docs = useDocs();
  const landing = docs.articles.find((article) => article.landing);
  const groups = useMemo(
    () => groupBySections(docs.articles, docs.sections),
    [docs.articles, docs.sections],
  );

  return (
    <>
      {landing ? (
        <DocArticle page={landing} docs={docs} />
      ) : (
        <SettingsHeader title={docs.title} description={docs.description} />
      )}
      {/* `max-w-2xl`, not the full column: at the options page's widest the
          summaries would otherwise run past a comfortable measure and the row
          affordance would float far from the text it belongs to. */}
      <nav aria-label={docs.indexLabel} className="mt-10 max-w-2xl space-y-7">
        {groups.map((group, index) => (
          <div key={group.title ?? `group-${index}`} className="space-y-1">
            {group.title && (
              <h3 className="px-2 -ms-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                {group.title}
              </h3>
            )}
            <ul className="space-y-0.5">
              {group.entries.map((article) => (
                <li key={article.id}>
                  <DocIndexLink article={article} />
                </li>
              ))}
            </ul>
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

  const found = docId ? findDoc(docs, docId) : undefined;
  // The landing article is never an article view: `#docs/overview` is the same
  // page as `#docs`, which keeps one address per page.
  const page = found && !found.landing ? found : null;
  const outdated = (docs.version ?? 1) < DOCS_CURRENT_VERSION;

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
      {outdated && (
        <p
          role="status"
          className="mb-6 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs leading-relaxed text-muted-foreground"
        >
          {docs.versionNotice ?? VERSION_NOTICE_FALLBACK}
        </p>
      )}

      {!page ? (
        <DocsIndex />
      ) : (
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
      )}
    </div>
  );
}
