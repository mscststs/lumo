/**
 * What a file dropped from the operating system — or picked from the composer's
 * attach button — becomes.
 *
 * Two surfaces accept such a file — the side panel (`ChatPanel`) and the options
 * page file manager — and they must agree on the answer, so the decision lives
 * here rather than in either of them.
 *
 * ## Everything is stored
 *
 * A stored file is something the model can read through `file_read` and the user
 * can read through the preview tab, and a file the agent produced itself is
 * stored by `file_write`. An upload is the same kind of thing, so it is stored
 * the same way whatever its type: a `.pdf` or a `.zip` is as storable as a
 * `.md`, and keeps its name for a later rename, a download, or a programmatic
 * caller that opens it as data.
 *
 * What the bytes can *become* is a read-time question, not an upload-time one:
 * `file_read` returns text for text, an image part for an image a model can see,
 * and a plain "binary" report otherwise; the preview tab renders what it can and
 * offers the download when it cannot. Filtering at the drop instead is how a
 * file ends up nowhere with no explanation — the one outcome a user cannot act
 * on.
 *
 * ## Images are also message attachments
 *
 * An image is the one kind of file that is also *about* a message, so it is
 * written by `lib/files/attachment.ts` as the composer takes it (pasted, dropped
 * or picked) rather than imported here: the message then holds the path, and the
 * bytes are read back when a turn needs them. This module still classifies them
 * (`isDroppedImage`) so the caller can route an image down that path, and it
 * still stores every other type itself.
 *
 * Whether the current model can *see* an image is decided where the prompt is
 * projected (`lib/ai/prompt-images.ts`), which turns the image into a text
 * placeholder for a model without vision — the path survives either way, so an
 * upload never has to guess.
 *
 * ## Failures are silent
 *
 * A file that cannot be written simply does not appear; the error is logged
 * against its name. There is no message, because a library that is one file
 * shorter is not something to interrupt a turn for.
 */
import { fileStorage, getPreviewCategory, inferMimeType } from '@/lib/files/storage';

/** The only two properties classification needs; a `Blob` plus a path satisfies it. */
interface DroppedFileLike {
  name: string;
  type: string;
}

/**
 * The MIME type to treat a picked file as.
 *
 * The extension map wins over the browser's own `File.type`, which sounds
 * backwards until you drop a `.ts` file: Chrome reports `video/mp2t` for it, and
 * `.vue`/`.svelte` come through as an empty string. Trusting `File.type` would
 * therefore describe ordinary source files as video. `File.type` is still the
 * better answer for extensions the map has never heard of (`.log` arrives as
 * `text/plain`), so it is the fallback rather than the primary.
 */
export function resolveDroppedMimeType(file: DroppedFileLike): string {
  const fromName = inferMimeType(file.name);
  if (fromName !== 'application/octet-stream') return fromName;
  return file.type || 'application/octet-stream';
}

/**
 * Whether a picked file is an image.
 *
 * The three-way split `getPreviewCategory` makes is asked one question here:
 * an image is the one kind of file that travels as its own message attachment
 * (a stored file plus a path in the message), so it is the only kind whose path
 * through this module is different. "Renderable as text" no longer decides
 * whether a file is worth storing — that was the old policy, and it is why a
 * `.pdf` used to vanish.
 */
export function isDroppedImage(file: DroppedFileLike): boolean {
  return getPreviewCategory(resolveDroppedMimeType(file)) === 'image';
}

/** Whether a drag carries files from outside the browser. */
export function hasOsFiles(dataTransfer: DataTransfer): boolean {
  return Array.from(dataTransfer.types).includes('Files');
}

/**
 * Splits a stored-file name into the parts a rename has to keep.
 *
 * The directory prefix matters because names like `notes/report.md` are how this
 * app models folders (see `buildFileTree`), and the extension matters
 * because it is what `inferMimeType` reads back on the next load.
 */
function splitFileName(name: string): { dir: string; stem: string; ext: string } {
  const lastSlash = name.lastIndexOf('/');
  const dir = lastSlash >= 0 ? name.slice(0, lastSlash + 1) : '';
  const base = name.slice(dir.length);
  const lastDot = base.lastIndexOf('.');
  // A leading dot is part of the name (`.gitignore`), not an extension.
  if (lastDot <= 0) return { dir, stem: base, ext: '' };
  return { dir, stem: base.slice(0, lastDot), ext: base.slice(lastDot) };
}

/**
 * A name that is free to write, derived from `name`.
 *
 * `fileStorage.writeFile` is a keyed `put`, so importing a file the agent had
 * already produced would silently replace its contents — the user drags in their
 * own `report.md` and the generated one is gone, with the row in the table
 * looking untouched. An import is always a new file, so it takes a new name
 * instead: `report.md` → `report (1).md`.
 */
export async function uniqueFileName(name: string): Promise<string> {
  if (!(await fileStorage.exists(name))) return name;

  const { dir, stem, ext } = splitFileName(name);
  for (let n = 1; ; n += 1) {
    const candidate = `${dir}${stem} (${n})${ext}`;
    if (!(await fileStorage.exists(candidate))) return candidate;
  }
}

/**
 * Stores every file in `files`.
 *
 * Returns the names actually written, in the order they were picked, so the
 * caller can reference them — these are the deduplicated names, not the names on
 * disk.
 *
 * `conversationId` is what associates a file with the chat it was dropped into.
 * Omitting it is meaningful rather than a gap: the options page has no
 * conversation, and neither does a side panel with no chat open, and both should
 * read as "Manual / Unknown" in the source column.
 */
export async function importFiles(
  files: FileList | File[],
  options?: { conversationId?: string },
): Promise<string[]> {
  return importFileEntries(
    Array.from(files).map((file) => ({ name: file.name, file })),
    options,
  );
}

/**
 * Import blobs under explicit names.
 *
 * Separate from `importFiles` because a dropped *directory* has paths but no
 * `File` objects with those names (see `lib/skills/import/browser.ts`), and a
 * skill package has bytes whose origin path is the only name worth keeping.
 * Creating a `File` just to satisfy the type would copy nothing but would hide
 * that fact; naming the real input is honest.
 *
 * No type is refused: the write path already reconciles a declared MIME type
 * with the bytes (`resolveStoredMimeType`), and an unknown type is stored as
 * `application/octet-stream` rather than dropped.
 */
export async function importFileEntries(
  entries: ReadonlyArray<{ name: string; file: Blob }>,
  options?: { conversationId?: string },
): Promise<string[]> {
  const written: string[] = [];

  // Sequential on purpose: `uniqueFileName` probes storage, so two files with
  // the same name in one drop would otherwise both be handed the same free name
  // and the second would overwrite the first.
  for (const entry of entries) {
    const file = entry.file;
    const mimeType = resolveDroppedMimeType({ name: entry.name, type: file.type });
    // An entry that already carries a path keeps it (a dropped directory), a
    // bare file name gets one only if the caller supplied one.
    const name = await uniqueFileName(entry.name);
    // Re-typed rather than stored as-is, so the blob the preview tab reads back
    // carries the same MIME type as the metadata — a `.ts` file must not be a
    // `video/mp2t` blob described as `text/typescript`.
    const blob = file.type === mimeType ? file : file.slice(0, file.size, mimeType);
    try {
      await fileStorage.writeFile(name, blob, {
        mimeType,
        conversationId: options?.conversationId,
      });
      written.push(name);
    } catch (err) {
      // One unwritable file must not abandon the rest of the drop.
      console.error('Failed to import file:', entry.name, err);
    }
  }

  return written;
}
