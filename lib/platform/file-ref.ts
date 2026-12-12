/**
 * Sentinel URL scheme for images whose bytes live in the shared file library.
 *
 * The file library is the one place a path means something: `file_read` takes
 * the same path, `mcp call` and the shell spell it the same way, and a
 * conversation that carries a reference can therefore be *re-opened* by a model
 * instead of only displayed. Keeping that reference in the transcript — rather
 * than a base64 copy of the bytes next to the file — is what makes one image one
 * stored thing.
 *
 * The payload is the path the model reads: an absolute VFS path such as
 * `/tmp/attach-1758000000000-1.png`. Absolute because both shell engines mount
 * the library at a place where that spelling resolves (`just-bash`'s `/` is the
 * library, the Linux VM binds the library's `tmp/` at `/tmp`), and because a
 * path a model reads in the prompt is a path it will type back into `file_read`.
 *
 * Kept in its own module, free of any storage dependency, so the prompt
 * projection can recognise a reference without importing the file library — the
 * same reason `blob-ref.ts` exists.
 */

const FILE_URL_SCHEME = 'lumo-file:';

/** Build the sentinel URL for a library path. */
export function fileRef(path: string): string {
  return `${FILE_URL_SCHEME}${path}`;
}

/** Read the library path out of a sentinel URL, or `undefined` if it is not one. */
export function parseFileRef(url: unknown): string | undefined {
  if (typeof url !== 'string' || !url.startsWith(FILE_URL_SCHEME)) return undefined;
  const path = url.slice(FILE_URL_SCHEME.length);
  return path.length > 0 ? path : undefined;
}
