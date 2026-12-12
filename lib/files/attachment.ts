/**
 * A message attachment becomes one file in the shared library.
 *
 * This is the whole of the "attach an image" write path, for pasted, dropped and
 * picked images alike, so no surface can disagree about *where* an attachment
 * lives. The conversation keeps a reference to the path it returns
 * (`lumo-file:/tmp/attach-…png`) and never a copy of the bytes:
 *
 * - one image is one stored thing, whether the conversation is viewed, replayed
 *   to a model, dragged out, or read by the shell;
 * - the model is told the path, so the image is addressable by every other tool
 *   (`file_read`, `ls`, `node -e`, another MCP server) instead of being a blob
 *   only the chat bubble knows about;
 * - the prompt projection re-reads the bytes when a turn needs them, which is
 *   also the one place that decides whether the bytes fit (`prompt-images.ts`).
 *
 * `tmp/` rather than a document directory because `/tmp` is the spelling both
 * shell engines resolve to the library's scratch namespace, and because an
 * attachment is not a document the user manages — it belongs to a message. The
 * retention pass knows the difference (`isAttachmentPath`).
 */

import { ATTACHMENT_FILE_PREFIX, fileStorage } from '@/lib/files/storage';
import { IMAGE_EXTENSIONS } from '@/lib/files/image-types';
import { fileRef } from '@/lib/platform/file-ref';
import { bytesFromBase64 } from '@/lib/shared/encoding';
import { normalizeImagePayload } from '@/lib/shared/image-payload';

interface AttachedImage {
  /** Sentinel URL stored in the message part; the prompt projection resolves it. */
  ref: string;
  /** Library path behind the reference, e.g. `tmp/attach-1758000000000-1.png`. */
  path: string;
  /** As decided by the bytes, not by the declaration. */
  mimeType: string;
}

/**
 * Monotonic suffix for attachment names.
 *
 * `Date.now()` alone collides when a multi-file drop lands in the same
 * millisecond, which would have the second image silently overwrite the first.
 * Nothing derives identity from the name beyond the message that created it, so
 * a counter is enough.
 */
let attachmentCounter = 0;

/**
 * Write one attached image into the library and return its reference.
 *
 * Returns `null` for a payload whose bytes are not an image (`normalizeImagePayload`
 * checks the header): an attachment that no provider would accept is better
 * dropped at the pasted-image boundary than stored under a name that promises
 * something its bytes are not. Throws only when storage itself refuses the
 * write, which the caller reports.
 */
export async function storeAttachedImage(
  dataUrl: string,
  options?: { conversationId?: string },
): Promise<AttachedImage | null> {
  const normalized = normalizeImagePayload(dataUrl);
  if (!normalized) return null;

  attachmentCounter += 1;
  const extension = IMAGE_EXTENSIONS[normalized.mimeType] ?? 'png';
  const path = `${ATTACHMENT_FILE_PREFIX}${Date.now()}-${attachmentCounter}.${extension}`;
  const blob = new Blob([new Uint8Array(bytesFromBase64(normalized.data))], {
    type: normalized.mimeType,
  });

  await fileStorage.writeFile(path, blob, {
    mimeType: normalized.mimeType,
    conversationId: options?.conversationId,
  });

  return { ref: fileRef(`/${path}`), path, mimeType: normalized.mimeType };
}
