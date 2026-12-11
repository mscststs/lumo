import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_UI_SETTINGS } from '@/lib/platform/storage-schema';
import type { Conversation, ModelConfig, ProviderConfig, UISettings } from '@/types';

const FIXTURE_DIR = path.resolve(__dirname, '..', 'fixtures');

/**
 * Load a fixture into the ambient jsdom `document`.
 *
 * Assigning `documentElement.innerHTML` rather than using `document.write` keeps
 * the existing `window` (and therefore any registered globals) alive, which
 * matters because the page modules read `document.defaultView`. The cost is that
 * attributes on `<html>` itself are not part of `innerHTML`, so they are copied
 * across explicitly — `lang` in particular is real page metadata that `page_read`
 * reports, and silently losing it would make fixtures diverge from real pages.
 *
 * Note: inline `<script>` in a fixture does not execute on this path. Anything a
 * test needs scripted — attaching a shadow root, say — has to be done from the
 * test itself, which is also clearer about what is being exercised.
 */
export function loadFixture(name: string): Document {
  const html = fixtureHtml(name);
  const withoutDoctype = html.replace(/<!DOCTYPE[^>]*>/i, '').trim();
  const rootTag = /^<html([^>]*)>/i.exec(withoutDoctype);

  document.documentElement.innerHTML = withoutDoctype
    .replace(/^<html[^>]*>/i, '')
    .replace(/<\/html>\s*$/i, '');

  for (const attribute of [...document.documentElement.attributes]) {
    document.documentElement.removeAttribute(attribute.name);
  }
  for (const [, name_, value] of (rootTag?.[1] ?? '').matchAll(/([\w-]+)="([^"]*)"/g)) {
    document.documentElement.setAttribute(name_!, value!);
  }

  return document;
}

function fixtureHtml(name: string): string {
  return readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
}

/**
 * Object fixtures the domain tests share.
 *
 * These were literals repeated in 20-odd files (`const provider: ProviderConfig =
 * { id: 'p1', name: 'P', … }`), which meant every field the types gained had to
 * be added in twenty places — and the copies had already drifted (one asserted a
 * 1M-token window, another 500). One builder, one set of defaults, explicit
 * overrides for the fields a test actually cares about.
 */

const PROVIDER: ProviderConfig = {
  id: 'p1',
  name: 'P',
  type: 'openai-chat',
  baseUrl: 'https://x/v1',
  apiKey: 'k',
  models: [],
};

const MODEL: ModelConfig = {
  id: 'm1',
  modelId: 'gpt-x',
  displayName: 'M',
  isVision: false,
  contextWindow: 1_000_000,
};

export function providerConfig(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return { ...PROVIDER, ...overrides };
}

export function modelConfig(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return { ...MODEL, ...overrides };
}

/** A provider carrying exactly one model, which is what most tests need. */
export function providerWithModel(
  modelOverrides: Partial<ModelConfig> = {},
  providerOverrides: Partial<ProviderConfig> = {},
): { provider: ProviderConfig; model: ModelConfig } {
  const model = modelConfig(modelOverrides);
  return { provider: providerConfig({ ...providerOverrides, models: [model] }), model };
}

export function conversationRecord(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 'c1',
    title: 'Conversation',
    messages: [],
    modelId: MODEL.id,
    providerId: PROVIDER.id,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

/** Settings as a fresh install has them, with the fields a test cares about on top. */
export function uiSettings(overrides: Partial<UISettings> = {}): UISettings {
  return { ...DEFAULT_UI_SETTINGS, ...overrides };
}
