import { Label } from '@/components/ui/label';
import { cn } from '@/lib/shared/utils';
import { DocLink } from './DocLink';
import type { DocId } from '../docs/types';

/**
 * One label/description → control row, the shape every settings page uses.
 *
 * Alignment follows the description: with one there is a block of text to align
 * the control against, so both start at the top; without one the row is a single
 * line and centring reads better.
 */
export function SettingRow({
  label,
  description,
  doc,
  children,
}: {
  label: string;
  description?: string;
  /** Article in the manual that explains this setting in depth. */
  doc?: DocId;
  children: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        'flex justify-between gap-4',
        description ? 'items-start' : 'items-center',
      )}
    >
      <div className="flex flex-col gap-0.5 min-w-0">
        <div className="flex min-w-0 items-center gap-1">
          <Label className="text-sm">{label}</Label>
          {doc && <DocLink docId={doc} />}
        </div>
        {description && (
          <span className="text-xs text-muted-foreground break-words">{description}</span>
        )}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}
