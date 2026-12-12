import { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Textarea } from '@/components/ui/textarea';
import { SuggestionPopup } from '@/components/ui/suggestion-popup';
import { estimateDraftTokens, type ContextUsage } from '@/lib/ai/context-usage';
import { LUMO_ATTACHMENT_MIME, LUMO_FILE_REF_MIME, LUMO_IMAGE_DRAG_MIME, LUMO_INPUT_CHIP_MIME } from '@/lib/shared/constants';
import { DEFAULT_PASTE_THRESHOLD, shouldAttachPaste } from '@/lib/settings/paste-threshold';
import { normalizeImagePayload } from '@/lib/shared/image-payload';
import { parseFileRef } from '@/lib/platform/file-ref';
import { createTextAttachment } from '@/lib/conversation/text-attachment';
import { mergePageContextAttachment } from '@/lib/conversation/page-context';
import { setFileRefDragData, parseFileRefContent, skillRefContent } from '@/lib/conversation/file-drag';
import type { ComposerDraftContent } from '@/lib/conversation/composer-draft';
import { findActiveTrigger, type ActiveTrigger } from '@/lib/prompt/input-trigger';
import {
  COMMAND_PREFIX,
  builtinCommandDescriptionPath,
  expandPhraseCommand,
  filterCommands,
  matchCommandInput,
  type BuiltinCommandAction,
} from '@/lib/prompt/slash-commands';
import { MENTION_PREFIX } from '@/lib/prompt/mention-commands';
import { loadSkillAttachment, skillCommandFallback, withSkillCommands } from '@/lib/skills/commands';
import { useSuggestionMenu, type SuggestionOption } from '@/lib/hooks/use-suggestion-menu';
import { useMentionResolver } from '@/lib/hooks/use-mention-resolver';
import { isImeConfirming } from '@/lib/settings/enter-submit';
import { storage } from '@/lib/platform/storage';
import { useEnabledCommands, useCommandSettings } from '@/store/useCommands';
import { useSkills } from '@/store/useSkills';
import { QueuedMessages } from '@/components/chat/QueuedMessages';
import { ComposerFooter } from '@/components/chat/ComposerFooter';
import { AttachmentPreviews } from '@/components/chat/AttachmentPreviews';
import { useMentionSettings } from '@/store/useMentions';
import { useStorageWatch } from '@/lib/platform/use-storage-watch';
import type { SendKey, TextAttachment, UISettings, QueuedUserInput } from '@/types';

/** Slash commands open only at the very start of the draft. */
const SLASH_TRIGGER = { char: COMMAND_PREFIX, placement: 'input-start' as const };
/** Mentions open at any position — no whitespace required before `@`. */
const MENTION_TRIGGER = { char: MENTION_PREFIX, placement: 'anywhere' as const };

/**
 * How tall the composer may grow before it scrolls instead, in lines.
 *
 * Only the line count is stated here; the pixel bound is derived at measure
 * time (see the auto-grow effect) because both of its inputs are dynamic. The
 * line height follows the user's font-size setting — `lib/font-size.ts` writes
 * `html { font-size }` and the composer is `text-sm`, so a hardcoded 20px gave
 * five lines at the default 16px but only 4.4 at 18px. The window height
 * follows the sidepanel being dragged, so a 10-line cap on a very short panel
 * would crowd out the messages.
 */
const MAX_INPUT_LINES = 10;
/** Ceiling on the growth above, as a fraction of the window height. */
const MAX_INPUT_VIEWPORT_FRACTION = 0.4;
/** Used only if the browser reports `line-height: normal` instead of a length. */
const FALLBACK_LINE_HEIGHT = 20;

export interface ChatInputHandle {
  focus: () => void;
  /**
   * Adds images to the draft: a reference this composer may hold as-is
   * (`lumo-file:`), or fresh bytes it writes into the library first.
   */
  addImages: (images: string[]) => void;
  addTextAttachment: (attachment: TextAttachment) => void;
  /**
   * Whether the input holds anything at all — user content or not.
   *
   * Used by the payload-building paths (a queued message coming back, the send
   * button's dual state), not by routing: for "would the user lose something",
   * ask {@link hasUserContent}.
   */
  hasContent: () => boolean;
  /**
   * Whether the input holds something **the user** put there.
   *
   * A page chip the panel seeded itself is the panel's identity, not a draft, so
   * it does not count. This is the distinction that lets a right-click action
   * still run on a panel whose only content is the tab it is already about —
   * counting it as a draft is what silently turned every menu click into text
   * typed into the box.
   */
  hasUserContent: () => boolean;
  /**
   * Adds the page identity of the tab this panel follows.
   *
   * Same chip as {@link addTextAttachment}, but recorded as system-seeded so it
   * is not mistaken for a draft while it is the only thing in the input.
   */
  addAutoContextAttachment: (attachment: TextAttachment) => void;
  /**
   * Empties the composer: text, images, every chip, and the stored draft.
   *
   * Called when a right-click action has been sent. The click outranks the blank
   * chat and the draft (`新对话 < 草稿 < 右键拉起`), and it carries its own page
   * identity — so anything left in the box would be either a duplicate of what was
   * just sent or content that silently attaches itself to the user's next message.
   */
  clearComposer: () => void;
  /**
   * Writes `text` into the input. An existing draft is kept and the text is
   * appended on a new line: this is the path a queued message takes back to the
   * composer, which is user text joining user text.
   */
  prefill: (text: string) => void;
}
 
interface ChatInputProps {
  isStreaming: boolean;
  /**
   * Current context-window occupancy for the composer's ring. `null` (or
   * absent) hides the ring — the model has no declared window.
   */
  contextUsage?: ContextUsage | null;
  /**
   * Hands the payload to the panel.
   *
   * Returns whether it was accepted: with no model selected the turn is refused,
   * and the composer must then keep what it holds instead of clearing the box and
   * losing the user's text.
   */
  onSend: (input: string, images: string[], textAttachments: TextAttachment[]) => boolean;
  onStop: () => void;
  /**
   * Messages waiting to be delivered to the running turn. They stick above the
   * composer — the place the next message would leave from — until the loop
   * takes them.
   */
  queuedInputs?: QueuedUserInput[];
  /**
   * Withdraws one queued message. The panel puts it back in the draft, so the
   * click is undoable rather than destructive.
   */
  onDequeue?: (id: string) => void;
  /**
   * Built-in slash command the composer recognised at send time.
   * The panel owns the actual behaviour (new chat, close panel) because both
   * targets live outside the input box.
   */
  onCommand?: (action: BuiltinCommandAction) => void;
  /** Whether the current drag originates from within the sidebar */
  isInternalDrag: boolean;
  onInternalFileDrop?: (fileName: string) => void;
  onInternalTextDrop?: (text: string) => void;
  /** Receives a re-attached `TextAttachment` drag that carried a full attachment payload. */
  onInternalAttachmentDrop?: (attachment: TextAttachment) => void;
  /**
   * Files picked from the attach button, handed to the panel.
   *
   * The panel owns what happens next — store, tag with the conversation, attach
   * inline — because that is the same path an OS drop takes, and a second
   * implementation here is how the two would drift. Absent, the button is not
   * rendered: a picker that led nowhere would be a control with no effect.
   */
  onFilesPicked?: (files: File[]) => void;
  /**
   * A draft restored from storage, used as the composer's **initial** state.
   *
   * Read once, at mount, and never re-applied: the panel only mounts this
   * component after the stored draft has been read (see `useComposerDraft`), so
   * a draft can never land on top of something the user or a quick action has
   * already typed. Changing the prop afterwards has no effect by design.
   */
  initialDraft?: ComposerDraftContent;
  /** Reports every change to the draft so the panel can persist it. */
  onDraftChange?: (draft: ComposerDraftContent) => void;
  /**
   * Writes one pasted, dropped or picked image into the shared library and
   * returns the reference the composer should hold, or `null` when the write
   * failed.
   *
   * The composer never keeps image bytes: an attachment is a library file, and
   * the message keeps its path, so one image is one stored thing and the model
   * is told a path it can `file_read` again. The panel owns the write because it
   * is the only place that knows which conversation the file belongs to.
   *
   * Absent, the composer falls back to holding the data URL — the shape every
   * record from before this rule has, and what a test without storage sees.
   */
  persistImage?: (dataUrl: string) => Promise<string | null>;
}

export const ChatInput = forwardRef<ChatInputHandle, ChatInputProps>(function ChatInput(
  { isStreaming, contextUsage, onSend, onStop, queuedInputs = [], onDequeue, onCommand, isInternalDrag, onInternalFileDrop, onInternalTextDrop, onInternalAttachmentDrop, onFilesPicked, initialDraft, onDraftChange, persistImage },
  ref,
) {
  const { t } = useTranslation();
  const [input, setInput] = useState(() => initialDraft?.text ?? '');
  // The caret only feeds trigger detection; a restored draft is treated as if
  // the user were about to continue at the end of what they wrote.
  const [caret, setCaret] = useState(() => initialDraft?.text.length ?? 0);
  const [images, setImages] = useState<string[]>(() => initialDraft?.images ?? []);
  /**
   * Accept only the image payloads a model can actually receive.
   *
   * A clipboard can hand over an SVG (markup, not a raster), a broken item, or a
   * JPEG that claims to be PNG. Accepting it here would show a thumbnail the
   * model never sees and, once sent, reach the provider as an undecodable
   * `image/png`. Rejecting such a payload silently is a mis-paste, not an error
   * to explain.
   *
   * This is a *payload* rule, not a capability one: whether the model decodes an
   * image is asked where the prompt is projected, so an image stored or attached
   * here is never lost just because the current model cannot see it.
   *
   * A candidate is either a reference this composer is being handed (a dragged
   * attachment, a restored draft) or fresh bytes that must become one — the
   * write is async, storage is the source of all image bytes, and the entry only
   * appears once it has a path to point at.
   */
  const acceptImages = useCallback((candidates: string[]) => {
    const ready: string[] = [];
    const fresh: string[] = [];
    for (const candidate of candidates) {
      if (parseFileRef(candidate) !== undefined) {
        ready.push(candidate);
        continue;
      }
      const normalized = normalizeImagePayload(candidate);
      if (!normalized) continue;
      const dataUrl = `data:${normalized.mimeType};base64,${normalized.data}`;
      if (persistImage) fresh.push(dataUrl);
      else ready.push(dataUrl);
    }

    if (ready.length > 0) setImages((prev) => [...prev, ...ready]);
    if (fresh.length === 0 || !persistImage) return;

    const persist = persistImage;
    void Promise.all(fresh.map((dataUrl) => persist(dataUrl).catch(() => null))).then((refs) => {
      const stored = refs.filter((ref): ref is string => typeof ref === 'string');
      // A failed write is a missing thumbnail, not a broken composer: the chunk
      // of bytes is gone either way, and the panel has already logged it.
      if (stored.length > 0) setImages((prev) => [...prev, ...stored]);
    });
  }, [persistImage]);
  const [textAttachments, setTextAttachments] = useState<TextAttachment[]>(
    () => initialDraft?.textAttachments ?? [],
  );
  const [isInternalDragOver, setIsInternalDragOver] = useState(false);
  const [sendKey, setSendKey] = useState<SendKey>('enter');
  const [pasteThreshold, setPasteThreshold] = useState(DEFAULT_PASTE_THRESHOLD);
  const internalDragCounterRef = useRef(0);
  /**
   * The OS file dialog, kept in the DOM rather than created per click.
   *
   * `pickFiles` has one element to click, and a test has the same element to
   * hand files to — the `FilesPage` pickers are wired the same way.
   */
  const fileInputRef = useRef<HTMLInputElement>(null);
  /**
   * The one way a chip joins the strip, whichever path produced it (`@` picker,
   * paste, quick action, drag, or the panel attaching the tab it follows).
   *
   * Page contexts go through `mergePageContextAttachment`, so one tab is one
   * chip even when two of those paths fire for it in the same commit — the
   * dedupe has to see the current state to be worth anything, which is why it
   * lives here rather than in each caller.
   */
  const appendTextAttachment = useCallback((attachment: TextAttachment) => {
    setTextAttachments((prev) => mergePageContextAttachment(prev, attachment));
  }, []);
  /**
   * Ids of the chips the *panel* put here, not the user.
   *
   * Kept as a set of ids rather than a flag on the attachment because the
   * attachment shape is persisted and sent to the model: what matters to routing
   * is this document's own history, and a chip that came back from a draft is the
   * user's (they saw it and kept it).
   */
  const autoContextIdsRef = useRef<Set<string>>(new Set());
  const appendAutoContextAttachment = useCallback((attachment: TextAttachment) => {
    autoContextIdsRef.current.add(attachment.id);
    setTextAttachments((prev) => mergePageContextAttachment(prev, attachment));
  }, []);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Re-measures the composer from outside the auto-grow effect, for the changes
  // that effect cannot observe: a font-size setting that re-scales the line
  // height while the draft is untouched.
  const resizeRef = useRef<(() => void) | null>(null);
  const { settings: commandSettings } = useCommandSettings();
  // Installed skills contribute `/skill:<name>` commands. They are merged here
  // rather than in `resolveEnabledCommands` because they come from storage, not
  // from the command settings the options page edits — but they are still
  // commands, so the master switch gates them too: with commands off, `/` is
  // just a slash and nothing expands.
  const builtinAndUserCommands = useEnabledCommands();
  const skills = useSkills();
  const commands = useMemo(() => {
    // The master switch empties the vocabulary; the skill switch only removes
    // the `/skill:*` family, which is why they are two conditions rather than a
    // third list passed down into `withSkillCommands`.
    if (!commandSettings.enabled) return [];
    if (!commandSettings.skillCommandsEnabled) return builtinAndUserCommands;
    return withSkillCommands(builtinAndUserCommands, skills);
  }, [
    builtinAndUserCommands,
    skills,
    commandSettings.enabled,
    commandSettings.skillCommandsEnabled,
  ]);
  const { settings: mentionSettings } = useMentionSettings();
  const applyTiming = commandSettings.applyTiming;
  // `onCommand` is summoned from inside `resolveSuggestions`' `apply` closures
  // (select-timing), which outlive the render that created them, so it is read
  // through a ref rather than captured.
  const onCommandRef = useRef(onCommand);
  onCommandRef.current = onCommand;

  useEffect(() => {
    storage.getUISettings().then((settings) => {
      setSendKey(settings.sendKey ?? 'enter');
      setPasteThreshold(settings.pasteThreshold);
    });
  }, []);

  /**
   * Publishes the draft upwards so the panel can persist it.
   *
   * The first run is skipped: it carries the *restored* draft, which is already
   * on disk. Reporting it would only refresh its timestamp and keep a draft the
   * user has not touched alive past its retention window.
   *
   * Every way the draft can change (typing, paste, drop, quick action, queued
   * message returned to the composer, send clearing it) ends in these three
   * pieces of state, so there is exactly one place to observe them.
   */
  const isFirstDraftReportRef = useRef(true);
  useEffect(() => {
    if (isFirstDraftReportRef.current) {
      isFirstDraftReportRef.current = false;
      return;
    }
    onDraftChange?.({ text: input, images, textAttachments });
  }, [input, images, textAttachments, onDraftChange]);

  // React live to input-behaviour changes made in the options page.
  useStorageWatch<UISettings>('uiSettings', (newVal) => {
    if (!newVal) return;
    setSendKey(newVal.sendKey ?? 'enter');
    setPasteThreshold(newVal.pasteThreshold);
    // A font-size change moves the line height, and with it the cap, even
    // though the draft did not change.
    resizeRef.current?.();
  });

  // Auto-grow the textarea to fit content, up to MAX_INPUT_LINES rows, after
  // which a scrollbar appears instead of expanding further.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;

    const resize = () => {
      // Measured, never assumed: the composer is `text-sm`, so its line height
      // scales with the font-size setting and the cap has to move with it.
      const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || FALLBACK_LINE_HEIGHT;
      const cap = Math.min(
        MAX_INPUT_LINES * lineHeight,
        window.innerHeight * MAX_INPUT_VIEWPORT_FRACTION,
      );

      el.style.maxHeight = `${cap}px`;
      el.style.height = 'auto';
      const next = Math.min(el.scrollHeight, cap);
      if (el.clientHeight !== next) {
        el.style.height = `${next}px`;
      }
    };
    resizeRef.current = resize;

    // Re-measure whenever the content (input) changes.
    resize();

    // Re-measure when the element resizes too. This matters because the chat
    // panel animates in from width 0 on open — the first measurement taken
    // then can be wrong (the placeholder wraps → height pinned at max). It
    // also keeps the height correct when the sidebar/panel width changes and
    // the text re-wraps.
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    // The viewport can get shorter without the textarea's own width changing
    // (dragging the sidepanel's bottom edge), which the observer would not see.
    window.addEventListener('resize', resize);
    return () => {
      resizeRef.current = null;
      observer.disconnect();
      window.removeEventListener('resize', resize);
    };
  }, [input]);
 
  // The handle closes over `input`/`images`/`textAttachments`, so it must be
  // rebuilt when they change — otherwise `hasContent` reports a stale draft and
  // quick-action routing would overwrite text the user just typed.
  useImperativeHandle(ref, () => ({
    focus: () => {
      textareaRef.current?.focus();
    },
    addImages: (images: string[]) => {
      acceptImages(images);
    },
    addTextAttachment: (attachment: TextAttachment) => {
      appendTextAttachment(attachment);
    },
    addAutoContextAttachment: (attachment: TextAttachment) => {
      appendAutoContextAttachment(attachment);
    },
    clearComposer: () => {
      autoContextIdsRef.current = new Set();
      setInput('');
      setCaret(0);
      setImages([]);
      setTextAttachments([]);
      // Reported synchronously: the debounced `onDraftChange` below would leave a
      // window in which an unmount writes the replaced draft back to disk.
      onDraftChange?.({ text: '', images: [], textAttachments: [] });
    },
    hasContent: () =>
      input.trim().length > 0 || images.length > 0 || textAttachments.length > 0,
    hasUserContent: () =>
      input.trim().length > 0 ||
      images.length > 0 ||
      textAttachments.some((attachment) => !autoContextIdsRef.current.has(attachment.id)),
    prefill: (text: string) => {
      setInput((prev) => (prev.trim() ? `${prev.trimEnd()}\n${text}` : text));
    },
  }), [
    acceptImages,
    appendTextAttachment,
    appendAutoContextAttachment,
    input,
    images,
    textAttachments,
    onDraftChange,
  ]);
 
  /**
   * Paste handling has two independent jobs.
   *
   * An image on the clipboard is read into an image attachment when the model
   * can see images. Text is separate: past `pasteThreshold` characters it
   * becomes a text attachment chip instead of landing in the textarea, so a
   * pasted document does not bury the question the user is still writing. The
   * content still reaches the model — it travels as its own text part.
   *
   * The two never both fire for one event: an image paste carries no meaningful
   * `text/plain` payload, and once an image is consumed the default is already
   * prevented.
   */
  const handlePaste = (e: React.ClipboardEvent) => {
    let handledImage = false;
    for (const item of e.clipboardData.items) {
      if (item.type.startsWith('image/')) {
        e.preventDefault();
        handledImage = true;
        const file = item.getAsFile();
        if (file) {
          const reader = new FileReader();
          reader.onload = (ev) => {
            const base64 = ev.target?.result as string;
            acceptImages([base64]);
          };
          reader.readAsDataURL(file);
        }
      }
    }
    if (handledImage) return;

    const text = e.clipboardData.getData('text/plain');
    if (!shouldAttachPaste(text, pasteThreshold)) return;
    e.preventDefault();
    setTextAttachments((prev) =>
      mergePageContextAttachment(
        prev,
        createTextAttachment(text, 'text/plain', { label: t('sidebar.pastedAttachment') }),
      ),
    );
  };
 
  const removeImage = (index: number) => {
    setImages((prev) => prev.filter((_, i) => i !== index));
  };
 
  const removeTextAttachment = (id: string) => {
    autoContextIdsRef.current.delete(id);
    setTextAttachments((prev) => prev.filter((a) => a.id !== id));
  };
 
  /**
   * Hands a finished draft to the turn and clears the composer.
   *
   * The clear happens only once the panel has *accepted* the payload: without a
   * model the turn is refused, and emptying the box anyway would take the text
   * away with nothing sent. The stored draft is cleared in the same tick for the
   * same reason (an unmount between here and the debounced write would otherwise
   * write the sent text back).
   */
  const sendDraft = useCallback(
    (text: string, extraAttachments: TextAttachment[] = []) => {
      if (!text && images.length === 0 && textAttachments.length === 0 && extraAttachments.length === 0) {
        return;
      }
      if (!onSend(text, images, [...textAttachments, ...extraAttachments])) return;
      setInput('');
      setCaret(0);
      setImages([]);
      setTextAttachments([]);
      autoContextIdsRef.current.clear();
      onDraftChange?.({ text: '', images: [], textAttachments: [] });
    },
    [images, textAttachments, onSend, onDraftChange],
  );

  /**
   * Set while a skill command is being loaded. The load is a storage read, so
   * without this a second Enter would send the same skill twice.
   */
  const expandingSkillRef = useRef(false);

  /**
   * Resolves a leading slash command before the draft leaves the composer.
   *
   * - Phrase commands expand in place and continue as an ordinary send.
   * - Built-in commands report their action to the panel and leave any trailing
   *   text (and every attachment) in the box, so `/new hello` starts a new chat
   *   with "hello" still ready to edit rather than silently dropping it.
   * - Skill commands load the skill's instructions *as an attachment* and send
   *   whatever the user typed after the trigger as the prompt — the shape an
   *   `@` mention already produces, so the chip, the transcript card and the
   *   drag payload come out identical.
   */
  const handleSend = () => {
    // Commands are recognised only when the draft *starts* with the trigger —
    // the same rule the picker uses, so send-time and the popup can never
    // disagree about whether a `/` means something. Leading whitespace turns
    // the slash into prose and the whole draft is sent verbatim.
    const invocation = matchCommandInput(input, commands);

    if (invocation?.command.kind === 'builtin') {
      onCommand?.(invocation.command.action);
      // Keep the rest of the draft (and every attachment) — only the trigger is
      // consumed. `/exit` with trailing text still closes the panel; the text is
      // moot either way, but preserving it costs nothing and keeps the rule one.
      setInput(invocation.rest);
      setCaret(invocation.rest.length);
      return;
    }

    if (invocation?.command.kind === 'skill') {
      if (expandingSkillRef.current) return;
      expandingSkillRef.current = true;
      const { command, rest } = invocation;
      void loadSkillAttachment(command)
        .then((attachment) => {
          // The skill file vanished under the draft: send what the user typed
          // rather than an empty message.
          sendDraft(attachment ? rest : skillCommandFallback(command, rest), attachment ? [attachment] : []);
        })
        .finally(() => {
          expandingSkillRef.current = false;
        });
      return;
    }

    const text =
      invocation?.command.kind === 'user'
        ? expandPhraseCommand(invocation.command.phrase, invocation.rest)
        : input.trim();

    sendDraft(text);
  };

  // ─── Mention resolver ──────────────────────────────────────────────────
  const addMentionAttachment = useCallback((attachment: TextAttachment) => {
    appendTextAttachment(attachment);
  }, [appendTextAttachment]);

  // Detect whether a `@` trigger is currently active so the resolver knows
  // when to fetch fresh data (inactive → active = new session).
  const mentionTriggerActive = useMemo(
    () => {
      if (!mentionSettings.enabled) return false;
      const trigger = findActiveTrigger(input, caret, [MENTION_TRIGGER]);
      return trigger !== null;
    },
    [input, caret, mentionSettings.enabled],
  );

  const resolveMentions = useMentionResolver({
    settings: mentionSettings,
    addAttachment: addMentionAttachment,
    triggerActive: mentionTriggerActive,
  });

  // ─── Slash-command suggestion menu ──────────────────────────────────────
  const resolveSuggestions = useCallback(
    (trigger: ActiveTrigger): SuggestionOption[] => {
      if (trigger.char === MENTION_PREFIX) return resolveMentions(trigger);
      if (trigger.char !== COMMAND_PREFIX) return [];
      return filterCommands(commands, trigger.query).map((command) => {
        const base = {
          id: `${command.kind}:${command.id}`,
          label: `${COMMAND_PREFIX}${command.name}`,
          description:
            command.kind === 'builtin'
              ? t(builtinCommandDescriptionPath(command.id))
              : command.kind === 'skill'
                ? command.description
                : command.phrase,
          badge:
            command.kind === 'builtin'
              ? t('commands.badge.builtin')
              : command.kind === 'skill'
                ? t('commands.badge.skill')
                : t('commands.badge.user'),
        };

        // 'select' timing: picking the row runs the command right away. The
        // built-in acts immediately; the phrase command expands in place,
        // keeping whatever the user typed after the trigger. The `apply`
        // closure receives the live value because the query is not enough to
        // know the trailing text at resolve time.
        // A skill expands to a storage read, so it can never run inside this
        // synchronous `apply`. Selecting the row completes the trigger and the
        // expansion happens on send, exactly like 'send' timing.
        if (applyTiming === 'select' && command.kind !== 'skill') {
          return {
            ...base,
            insertText: '',
            apply: (value, active) => {
              const rest = value.slice(active.end);
              if (command.kind === 'builtin') {
                onCommandRef.current?.(command.action);
                return { value: rest, caret: rest.length };
              }
              const text = expandPhraseCommand(command.phrase, rest);
              return { value: text, caret: text.length };
            },
          };
        }

        // 'send' timing: the row only completes the trigger; the command is
        // resolved when the draft is sent.
        return {
          ...base,
          // Trailing space so the user can keep typing the rest of the message.
          insertText: `${COMMAND_PREFIX}${command.name} `,
        };
      });
    },
    [commands, t, applyTiming, resolveMentions],
  );

  const applySuggestion = useCallback((next: { value: string; caret: number }) => {
    setInput(next.value);
    setCaret(next.caret);
    // Programmatic value writes do not move the native caret; place it after
    // React has committed the new value so the next keystroke lands correctly.
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.caret, next.caret);
    });
  }, []);

  // Build triggers array: always include slash; include mention if enabled.
  const triggers = useMemo(
    () =>
      mentionSettings.enabled
        ? [SLASH_TRIGGER, MENTION_TRIGGER]
        : [SLASH_TRIGGER],
    [mentionSettings.enabled],
  );

  const suggestions = useSuggestionMenu({
    value: input,
    caret,
    triggers,
    resolve: resolveSuggestions,
    onApply: applySuggestion,
  });

  /**
   * ARIA wiring for the suggestion menu.
   *
   * `aria-activedescendant` has to live on the element that holds focus — the
   * textarea — for a screen reader to announce the highlighted row while the
   * arrow keys move through it. It used to sit on the popup, which never takes
   * focus, so navigation was silent and the listbox had no announced owner.
   */
  const suggestionListId = useId();
  const listboxId = `suggestion-list-${suggestionListId}`;
  const suggestionOpen = suggestions.open && suggestions.items.length > 0;
  const activeSuggestionId = suggestionOpen
    ? `suggestion-${suggestions.items[suggestions.activeIndex]?.id ?? ''}`
    : undefined;

  const syncCaret = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    setCaret(el.selectionStart ?? 0);
  }, []);
 
  /**
   * Send key behavior follows the `sendKey` UI setting:
   * - `'enter'`: Enter (no modifier) sends; any modifier+Enter inserts a newline.
   * - `'meta-enter'`: any modifier+Enter sends (Ctrl/Alt/Shift on Windows,
   *   ⌘/⌥/⇧ on macOS); plain Enter inserts a newline.
   *
   * Enter is ignored while an IME is composing (`lib/enter-submit.ts`): the key
   * is confirming a candidate, so it must only commit the composition to the
   * input, never send the draft. The same helper guards the options number
   * fields, which share this failure mode.
   */
  const handleKeyDown = (e: React.KeyboardEvent) => {
    // Skip if the event originates from an IME composition session.
    if (isImeConfirming(e)) {
      return;
    }

    // Suggestion navigation owns the shared keys while the menu is open, so
    // bare Enter selects a candidate instead of sending the draft.
    if (suggestions.onKeyDown(e)) return;

    if (e.key !== 'Enter') return;

    const hasModifier = e.shiftKey || e.ctrlKey || e.altKey || e.metaKey;

    if (sendKey === 'enter') {
      // Enter sends; any modifier+Enter inserts a newline.
      // We must explicitly insert \n at cursor for Ctrl/Alt+Enter since the
      // browser default only guarantees a newline for Shift+Enter.
      if (hasModifier) {
        e.preventDefault();
        const el = textareaRef.current;
        if (!el) return;
        const start = el.selectionStart;
        const end = el.selectionEnd;
        const newValue = input.slice(0, start) + '\n' + input.slice(end);
        // Direct DOM mutation first so the browser applies native scroll to cursor.
        el.value = newValue;
        el.selectionStart = el.selectionEnd = start + 1;
        // Sync React state so it stays in control.
        setInput(newValue);
        // Programmatic value assignment doesn't trigger native auto-scroll,
        // so we manually scroll to keep the cursor visible.
        const cursorRatio = (start + 1) / newValue.length;
        el.scrollTop = cursorRatio * (el.scrollHeight - el.clientHeight);
        return;
      }
      e.preventDefault();
      handleSend();
      return;
    }

    // meta-enter mode: any modifier+Enter sends; plain Enter inserts a newline.
    if (!hasModifier) return;
    e.preventDefault();
    handleSend();
  };
 
  /** Opens the OS file dialog. The input below is the one that has the answer. */
  const pickFiles = () => fileInputRef.current?.click();

  /**
   * Hands what the dialog returned to the panel.
   *
   * The value is read into an array *before* being cleared: `files` is live, so
   * clearing first would hand over nothing. Clearing is what makes picking the
   * same file twice work — an unchanged value fires no `change` event, and the
   * second pick would look like a no-op.
   */
  const handleFilePicked = (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (picked.length > 0) onFilesPicked?.(picked);
  };

  const hasAttachments = images.length > 0 || textAttachments.length > 0;
  /**
   * Anything the send button would hand over. Also the button's dual state: an
   * empty draft during a turn means the only useful action is Stop, so that slot
   * becomes Stop; with a draft there is something to queue, so it stays Send.
   */
  const hasDraft = hasAttachments || input.trim().length > 0;

  // ─── Drag sources (attachment chips → another panel's input) ─────────────
  // A chip picked up here can land in any visible panel's input box (or the
  // same one), mirroring the payloads `MessageBubble` writes so the receiving
  // `handleInputDrop` re-attaches it exactly as it was.
  const handleImageDragStart = useCallback((e: React.DragEvent, img: string) => {
    // The entry is a reference to a library file, so the payload is that
    // reference: the receiving composer stores what it is handed, and a target
    // outside Lumo gets the path the model itself would type into `file_read`.
    e.dataTransfer.setData(LUMO_IMAGE_DRAG_MIME, img);
    e.dataTransfer.setData(LUMO_INPUT_CHIP_MIME, '1');
    e.dataTransfer.setData('text/plain', parseFileRef(img) ?? img);
    // copyMove so an input-box drop can relocate the chip (dropEffect 'move')
    // while a drop to the OS or another tab still copies.
    e.dataTransfer.effectAllowed = 'copyMove';
  }, []);

  const handleAttachmentDragStart = useCallback(
    (e: React.DragEvent, attachment: TextAttachment) => {
      e.dataTransfer.setData(LUMO_ATTACHMENT_MIME, JSON.stringify(attachment));
      e.dataTransfer.setData(LUMO_INPUT_CHIP_MIME, '1');
      if (attachment.kind === 'file-ref') {
        setFileRefDragData(
          e.dataTransfer,
          parseFileRefContent(attachment.content) ?? attachment.preview,
        );
      } else if (attachment.kind === 'skill') {
        // The chip carries the whole instruction block so it round-trips between
        // panels; `text/plain` gets only the reference, for targets outside Lumo.
        e.dataTransfer.setData('text/plain', skillRefContent(attachment.preview));
      } else {
        if (attachment.mediaType === 'text/html') {
          e.dataTransfer.setData('text/html', attachment.content);
        }
        e.dataTransfer.setData('text/plain', attachment.content);
      }
      // Overrides the 'copy' set inside setFileRefDragData; see handleImageDragStart.
      e.dataTransfer.effectAllowed = 'copyMove';
    },
    [],
  );

  // ─── Internal drag-and-drop (from within the sidebar) ────────────────────
  const handleInputDragEnter = useCallback((e: React.DragEvent) => {
    if (!isInternalDrag) return;
    e.preventDefault();
    e.stopPropagation();
    internalDragCounterRef.current += 1;
    if (internalDragCounterRef.current === 1) {
      setIsInternalDragOver(true);
    }
  }, [isInternalDrag]);
 
  const handleInputDragLeave = useCallback((e: React.DragEvent) => {
    if (!isInternalDrag) return;
    e.preventDefault();
    e.stopPropagation();
    internalDragCounterRef.current -= 1;
    if (internalDragCounterRef.current === 0) {
      setIsInternalDragOver(false);
    }
  }, [isInternalDrag]);
 
  const handleInputDragOver = useCallback((e: React.DragEvent) => {
    if (!isInternalDrag) return;
    e.preventDefault();
    e.stopPropagation();
    // A drag that starts from an input-box chip is a *move*: the source chip is
    // removed on dragend when the drop is accepted, so dragging an attachment
    // between panels relocates it rather than duplicating it. Everything else
    // (a transcript card, a file-list row) stays a copy — the source survives.
    // Only chips advertise the marker, so the two coexist without the browser
    // cancelling a drop over an effectAllowed/dropEffect mismatch.
    const isInputChip = Array.from(e.dataTransfer.types).includes(LUMO_INPUT_CHIP_MIME);
    e.dataTransfer.dropEffect = isInputChip ? 'move' : 'copy';
  }, [isInternalDrag]);

  /** Removes the source chip once a move-drop has been accepted by a target. */
  const handleChipDragEnd = useCallback((e: React.DragEvent, onRemove: () => void) => {
    if (e.dataTransfer.dropEffect === 'move') onRemove();
  }, []);
 
  const handleInputDrop = useCallback((e: React.DragEvent) => {
    if (!isInternalDrag) return;
    e.preventDefault();
    e.stopPropagation();
    internalDragCounterRef.current = 0;
    setIsInternalDragOver(false);
 
    // Check for image drag (from chat history image attachments) first
    const imageDataUrl = e.dataTransfer.getData(LUMO_IMAGE_DRAG_MIME);
    if (imageDataUrl) {
      acceptImages([imageDataUrl]);
      return;
    }

    // Check for a full attachment payload next. Any `TextAttachment.kind`
    // (page-context, file-ref, plain text, html, ...) round-trips through this
    // single path with kind/label/mediaType preserved.
    const attachmentJson = e.dataTransfer.getData(LUMO_ATTACHMENT_MIME);
    if (attachmentJson && onInternalAttachmentDrop) {
      try {
        const attachment = JSON.parse(attachmentJson) as TextAttachment;
        if (attachment && typeof attachment.content === 'string') {
          onInternalAttachmentDrop(attachment);
          return;
        }
      } catch {
        // Malformed payload: fall through to the legacy text handling below.
      }
    }

    // Check for file reference next
    const fileName = e.dataTransfer.getData(LUMO_FILE_REF_MIME);
    if (fileName && onInternalFileDrop) {
      onInternalFileDrop(fileName);
      return;
    }

    // Otherwise treat as text drop
    const text = e.dataTransfer.getData('text/plain');
    if (text?.trim() && onInternalTextDrop) {
      onInternalTextDrop(text.trim());
    }
  }, [isInternalDrag, onInternalFileDrop, onInternalTextDrop, onInternalAttachmentDrop]);
 
  return (
    <div
      className="p-3 shrink-0"
      onDragEnter={handleInputDragEnter}
      onDragLeave={handleInputDragLeave}
      onDragOver={handleInputDragOver}
      onDrop={handleInputDrop}
    >
      {/* The queue rests on the composer: a message waiting for the running turn
          is accepted, not delivered, so it lives here and not in the transcript. */}
      <QueuedMessages items={queuedInputs} onWithdraw={onDequeue} />

      {/*
        Relative wrapper so the suggestion popup can sit above the composer
        without being clipped by the composer's own `overflow-hidden` (which
        rounds the attachment strip). The popup is a sibling of the chrome,
        not a child of it.
      */}
      <div className="relative">
        <SuggestionPopup
          id={listboxId}
          open={suggestions.open}
          items={suggestions.items}
          activeIndex={suggestions.activeIndex}
          onHover={suggestions.setActiveIndex}
          onSelect={suggestions.select}
        />
        <div
          className={`rounded-xl border-2 overflow-hidden transition-all duration-150 focus-within:border-chat-user/50 ${
            isInternalDragOver
              ? 'border-chat-user border-dashed bg-chat-user/15 shadow-[0_0_8px_0_var(--color-chat-user)/20] scale-[1.01]'
              : isInternalDrag
                ? 'border-chat-user/50 border-dashed bg-chat-user/5'
                : 'border-border bg-muted/50 border'
          }`}
        >
        {/* Draft attachments, inside the composer's chrome. */}
        <AttachmentPreviews
          images={images}
          textAttachments={textAttachments}
          onRemoveImage={removeImage}
          onRemoveAttachment={removeTextAttachment}
          onImageDragStart={handleImageDragStart}
          onAttachmentDragStart={handleAttachmentDragStart}
          onDragEnd={handleChipDragEnd}
        />
 
        {/* Textarea body */}
        <div className="px-3 pt-3 pb-1">
          <Textarea
            ref={textareaRef}
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              setCaret(e.target.selectionStart ?? e.target.value.length);
            }}
            onSelect={syncCaret}
            onClick={syncCaret}
            onKeyUp={syncCaret}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder={t('sidebar.placeholder')}
            // Editable combobox: the caret stays here while the listbox is open,
            // so this element is the one that must expose the expanded state and
            // the active option.
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={suggestionOpen}
            aria-controls={suggestionOpen ? listboxId : undefined}
            aria-activedescendant={activeSuggestionId}
            aria-label={t('sidebar.placeholder')}
            className="min-h-[36px] resize-none overflow-y-auto text-sm border-0 bg-transparent p-0 shadow-none focus-visible:outline-none placeholder:text-muted-foreground/60 scrollbar-lumo"
            rows={1}
          />
        </div>
 
        {/* Action row: attach, context ring, send/stop. */}
        <ComposerFooter
          onPickFiles={onFilesPicked ? pickFiles : undefined}
          contextUsage={contextUsage ?? null}
          pendingTokens={estimateDraftTokens({
            text: input,
            images,
            attachments: textAttachments,
          })}
          isStreaming={isStreaming}
          canSend={hasDraft}
          onStop={onStop}
          onSend={handleSend}
        />
        </div>
      </div>

      {/*
        The OS file dialog's answer. Hidden rather than created per click: the
        attach button clicks this element, and a test can hand it files — the
        same wiring the options page's pickers use. No `accept` on purpose: what
        a file can become is decided when it is read, not when it is chosen, so
        the dialog offers everything the user has.
      */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={handleFilePicked}
      />
    </div>
  );
});
