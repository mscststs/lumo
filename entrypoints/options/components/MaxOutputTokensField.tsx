import { useTranslation } from 'react-i18next';
import {
  MAX_OUTPUT_TOKENS_PRESETS,
  MIN_MAX_OUTPUT_TOKENS,
  formatMaxOutputTokens,
  normalizeMaxOutputTokens,
} from '@/lib/ai/max-output-tokens';
import type { FieldControlProps } from '@/components/ui/field';
import { PresetTokenField } from './PresetTokenField';

interface MaxOutputTokensFieldProps {
  value: number | undefined;
  onChange: (value: number | undefined) => void;
  /** Id/aria wiring injected by the surrounding `Field`. */
  controlProps?: Pick<FieldControlProps, 'id' | 'aria-describedby' | 'aria-invalid'>;
}

/**
 * Picks how many tokens one response may generate: presets, a free-form count,
 * or "not set" to omit `max_output_tokens` and use the provider's default.
 *
 * Shares its interaction with the context-window field; only the presets, the
 * bounds and the copy differ (see `PresetTokenField`).
 */
export function MaxOutputTokensField({ value, onChange, controlProps }: MaxOutputTokensFieldProps) {
  const { t } = useTranslation();
  return (
    <PresetTokenField
      value={value}
      onChange={onChange}
      presets={MAX_OUTPUT_TOKENS_PRESETS}
      min={MIN_MAX_OUTPUT_TOKENS}
      normalize={normalizeMaxOutputTokens}
      format={formatMaxOutputTokens}
      placeholder="65536"
      customLabel={t('options.models.maxOutputTokensCustom')}
      unsetLabel={t('options.models.maxOutputTokensUnset')}
      controlProps={controlProps}
    />
  );
}
