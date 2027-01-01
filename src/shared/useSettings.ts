import { useEffect, useState } from 'react';
import { getSettings, onSettingsChanged } from '../core/storage/settings';
import type { Settings } from '../core/storage/schema';

/** 读取并订阅设置（所有页面共享 storage.local）。 */
export function useSettings(): { settings: Settings | null; loaded: boolean } {
  const [settings, setSettings] = useState<Settings | null>(null);
  useEffect(() => {
    let alive = true;
    getSettings().then((s) => {
      if (alive) setSettings(s);
    });
    const off = onSettingsChanged((s) => {
      if (alive) setSettings(s);
    });
    return () => {
      alive = false;
      off();
    };
  }, []);
  return { settings, loaded: settings !== null };
}
