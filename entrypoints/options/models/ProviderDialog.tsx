import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Eye, EyeOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  PROVIDER_TYPE_I18N_KEY,
  hasBuiltInSessionHeader,
  providerBaseUrlOptions,
  providerBaseUrlPlaceholder,
  providerBrandIdOf,
  resolveProviderSessionHeader,
} from '@/lib/ai/provider-type';
import {
  providerBrandById,
  providerBrandProtocols,
  providerBrands,
} from '@/lib/ai/provider-endpoints';
import type { ProviderConfig, ProviderType } from '@/types';
import {
  hasErrors,
  normalizeProviderDraft,
  switchProviderBrand,
  switchProviderProtocol,
  validateProvider,
  type ProviderField,
  type ValidationErrors,
} from '@/lib/ai/provider-form';

interface ProviderDialogProps {
  /** The draft to edit. `null` closes the dialog. */
  draft: ProviderConfig | null;
  /** Whether `draft` already exists in storage, which selects the title copy. */
  isExisting: boolean;
  /** Persisted providers, for the duplicate-name check. */
  providers: ProviderConfig[];
  onSave: (provider: ProviderConfig) => Promise<void>;
  onClose: () => void;
}

/**
 * The draft plus the brand it currently is.
 *
 * Configs written before the brand was stored only have a URL to go on, so the
 * derived brand is written into the draft on open; saving then keeps the
 * provider the user picked instead of re-deriving it from an address they may
 * since have edited.
 */
function seed(draft: ProviderConfig | null): ProviderConfig | null {
  return draft ? { ...draft, brand: providerBrandIdOf(draft) } : null;
}

/** Path part of a URL, shown beside the label as the list's secondary text. */
function urlLabel(url: string): string {
  try {
    const { host, pathname } = new URL(url);
    return `${host}${pathname}`;
  } catch {
    return url;
  }
}

export function ProviderDialog({
  draft,
  isExisting,
  providers,
  onSave,
  onClose,
}: ProviderDialogProps) {
  const { t } = useTranslation();
  const [value, setValue] = useState<ProviderConfig | null>(seed(draft));
  const [errors, setErrors] = useState<ValidationErrors<ProviderField>>({});
  const [revealKey, setRevealKey] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  // Re-seed the local draft whenever a different provider is opened, and reset
  // the transient bits so a previous attempt's errors or a revealed key never
  // leak into the next session.
  useEffect(() => {
    setValue(seed(draft));
    setErrors({});
    setRevealKey(false);
    setAdvancedOpen(false);
  }, [draft]);

  if (!value) return null;

  /** Patches the draft and clears the touched field's error as the user types. */
  const patch = (changes: Partial<ProviderConfig>, clears?: ProviderField) => {
    setValue({ ...value, ...changes });
    if (clears && errors[clears]) setErrors((prev) => ({ ...prev, [clears]: undefined }));
  };

  const handleSave = async () => {
    const normalized = normalizeProviderDraft(value);
    const found = validateProvider(normalized, providers);
    if (hasErrors(found)) {
      setErrors(found);
      return;
    }
    setSaving(true);
    try {
      await onSave(normalized);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  // The cascade is read off the persisted brand, not the URL: the provider is
  // picked first and owns the protocol list and the address list below it, so
  // neither of those can move the provider to another brand.
  const brandId = providerBrandIdOf(value);
  const brand = providerBrandById(brandId);
  const protocols = providerBrandProtocols(brandId);
  const brandOptions = providerBrands().map((option) => ({
    value: option.id,
    label: option.labelKey ? t(option.labelKey) : option.name,
  }));
  // The addresses this brand serves for the protocol above; empty means the
  // brand takes a typed address (Custom, Magpie) rather than a picked one.
  const baseUrlChoices = providerBaseUrlOptions(brandId, value.type);
  const baseUrlOptions: ComboboxOption[] = baseUrlChoices.map((choice) => ({
    value: choice.url,
    // A plan is localised copy; a brand and its region tag are proper nouns and
    // are shown as the vendor spells them.
    label: choice.plan
      ? t(`options.models.baseUrlPresets.${choice.plan}.label`)
      : [choice.brand, choice.variant].filter(Boolean).join(' · '),
    // The host is what tells same-brand rows apart (`.io` vs `.com`, a token-plan
    // domain), so it is never hidden the way the scheme can be.
    description: urlLabel(choice.url),
  }));
  const pickAddress = !brand?.freeform && baseUrlOptions.length > 0;
  const autoSessionHeader = hasBuiltInSessionHeader(brand?.vendor);
  const sessionHeaderValue = resolveProviderSessionHeader({
    vendor: brand?.vendor,
    sessionHeader: value.sessionHeader,
  });

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className="max-w-lg"
        // Radix autofocuses the first focusable node, which would be the close
        // button; aim at the name field instead so typing starts immediately.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          const dialog = event.currentTarget as HTMLElement;
          dialog.querySelector<HTMLInputElement>('input')?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {isExisting ? t('options.models.editProvider') : t('options.models.addProvider')}
          </DialogTitle>
          <DialogDescription>{t('options.models.description')}</DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          <Field
            label={t('options.models.providerName')}
            error={errors.name && t(errors.name)}
            required
          >
            {(props) => (
              <Input
                {...props}
                value={value.name}
                onChange={(e) => patch({ name: e.target.value }, 'name')}
                placeholder={t('options.models.providerNamePlaceholder')}
              />
            )}
          </Field>

          {/* Provider first: it decides which protocols exist below it, which is
              the part nobody should have to look up. */}
          <Field label={t('options.models.providerVendor')}>
            {({ id, 'aria-describedby': describedBy }) => (
              <Select
                value={brandId}
                onValueChange={(next) => {
                  const changes = switchProviderBrand(value, next);
                  if (errors.sessionHeader) {
                    setErrors((prev) => ({ ...prev, sessionHeader: undefined }));
                  }
                  // A brand names the provider it belongs to, so an empty name
                  // field fills itself; a name the user wrote is never replaced.
                  // `Custom` is a word rather than a brand, so it adds nothing.
                  const nextBrand = providerBrandById(next);
                  const label = brandOptions.find((option) => option.value === next)?.label;
                  patch(
                    label && nextBrand && !nextBrand.freeform && !value.name.trim()
                      ? { ...changes, name: label }
                      : changes,
                    'name',
                  );
                }}
              >
                <SelectTrigger id={id} aria-describedby={describedBy}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {brandOptions.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>

          {/* Hidden when the brand serves one protocol: there is nothing to
              choose, and the address below already shows which path it is. */}
          {protocols.length > 1 && (
            <Field label={t('options.models.providerProtocol')}>
              {({ id, 'aria-describedby': describedBy }) => (
                <Select
                  value={value.type}
                  onValueChange={(next) =>
                    patch(switchProviderProtocol(value, next as ProviderType))
                  }
                >
                  <SelectTrigger id={id} aria-describedby={describedBy}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {protocols.map((type) => (
                      <SelectItem key={type} value={type}>
                        {t(`options.models.providerTypes.${PROVIDER_TYPE_I18N_KEY[type]}.label`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </Field>
          )}

          <Field
            label={t('options.models.baseUrl')}
            hint={
              brand?.vendor === 'opencode'
                ? t('options.models.baseUrlHintOpencode')
                : brand?.vendor === 'magpie'
                  ? t('options.models.baseUrlHintMagpie')
                  : t('options.models.baseUrlHint')
            }
            error={errors.baseUrl && t(errors.baseUrl)}
          >
            {(props) =>
              // A picked address is what the brand serves; a typed one is the
              // freeform escape hatch. Picking never changes brand or protocol:
              // this field only carries the URL.
              pickAddress ? (
                <Combobox
                  {...props}
                  value={value.baseUrl ?? ''}
                  onChange={(next) => patch({ baseUrl: next }, 'baseUrl')}
                  options={baseUrlOptions}
                  placeholder={providerBaseUrlPlaceholder(brandId, value.type)}
                  emptyLabel={t('options.models.noMatchingBaseUrl')}
                  listLabel={t('options.models.baseUrl')}
                  showChevron={false}
                  mono
                />
              ) : (
                <Input
                  {...props}
                  value={value.baseUrl ?? ''}
                  onChange={(e) => patch({ baseUrl: e.target.value }, 'baseUrl')}
                  placeholder={providerBaseUrlPlaceholder(brandId, value.type)}
                  dir="ltr"
                  spellCheck={false}
                  className="font-mono text-xs"
                />
              )
            }
          </Field>

          <Field
            label={t('options.models.apiKey')}
            error={errors.apiKey && t(errors.apiKey)}
            required
          >
            {(props) => (
              <div className="relative">
                <Input
                  {...props}
                  type={revealKey ? 'text' : 'password'}
                  value={value.apiKey}
                  onChange={(e) => patch({ apiKey: e.target.value }, 'apiKey')}
                  placeholder={t('options.models.apiKeyPlaceholder')}
                  dir="ltr"
                  spellCheck={false}
                  autoComplete="off"
                  className="pe-9 font-mono text-xs"
                />
                <button
                  type="button"
                  onClick={() => setRevealKey((prev) => !prev)}
                  aria-label={t('options.models.apiKey')}
                  aria-pressed={revealKey}
                  className="absolute end-1 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  {revealKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
            )}
          </Field>

          <Collapsible
            open={advancedOpen}
            onOpenChange={setAdvancedOpen}
            className="border-t border-border pt-3"
          >
            <CollapsibleTrigger className="group flex w-fit items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground">
              <ChevronDown
                className={`h-3.5 w-3.5 transition-transform duration-200 ${
                  advancedOpen ? 'rotate-180' : ''
                }`}
                aria-hidden
              />
              {t('options.models.advanced')}
            </CollapsibleTrigger>
            <CollapsibleContent>
              <div className="flex flex-col gap-4 pt-3">
                <Field
                  label={t('options.models.sessionHeader')}
                  hint={
                    autoSessionHeader
                      ? t('options.models.sessionHeaderAutoHint')
                      : t('options.models.sessionHeaderHint')
                  }
                  error={
                    !autoSessionHeader && errors.sessionHeader
                      ? t(errors.sessionHeader)
                      : undefined
                  }
                >
                  {(props) =>
                    autoSessionHeader ? (
                      <Input
                        {...props}
                        value={sessionHeaderValue ?? ''}
                        disabled
                        dir="ltr"
                        spellCheck={false}
                        className="font-mono text-xs"
                      />
                    ) : (
                      <Input
                        {...props}
                        value={value.sessionHeader ?? ''}
                        onChange={(e) => patch({ sessionHeader: e.target.value }, 'sessionHeader')}
                        placeholder={t('options.models.sessionHeaderPlaceholder')}
                        dir="ltr"
                        spellCheck={false}
                        className="font-mono text-xs"
                      />
                    )
                  }
                </Field>
              </div>
            </CollapsibleContent>
          </Collapsible>
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            {t('common.cancel')}
          </Button>
          <Button onClick={handleSave} disabled={saving}>
            {t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
