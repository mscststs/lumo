import { BookOpen, ExternalLink, ShoppingBag } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useTranslation } from 'react-i18next';
import { CHROME_STORE_URL, EDGE_STORE_URL, GITHUB_REPO_URL } from '@/lib/platform/extension-info';
import { useDocs } from '../docs/useDocs';
import { GithubIcon } from './GithubIcon';

/**
 * Where to get the other build, where the code lives, and how to use the thing.
 *
 * Both store listings are offered even to someone already running one of them:
 * the listing is also the place to leave a review, and the running channel is
 * stated above anyway. A fixed order keeps the row from reshuffling per channel.
 *
 * The manual is the one internal link here, so it is a hash rather than a new
 * tab, and it borrows its label from the manual itself — the same word the
 * navigation uses.
 */
export function AboutLinks() {
  const { t } = useTranslation();
  const docs = useDocs();

  const links = [
    { href: '#docs', label: docs.navLabel, icon: BookOpen, external: false },
    { href: CHROME_STORE_URL, label: t('options.about.channels.chrome'), icon: ShoppingBag, external: true },
    { href: EDGE_STORE_URL, label: t('options.about.channels.edge'), icon: ShoppingBag, external: true },
    { href: GITHUB_REPO_URL, label: t('options.about.links.repo'), icon: GithubIcon, external: true },
  ] as const;

  return (
    // Wraps rather than scrolls: the options pane narrows with the window.
    <div className="flex flex-wrap gap-2">
      {links.map(({ href, label, icon: Icon, external }) => (
        <Button key={href} variant="outline" size="sm" asChild>
          <a
            href={href}
            {...(external ? { target: '_blank', rel: 'noreferrer' } : {})}
          >
            <Icon className="me-2 h-4 w-4 shrink-0" />
            <span className="truncate">{label}</span>
            {external && <ExternalLink className="ms-2 h-3 w-3 shrink-0 opacity-60" />}
          </a>
        </Button>
      ))}
    </div>
  );
}
