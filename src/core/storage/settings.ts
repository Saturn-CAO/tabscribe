import { DEFAULT_SETTINGS, deepMerge, normalizeSettings, type DeepPartial, type Settings } from './schema';

const KEY = 'settings';

export const SETTINGS_STORAGE_KEY = KEY;

export async function getSettings(): Promise<Settings> {
  try {
    const got = await chrome.storage.local.get(KEY);
    return normalizeSettings(got[KEY]);
  } catch {
    return normalizeSettings(undefined);
  }
}

export async function setSettings(next: Settings): Promise<void> {
  await chrome.storage.local.set({ [KEY]: normalizeSettings(next) });
}

export async function updateSettings(patch: DeepPartial<Settings>): Promise<Settings> {
  const current = await getSettings();
  const next = normalizeSettings(deepMerge(current, patch));
  await chrome.storage.local.set({ [KEY]: next });
  return next;
}

export async function resetSettings(): Promise<Settings> {
  const next = normalizeSettings({ ...DEFAULT_SETTINGS });
  await chrome.storage.local.set({ [KEY]: next });
  return next;
}

/** 订阅设置变化（跨页面即时生效）。返回取消订阅函数。 */
export function onSettingsChanged(cb: (settings: Settings) => void): () => void {
  const listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area !== 'local' || !(KEY in changes)) return;
    cb(normalizeSettings(changes[KEY].newValue));
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}
