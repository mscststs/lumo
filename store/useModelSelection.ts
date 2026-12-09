import { useState, useCallback, useEffect, useRef } from 'react';
import { storage } from '@/lib/platform/storage';
import { useStorageWatch, useStorageWatchMultiple } from '@/lib/platform/use-storage-watch';
import { panelModelKey, scopeModelKey, sessionPanelStorage } from '@/lib/platform/panel-storage';
import { scopeKey } from '@/lib/platform/panel-scope';
import { usePanelScope } from '@/lib/hooks/use-panel-scope';
import type { ProviderConfig, ModelConfig, OcrSettings } from '@/types';

export interface ModelOption {
  value: string;
  label: string;
}

interface UseModelSelectionReturn {
  providers: ProviderConfig[];
  selectedProviderId: string;
  selectedModelId: string;
  currentModelValue: string;
  allModels: ModelOption[];
  /**
   * Whether the initial read of providers and the panel's saved model has
   * finished. Until it has, `getSelectedProvider()` returns `undefined` simply
   * because nothing has loaded yet — which is indistinguishable from "no models
   * configured" without this flag. Callers that act on their own schedule
   * (rather than in response to a click) must wait for it.
   */
  isLoaded: boolean;
  getSelectedProvider: () => ProviderConfig | undefined;
  getSelectedModel: () => ModelConfig | undefined;
  isVisionModel: () => boolean;
  /**
   * Whether the current panel can accept image inputs from the user.
   *
   * `true` when either:
   * - the selected model natively supports vision, **or**
   * - OCR is enabled (a vision model will convert images to text on the fly).
   *
   * This drives all front-end gates (upload button, paste, drag-and-drop) so
   * non-vision models paired with OCR can still receive images.
   */
  canAcceptImages: () => boolean;
  handleModelChange: (value: string) => Promise<void>;
  loadData: () => Promise<void>;
}

interface UseModelSelectionOptions {
  /**
   * Panel identifier. 0 = rightmost (primary), 1 = second from right, etc.
   * Each panel persists its model selection independently.
   */
  panelId?: number;
}

/**
 * Hook that manages provider/model selection state and persistence.
 *
 * ## Scope isolation
 *
 * Each window — and, when the panel follows the active tab, each tab — maintains
 * its own model selection in `chrome.storage.session`, keyed by
 * `w${windowId}_selectedModel_${slot}` (or `w${windowId}.t${tabId}_…`). This
 * prevents switching a model in one window from affecting another.
 *
 * On every change, the selection is also written back to `chrome.storage.local`
 * under the canonical key (`selectedModel` / `selectedModel_N`), so a newly
 * opened window inherits the most recent choice as its default.
 *
 * On initialization:
 * 1. Try to read from session storage (this scope's key) — handles side panel
 *    re-open within the same browser session, and a tab that already has a
 *    model of its own.
 * 2. Fall back to the local default — handles a brand new window or tab.
 */
export function useModelSelection(options?: UseModelSelectionOptions): UseModelSelectionReturn {
  const panelId = options?.panelId ?? 0;
  const scope = usePanelScope();
  const scopeId = scope ? scopeKey(scope) : null;
  const localKey = panelModelKey(panelId);
  /**
   * The scope as of this render, for callbacks.
   *
   * A click can land after a scope change (the panel is re-keyed, the handler that
   * was on screen belongs to the old render): writing through the captured value
   * would put the selection in the wrong scope's key. `useConversations` and
   * `useComposerDraft` already read theirs from a ref; this is the same rule.
   */
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  /** Newest read wins: the load awaits providers and storage before it sets state. */
  const loadEpochRef = useRef(0);

  const [providers, setProviders] = useState<ProviderConfig[]>([]);
  const [selectedProviderId, setSelectedProviderId] = useState<string>('');
  const [selectedModelId, setSelectedModelId] = useState<string>('');
  const [isLoaded, setIsLoaded] = useState(false);
  const [ocrEnabled, setOcrEnabled] = useState(false);

  // Seed OCR state from storage on mount.
  useEffect(() => {
    void storage.getOcrSettings().then((s) => setOcrEnabled(s.enabled));
  }, []);

  // React live to OCR setting changes from the options page.
  useStorageWatch<OcrSettings>('ocrSettings', (newVal) => {
    setOcrEnabled(newVal?.enabled ?? false);
  });

  // Watch for provider changes from options page (applies to all panels/windows)
  useStorageWatchMultiple(
    ['providers'],
    useCallback((key, newValue) => {
      if (key === 'providers') {
        const newProviders = (newValue as ProviderConfig[] | undefined) || [];
        setProviders(newProviders);
      }
    }, []),
  );

  // Watch for model selection changes for THIS scope's session key
  useEffect(() => {
    if (!scope) return;
    const sessionKey = scopeModelKey(scope, panelId);

    const listener = (
      changes: { [key: string]: chrome.storage.StorageChange },
      areaName: string,
    ) => {
      if (areaName !== 'session') return;
      if (sessionKey in changes) {
        const model = changes[sessionKey]?.newValue as { providerId: string; modelId: string } | null | undefined;
        if (model) {
          setSelectedProviderId(model.providerId);
          setSelectedModelId(model.modelId);
        }
      }
    };

    chrome.storage.onChanged.addListener(listener);
    return () => chrome.storage.onChanged.removeListener(listener);
  }, [scopeId, panelId]);

  const loadData = useCallback(async () => {
    loadEpochRef.current += 1;
    const epoch = loadEpochRef.current;
    const isCurrent = () => epoch === loadEpochRef.current;
    try {
      const provs = await storage.getProviders();
      if (!isCurrent()) return;
      setProviders(provs);

      type ModelSelection = { providerId: string; modelId: string } | null | undefined;
      let selectedModel: ModelSelection = null;

      // 1. Try session storage (scope-scoped) if the scope is resolved
      if (scope) {
        const sessionKey = scopeModelKey(scope, panelId);
        const sessionResult = await chrome.storage.session.get(sessionKey);
        selectedModel = sessionResult[sessionKey] as ModelSelection;
      }

      // 2. Fall back to local storage (global default)
      if (!selectedModel) {
        const localResult = await chrome.storage.local.get(localKey);
        selectedModel = localResult[localKey] as ModelSelection;
      }
      if (!isCurrent()) return;

      if (selectedModel) {
        setSelectedProviderId(selectedModel.providerId);
        setSelectedModelId(selectedModel.modelId);
      } else if (provs.length > 0) {
        const firstProvider = provs[0]!;
        if (firstProvider.models.length > 0) {
          setSelectedProviderId(firstProvider.id);
          setSelectedModelId(firstProvider.models[0]!.id);
        }
      }
    } finally {
      if (isCurrent()) setIsLoaded(true);
    }
  }, [scopeId, panelId, localKey]);

  const getSelectedProvider = useCallback((): ProviderConfig | undefined => {
    return providers.find((p) => p.id === selectedProviderId);
  }, [providers, selectedProviderId]);

  const getSelectedModel = useCallback((): ModelConfig | undefined => {
    const provider = providers.find((p) => p.id === selectedProviderId);
    return provider?.models.find((m) => m.id === selectedModelId);
  }, [providers, selectedProviderId, selectedModelId]);

  const isVisionModel = useCallback((): boolean => {
    return getSelectedModel()?.isVision ?? false;
  }, [getSelectedModel]);

  const canAcceptImages = useCallback((): boolean => {
    return isVisionModel() || ocrEnabled;
  }, [isVisionModel, ocrEnabled]);

  const handleModelChange = useCallback(async (value: string) => {
    // value format: providerId::modelId
    const parts = value.split('::');
    const providerId = parts[0] ?? '';
    const modelId = parts[1] ?? '';
    setSelectedProviderId(providerId);
    setSelectedModelId(modelId);

    const selection = { providerId, modelId };

    // Write to session storage (scope-scoped) if the scope is resolved. The ref,
    // not the captured value: the click may land after a scope change.
    const current = scopeRef.current;
    if (current) {
      const sessionKey = scopeModelKey(current, panelId);
      await sessionPanelStorage.set({ [sessionKey]: selection });
    }

    // Always write back to local as the global default for new windows
    await chrome.storage.local.set({ [localKey]: selection });
  }, [scopeId, panelId, localKey]);

  const allModels: ModelOption[] = providers.flatMap((p) =>
    p.models.map((m) => ({
      value: `${p.id}::${m.id}`,
      label: m.displayName,
    })),
  );

  const currentModelValue =
    selectedProviderId && selectedModelId ? `${selectedProviderId}::${selectedModelId}` : '';

  return {
    providers,
    selectedProviderId,
    selectedModelId,
    currentModelValue,
    allModels,
    isLoaded,
    getSelectedProvider,
    getSelectedModel,
    isVisionModel,
    canAcceptImages,
    handleModelChange,
    loadData,
  };
}
