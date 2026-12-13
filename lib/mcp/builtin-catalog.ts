/**
 * The built-in tool catalog: the one list of what this build ships.
 *
 * Three surfaces read it, and each takes a different field:
 *
 *  - `capability-index.ts` prints every server id and every tool name into the
 *    system prompt on every turn, with `note` where a name alone would not
 *    settle what the tool does.
 *  - `mcp describe <tool>` prints the tool's `returns` line above its schema.
 *  - `server-labels.ts` resolves the localized name and description key.
 *
 * They used to be three hand-written lists, and they drifted: the settings page
 * described `devtools-advanced` with an accessibility tree and a full-page
 * screenshot, neither of which that server has, while the capability index listed
 * tools the shell had made redundant. A tool that exists in code but not here, or
 * here but not in code, now fails `tests/prompt-injection.test.ts` instead of
 * reaching the model as a wrong sentence.
 *
 * A row describes a tool the model can reach. Since the shell replaced the flat
 * tool list that is every tool this build ships: the model's own four (`sh` plus
 * the three file tools `lib/shell/tool.ts` picks out by name), and everything a
 * script calls through `mcp call <tool>`.
 */

/** Built-in server id. Registration order, settings order and index order. */
export type BuiltinServerId =
  | 'browser'
  | 'page-interact'
  | 'network-monitor'
  | 'devtools-advanced'
  | 'file';

interface BuiltinToolSpec {
  name: string;
  /** What the tool is for, when its name alone would not settle it. */
  note?: string;
  /** Return shape in one line; `mcp describe` prints it above the schema. */
  returns: string;
}

interface BuiltinServerSpec {
  /**
   * Key under `options.mcp.builtinServers`.
   *
   * Ids are kebab-case and keys are camelCase, so this is stated rather than
   * derived: an implicit transform would silently fall back to the server's
   * English name the first time an id and a key disagreed.
   */
  labelKey: string;
  tools: readonly BuiltinToolSpec[];
}

export const BUILTIN_CATALOG: Readonly<Record<BuiltinServerId, BuiltinServerSpec>> = {
  browser: {
    labelKey: 'browser',
    tools: [
      {
        name: 'browser_tabs',
        note: 'list/create/close/update/move/group',
        returns: 'json tabs[] (list), a tab, or {success, closedTabId}',
      },
      {
        name: 'browser_navigate',
        note: 'goto/back/forward',
        returns:
          'json {url, title, status} (goto) or {success, tabId, url, title} (back/forward)',
      },
      {
        name: 'browser_windows',
        returns: 'json windows[] (list), a window, or {success, closedWindowId}',
      },
      { name: 'browser_bookmarks', returns: 'json bookmarks[] or {success, deletedId}' },
      { name: 'browser_history', returns: 'json items[] or {success, deletedUrl}' },
      { name: 'browser_cookies', returns: 'json cookies[] or {success, name}' },
      { name: 'browser_downloads', returns: 'json downloads[] or {success, downloadId}' },
    ],
  },
  'page-interact': {
    labelKey: 'pageInteract',
    tools: [
      {
        name: 'page_read',
        note: 'page as markdown',
        returns:
          'json {url, title, byline, excerpt, lang, markdown, limit{totalChars, returnedChars, offset, truncated}}',
      },
      {
        name: 'page_snapshot',
        note: 'accessibility tree with refs',
        returns:
          'json {url, title, snapshot, refCount, limit{truncated}}; with filter: {matches, totalMatches}',
      },
      { name: 'page_click', returns: 'json {success, tag, text} or {error}' },
      {
        name: 'page_fill',
        returns: 'json {success, filledValue | selectedValue | checked} or {error}',
      },
      { name: 'page_keyboard', returns: 'json {success, typed | key} or {error}' },
      { name: 'page_wait', returns: 'json {success, condition, elapsed} or {error, timeout}' },
      {
        name: 'page_evaluate',
        returns: 'json {success, result} or {success: false, error}',
      },
      { name: 'page_screenshot', returns: 'image, with a one-line text caption' },
      {
        name: 'page_list_frames',
        returns: 'json {frames[{frameId, parentFrameId, url, frameType}], total}',
      },
    ],
  },
  'network-monitor': {
    labelKey: 'networkMonitor',
    tools: [
      {
        name: 'network_requests',
        note: 'list/get/clear',
        returns:
          'json {total, returned, requests[]} (list), a request (get), or {success, clearedCount} (clear)',
      },
      {
        name: 'network_rules',
        note: 'block/redirect/headers',
        returns: 'json {count, rules[]} (list) or {success, ruleId | removedRuleId | removedCount}',
      },
    ],
  },
  'devtools-advanced': {
    labelKey: 'devtoolsAdvanced',
    tools: [
      {
        name: 'debug_session',
        note: 'attach/detach',
        returns: 'json {success, tabId, message?}',
      },
      { name: 'debug_input', returns: 'json {success, ...} (fields depend on the action)' },
      {
        name: 'debug_emulate',
        returns: 'json {success, viewport | conditions | location | emulatedFeatures}',
      },
      { name: 'debug_console', returns: 'json {total, returned, messages[]}' },
    ],
  },
  file: {
    labelKey: 'file',
    tools: [
      {
        name: 'file_read',
        returns:
          'json {name, mimeType, size, content, limit{truncated}} or an image with a one-line caption',
      },
      {
        name: 'file_write',
        returns: 'json {success, name, mimeType, size, createdAt, updatedAt, previewUrl}',
      },
      {
        name: 'file_edit',
        returns: 'json {success, name, size, editsApplied, note?}',
      },
      {
        name: 'file_open_preview',
        returns: 'json {success, message, url}',
      },
      {
        name: 'file_download',
        returns: 'json {success, message, downloadId}',
      },
    ],
  },
};

/** Every built-in server id, in registration, settings and index order. */
export const BUILTIN_SERVER_IDS = Object.keys(BUILTIN_CATALOG) as readonly BuiltinServerId[];

/** A server's `name → returns` map, in the shape `describeTools` takes. */
export function builtinToolReturns(id: BuiltinServerId): Readonly<Record<string, string>> {
  return Object.fromEntries(BUILTIN_CATALOG[id].tools.map((tool) => [tool.name, tool.returns]));
}
