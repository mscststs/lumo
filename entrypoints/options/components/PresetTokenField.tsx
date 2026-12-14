import { useEffect, useState } from 'react';
import { Input } from '@/components/ui/input';
import { commitOnEnter } from '@/lib/settings/enter-submit';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import type { FieldControlProps } from '@/components/ui/field';

/** Sentinel select values; not token counts, so they cannot collide with one. */
const CUSTOM = 'custom';
const UNSET = 'unset';

interface PresetTokenFieldProps {
  value: number | undefined;
  onChange: (value: number | undefined) => void;
  /** Rows offered above the custom/unset entries, in display order. */
  presets: readonly number[];
  /** Smallest value the custom box accepts; anything else snaps back. */
  min: number;
  /** Coerces a typed number into a usable count, or `undefined` when it is not. */
  normalize: (raw: unknown) => number | undefined;
  /** Label for one preset or committed count. */
  format: (count: number) => string;
  /** Placeholder for the custom box, in the field's own unit. */
  placeholder: string;
  /** Accessible name of the custom box. */
  customLabel: string;
  /** Prose row that clears the value. */
  unsetLabel: string;
  /** Id/aria wiring injected by the surrounding `Field`. */
  controlProps?: Pick<FieldControlProps, 'id' | 'aria-describedby' | 'aria-invalid'>;
}

/**
 * Shared shape of the two token-limit fields: presets, a free-form count, or
 * nothing at all.
 *
 * The presets and a typed count share one optional number, so the dropdown shows
 * "Custom" exactly when a stored value is not a preset. "Not set" is a
 * first-class option rather than an empty custom box, because absence is
 * meaningful in both fields — it hides the context ring, and it tells the
 * max-output field to omit `max_output_tokens` and let the provider decide.
 *
 * A typed value is committed on blur or Enter rather than per keystroke: mid-way
 * through "128000" the box holds a much smaller number, and persisting it would
 * briefly apply a limit the user never chose.
 */
export function PresetTokenField({
  value,
  onChange,
  presets,
  min,
  normalize,
  format,
  placeholder,
  customLabel,
  unsetLabel,
  controlProps,
}: PresetTokenFieldProps) {
  const isPreset = value !== undefined && presets.includes(value);
  const [isCustom, setIsCustom] = useState(value !== undefined && !isPreset);
  const [draft, setDraft] = useState(value === undefined ? '' : isPreset ? '' : String(value));

  // A custom value arrives asynchronously (a stored config, an import), so the
  // control has to switch into custom mode after the first render. Keyed on the
  // value rather than on the draft so it cannot fight the user mid-typing: a
  // half-typed number is never committed, hence never changes `value`.
  //
  // Synced both ways: the model dialog also replaces the value from outside
  // (prefilling from a fetched model list), and a custom box left open on the
  // previous model's count would contradict the preset now in effect.
  useEffect(() => {
    if (value !== undefined && !isPreset) {
      setIsCustom(true);
      setDraft(String(value));
    } else {
      setIsCustom(false);
      setDraft('');
    }
  }, [value, isPreset]);

  const handleSelect = (next: string) => {
    if (next === CUSTOM) {
      setIsCustom(true);
      // Seed the box with what is in effect, so leaving it untouched is a no-op.
      setDraft(value === undefined ? '' : String(value));
      return;
    }
    if (next === UNSET) {
      setIsCustom(false);
      setDraft('');
      onChange(undefined);
      return;
    }
    setIsCustom(false);
    onChange(Number(next));
  };

  /** Commits the typed count, ignoring anything that is not a usable number. */
  const commitDraft = () => {
    const parsed = Math.trunc(Number(draft));
    if (!Number.isFinite(parsed) || parsed < min) {
      // Snap back to what is actually stored rather than keeping an unusable
      // number on screen as if it had taken effect.
      setDraft(value === undefined ? '' : String(value));
      return;
    }
    const normalized = normalize(parsed);
    if (normalized === undefined) {
      setDraft(value === undefined ? '' : String(value));
      return;
    }
    setDraft(String(normalized));
    if (normalized !== value) onChange(normalized);
  };

  return (
    <div className="flex items-center gap-2">
      {isCustom && (
        <Input
          type="number"
          min={min}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commitDraft}
          onKeyDown={(e) => commitOnEnter(e, commitDraft)}
          placeholder={placeholder}
          aria-label={customLabel}
          className="w-28 font-mono text-xs"
        />
      )}
      <Select
        value={isCustom ? CUSTOM : value === undefined ? UNSET : String(value)}
        onValueChange={handleSelect}
      >
        <SelectTrigger {...controlProps} className="flex-1">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {presets.map((preset) => (
            <SelectItem key={preset} value={String(preset)} className="font-mono text-xs">
              {format(preset)}
            </SelectItem>
          ))}
          <SelectItem value={CUSTOM}>{customLabel}</SelectItem>
          <SelectItem value={UNSET}>{unsetLabel}</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}
