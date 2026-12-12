import { useTranslation } from 'react-i18next';
import { Paperclip, Send, Square } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ContextUsageRing } from '@/components/chat/ContextUsageRing';
import type { ContextUsage } from '@/lib/ai/context-usage';

/**
 * The composer's action row: attach files, see the context ring, send or stop.
 *
 * Presentational, but it owns the one decision that must not be duplicated: which
 * of the two primary actions the slot shows. An empty draft during a turn means
 * the only useful action is Stop; a draft means there is something to queue, so
 * the slot stays Send. Both are a single expression here rather than a condition
 * repeated at every call site.
 *
 * The attach button is the composer's only upload affordance, and it is offered
 * unconditionally — including for a model that cannot read images, because what a
 * file may become is decided when it is read, and a picker that appears and
 * disappears with the selected model would be a control users cannot learn.
 */
export function ComposerFooter({
  onPickFiles,
  contextUsage,
  pendingTokens,
  isStreaming,
  canSend,
  onStop,
  onSend,
}: {
  /** Opens the file dialog. Absent when the panel has nowhere to put a file. */
  onPickFiles?: () => void;
  contextUsage: ContextUsage | null;
  /** What the un-sent draft would add to the prompt, for the ring's preview. */
  pendingTokens: number;
  isStreaming: boolean;
  /** Whether the draft has anything the send button would hand over. */
  canSend: boolean;
  onStop: () => void;
  onSend: () => void;
}) {
  const { t } = useTranslation();

  return (
    <div className="flex items-center justify-between px-2 pb-2">
      <div className="flex items-center gap-0.5">
        {onPickFiles && (
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7 rounded-lg text-muted-foreground hover:text-foreground"
            onClick={onPickFiles}
            aria-label={t('sidebar.attachFiles')}
            title={t('sidebar.attachFiles')}
          >
            <Paperclip className="h-4 w-4" />
          </Button>
        )}
      </div>
      <div className="flex items-center gap-1">
        {contextUsage && (
          <ContextUsageRing usage={contextUsage} pendingTokens={pendingTokens} />
        )}
        {isStreaming && !canSend ? (
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7 rounded-lg text-destructive hover:text-destructive"
            onClick={onStop}
            aria-label={t('sidebar.stop')}
            title={t('sidebar.stop')}
          >
            <Square className="h-4 w-4" />
          </Button>
        ) : (
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7 rounded-lg text-muted-foreground hover:text-foreground disabled:opacity-30"
            onClick={onSend}
            disabled={!canSend}
            aria-label={t('sidebar.send')}
            title={t('sidebar.send')}
          >
            <Send className="h-4 w-4" />
          </Button>
        )}
      </div>
    </div>
  );
}
