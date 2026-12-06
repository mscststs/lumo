import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { AnimatePresence, motion } from 'motion/react';
import { Clock, X } from 'lucide-react';
import { attachmentLabel } from '@/lib/conversation/attachment-display';
import type { QueuedUserInput } from '@/types';

/**
 * The queue, resting on the composer.
 *
 * A message the user sends while a turn is streaming is *not* part of the
 * transcript yet — it has been accepted, not delivered — so this is the only
 * place it appears. Rows read oldest → newest top → bottom, which is also the
 * order they are delivered in, so the list never has to explain itself. The strip
 * is capped and scrolls instead of growing: a long queue must not eat the
 * transcript, and the newest entries are the ones the user just wrote.
 *
 * Presentational on purpose: the panel owns the queue and the withdraw action,
 * so the same strip can sit on any composer surface without a second copy of the
 * queue's state.
 */
export function QueuedMessages({
  items,
  onWithdraw,
}: {
  items: QueuedUserInput[];
  onWithdraw?: (id: string) => void;
}) {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLDivElement>(null);

  /**
   * The newest row lands at the bottom, which may be scrolled out of view once the
   * queue exceeds its cap. Follow it, so the message the user just wrote is always
   * the one they can see.
   */
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items.length]);

  return (
    <AnimatePresence initial={false}>
      {items.length > 0 && (
        <motion.div
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: 'auto', opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
          className="relative z-0 overflow-hidden"
        >
          <div className="mx-2 overflow-hidden rounded-t-lg border border-b-0 border-border bg-muted">
            <div ref={scrollRef} className="max-h-[5.5rem] overflow-y-auto scrollbar-lumo">
              <AnimatePresence initial={false}>
                {items.map((item, index) => {
                  // Attachments-only messages have no text to show; the label names
                  // what will be sent so the row is never blank. A skill chip is
                  // named after its skill ("PDF tools"), not "Text".
                  const label =
                    item.text ||
                    (item.images.length > 0
                      ? t('sidebar.imageAttachment')
                      : item.textAttachments[0]
                        ? attachmentLabel(item.textAttachments[0], t)
                        : t('sidebar.textAttachment'));
                  return (
                    <motion.button
                      key={item.id}
                      type="button"
                      layout
                      initial={{ opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -6 }}
                      transition={{ duration: 0.15, ease: [0.22, 1, 0.36, 1] }}
                      onClick={() => onWithdraw?.(item.id)}
                      // The tooltip carries the full message, because the row
                      // truncates; the action is announced by the visually hidden
                      // text below so the name stays the content.
                      title={label}
                      className={`group flex w-full items-center gap-1.5 px-2 py-1 text-xs text-muted-foreground text-start transition-colors hover:bg-background/60 hover:text-foreground focus-visible:outline-none focus-visible:bg-background/60 focus-visible:text-foreground ${
                        index > 0 ? 'border-t border-border/60' : ''
                      }`}
                    >
                      {/* Waiting its turn — the fact the list order alone does not
                          spell out for the row the model is not looking at yet. */}
                      <Clock
                        aria-hidden
                        className="h-3 w-3 shrink-0 opacity-40 group-hover:opacity-70 transition-opacity"
                      />
                      <span className="truncate flex-1 min-w-0">{label}</span>
                      <span className="sr-only">{t('sidebar.withdrawQueued')}</span>
                      <X
                        aria-hidden
                        className="h-3 w-3 shrink-0 -me-0.5 reveal-faint-on-hover group-hover:opacity-60 group-focus-visible:opacity-60"
                      />
                    </motion.button>
                  );
                })}
              </AnimatePresence>
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
