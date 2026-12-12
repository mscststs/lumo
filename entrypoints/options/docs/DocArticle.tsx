import { useState } from 'react';
import {
  Check,
  ChevronDown,
  Copy,
  Download,
  ExternalLink,
  Info,
  Puzzle,
  TriangleAlert,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { CATALOG_PROVIDERS } from '@/lib/mcp/extension-catalog';
import { cn } from '@/lib/shared/utils';
import { InlineText } from './InlineText';
import { findDoc, type DocBlock, type DocPage, type DocsBundle } from './types';

/**
 * Store links are derived from the catalog rather than written into the copy:
 * a listing's ID is assigned by the store and changes per listing, and the
 * manual must never be the second place it is spelled.
 */
const STORE_URL = {
  chrome: (id: string) => `https://chromewebstore.google.com/detail/${id}`,
  edge: (id: string) => `https://microsoftedge.microsoft.com/addons/detail/${id}`,
} as const;

/**
 * One article of the manual.
 *
 * Everything is rendered from typed blocks so each construct has exactly one
 * visual form across all articles — the same reason `SettingsGroup` and
 * `SettingRow` exist for settings. Body text is `muted-foreground` and headings
 * are the only strong weight, which keeps the page readable at the options
 * page's narrowest width.
 *
 * The landing article is the exception to "title over summary": its `hero` block
 * already carries both, so rendering the article header too would say the same
 * thing twice on the page a reader lands on first.
 */
export function DocArticle({ page, docs }: { page: DocPage; docs: DocsBundle }) {
  const related = (page.related ?? [])
    .map((id) => findDoc(docs, id))
    .filter((article): article is DocPage => Boolean(article));

  return (
    <article className="max-w-3xl">
      {!page.landing && (
        <>
          <h2 className="text-xl font-semibold tracking-tight text-foreground">{page.title}</h2>
          <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{page.summary}</p>
        </>
      )}

      <div className={cn('space-y-8', !page.landing && 'mt-8')}>
        {page.sections.map((section, index) => (
          <section key={`${page.id}-${index}`} className="space-y-3">
            {section.heading && (
              <h3 className="text-sm font-semibold text-foreground">{section.heading}</h3>
            )}
            {section.blocks.map((block, blockIndex) => (
              <Block key={blockIndex} block={block} docs={docs} />
            ))}
          </section>
        ))}
      </div>

      {related.length > 0 && (
        <aside className="mt-10 border-t border-border pt-5">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {docs.relatedLabel}
          </h3>
          <div className="mt-2 flex flex-wrap gap-2">
            {related.map((article) => (
              <a
                key={article.id}
                href={`#docs/${article.id}`}
                className="min-w-0 max-w-full rounded-md border border-border bg-card px-3 py-2 text-sm text-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
              >
                <span className="block truncate">{article.title}</span>
              </a>
            ))}
          </div>
        </aside>
      )}
    </article>
  );
}

function Block({ block, docs }: { block: DocBlock; docs: DocsBundle }) {
  switch (block.kind) {
    case 'paragraph':
      return (
        <p className="text-sm leading-relaxed text-muted-foreground">
          <InlineText text={block.text} />
        </p>
      );

    case 'list':
      return block.ordered ? (
        <ol className="list-decimal space-y-1.5 ps-5 text-sm leading-relaxed text-muted-foreground marker:text-muted-foreground">
          {block.items.map((item, index) => (
            <li key={index}>
              <InlineText text={item} />
            </li>
          ))}
        </ol>
      ) : (
        <ul className="list-disc space-y-1.5 ps-5 text-sm leading-relaxed text-muted-foreground marker:text-muted-foreground">
          {block.items.map((item, index) => (
            <li key={index}>
              <InlineText text={item} />
            </li>
          ))}
        </ul>
      );

    case 'steps':
      return (
        <ol className="space-y-3">
          {block.items.map((item, index) => (
            <li key={index} className="flex gap-3">
              <span
                aria-hidden="true"
                className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-muted text-[0.6875rem] font-medium text-muted-foreground"
              >
                {index + 1}
              </span>
              <div className="min-w-0 space-y-0.5">
                <p className="text-sm font-medium text-foreground">
                  <InlineText text={item.title} />
                </p>
                {item.detail && (
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    <InlineText text={item.detail} />
                  </p>
                )}
              </div>
            </li>
          ))}
        </ol>
      );

    case 'code':
      return (
        <div className="min-w-0">
          {block.caption && (
            <p className="mb-1.5 text-xs text-muted-foreground">
              <InlineText text={block.caption} />
            </p>
          )}
          {/* Code is always LTR, even on an RTL page: reversing a shell command
              or a JSON body would make it unreadable and un-copyable. */}
          <pre
            dir="ltr"
            className="overflow-x-auto rounded-lg border border-border bg-muted/40 p-3 text-xs leading-relaxed text-foreground"
          >
            <code className="font-mono">{block.code}</code>
          </pre>
        </div>
      );

    case 'table':
      return (
        <div className="min-w-0 overflow-x-auto rounded-lg border border-border">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="bg-muted/40">
                {block.head.map((cell, index) => (
                  <th
                    key={index}
                    scope="col"
                    className="px-3 py-2 text-start text-xs font-medium uppercase tracking-wider text-muted-foreground"
                  >
                    {cell ? <InlineText text={cell} /> : null}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex} className="border-t border-border align-top">
                  {row.map((cell, cellIndex) => (
                    <td
                      key={cellIndex}
                      className={cn(
                        'px-3 py-2 text-sm leading-relaxed',
                        cellIndex === 0
                          ? 'font-medium text-foreground'
                          : 'text-muted-foreground',
                      )}
                    >
                      <InlineText text={cell} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );

    case 'note':
      return <NoteBlock block={block} />;

    case 'provider':
      return <ProviderCard block={block} docs={docs} />;

    case 'hero':
      return <HeroBlock block={block} />;

    case 'features':
      return <FeatureGrid block={block} docs={docs} />;

    case 'prompts':
      return (
        <div className="space-y-2">
          {block.items.map((item) => (
            <PromptCard key={item.label} item={item} docs={docs} />
          ))}
        </div>
      );

    case 'faq':
      return <FaqList block={block} />;

  }
}

/**
 * One example sentence, with the whole card as the copy target's neighbour.
 *
 * The prompt is the part a reader came for, so it is selectable text rather than
 * a code block, and the copy button only writes it — the card itself does
 * nothing, which keeps a click from sending something the reader has not read.
 */
function PromptCard({
  item,
  docs,
}: {
  item: { label: string; text: string };
  docs: DocsBundle;
}) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(item.text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard access can be denied; the text stays selectable.
    }
  };

  const label = copied ? (docs.copiedLabel ?? 'Copied') : (docs.copyLabel ?? 'Copy');

  return (
    <figure className="relative rounded-lg border border-border bg-card p-3 pe-11">
      <figcaption className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
        {item.label}
      </figcaption>
      <p className="mt-1 text-sm leading-relaxed text-foreground">{item.text}</p>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label={label}
        onClick={() => void copy()}
        className="absolute end-1.5 top-1.5 h-7 w-7 text-muted-foreground hover:text-foreground"
      >
        {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
      </Button>
    </figure>
  );
}

function NoteBlock({ block }: { block: Extract<DocBlock, { kind: 'note' }> }) {
  const warn = block.tone === 'warn';
  const Icon = warn ? TriangleAlert : Info;
  return (
    <aside
      className={cn(
        'flex gap-2.5 border-s-2 py-2.5 pe-3 ps-3',
        warn ? 'border-amber-500/60 bg-amber-500/5' : 'border-primary/50 bg-primary/5',
      )}
    >
      <Icon
        aria-hidden="true"
        className={cn(
          'mt-0.5 h-4 w-4 shrink-0',
          warn ? 'text-amber-600 dark:text-amber-400' : 'text-primary',
        )}
      />
      <div className="min-w-0 space-y-0.5">
        {block.title && <p className="text-sm font-medium text-foreground">{block.title}</p>}
        <p className="text-sm leading-relaxed text-muted-foreground">
          <InlineText text={block.text} />
        </p>
      </div>
    </aside>
  );
}

function HeroBlock({ block }: { block: Extract<DocBlock, { kind: 'hero' }> }) {
  return (
    <header className="border-b border-border pb-7">
      {block.eyebrow && (
        <p className="text-xs font-medium uppercase tracking-wider text-primary">{block.eyebrow}</p>
      )}
      <h1 className="mt-2 text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
        {block.title}
      </h1>
      <p className="mt-3 max-w-2xl text-sm leading-relaxed text-muted-foreground">
        <InlineText text={block.subtitle} />
      </p>
      <div className="mt-5 flex flex-wrap items-center gap-2">
        {block.actions.map((action) => (
          <Button
            key={`${action.label}-${action.href}`}
            asChild
            size="sm"
            variant={action.primary ? 'default' : 'outline'}
          >
            <a href={action.href}>{action.label}</a>
          </Button>
        ))}
      </div>
    </header>
  );
}

function FeatureGrid({
  block,
  docs,
}: {
  block: Extract<DocBlock, { kind: 'features' }>;
  docs: DocsBundle;
}) {
  return (
    <div className="grid gap-2.5 sm:grid-cols-2">
      {block.items.map((item) => {
        // A card whose article this edition does not ship keeps its text and
        // loses the arrow, so the map never points at a dead end.
        const article = item.docId ? findDoc(docs, item.docId) : undefined;
        const className =
          'flex items-start gap-2 rounded-lg border border-border bg-card p-3 transition-colors';
        return article ? (
          <a
            key={item.title}
            href={`#docs/${article.id}`}
            className={cn(className, 'group hover:bg-accent/50 focus-visible:bg-accent/50')}
          >
            <FeatureCardBody item={item} linked />
          </a>
        ) : (
          <div key={item.title} className={className}>
            <FeatureCardBody item={item} />
          </div>
        );
      })}
    </div>
  );
}

function FeatureCardBody({
  item,
  linked = false,
}: {
  item: { title: string; text: string };
  linked?: boolean;
}) {
  return (
    <>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-foreground">{item.title}</span>
        <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">
          <InlineText text={item.text} />
        </span>
      </span>
      {linked && (
        <ChevronDown
          aria-hidden="true"
          className="reveal-on-hover group-hover:opacity-100 group-focus-within:opacity-100 mt-0.5 h-3.5 w-3.5 shrink-0 -rotate-90 text-muted-foreground rtl:rotate-90"
        />
      )}
    </>
  );
}

function FaqList({ block }: { block: Extract<DocBlock, { kind: 'faq' }> }) {
  return (
    <div className="divide-y divide-border/60 border-y border-border/60">
      {block.items.map((item) => (
        <details key={item.question} className="group py-3">
          <summary className="flex cursor-pointer list-none items-start justify-between gap-3 text-sm font-medium text-foreground [&::-webkit-details-marker]:hidden">
            <span className="min-w-0">{item.question}</span>
            <ChevronDown
              aria-hidden="true"
              className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
            />
          </summary>
          <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
            <InlineText text={item.answer} />
          </p>
        </details>
      ))}
    </div>
  );
}

function ProviderCard({
  block,
  docs,
}: {
  block: Extract<DocBlock, { kind: 'provider' }>;
  docs: DocsBundle;
}) {
  const provider = CATALOG_PROVIDERS.find((entry) => entry.key === block.providerKey);
  if (!provider) return null;

  const listings = provider.listings.filter(
    (listing): listing is { store: 'chrome' | 'edge'; id: string } =>
      listing.store === 'chrome' || listing.store === 'edge',
  );

  return (
    <section className="rounded-lg border border-border bg-card p-4">
      <header className="flex items-center gap-2">
        <Puzzle className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <h4 className="min-w-0 truncate text-sm font-medium text-foreground">{provider.name}</h4>
      </header>

      <p className="mt-3 text-xs font-medium uppercase tracking-wider text-muted-foreground">
        {docs.capabilitiesLabel}
      </p>
      <ul className="mt-1.5 space-y-1">
        {block.capabilities.map((capability, index) => (
          <li key={index} className="flex gap-2 text-sm leading-relaxed text-muted-foreground">
            <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
            <span className="min-w-0">
              <InlineText text={capability} />
            </span>
          </li>
        ))}
      </ul>

      {block.note && (
        <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
          <InlineText text={block.note} />
        </p>
      )}

      <footer className="mt-3 flex flex-wrap items-center gap-2">
        {listings.map((listing) => (
          <StoreButton
            key={listing.store}
            href={STORE_URL[listing.store](listing.id)}
            storeLabel={listing.store === 'chrome' ? docs.storeChrome : docs.storeEdge}
            installLabel={docs.installLabel}
          />
        ))}
        {block.repoUrl && (
          <Button asChild variant="ghost" size="sm" className="h-7 px-2.5 text-xs">
            <a
              href={block.repoUrl}
              target="_blank"
              rel="noreferrer noopener"
              aria-label={docs.sourceLabel}
            >
              <ExternalLink className="me-1 h-3 w-3" aria-hidden="true" />
              {docs.sourceLabel}
            </a>
          </Button>
        )}
      </footer>
    </section>
  );
}

function StoreButton({
  href,
  storeLabel,
  installLabel,
}: {
  href: string;
  storeLabel: string;
  installLabel: string;
}) {
  return (
    <Button asChild variant="outline" size="sm" className="h-7 px-2.5 text-xs">
      <a
        href={href}
        target="_blank"
        rel="noreferrer noopener"
        // The visible text is the store name (a brand, never translated); the
        // accessible name says what following it does.
        aria-label={`${installLabel} — ${storeLabel}`}
      >
        <Download className="me-1 h-3 w-3" aria-hidden="true" />
        {storeLabel}
      </a>
    </Button>
  );
}
