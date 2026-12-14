import { useTranslation } from 'react-i18next';
import {
  CONTEXT_WINDOW_PRESETS,
  MIN_CONTEXT_WINDOW,
  formatContextTokens,
  normalizeContextWindow,
} from '@/lib/ai/context-window';
import type { FieldControlProps } from '@/components/ui/field';
import { PresetTokenField } from './PresetTokenField';

interface ContextWindowFieldProps {
  value: number | undefined;
  onChange: (value: number | undefined) => void;
  /** Id/aria wiring injected by the surrounding `Field`. */
  controlProps?: Pick<FieldControlProps, 'id' | 'aria-describedby' | 'aria-invalid'>;
}

/**
 * Picks a model's declared context window: presets, a free-form count, or
 * nothing at all.
 *
 * The interaction is shared with the max-output field; only the presets, the
 * bounds and the copy differ (see `PresetTokenField`).
 */
export function ContextWindowField({ value, onChange, controlProps }: ContextWindowFieldProps) {
  const { t } = useTranslation();
  return (
    <PresetTokenField
      value={value}
      onChange={onChange}
      presets={CONTEXT_WINDOW_PRESETS}
      min={MIN_CONTEXT_WINDOW}
      normalize={normalizeContextWindow}
      format={formatContextTokens}
      placeholder="128000"
      customLabel={t('options.models.contextWindowCustom')}
      unsetLabel={t('options.models.contextWindowUnset')}
      controlProps={controlProps}
    />
  );
}
