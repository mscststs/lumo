/**
 * Turning a flat list of stored paths into the rows the file list shows.
 *
 * `fileStorage.listFiles()` answers with one entry per path, newest first. That
 * is the right answer to "what do I have", but the wrong shape to read: a skill
 * is ten files under `skills/pdf-tools/`, and a skill with references is three
 * levels deep. The list therefore builds a tree from the path prefixes, so a
 * nested directory reads as a nested row instead of as a sibling that happens to
 * share the same prefix.
 *
 * Split from the component because it is the part worth testing: the ordering
 * rules (documents first, capabilities after, loose files last) and the search
 * semantics are decisions, not markup.
 */
import { baseName, isSystemPath, type FileMetadata } from '@/lib/files/storage';

export interface FolderNode {
  type: 'folder';
  /** Directory path, with a trailing slash. */
  prefix: string;
  /** This directory's own segment, e.g. `references` — not the whole path. */
  name: string;
  /** Nesting level; root entries are `0`. */
  depth: number;
  /** Immediate subdirectories and files, folders first, then files by name. */
  children: FileTreeNode[];
  /** Every file below this directory, at any depth. Deleting or zipping the
   *  folder acts on exactly this set, so it is stored rather than re-collected. */
  files: FileMetadata[];
  totalSize: number;
  /** True for extension-owned areas such as `skills/`. */
  system: boolean;
}

export interface FileNode {
  type: 'file';
  file: FileMetadata;
  /** Nesting level of the directory that holds it; root files are `0`. */
  depth: number;
}

export type FileTreeNode = FolderNode | FileNode;

/** Accumulator used while walking paths; only directories exist as nodes. */
interface DirNode {
  prefix: string;
  dirs: Map<string, DirNode>;
  files: FileMetadata[];
}

function emptyDir(prefix: string): DirNode {
  return { prefix, dirs: new Map(), files: [] };
}

/**
 * Walk a stored path into the accumulator, creating every ancestor directory on
 * the way down. Names are already normalised (`normalizeFilePath`), so a segment
 * is never empty and never `..`.
 */
function insertPath(root: DirNode, file: FileMetadata): void {
  const segments = file.name.split('/');
  let current = root;
  // The last segment is the file itself; the ones before it are directories.
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index]!;
    let next = current.dirs.get(segment);
    if (!next) {
      next = emptyDir(`${current.prefix}${segment}/`);
      current.dirs.set(segment, next);
    }
    current = next;
  }
  current.files.push(file);
}

/** Every file below a set of already-built nodes. */
function collectFiles(nodes: FileTreeNode[]): FileMetadata[] {
  return nodes.flatMap((node) => (node.type === 'file' ? [node.file] : node.files));
}

/**
 * Nodes for one directory: folders first, then its own files, both by name.
 *
 * An ordinary directory holding exactly one file collapses into that file at the
 * directory's own level — `notes/report.md` is one document, not a folder the
 * user has to open. A system directory never collapses (a skill shipping only
 * its `SKILL.md` must read as one skill), and a directory that branches, however
 * little, keeps its structure.
 *
 * A collapsed file's displayed name is resolved by the renderer against the
 * *parent* prefix, so it keeps the relative path (`notes/report.md`) that says
 * where it actually lives.
 */
function buildNodes(dir: DirNode, depth: number): FileTreeNode[] {
  const folders: FolderNode[] = [...dir.dirs.values()]
    .map((child) => {
      const children = buildNodes(child, depth + 1);
      const files = collectFiles(children);
      return {
        type: 'folder' as const,
        prefix: child.prefix,
        name: baseName(child.prefix),
        depth,
        children,
        files,
        totalSize: files.reduce((sum, file) => sum + file.size, 0),
        system: isSystemPath(child.prefix),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  const nodes: FileTreeNode[] = [];
  for (const folder of folders) {
    const onlyChild = folder.children[0];
    if (!folder.system && folder.children.length === 1 && onlyChild?.type === 'file') {
      nodes.push({ type: 'file', file: onlyChild.file, depth });
      continue;
    }
    nodes.push(folder);
  }

  for (const file of [...dir.files].sort((a, b) => a.name.localeCompare(b.name))) {
    nodes.push({ type: 'file', file, depth });
  }

  return nodes;
}

/**
 * The file list as a tree of path prefixes.
 *
 * Root ordering is deliberate. A system directory (`skills/`) is a capability
 * the user manages on the Skills tab, so it sorts *after* the documents that
 * share the root; loose files are the leftovers and go last, newest first.
 */
export function buildFileTree(files: FileMetadata[]): FileTreeNode[] {
  const root = emptyDir('');
  for (const file of files) insertPath(root, file);

  const nodes = buildNodes(root, 0);
  return [
    ...nodes
      .filter((node): node is FolderNode => node.type === 'folder')
      .sort((a, b) => {
        if (a.system !== b.system) return a.system ? 1 : -1;
        return a.prefix.localeCompare(b.prefix);
      }),
    ...nodes
      .filter((node): node is FileNode => node.type === 'file')
      .sort((a, b) => b.file.createdAt - a.file.createdAt),
  ];
}

/** Columns the files view can be sorted by. Source is a label, not a value. */
export type FileSortKey = 'name' | 'type' | 'size' | 'createdAt';

type SortDirection = 'asc' | 'desc';

export interface FileSort {
  key: FileSortKey;
  direction: SortDirection;
}

/**
 * First click per column lands on the direction that makes the column useful:
 * names A→Z, sizes largest-first, dates newest-first.
 */
const FIRST_DIRECTION: Record<FileSortKey, SortDirection> = {
  name: 'asc',
  type: 'asc',
  size: 'desc',
  createdAt: 'desc',
};

/**
 * The three-state header cycle: first click sorts, second reverses, third
 * returns to the list's own default order. Clicking a new column starts that
 * column's cycle instead of carrying the old direction over.
 */
export function nextFileSort(current: FileSort | null, key: FileSortKey): FileSort | null {
  const first = FIRST_DIRECTION[key];
  if (!current || current.key !== key) return { key, direction: first };
  if (current.direction !== first) return null;
  return { key, direction: first === 'asc' ? 'desc' : 'asc' };
}

/**
 * A folder has no single timestamp of its own; its newest file stands for it, so
 * sorting by date moves a folder the way its latest content moved.
 */
function sortedAt(files: FileMetadata[]): number {
  return files.reduce((latest, file) => Math.max(latest, file.createdAt), 0);
}

/**
 * Short, language-neutral type label: the extension in upper case (`MD`, `PNG`,
 * `PDF`), falling back to the MIME subtype for extensionless files. File
 * extensions are universal across locales, so no per-language dictionary is
 * needed for what is a column of tags rather than prose.
 */
export function fileTypeLabel(file: Pick<FileMetadata, 'name' | 'mimeType'>): string {
  const base = baseName(file.name);
  const dot = base.lastIndexOf('.');
  if (dot > 0 && dot < base.length - 1) return base.slice(dot + 1).toUpperCase();
  const subtype = file.mimeType.split('/')[1];
  return subtype ? subtype.toUpperCase() : '—';
}

function nodeTypeLabel(node: FileTreeNode): string {
  // Folders are all the same type; their names settle the order.
  return node.type === 'folder' ? '' : fileTypeLabel(node.file);
}

function nodeName(node: FileTreeNode): string {
  // A collapsed single-file directory is drawn as the file at the directory's
  // level with its full path (`notes/report.md`), so its full path is its name.
  return node.type === 'folder' ? node.name : node.file.name;
}

function nodeSize(node: FileTreeNode): number {
  return node.type === 'folder' ? node.totalSize : node.file.size;
}

function nodeCreatedAt(node: FileTreeNode): number {
  return node.type === 'folder' ? sortedAt(node.files) : node.file.createdAt;
}

/**
 * Directories stay above files at every level — sorting reorders siblings, it
 * does not interleave a folder with the files it contains. At the root the
 * system directory (`skills/`) keeps its place after ordinary folders: it is a
 * different kind of row, and sorting by name must not bury it mid-list.
 */
function groupRank(node: FileTreeNode, root: boolean): number {
  if (node.type === 'file') return 2;
  if (root && node.system) return 1;
  return 0;
}

function compareNodes(a: FileTreeNode, b: FileTreeNode, sort: FileSort): number {
  let primary = 0;
  if (sort.key === 'name') primary = nodeName(a).localeCompare(nodeName(b));
  else if (sort.key === 'type') primary = nodeTypeLabel(a).localeCompare(nodeTypeLabel(b));
  else if (sort.key === 'size') primary = nodeSize(a) - nodeSize(b);
  else primary = nodeCreatedAt(a) - nodeCreatedAt(b);

  const directed = sort.direction === 'asc' ? primary : -primary;
  // Ties resolve by name so equal sizes or dates never shuffle on a refresh.
  return directed !== 0 ? directed : nodeName(a).localeCompare(nodeName(b));
}

function sortChildren(nodes: FileTreeNode[], sort: FileSort, root: boolean): FileTreeNode[] {
  return nodes
    .map((node) =>
      node.type === 'folder'
        ? { ...node, children: sortChildren(node.children, sort, false) }
        : node,
    )
    .sort((a, b) => {
      const rank = groupRank(a, root) - groupRank(b, root);
      return rank !== 0 ? rank : compareNodes(a, b, sort);
    });
}

/**
 * Apply the user's column sort to an already-built tree.
 *
 * `null` returns the tree untouched: the default order (system folder last,
 * loose files newest-first) is a decision of `buildFileTree`, and "no sort"
 * must restore it rather than invent a fourth ordering.
 */
export function sortFileTree(
  nodes: FileTreeNode[],
  sort: FileSort | null,
  root = true,
): FileTreeNode[] {
  if (!sort) return nodes;
  return sortChildren(nodes, sort, root);
}

/**
 * Filter by a search query, before building the tree.
 *
 * The query is matched against the path and against the conversation title, so
 * "quarterly report" finds the document and its filename at once. Filtering the
 * flat list keeps folder totals honest: a group shows the size of what survived
 * the search rather than the size of the whole directory.
 */
export function filterFiles(
  files: FileMetadata[],
  query: string,
  conversationTitle: (conversationId?: string) => string | null,
): FileMetadata[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return files;

  return files.filter((file) => {
    if (file.name.toLowerCase().includes(needle)) return true;
    const title = conversationTitle(file.conversationId);
    return title !== null && title.toLowerCase().includes(needle);
  });
}
