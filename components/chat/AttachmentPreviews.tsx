import { useTranslation } from 'react-i18next';
import { AnimatePresence, motion } from 'motion/react';
import { FileText, Globe, Sparkles, X } from 'lucide-react';
import { attachmentLabel } from '@/lib/conversation/attachment-display';
import { useImageRefUrl } from '@/lib/hooks/use-image-ref-url';
import type { TextAttachment } from '@/types';

/**
 * The draft's attachments, resting inside the composer.
 *
 * Presentational on purpose: the composer owns the draft and the drop handling, so
 * a chip here only knows how to be removed and how to be dragged *out* (onto
 * another panel's composer). The drag callbacks are passed in for that reason —
 * the drag payload format belongs to the panel, not to a chip.
 *
 * The remove button's `reveal-on-hover` defaults to visible where hovering is not
 * a thing (touch) and gives way to the three real triggers: the chip is hovered,
 * its subtree holds focus, or the button itself is focus-visible. A bare
 * `opacity-0 group-hover:*` made the control unreachable without a mouse.
 */
export function AttachmentPreviews({
  images,
  textAttachments,
  onRemoveImage,
  onRemoveAttachment,
  onImageDragStart,
  onAttachmentDragStart,
  onDragEnd,
}: {
  images: string[];
  textAttachments: TextAttachment[];
  onRemoveImage: (index: number) => void;
  onRemoveAttachment: (id: string) => void;
  onImageDragStart: (event: React.DragEvent, image: string) => void;
  onAttachmentDragStart: (event: React.DragEvent, attachment: TextAttachment) => void;
  /** A chip dragged out and released: it left the composer, so it is gone. */
  onDragEnd: (event: React.DragEvent, remove: () => void) => void;
}) {
  const { t } = useTranslation();
  const hasAttachments = images.length > 0 || textAttachments.length > 0;

  return (
    <AnimatePresence>
      {hasAttachments && (
        <motion.div
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: 'auto', opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          className="px-3 pt-3 flex gap-2 overflow-x-auto scrollbar-lumo"
        >
        {/* Image attachments */}
        {images.map((img, i) => (
          <DraftImageChip
            key={`img-${i}`}
            imageRef={img}
            onRemove={() => onRemoveImage(i)}
            onDragStart={onImageDragStart}
            onDragEnd={onDragEnd}
          />
        ))}
        {/* Text attachments */}
        {textAttachments.map((attachment) => (
          <div
            key={attachment.id}
            className="relative shrink-0 group flex items-center gap-1.5 h-14 px-2.5 rounded-lg bg-muted border border-border max-w-[180px] cursor-grab active:cursor-grabbing"
            title={attachment.preview}
            draggable
            onDragStart={(e) => onAttachmentDragStart(e, attachment)}
            onDragEnd={(e) =>
              onDragEnd(e, () => onRemoveAttachment(attachment.id))
            }
          >
            {attachment.kind === 'page-context' ? (
              <Globe className="h-4 w-4 shrink-0 text-muted-foreground" />
            ) : attachment.kind === 'skill' ? (
              <Sparkles className="h-4 w-4 shrink-0 text-muted-foreground" />
            ) : (
              <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
            )}
            <div className="flex flex-col overflow-hidden min-w-0">
              <span className="text-[0.625rem] text-muted-foreground leading-tight">
                {attachmentLabel(attachment, t)}
              </span>
              <span className="text-xs truncate leading-tight">{attachment.preview}</span>
            </div>
            <button
              type="button"
              onClick={() => onRemoveAttachment(attachment.id)}
              aria-label={t('common.delete')}
              className="reveal-on-hover group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 absolute -top-1.5 -end-1.5 bg-foreground/80 text-background rounded-full p-0.5"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ))}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/**
 * One pending attachment's thumbnail.
 *
 * The composer holds a reference to a library file, not the pixels, because the
 * image is one stored thing the model and the shell can also reach. So the
 * thumbnail resolves the reference exactly the way a transcript image does, and
 * a file that is gone shows a placeholder instead of a broken image.
 */
function DraftImageChip({
  imageRef,
  onRemove,
  onDragStart,
  onDragEnd,
}: {
  imageRef: string;
  onRemove: () => void;
  onDragStart: (event: React.DragEvent, image: string) => void;
  onDragEnd: (event: React.DragEvent, remove: () => void) => void;
}) {
  const { t } = useTranslation();
  const state = useImageRefUrl(imageRef);

  return (
    <div
      className="relative shrink-0 group cursor-grab active:cursor-grabbing"
      draggable
      onDragStart={(e) => onDragStart(e, imageRef)}
      onDragEnd={(e) => onDragEnd(e, onRemove)}
    >
      {state.status === 'ready' ? (
        <img
          src={state.url}
          width={56}
          height={56}
          decoding="async"
          className="h-14 w-14 object-cover rounded-lg"
          alt=""
        />
      ) : (
        <div className="h-14 w-14 rounded-lg border border-dashed border-border bg-muted" />
      )}
      <button
        type="button"
        onClick={onRemove}
        aria-label={t('common.delete')}
        // `reveal-on-hover` defaults to visible where hovering is not a thing
        // (touch) and gives way to the three real triggers: the chip is hovered,
        // its subtree holds focus, or this button is itself focus-visible. A
        // bare `opacity-0 group-hover:*` made the control unreachable without a
        // mouse.
        className="reveal-on-hover group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 absolute -top-1.5 -end-1.5 bg-foreground/80 text-background rounded-full p-0.5"
      >
        <X className="h-3 w-3" />
      </button>
    </div>
  );
}
