import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Trash2, Check, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/shared/utils';
import { conversationTitle } from '@/lib/conversation/title';
import { useRelativeTime } from '@/lib/hooks/use-relative-time';
import type { ConversationMeta } from '@/lib/conversation/store';

interface ConversationHistoryItemProps {
  conversation: ConversationMeta;
  isActive: boolean;
  /**
   * A turn for this conversation is running in the background host.
   *
   * Shown as a quiet dot rather than a label: it exists so the user can find a
   * reply that is being written in another tab (or in a tab that is already
   * closed), not to explain itself.
   */
  isRunning?: boolean;
  onSelect: (id: string) => void;
  onDelete: (id: string) => void;
}

export function ConversationHistoryItem({
  conversation,
  isActive,
  isRunning = false,
  onSelect,
  onDelete,
}: ConversationHistoryItemProps) {
  const { t } = useTranslation();
  const formatRelative = useRelativeTime();
  // Inline confirmation instead of window.confirm, which is unavailable in some
  // extension surfaces and jarring inside a narrow side panel.
  const [isConfirming, setIsConfirming] = useState(false);

  // Precomputed when the conversation was saved, so rendering the list never
  // touches message bodies.
  const preview = conversation.preview;

  return (
    <div
      className={cn(
        'group relative rounded-lg border border-transparent transition-colors',
        isActive ? 'bg-muted' : 'hover:bg-muted/60',
      )}
    >
      <button
        type="button"
        onClick={() => onSelect(conversation.id)}
        className="w-full text-start px-2.5 py-2 min-w-0 rounded-lg"
      >
        {/* pr leaves room for the hover actions so long titles never sit under them */}
        <div
          className={cn(
            'flex items-baseline justify-between gap-2 transition-[padding] duration-200',
            isConfirming ? 'pe-14' : 'pe-7',
          )}
        >
          <span className="text-xs font-medium truncate min-w-0 flex items-center gap-1.5">
            {isRunning && (
              <span
                className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary animate-pulse"
                role="img"
                aria-label={t('sidebar.tool.running')}
                title={t('sidebar.tool.running')}
              />
            )}
            <span className="truncate min-w-0">{conversationTitle(conversation.title, t)}</span>
          </span>
          <span className="text-[0.625rem] text-muted-foreground shrink-0 tabular-nums">
            {formatRelative(conversation.updatedAt)}
          </span>
        </div>
        {preview && (
          <p
            className={cn(
              'text-[0.6875rem] text-muted-foreground truncate mt-0.5 transition-[padding] duration-200',
              isConfirming ? 'pe-14' : 'pe-7',
            )}
          >
            {preview}
          </p>
        )}
      </button>

      <div className="absolute top-1.5 end-1.5 flex items-center gap-0.5">
        {isConfirming ? (
          <>
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6 text-destructive hover:text-destructive"
              onClick={() => onDelete(conversation.id)}
              title={t('common.confirm')}
            >
              <Check className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6 text-muted-foreground"
              onClick={() => setIsConfirming(false)}
              title={t('common.cancel')}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </>
        ) : (
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 text-muted-foreground reveal-on-hover group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 hover:text-destructive"
            onClick={() => setIsConfirming(true)}
            title={t('common.delete')}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        )}
      </div>
    </div>
  );
}
