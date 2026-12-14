import * as React from 'react';
import { Streamdown, type MathPlugin } from 'streamdown';
import { cjk } from '@streamdown/cjk';
import { code } from '@/lib/markdown/code-highlighter';
import { useStreamedMarkdown } from '@/lib/hooks/use-streamed-markdown';
import { cn } from '@/lib/shared/utils';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';

// ─── Message ────────────────────────────────────────────────────────────────

interface MessageProps extends React.HTMLAttributes<HTMLDivElement> {
  from: 'user' | 'assistant';
}

export function Message({ from, className, children, ...props }: MessageProps) {
  return (
    <div
      className={cn(
        'group flex flex-col',
        from === 'user' ? 'is-user items-end' : 'is-assistant items-start',
        className,
      )}
      data-role={from}
      {...props}
    >
      {children}
    </div>
  );
}

// ─── MessageContent ─────────────────────────────────────────────────────────

interface MessageContentProps extends React.HTMLAttributes<HTMLDivElement> {}

export function MessageContent({ className, children, ...props }: MessageContentProps) {
  return (
    <div
      className={cn(
        'flex flex-col gap-1 text-sm',
        // User messages: bubble style with background
        'group-[.is-user]:max-w-[85%] group-[.is-user]:bg-chat-user group-[.is-user]:text-chat-user-foreground group-[.is-user]:rounded-2xl group-[.is-user]:px-3 group-[.is-user]:py-2',
        // Assistant messages: full-width, no background, flat design
        'group-[.is-assistant]:w-full group-[.is-assistant]:text-foreground',
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}

// ─── MessageResponse (Markdown renderer) ────────────────────────────────────

/**
 * Hoisted to module scope on purpose: `Streamdown` memoises on a referential
 * comparison of `plugins`, so an inline object literal would allocate a new
 * identity on every render and force the whole Markdown tree to re-parse.
 *
 * Math is not in here: katex is ~270 KB minified and only matters once a message
 * contains a formula, so `useLazyMathPlugin` adds it on the first idle frame.
 */
const STREAMDOWN_BASE_PLUGINS = { code, cjk };

/**
 * Loads the katex plugin after the panel is already interactive.
 *
 * `@streamdown/math` pulls in katex plus `rehype-katex` — roughly 270 KB minified
 * that used to sit on the side panel's startup path for every conversation. The
 * import is dynamic, so it is a chunk read after first paint rather than parse
 * work before it. Loading at idle (rather than on the first formula) means the
 * plugin is normally ready before the model produces one, so math never flashes
 * as raw `$…$`; the 4 s timeout only matters on a panel that stays busy.
 *
 * `MessageResponse` still only *uses* it when the markdown contains real math
 * delimiters, not every `$` — a template string or a shell snippet must not pull
 * the whole message through `remark-math`. That keeps the `plugins` identity
 * stable for ordinary messages: streamdown re-parses whenever it changes, and
 * re-parsing every message in a long conversation is the cost this avoids.
 */
function useLazyMathPlugin(): MathPlugin | null {
  const [math, setMath] = React.useState<MathPlugin | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    const load = () => {
      void import('@streamdown/math').then(({ math: plugin }) => {
        if (!cancelled) setMath(plugin);
      });
    };
    if (typeof window.requestIdleCallback === 'function') {
      const handle = window.requestIdleCallback(load, { timeout: 4_000 });
      return () => {
        cancelled = true;
        window.cancelIdleCallback(handle);
      };
    }
    const timer = window.setTimeout(load, 2_000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);

  return math;
}

const STREAMDOWN_ANIMATE_OPTIONS = { animation: "fadeIn" as const, duration: 80, stagger: 20, sep: "word" as const };

type StreamdownPlugins = React.ComponentProps<typeof Streamdown>['plugins'];

/** Cjk alone: the tail of a long streamed text is limited to characters, not colored. */
const STREAMDOWN_CJK_ONLY_PLUGINS: StreamdownPlugins = { cjk };

/**
 * Real formula delimiters only. `${x}` in code and a bare price in prose are
 * both `$` to `String.includes`, but neither is math — and each false positive
 * costs every frame a trip through `remark-math`.
 */
const MATH_SYNTAX = /\$\$|\$(?!\{)[^$\n]+\$/;

/**
 * One chunk of a finished Markdown prefix.
 *
 * Static mode skips the streaming patch (`remend`) and block splitter, and the
 * memo means the chunk is parsed exactly once: its content never changes, so
 * React never even calls this component again while the tail keeps streaming.
 */
const FrozenChunk = React.memo(function FrozenChunk({
  content,
  plugins,
}: {
  content: string;
  plugins: StreamdownPlugins;
}) {
  return (
    <div className="sd-md-chunk sd-md-frozen">
      <Streamdown mode="static" plugins={plugins} isAnimating={false}>
        {content}
      </Streamdown>
    </div>
  );
});

interface MessageResponseProps extends React.HTMLAttributes<HTMLDivElement> {
  children: string;
  isStreaming?: boolean;
}

export const MessageResponse = React.memo(function MessageResponse({
  children,
  isStreaming = false,
  className,
  ...props
}: MessageResponseProps) {
  const { text, frozen, tail, longForm } = useStreamedMarkdown(children, isStreaming);
  const needsMath = MATH_SYNTAX.test(text);
  const math = useLazyMathPlugin();
  const plugins = React.useMemo(
    () => (needsMath && math ? { ...STREAMDOWN_BASE_PLUGINS, math } : STREAMDOWN_BASE_PLUGINS),
    [needsMath, math],
  );
  const tailPlugins = React.useMemo<StreamdownPlugins>(
    () => (needsMath && math ? { cjk, math } : STREAMDOWN_CJK_ONLY_PLUGINS),
    [needsMath, math],
  );

  // Past the chunk threshold the message is in its long-form path: no
  // per-word fade spans (each word becomes its own animated <span>), and the
  // streaming tail renders code as plain text — shiki re-highlighting the whole
  // last code block on every frame is the single most expensive thing here.
  const shortStream = isStreaming && !longForm;

  return (
    <div className={cn('sd-message-response break-words overflow-hidden', className)} {...props}>
      {frozen.map((chunk, index) => (
        // The index suffix keeps two identical chunks (same content hash) from
        // colliding on the React key; chunks only ever append, so the index of
        // a frozen chunk never changes while the message streams.
        <FrozenChunk key={`${chunk.key}:${index}`} content={chunk.content} plugins={plugins} />
      ))}
      {tail.length > 0 && (
        <div key="tail" className="sd-md-chunk">
          {/* The tail keeps streaming mode even once settled: `remend` repairs
              a message that was interrupted mid-construct (`**bold`, an open
              link) exactly as before, and it only ever sees the bounded tail.
              Frozen chunks are complete blocks and use static mode above. */}
          <Streamdown
            mode="streaming"
            animated={shortStream ? STREAMDOWN_ANIMATE_OPTIONS : undefined}
            plugins={longForm && isStreaming ? tailPlugins : plugins}
            isAnimating={shortStream}
          >
            {tail}
          </Streamdown>
        </div>
      )}
    </div>
  );
});

// ─── MessageActions ─────────────────────────────────────────────────────────

interface MessageActionsProps extends React.HTMLAttributes<HTMLDivElement> {}

export function MessageActions({ className, children, ...props }: MessageActionsProps) {
  return (
    // One provider for the whole row: Radix's `skipDelayDuration` then applies
    // across the controls, so sliding from copy to delete opens the second
    // tooltip instantly instead of restarting the 300ms wait per button (which
    // is what a provider per `MessageAction` used to do). Everything in the row
    // that shows a plain-text tooltip must live inside this.
    //
    // `disableHoverableContent`: a one-line label has nothing to hover into, so
    // leaving the trigger closes it outright. That also keeps Radix's pointer
    // grace area — `isPointerInTransitRef`, which suppresses *every* trigger of
    // the provider while the pointer is "in flight" — out of the row entirely.
    // A hoverable neighbour (the token panel) owns its own provider for exactly
    // that reason; see `TokenUsageTooltip`.
    //
    // This provider is for *labels* only. A control that reveals information
    // rather than naming itself goes through `components/ui/hint`, which swaps
    // the tooltip for a tap-openable popover on touch devices — a bare tooltip
    // there is a button that does nothing on a phone.
    <TooltipProvider disableHoverableContent>
      <div
        className={cn(
          // `reveal-on-hover` hides the row only where hover exists, and the
          // `group-focus-within` half is what keeps it honest for keyboard users:
          // tabbing into a button focuses a descendant of `.group`, which reveals
          // the row before the focus ring lands. A bare `opacity-0 group-hover:*`
          // left the actions unreachable by keyboard and touch alike.
          'flex items-center gap-0.5 reveal-on-hover group-hover:opacity-100 group-focus-within:opacity-100 pt-1',
          className,
        )}
        {...props}
      >
        {children}
      </div>
    </TooltipProvider>
  );
}

// ─── Message toolbar chrome ─────────────────────────────────────────────────

/**
 * The shared hit-area/feedback chrome of every message-toolbar control.
 *
 * Buttons add their own width (`w-6`), the timestamp is as wide as its label,
 * but the height, the radius, the muted-to-foreground hover and the accent
 * wash behind the pointer are identical by construction — the row reads as one
 * coherent strip rather than "three buttons and a caption".
 */
export const messageToolbarTriggerClass =
  'h-6 rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground';

/**
 * The single plain-text tooltip surface for the message toolbar.
 *
 * Portalled to `body` because the transcript scroller (`overflow-y-auto`) clips
 * anything inline below the last visible row, and because the `motion.div`
 * entry animation sets a `transform`, which captures a non-portalled popper and
 * misplaces it. Radix still flips/shifts against the viewport, so a toolbar at
 * the very bottom of the sidepanel opens its label upward instead of clipping.
 */
/**
 * The toolbar's flavour of the shared tooltip. It exists as a named export so
 * every label in a message row is spelled the same way at the call site; the
 * surface itself (portal, delay, motion, chrome) comes from `ui/tooltip`.
 */
function MessageToolbarTooltipContent({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof TooltipContent>) {
  return <TooltipContent className={className} {...props} />;
}

// ─── MessageAction ──────────────────────────────────────────────────────────

interface MessageActionProps {
  label: string;
  tooltip?: string;
  onClick?: () => void;
  children: React.ReactNode;
  className?: string;
}

export function MessageAction({
  label,
  tooltip,
  onClick,
  children,
  className,
}: MessageActionProps) {
  const button = (
    <Button
      variant="ghost"
      size="icon"
      className={cn(messageToolbarTriggerClass, 'w-6', className)}
      onClick={onClick}
      aria-label={label}
    >
      {children}
    </Button>
  );

  // The provider is supplied once by `MessageActions`; the trigger and the
  // content are shared with the timestamp so every label in the row is the same
  // surface, delay, placement and animation.
  if (tooltip) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>{button}</TooltipTrigger>
        <MessageToolbarTooltipContent>{tooltip}</MessageToolbarTooltipContent>
      </Tooltip>
    );
  }

  return button;
}
