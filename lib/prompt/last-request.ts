/**
 * The request a turn actually sent, kept for the debug view.
 *
 * `Conversation.systemPrompt` is the *snapshot*: the user's own identity text,
 * the one part of a turn that is stored. Everything else — rules, capability
 * index, programmatic strategy, skills index, runtime context — is derived per
 * request and exists only for the length of that request. That is the right
 * runtime design and the wrong debugging story: the debug page could only ever
 * show the snapshot, so a prompt regression was invisible to everyone except the
 * model.
 *
 * `7eb7130` is the cost of that gap: the capability index lost its runnable
 * `mcp call` examples to save 21% of the prompt, and nothing in the app could
 * show the difference. Tests now pin the behaviour (`tests/prompt-injection`);
 * this record is what lets a human see the prompt that produced it.
 *
 * Session storage, deliberately:
 *
 *  - the prompt carries page titles and URLs, so it must not reach `local`,
 *    which is what backups and exports read;
 *  - it is diagnostic, so it must not outlive the browser session;
 *  - one write per turn is nothing next to the model call it describes.
 */

const KEY = 'lumo:lastTurnRequest';

/** Conversations kept, newest first — a window with two panels stays covered. */
const KEEP = 4;

/**
 * Characters kept. A real prompt is ~3k; the ceiling exists only so a
 * pathological skills index cannot fill the session quota.
 */
const MAX_SYSTEM_CHARS = 32_000;

export interface TurnRequest {
  conversationId: string;
  /** When the request was built. */
  at: number;
  /** Whether programmatic mode replaced the flat tool list. */
  programmatic: boolean;
  /** The assembled system prompt, verbatim. */
  system: string;
  /** Names of the tools declared to the model for this request. */
  tools: string[];
}

/**
 * Session storage, or `undefined` where there is none.
 *
 * The node test environment, a content script and a page without the storage
 * permission all land here; recording is diagnostics and must never fail a turn.
 */
function sessionArea(): chrome.storage.StorageArea | undefined {
  try {
    if (typeof chrome === 'undefined') return undefined;
    return chrome.storage?.session;
  } catch {
    return undefined;
  }
}

/** Reads are defensive: a malformed record is dropped, not thrown. */
function parse(value: unknown): TurnRequest[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is TurnRequest => {
    if (!entry || typeof entry !== 'object') return false;
    const candidate = entry as Partial<TurnRequest>;
    return (
      typeof candidate.conversationId === 'string' &&
      typeof candidate.at === 'number' &&
      typeof candidate.system === 'string' &&
      Array.isArray(candidate.tools)
    );
  });
}

async function readAll(area: chrome.storage.StorageArea): Promise<TurnRequest[]> {
  try {
    const result = await area.get(KEY);
    return parse(result[KEY]);
  } catch {
    return [];
  }
}

/**
 * Writes are serialized through one promise chain.
 *
 * Two panels can finish a turn at the same moment, and a read-modify-write that
 * interleaves would silently drop one of them — the one diagnostic you would
 * want is the one that disappeared.
 */
let writing: Promise<void> = Promise.resolve();

/** Remember the request this turn sent. Never throws. */
export function recordTurnRequest(entry: TurnRequest): Promise<void> {
  const area = sessionArea();
  if (!area) return Promise.resolve();

  const record: TurnRequest = {
    ...entry,
    system:
      entry.system.length > MAX_SYSTEM_CHARS
        ? entry.system.slice(0, MAX_SYSTEM_CHARS)
        : entry.system,
  };

  writing = writing
    .then(async () => {
      const kept = (await readAll(area)).filter(
        (item) => item.conversationId !== record.conversationId,
      );
      const next = [record, ...kept].sort((a, b) => b.at - a.at).slice(0, KEEP);
      await area.set({ [KEY]: next });
    })
    .catch(() => undefined);
  return writing;
}

/** The request the last turn of a conversation sent, if this session saw it. */
export async function readTurnRequest(
  conversationId: string | undefined,
): Promise<TurnRequest | undefined> {
  if (!conversationId) return undefined;
  const area = sessionArea();
  if (!area) return undefined;
  const stored = await readAll(area);
  return stored.find((entry) => entry.conversationId === conversationId);
}

/** The storage key the debug page watches for a live update. */
export const TURN_REQUEST_KEY = KEY;
