import { useEffect, useState } from 'react';
import { resolveBlobUrl } from '@/lib/conversation/store';
import { fileStorage } from '@/lib/files/storage';
import { parseBlobRef } from '@/lib/platform/blob-ref';
import { parseFileRef } from '@/lib/platform/file-ref';

/**
 * Resolution state of a stored image.
 *
 * "Loading" and "gone" are deliberately distinct: collapsing them into a single
 * nullable URL made every expand flash a "screenshot unavailable" notice before
 * the bytes arrived, reporting a permanent failure for what was a normal read.
 */
type ImageRefState =
  | { status: 'loading' }
  | { status: 'ready'; url: string }
  /** The reference resolves to nothing — a deleted file, or a collected blob. */
  | { status: 'missing' }
  /** The read itself failed — retrying could still succeed. */
  | { status: 'error' };

/** A URL plus whether this call created it (and must therefore revoke it). */
interface ResolvedUrl {
  url: string;
  owned: boolean;
}

/**
 * Turn any image reference a transcript can carry into a displayable URL.
 *
 * Three kinds reach here and they are all the same question to a component:
 *
 * - `lumo-file:<path>` — a user attachment. The conversation holds the path, so
 *   the bytes are read back from the shared library, which is also why a deleted
 *   or renamed file shows up as `missing` instead of as a stale copy.
 * - `lumo-blob:<id>` — a tool screenshot kept outside the record.
 * - a data URL or an `http(s)` URL — the payload itself, from a legacy record or
 *   a page.
 */
async function resolveImageRef(ref: string): Promise<ResolvedUrl | null> {
  const path = parseFileRef(ref);
  if (path !== undefined) {
    const blob = await fileStorage.readFileAsBlob(path);
    return blob ? { url: URL.createObjectURL(blob), owned: true } : null;
  }

  if (parseBlobRef(ref) !== undefined) {
    const url = await resolveBlobUrl(ref);
    return url ? { url, owned: true } : null;
  }

  return ref.length > 0 ? { url: ref, owned: false } : null;
}

/**
 * Whether a reference *is* a URL already (`data:`, `http(s):`, `blob:`).
 *
 * Those need no store read, which matters beyond saving a lookup: resolving them
 * asynchronously would render an attachment one tick after it exists, so a
 * restored draft or a just-pasted image would flash a placeholder.
 */
function isDirectUrl(ref: string): boolean {
  return parseFileRef(ref) === undefined && parseBlobRef(ref) === undefined && ref.length > 0;
}

/** The state a reference starts in, before any read. */
function initialImageState(ref: string | undefined): ImageRefState {
  if (!ref) return { status: 'missing' };
  return isDirectUrl(ref) ? { status: 'ready', url: ref } : { status: 'loading' };
}

/**
 * Resolve an image reference into a URL, once, and revoke what it created.
 *
 * Nothing here is eager beyond what is rendered: a conversation can hold dozens
 * of images, and reading every one on open is exactly the cost the reference
 * layout exists to avoid. The object URL is revoked on unmount and whenever `ref`
 * changes, so expanding and collapsing repeatedly does not leak handles for the
 * lifetime of the panel.
 */
export function useImageRefUrl(ref: string | undefined): ImageRefState {
  const [state, setState] = useState<ImageRefState>(() => initialImageState(ref));

  useEffect(() => {
    if (!ref) {
      setState({ status: 'missing' });
      return;
    }

    if (isDirectUrl(ref)) {
      setState({ status: 'ready', url: ref });
      return;
    }

    let cancelled = false;
    let created: string | null = null;

    // Reset when switching references so a stale image is not shown under a new
    // one while its bytes load.
    setState({ status: 'loading' });

    void resolveImageRef(ref)
      .then((resolved) => {
        // Revoke immediately rather than storing it: the component is gone, so
        // nothing will ever render this URL.
        if (cancelled) {
          if (resolved?.owned) URL.revokeObjectURL(resolved.url);
          return;
        }
        if (!resolved) {
          setState({ status: 'missing' });
          return;
        }
        if (resolved.owned) created = resolved.url;
        setState({ status: 'ready', url: resolved.url });
      })
      .catch(() => {
        if (!cancelled) setState({ status: 'error' });
      });

    return () => {
      cancelled = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [ref]);

  return state;
}
