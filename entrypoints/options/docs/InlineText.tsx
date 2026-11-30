import type { ReactNode } from 'react';

/**
 * The manual's only inline syntax: `[label](url)`, `` `code` `` and `**strong**`.
 *
 * A full Markdown pipeline would be a new dependency in the options chunk for
 * three constructs — and `streamdown` is a chat renderer whose typography and
 * streaming behaviour are wrong for a settings page. This parser is deliberately
 * closed: anything it does not recognise stays literal text, so documentation
 * can include JSON, shell snippets and angle brackets without escaping.
 */

const INLINE_SOURCE = /\[([^\]]+)\]\(([^)]+)\)|`([^`]+)`|\*\*([^*]+)\*\*/g;

const CODE_CLASS =
  'rounded bg-muted px-1 py-0.5 font-mono text-[0.8125em] text-foreground';

function DocAnchor({ href, children }: { href: string; children: ReactNode }) {
  const external = /^https?:\/\//i.test(href);
  return (
    <a
      href={href}
      {...(external ? { target: '_blank', rel: 'noreferrer noopener' } : {})}
      className="text-primary underline-offset-4 hover:underline"
    >
      {children}
    </a>
  );
}

export function InlineText({ text }: { text: string }) {
  const pattern = new RegExp(INLINE_SOURCE.source, 'g');
  const parts: ReactNode[] = [];
  let cursor = 0;
  let key = 0;

  for (const match of text.matchAll(pattern)) {
    if (match.index > cursor) parts.push(text.slice(cursor, match.index));

    const [raw, label, href, code, strong] = match;
    if (label && href) {
      parts.push(
        <DocAnchor key={key++} href={href}>
          {label}
        </DocAnchor>,
      );
    } else if (code) {
      parts.push(
        <code key={key++} className={CODE_CLASS} dir="ltr">
          {code}
        </code>,
      );
    } else if (strong) {
      parts.push(
        <strong key={key++} className="font-medium text-foreground">
          {strong}
        </strong>,
      );
    }

    cursor = match.index + raw.length;
  }

  if (cursor < text.length) parts.push(text.slice(cursor));

  return <>{parts}</>;
}
