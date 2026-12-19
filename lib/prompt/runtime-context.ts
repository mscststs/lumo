/**
 * Runtime context — the facts that change every turn.
 *
 * Two things the model cannot infer and previously had to pay a tool call for:
 *
 *  - **The active tab.** Without it "summarize this page" starts with
 *    `browser_tabs list`, or worse with a guessed `tabId` that acts on whichever
 *    tab happens to be active when the request lands. `lib/page-context.ts`
 *    already hands the model a `tabId` for right-click quick actions; this is the
 *    same fact for every ordinary message.
 *  - **The current time.** Kept out of the user's prompt on purpose. It used to
 *    be prepended by `resolveSystemPrompt`, which meant the conversation snapshot
 *    froze the timestamp of the *first* message and every later turn was told
 *    that time had stopped. It is now derived per request, and the prompt
 *    snapshot stays byte-identical across turns.
 *
 * It does **not** live in the system prompt: the clock and the active tab change
 * every turn, and a system prompt leads the request — a differing byte there
 * breaks the provider prefix cache for the entire conversation that follows it.
 * It rides on the tail of the newest user message instead (see
 * `runAgentLoop`), leaving the system prompt and all stored history
 * byte-identical between turns. That is what lets a follow-up question reuse the
 * cached prefix of every earlier turn.
 */

interface ActiveTabInfo {
  id: number;
  title?: string;
  url?: string;
}

interface RuntimeContext {
  /** Local time to report, or `undefined` when the user turned it off. */
  now?: Date;
  tab?: ActiveTabInfo;
}

const MAX_TITLE_CHARS = 120;
const MAX_URL_CHARS = 300;

function clip(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}

/** `YYYY-MM-DD HH:mm:ss` in local time — the format the prompt always used. */
export function formatTimestamp(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

/**
 * The active tab of the window the user is looking at.
 *
 * Fails silently: a page without `tabs` permission, a background context, or the
 * node test environment all just mean "no tab to report", which must never fail
 * a turn.
 */
async function readActiveTab(): Promise<ActiveTabInfo | undefined> {
  try {
    if (typeof chrome === 'undefined' || !chrome.tabs?.query) return undefined;
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tab ? toActiveTabInfo(tab) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One tab by id.
 *
 * The reader a tab-scoped panel must use: its conversation is bound to a tab, so
 * "the page I am talking about" is that tab even when the user is looking at
 * another one — and even when another window has focus, which
 * `readActiveTab`'s `lastFocusedWindow` query would report instead.
 */
export async function readTab(tabId: number): Promise<ActiveTabInfo | undefined> {
  try {
    if (typeof chrome === 'undefined' || !chrome.tabs?.get) return undefined;
    return toActiveTabInfo(await chrome.tabs.get(tabId));
  } catch {
    // A closed tab means there is no page to report, not a failed turn.
    return undefined;
  }
}

function toActiveTabInfo(tab: chrome.tabs.Tab): ActiveTabInfo | undefined {
  if (!tab.id) return undefined;
  return {
    id: tab.id,
    ...(tab.title ? { title: clip(tab.title, MAX_TITLE_CHARS) } : {}),
    ...(tab.url ? { url: clip(tab.url, MAX_URL_CHARS) } : {}),
  };
}

/**
 * Render the section, or `undefined` when there is nothing to report.
 *
 * Markdown list items, matching the shape of every other derived section. The
 * `tabId` default is documented once in the capability index; repeating the
 * "pass tabId …" reminder here cost tokens on every turn.
 */
export function formatRuntimeContext(context: RuntimeContext): string | undefined {
  const lines: string[] = [];
  if (context.now) lines.push(`- CurrentTime: ${formatTimestamp(context.now)}`);
  const tab = context.tab;
  if (tab) {
    const label = [tab.title, tab.url].filter(Boolean).join(' — ');
    lines.push(`- Active tab: ${tab.id}${label ? ` — ${label}` : ''}`);
  }
  if (lines.length === 0) return undefined;
  return `## Runtime context\n${lines.join('\n')}`;
}

interface TurnRuntimeInput {
  /** Whether to report the clock. */
  injectCurrentTime: boolean;
  /** Clock override, for tests and callers that already read the time. */
  now?: Date;
  /** Tab reader override. Defaults to the active tab of the focused window. */
  readTab?: () => Promise<ActiveTabInfo | undefined>;
}

/**
 * The volatile facts for one turn, rendered for the request tail.
 *
 * Returns `undefined` when there is nothing to say, so the caller appends
 * nothing rather than an empty heading.
 */
export async function buildTurnRuntimeContext(
  input: TurnRuntimeInput,
): Promise<string | undefined> {
  const tab = await (input.readTab ?? readActiveTab)();
  return formatRuntimeContext({
    ...(input.injectCurrentTime ? { now: input.now ?? new Date() } : {}),
    ...(tab ? { tab } : {}),
  });
}
