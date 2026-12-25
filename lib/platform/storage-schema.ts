/**
 * Declarative Storage Schema Registry
 *
 * All chrome.storage keys are declared here with metadata.
 * The `exportable` flag controls whether a key is included in config
 * import/export — new settings only need to be added to this registry
 * and they will automatically be covered by export/import.
 *
 * Adding a new setting:
 * 1. Define its type in `StorageSchema` interface
 * 2. Add a `StorageFieldDef` entry in `STORAGE_FIELDS`
 * 3. Done — export/import/watch types all derive from this file.
 *
 * ## What belongs here
 *
 * `chrome.storage.local` is capped at 10 MB (the `unlimitedStorage` permission
 * is deliberately not requested) and serialises a whole key on every write, so
 * this area is reserved for values that are **bounded in size** and need
 * `onChanged` to reach other extension contexts — settings, selections and
 * pointers.
 *
 * Data that grows with use must not live here. Chat history used to, under a
 * single `conversations` key, which exhausted the quota and made every
 * subsequent write throw `Resource::kQuotaBytes quota exceeded`. It now lives in
 * IndexedDB (`lib/conversation/chat-db.ts`); `conversationsRevision` below is the
 * bounded counter that replaces it as the change-broadcast channel.
 */

import type {
  ProviderConfig,
  UISettings,
  SystemPromptSettings,
  OcrSettings,
} from '@/types';
import { DEFAULT_OCR_SETTINGS } from '@/lib/ai/ocr-types';
import type { McpSettings } from '@/lib/mcp/types';
import {
  normalizeProtocolEras,
  type McpProtocolEras,
} from '@/lib/mcp/protocol-era';
import {
  normalizeOAuthCredentials,
  type McpOAuthCredentialMap,
} from '@/lib/mcp/oauth/types';
import { DEFAULT_MCP_SETTINGS, normalizeMcpSettings } from '@/lib/mcp/settings';
import { normalizeProvider } from '@/lib/ai/provider-type';
import { DEFAULT_SYSTEM_PROMPT_SETTINGS } from '@/lib/prompt/system-prompt';
import {
  DEFAULT_SYSTEM_DARK_THEME,
  DEFAULT_THEME,
  normalizeSystemDarkTheme,
  normalizeTheme,
} from '@/lib/platform/theme-registry';
import { DEFAULT_FONT_SIZE, normalizeFontSize } from '@/lib/platform/font-size-registry';
import { normalizePasteThreshold, DEFAULT_PASTE_THRESHOLD } from '@/lib/settings/paste-threshold';
import { normalizeMaxSteps, DEFAULT_MAX_STEPS } from '@/lib/settings/max-steps';
import {
  DEFAULT_COMPACTION_SETTINGS,
  normalizeCompactionSettings,
} from '@/lib/ai/compaction';
import {
  DEFAULT_COMMAND_SETTINGS,
  normalizeCommandSettings,
  type CommandSettings,
} from '@/lib/prompt/slash-commands';
import {
  DEFAULT_MENTION_SETTINGS,
  normalizeMentionSettings,
  type MentionSettings,
} from '@/lib/prompt/mention-commands';
import {
  DEFAULT_PANEL_LAYOUT,
  normalizeOrder,
  type PanelLayout,
} from '@/lib/platform/panel-order';
import {
  DEFAULT_TURN_NOTIFICATION,
  normalizeTurnNotification,
} from '@/lib/settings/turn-notification';
import { normalizeLanguage } from '@/i18n/locales';
import { DEFAULT_BUSY_SEND, normalizeBusySend } from '@/lib/settings/busy-send';
import {
  DEFAULT_CLOSE_PANEL_BEHAVIOR,
  normalizeClosePanelBehavior,
} from '@/lib/settings/close-panel';
import { DEFAULT_RUNNING_BADGE, normalizeRunningBadge } from '@/lib/settings/running-badge';
import {
  DEFAULT_PANEL_NEW_TAB_MODE,
  DEFAULT_PANEL_SCOPE_MODE,
  normalizePanelNewTabMode,
  normalizePanelScopeMode,
} from '@/lib/settings/panel-scope-mode';
import { DEFAULT_CHAT_SCROLL_MODE, normalizeChatScrollMode } from '@/lib/settings/chat-scroll';
import { DEFAULT_TAB_ATTACH_MODE, normalizeTabAttachMode } from '@/lib/settings/tab-attach';
import {
  DEFAULT_MESSAGE_TOOLBAR,
  normalizeMessageToolbar,
} from '@/lib/conversation/message-toolbar';

// ---------------------------------------------------------------------------
// 1. Schema: all possible storage keys and their value types
// ---------------------------------------------------------------------------

/**
 * The single source of truth for what lives in chrome.storage.local.
 * Every key used anywhere in the app MUST be listed here.
 *
 * Every value here is bounded — see the note at the top of this file.
 */
export interface StorageSchema {
  providers: ProviderConfig[];
  uiSettings: UISettings;
  currentConversationId: string | null;
  selectedModel: { providerId: string; modelId: string } | null;
  mcpSettings: McpSettings;
  /**
   * Learned MCP protocol era per endpoint origin (`lib/mcp/protocol-era.ts`).
   *
   * A runtime verdict, not a preference: the 2026-07-28 revision says the era
   * is a property of the server, so clients should cache it per origin and may
   * persist it. Persisting keeps every context (side panel, options, background)
   * from re-deriving it with a rejected request on every connect.
   */
  mcpProtocolEras: McpProtocolEras;
  /**
   * OAuth credentials per external MCP server (`lib/mcp/oauth/`).
   *
   * Runtime secrets, never configuration: a bearer token must not travel in an
   * exported bundle, and it is meaningless on another machine. Kept separate
   * from `mcpSettings` for exactly that reason.
   */
  mcpOAuthCredentials: McpOAuthCredentialMap;
  systemPrompt: SystemPromptSettings;
  /** OCR image-to-text settings for non-vision models. */
  ocrSettings: OcrSettings;
  /** Slash commands the composer recognises. See `lib/slash-commands.ts`. */
  commandSettings: CommandSettings;
  /** @ mention settings. See `lib/mention-commands.ts`. */
  mentionSettings: MentionSettings;
  /**
   * Bumped after every write to the conversation database.
   *
   * IndexedDB has no cross-context change event, so this counter is the signal
   * other contexts (a second side panel, the options page) watch to know they
   * should re-read. Only the counter crosses `chrome.storage`, never the data.
   */
  conversationsRevision: number;
  /**
   * Highest one-time data migration that has run in this profile.
   *
   * A runtime marker, not a setting: it is what lets a migration be *deleted*
   * once its version is three releases behind instead of staying on the startup
   * path forever. See `lib/platform/migrations.ts`.
   */
  migrationVersion: number;
  /**
   * Split view layout: which panels are open and, left to right, where they sit.
   *
   * The order *is* the layout — it carries both the panel count and each panel's
   * position, so there is no separate count to fall out of sync with it. Only the
   * user's intent is stored; how many panels actually fit is recomputed from the
   * side panel's width on every render, and a width-driven collapse deliberately
   * leaves this untouched so the layout returns when the window widens again.
   */
  splitViewLayout: PanelLayout;
  /**
   * The panels actually on screen right now, left to right.
   *
   * Distinct from `splitViewLayout` because the side panel may be too narrow to
   * fit everything the user asked for. Published by the side panel purely so
   * other contexts (the options page's chat debug view) can name a panel by the
   * position the user sees; nothing reads it back to drive layout.
   */
  splitViewVisible: PanelLayout;
}

// ---------------------------------------------------------------------------
// 2. Derived utility types (auto-generated from StorageSchema)
// ---------------------------------------------------------------------------

/** Union of all valid storage key strings */
export type StorageKey = keyof StorageSchema;

// ---------------------------------------------------------------------------
// 3. Field definition & registry
// ---------------------------------------------------------------------------

export interface StorageFieldDef<K extends StorageKey> {
  /** The chrome.storage.local key name */
  key: K;
  /** Default value when nothing is stored */
  defaultValue: StorageSchema[K];
  /**
   * Whether this field should be included in config export/import.
   * Set to `false` for runtime/ephemeral data (e.g. conversations).
   */
  exportable: boolean;
  /**
   * Optional migration/normalization function applied on read AND on import.
   * Use this for backwards-compat transforms (e.g. provider type migration).
   */
  normalize?: (raw: StorageSchema[K]) => StorageSchema[K];
}

// ---------------------------------------------------------------------------
// 4. The registry — THE place to add new settings
// ---------------------------------------------------------------------------

/**
 * The pre-split setting. Kept as a read-only legacy probe: a config exported
 * by an older build still carries it, and both new visibilities inherit it.
 */
function legacyMetricsHidden(raw: UISettings): boolean {
  return (raw as unknown as { showStepMetrics?: unknown }).showStepMetrics === false;
}

/** Only an explicit `'hidden'` disables a metric; anything else keeps the default. */
function normalizeMetricVisibility(
  value: unknown,
  legacyHidden: boolean,
): UISettings['ttftVisibility'] {
  if (value === 'hidden') return 'hidden';
  if (value === 'streaming') return 'streaming';
  return legacyHidden ? 'hidden' : 'streaming';
}

/** What a fresh install gets; also the baseline test fixtures build on. */
export const DEFAULT_UI_SETTINGS: UISettings = {
  language: 'auto',
  theme: DEFAULT_THEME,
  systemDarkTheme: DEFAULT_SYSTEM_DARK_THEME,
  fontSize: DEFAULT_FONT_SIZE,
  maxSplitPanels: 1,
  sendKey: 'enter',
  busySend: DEFAULT_BUSY_SEND,
  chatScrollMode: DEFAULT_CHAT_SCROLL_MODE,
  pasteThreshold: DEFAULT_PASTE_THRESHOLD,
  maxSteps: DEFAULT_MAX_STEPS,
  autoCollapseReasoning: true,
  ttftVisibility: 'streaming',
  throughputVisibility: 'streaming',
  messageToolbar: { ...DEFAULT_MESSAGE_TOOLBAR },
  compaction: DEFAULT_COMPACTION_SETTINGS,
  shellEngine: 'just-bash',
  turnNotification: DEFAULT_TURN_NOTIFICATION,
  closePanelBehavior: DEFAULT_CLOSE_PANEL_BEHAVIOR,
  runningBadge: DEFAULT_RUNNING_BADGE,
  panelScope: DEFAULT_PANEL_SCOPE_MODE,
  panelNewTab: DEFAULT_PANEL_NEW_TAB_MODE,
  attachTabToInput: DEFAULT_TAB_ATTACH_MODE,
};

/**
 * Read the shell-engine setting, honouring the retired boolean only as a fallback.
 *
 * The field used to be `unkernelShell: true`. Migration used to be written as
 * `shellEngine === 'unkernel' || unkernelShell === true`, which made the *old*
 * key override every later choice: switching to `just-bash` wrote the new value
 * while the stale boolean stayed in the blob (normalisation spreads `raw`), so
 * the next read resolved back to `unkernel` — the setting appeared to revert on
 * every reload.
 *
 * An explicit value therefore wins outright, and the retired key is dropped by
 * the caller so it cannot come back.
 */
function normalizeShellEngine(raw: unknown): StorageSchema['uiSettings']['shellEngine'] {
  const record = (raw ?? {}) as { shellEngine?: unknown; unkernelShell?: unknown };
  if (record.shellEngine === 'unkernel' || record.shellEngine === 'just-bash') {
    return record.shellEngine;
  }
  return record.unkernelShell === true ? 'unkernel' : 'just-bash';
}

/**
 * Central registry of all storage fields.
 *
 * To add a new setting:
 * 1. Add the key + type to `StorageSchema`
 * 2. Add a field entry below with `exportable: true`
 * 3. That's it — export/import picks it up automatically.
 */
export const STORAGE_FIELDS: { [K in StorageKey]: StorageFieldDef<K> } = {
  providers: {
    key: 'providers',
    defaultValue: [],
    exportable: true,
    normalize: (raw) => raw.map(normalizeProvider),
  },
  uiSettings: {
    key: 'uiSettings',
    defaultValue: DEFAULT_UI_SETTINGS,
    exportable: true,
    normalize: (raw) => {
      // Retired field: dropping it here is what stops it from being written back
      // on the next save and re-applied on the read after that.
      const { unkernelShell, ...rest } = raw as UISettings & { unkernelShell?: unknown };
      void unkernelShell;
      return {
      ...rest,
      // A stale config may carry a language this build no longer ships (or the
      // pre-registry `'zh'`). Normalise it here so neither the picker nor
      // i18next ever sees an unloadable bundle name.
      language: normalizeLanguage(raw.language),
      // Guards configs exported by a build that knows a theme this one does not
      // (and pre-field configs). An unrecognised value would otherwise reach
      // `data-theme`, match no token block, and silently leave light tokens.
      theme: normalizeTheme(raw.theme),
      // Which palette `system` paints when the OS is dark. A config predating
      // this field, and one carrying a light palette here, both land on the
      // shipped dark palette — a light choice would make "system says dark"
      // paint light tokens with no way to notice the mistake.
      systemDarkTheme: normalizeSystemDarkTheme(raw.systemDarkTheme),
      fontSize: normalizeFontSize(raw.fontSize),
      maxSplitPanels: raw.maxSplitPanels ?? 1,
      sendKey: raw.sendKey ?? 'enter',
      // A config written before this setting existed must land on the
      // non-destructive mode, not on one that discards a half-written reply.
      busySend: normalizeBusySend(raw.busySend),
      // A config written before this setting existed must keep landing on the
      // newest content (the behaviour every existing install already has),
      // never adopt the anchored transcript silently.
      chatScrollMode: normalizeChatScrollMode(raw.chatScrollMode),
      // A config written before this setting existed, or one carrying a value a
      // hand-edited export made non-numeric, must land on the default rather
      // than on `0` — which would read as "never attach a paste".
      pasteThreshold: normalizePasteThreshold(raw.pasteThreshold),
      // Same reasoning, opposite default: a config that predates this setting
      // must land on "no cap" rather than on `0`-as-a-count, which would allow
      // zero steps and make every turn produce nothing.
      maxSteps: normalizeMaxSteps(raw.maxSteps),
      // An existing install's `uiSettings` predates this field entirely, and a
      // hand-edited export may carry a non-boolean. Only an explicit `false`
      // means the expand-and-stay-open behaviour; everything else defaults to
      // the shipped auto-collapse-on setting.
      autoCollapseReasoning: raw.autoCollapseReasoning !== false,
      // One switch used to govern both metrics (`showStepMetrics`). Existing
      // installs and hand-edited exports may still carry it, so it seeds the
      // two independent values: only an explicit `false` hides them.
      ttftVisibility: normalizeMetricVisibility(
        raw.ttftVisibility,
        legacyMetricsHidden(raw),
      ),
      throughputVisibility: normalizeMetricVisibility(
        raw.throughputVisibility,
        legacyMetricsHidden(raw),
      ),
      // Configs written before compaction existed, or with a nonsensical token
      // budget, land on the shipped defaults rather than on `0` — which would
      // make the checkpoint fire on every message.
      compaction: normalizeCompactionSettings(raw.compaction),
      // The toolbar record predates `time`, and a hand-edited export can carry
      // an unknown value. Normalising per field keeps an existing install's
      // copy/delete settings while seeding the timestamp with its default;
      // without it the bubble would read `undefined` as `hidden`.
      messageToolbar: normalizeMessageToolbar(raw.messageToolbar),
      // An explicit value wins; the retired booleans are only fallbacks for
      // configs written before the field existed. A config that still carries
      // `programmaticTools` simply loses it: the shell tool set is the only
      // mode this build has.
      shellEngine: normalizeShellEngine(raw),
      // A config that predates this setting must land on `'never'`, never on a
      // mode the user did not choose.
      turnNotification: normalizeTurnNotification(raw.turnNotification),
      // A config that predates this setting (and a hand-edited export) must keep
      // working the way this build is designed around: closing the panel detaches
      // the view instead of discarding a running turn.
      closePanelBehavior: normalizeClosePanelBehavior(raw.closePanelBehavior),
      // A config that predates this setting lands on the mode this build is
      // designed around: show background work, stay quiet about visible work.
      runningBadge: normalizeRunningBadge(raw.runningBadge),
      // A config that predates this setting must keep the shipped behaviour:
      // one panel per window, shared by every tab.
      panelScope: normalizePanelScopeMode(raw.panelScope),
      // A config that predates this option lands on the shipped default.
      // Isolation only takes effect in tab scope, so a window-scoped install
      // keeps behaving exactly as it did.
      panelNewTab: normalizePanelNewTabMode(raw.panelNewTab),
      // A tab-scoped panel exists to talk about its page, so a config that
      // predates this option lands on attaching it. Inert in window scope: the
      // panel has no page of its own to attach.
      attachTabToInput: normalizeTabAttachMode(raw.attachTabToInput),
      };
    },
  },
  systemPrompt: {
    key: 'systemPrompt',
    defaultValue: DEFAULT_SYSTEM_PROMPT_SETTINGS,
    exportable: true,
    // Explicit allowlist: configs written before the fields existed, and
    // hand-edited exports carrying unknown keys, are trimmed to the shape the
    // prompt composer actually reads.
    normalize: (raw) => ({
      enabled: raw.enabled ?? true,
      prompt: raw.prompt ?? DEFAULT_SYSTEM_PROMPT_SETTINGS.prompt,
      injectCurrentTime: raw.injectCurrentTime ?? true,
    }),
  },
  commandSettings: {
    key: 'commandSettings',
    defaultValue: DEFAULT_COMMAND_SETTINGS,
    exportable: true,
    // Imports and hand-edited configs are the common source of invalid names,
    // missing ids and colliding enabled triggers — all repaired here so the
    // options page and the composer never see a half-broken record.
    normalize: (raw) => normalizeCommandSettings(raw),
  },
  mentionSettings: {
    key: 'mentionSettings',
    defaultValue: DEFAULT_MENTION_SETTINGS,
    exportable: true,
    normalize: (raw) => normalizeMentionSettings(raw),
  },
  mcpSettings: {
    key: 'mcpSettings',
    defaultValue: DEFAULT_MCP_SETTINGS,
    exportable: true,
    normalize: (raw) => normalizeMcpSettings(raw),
  },
  mcpProtocolEras: {
    key: 'mcpProtocolEras',
    defaultValue: {},
    // Runtime state, not configuration: an imported bundle must not claim a
    // server speaks an era it was never observed to speak.
    exportable: false,
    normalize: (raw) => normalizeProtocolEras(raw),
  },
  mcpOAuthCredentials: {
    key: 'mcpOAuthCredentials',
    defaultValue: {},
    // Secrets. Excluded from export/import by contract, not by convention.
    exportable: false,
    normalize: (raw) => normalizeOAuthCredentials(raw),
  },
  ocrSettings: {
    key: 'ocrSettings',
    defaultValue: DEFAULT_OCR_SETTINGS,
    exportable: true,
  },
  selectedModel: {
    key: 'selectedModel',
    defaultValue: null,
    exportable: true,
  },
  conversationsRevision: {
    key: 'conversationsRevision',
    defaultValue: 0,
    exportable: false,
  },
  migrationVersion: {
    key: 'migrationVersion',
    defaultValue: 0,
    // The marker describes this profile's upgrade path; importing somebody
    // else's bundle must not claim its migrations already ran here.
    exportable: false,
    normalize: (raw) => (typeof raw === 'number' && Number.isFinite(raw) ? raw : 0),
  },
  currentConversationId: {
    key: 'currentConversationId',
    defaultValue: null,
    exportable: false,
  },
  splitViewLayout: {
    key: 'splitViewLayout',
    defaultValue: DEFAULT_PANEL_LAYOUT,
    // Not exportable: the layout describes one window's arrangement, and a
    // config imported onto a machine with a narrower side panel would restore
    // panels that cannot fit.
    exportable: false,
    // Repairs an order written by a build that allows more panels than this one,
    // or a partial write. A malformed order would surface as duplicate React
    // keys or a panel rendered at a position that does not exist.
    normalize: (raw) => ({ order: normalizeOrder(raw?.order) }),
  },
  splitViewVisible: {
    key: 'splitViewVisible',
    defaultValue: DEFAULT_PANEL_LAYOUT,
    exportable: false,
    normalize: (raw) => ({ order: normalizeOrder(raw?.order) }),
  },
};

// ---------------------------------------------------------------------------
// 5. Helpers derived from registry
// ---------------------------------------------------------------------------

/** All keys that have `exportable: true` */
export const EXPORTABLE_KEYS: StorageKey[] = (
  Object.keys(STORAGE_FIELDS) as StorageKey[]
).filter((k) => STORAGE_FIELDS[k].exportable);
