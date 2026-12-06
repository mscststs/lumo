import { HelpCircle } from 'lucide-react';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { cn } from '@/lib/shared/utils';
import { getDoc, type DocId } from '../docs/types';
import { useDocs } from '../docs/useDocs';

/**
 * The one way a setting points at the manual.
 *
 * A link, not a button: the manual lives at a real hash, so middle-click, copy
 * link and browser back all work. The accessible name is the article title
 * rather than "help", which is what the icon alone cannot say.
 */
export function DocLink({ docId, className }: { docId: DocId; className?: string }) {
  const docs = useDocs();
  const label = getDoc(docs, docId).title;

  return (
    <TooltipProvider disableHoverableContent>
      <Tooltip>
        <TooltipTrigger asChild>
          <a
            href={`#docs/${docId}`}
            aria-label={label}
            className={cn(
              'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground',
              className,
            )}
          >
            <HelpCircle className="h-3.5 w-3.5" aria-hidden="true" />
          </a>
        </TooltipTrigger>
        <TooltipContent side="top">{label}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
