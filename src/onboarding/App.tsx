import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { t, languageLabel } from '../core/i18n';
import { getSettings, onSettingsChanged, setSettings as persistSettings } from '../core/storage/settings';
import { deepMerge, normalizeSettings, type DeepPartial, type Settings } from '../core/storage/schema';
import { formatBytes, loadCatalog, type CatalogProvider } from '../core/asr/catalog';
import { ensureProviderFiles } from '../core/asr/model-store';
import { FREE_API_COLLECTION_URL } from '../core/cloud-candidates';
import { CLOUD_PROVIDERS } from '../core/cloud/providers';
import { Toast, useToast } from '../shared/components/Toast';
import { CheckIcon } from '../shared/components/Icons';

const STEP_COUNT = 5;

interface InstallState {
  status: 'idle' | 'downloading' | 'done' | 'error';
  loaded: number;
  total: number;
  error?: string;
}

interface HardwareState {
  webgpu: 'checking' | 'available' | 'unavailable';
  gpuReason?: string;
  cores?: number;
  memoryGb?: number;
  storageFree?: number;
}

export default function App() {
  const [step, setStep] = useState(0);
  const [settings, setSettings] = useState<Settings | null>(null);
  const settingsRef = useRef<Settings | null>(null);
  const [catalog, setCatalog] = useState<CatalogProvider[]>([]);
  const [installs, setInstalls] = useState<Record<string, InstallState>>({});
  const [hw, setHw] = useState<HardwareState>({ webgpu: 'checking' });
  const { toast, showToast } = useToast(2400);

  const patchSettings = useCallback(async (patch: DeepPartial<Settings>) => {
    const cur = settingsRef.current;
    if (!cur) return;
    const next = normalizeSettings(deepMerge(cur, patch));
    settingsRef.current = next;
    setSettings(next);
    await persistSettings(next);
  }, []);

  useEffect(() => {
    let alive = true;
    getSettings().then((s) => {
      if (!alive) return;
      settingsRef.current = s;
      setSettings(s);
    });
    const off = onSettingsChanged((s) => {
      settingsRef.current = s;
      setSettings(s);
    });
    loadCatalog().then((list) => {
      if (alive) setCatalog(list);
    });
    return () => {
      alive = false;
      off();
    };
  }, []);

  // 硬件检测
  useEffect(() => {
    let alive = true;
    (async () => {
      let webgpu: HardwareState['webgpu'] = 'unavailable';
      let gpuReason: string | undefined;
      try {
        const nav = navigator as unknown as { gpu?: { requestAdapter(): Promise<unknown | null> } };
        if (!nav.gpu) {
          gpuReason = 'navigator.gpu 不存在';
        } else {
          const adapter = await nav.gpu.requestAdapter();
          if (adapter) webgpu = 'available';
          else gpuReason = '未获取到 GPU 适配器';
        }
      } catch (e) {
        gpuReason = String((e as Error)?.message ?? e);
      }
      const cores = navigator.hardwareConcurrency || undefined;
      const memoryGb = (navigator as unknown as { deviceMemory?: number }).deviceMemory || undefined;
      let storageFree: number | undefined;
      try {
        const est = await navigator.storage.estimate();
        if (est.quota) storageFree = Math.max(0, est.quota - (est.usage ?? 0));
      } catch {
        /* noop */
      }
      if (!alive) return;
      setHw({ webgpu, gpuReason, cores, memoryGb, storageFree });
    })();
    return () => {
      alive = false;
    };
  }, []);

  const installProvider = useCallback(
    async (p: CatalogProvider) => {
      const cur = installs[p.id];
      if (cur?.status === 'downloading') return;
      setInstalls((prev) => ({ ...prev, [p.id]: { status: 'downloading', loaded: 0, total: p.sizeBytes } }));
      try {
        const res = await ensureProviderFiles(p, (loaded, total) => {
          setInstalls((prev) => ({ ...prev, [p.id]: { status: 'downloading', loaded, total } }));
        });
        await patchSettings({
          provider: { kind: 'local', id: p.id },
          models: { installed: { [p.id]: { version: res.version, size: p.sizeBytes } } },
        });
        setInstalls((prev) => ({ ...prev, [p.id]: { status: 'done', loaded: p.sizeBytes, total: p.sizeBytes } }));
      } catch (e) {
        setInstalls((prev) => ({
          ...prev,
          [p.id]: { status: 'error', loaded: 0, total: p.sizeBytes, error: String((e as Error)?.message ?? e) },
        }));
      }
    },
    [installs, patchSettings],
  );

  const finish = useCallback(
    async (skip: boolean) => {
      await patchSettings({ onboardingDone: true });
      if (skip) showToast(t('onboarding.skip'));
      try {
        const tab = await chrome.tabs.getCurrent();
        if (tab?.id !== undefined) await chrome.tabs.remove(tab.id);
      } catch {
        /* 保留页面 */
      }
    },
    [patchSettings, showToast],
  );

  const recommendTier = useMemo(() => {
    if (hw.webgpu === 'available' && (hw.memoryGb ?? 0) >= 8) return t('ob.hardware.tier.accurate');
    return t('ob.hardware.tier.balanced');
  }, [hw]);

  if (!settings) {
    return (
      <div className="page ob-page">
        <div className="muted">{t('opt.loading')}</div>
      </div>
    );
  }

  const localProviders = catalog.length > 0 ? catalog : [];

  return (
    <div className="page ob-page">
      <div className="ob-wrap">
        <div className="ob-top" style={{ position: 'relative' }}>
          {Array.from({ length: STEP_COUNT }).map((_, i) => (
            <span key={i} className={`ob-dot${i === step ? ' active' : i < step ? ' done' : ''}`} />
          ))}
          <span className="ob-step-label">{t('onboarding.step', { n: step + 1 })}</span>
        </div>

        <div className="ob-card" key={step}>
          {step === 0 && (
            <>
              <h1 className="ob-title">{t('ob.welcome.title')}</h1>
              <p className="ob-desc">{t('ob.welcome.desc')}</p>
              <ul className="ob-points">
                <li>
                  <span className="num">1</span>
                  <span>{t('ob.welcome.point1')}</span>
                </li>
                <li>
                  <span className="num">2</span>
                  <span>{t('ob.welcome.point2')}</span>
                </li>
                <li>
                  <span className="num">3</span>
                  <span>{t('ob.welcome.point3')}</span>
                </li>
              </ul>
            </>
          )}

          {step === 1 && (
            <>
              <h1 className="ob-title">{t('ob.backend.title')}</h1>
              <p className="ob-desc">{t('ob.backend.cloudNote')}</p>
              <div className="ob-cols">
                {/* 本地模型 */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div className="backend-head">
                    {t('ob.backend.local')}
                    <span className="badge accent">{t('common.recommended')}</span>
                  </div>
                  {localProviders.map((p) => {
                    const selected = settings.provider.id === p.id;
                    const inst = installs[p.id];
                    const isInstalled = !!settings.models.installed[p.id] || inst?.status === 'done';
                    const downloading = inst?.status === 'downloading';
                    const pctVal = inst && inst.total > 0 ? Math.min(100, Math.round((inst.loaded / inst.total) * 100)) : 0;
                    return (
                      <div
                        key={p.id}
                        className={`backend-card selectable${selected ? ' selected' : ''}`}
                        role="radio"
                        aria-checked={selected}
                        tabIndex={0}
                        onClick={() => void patchSettings({ provider: { kind: 'local', id: p.id } })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') void patchSettings({ provider: { kind: 'local', id: p.id } });
                        }}
                      >
                        <div className="op-card-head">
                          <div className="grow">
                            <div className="model-name">{p.name}</div>
                            <p className="model-desc">{p.description ?? t('ob.backend.localDesc')}</p>
                          </div>
                          {selected && (
                            <span className="badge accent">
                              <CheckIcon size={12} /> {t('common.recommended')}
                            </span>
                          )}
                        </div>
                        <div className="meta">
                          <span className="badge">{t(`streaming.${p.streaming}`)}</span>
                          {p.license && <span className="badge">{p.license}</span>}
                          <span className="badge">{formatBytes(p.sizeBytes)}</span>
                          {isInstalled && <span className="badge ok">{t('common.installed')}</span>}
                        </div>
                        <div className="tag-list">
                          {(p.languages ?? []).map((code) => (
                            <span key={code} className="badge">
                              {languageLabel(code)}
                            </span>
                          ))}
                        </div>
                        <div className="model-desc">{t('ob.backend.downloadNote', { size: formatBytes(p.sizeBytes) })}</div>

                        {downloading && inst && (
                          <>
                            <div className="progress">
                              <div style={{ width: `${pctVal}%` }} />
                            </div>
                            <div className="install-row muted" style={{ fontSize: 12 }}>
                              <span>
                                {t('status.downloading', { percent: pctVal })} · {formatBytes(inst.loaded)} / {formatBytes(inst.total)}
                              </span>
                            </div>
                          </>
                        )}
                        {inst?.status === 'error' && (
                          <div style={{ fontSize: 12, color: 'var(--danger)', wordBreak: 'break-word' }}>{inst.error}</div>
                        )}

                        <div className="install-row">
                          {isInstalled && !downloading ? (
                            <span className="badge ok">
                              <CheckIcon size={12} /> {t('common.installed')}
                            </span>
                          ) : (
                            <button
                              className="btn small primary"
                              disabled={downloading}
                              onClick={(e) => {
                                e.stopPropagation();
                                void installProvider(p);
                              }}
                            >
                              {downloading ? t('common.installing') : inst?.status === 'error' ? t('common.retry') : t('ob.backend.installThis')}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                  {localProviders.length === 0 && <div className="muted">{t('opt.loading')}</div>}
                </div>

                {/* 云端 API */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div className="backend-head">
                    {t('ob.backend.cloud')}
                    <span className="badge ok">{t('cloud.supported')}</span>
                  </div>
                  <div className="backend-card muted-card">
                    <p className="model-desc" style={{ marginBottom: 4 }}>
                      {t('ob.backend.cloudDesc')}
                    </p>
                    <div className="cloud-list">
                      {CLOUD_PROVIDERS.map((cp) => (
                        <div className="cloud-mini" key={cp.id}>
                          <div className="cm-top">
                            <span className="cm-name">{cp.name}</span>
                            {cp.consoleUrl ? (
                              <a href={cp.consoleUrl} target="_blank" rel="noreferrer">
                                {t('ob.aboutConsoleLink')}
                              </a>
                            ) : null}
                          </div>
                          <span className="cm-meta">{cp.note}</span>
                        </div>
                      ))}
                      <div className="cloud-mini">
                        <div className="cm-top">
                          <span className="cm-name">{t('cloud.collectionName')}</span>
                          <a href={FREE_API_COLLECTION_URL} target="_blank" rel="noreferrer">
                            {t('cloud.collectionOpen')}
                          </a>
                        </div>
                        <span className="cm-meta">{t('cloud.collectionDesc')}</span>
                      </div>
                    </div>
                    <div className="install-row" style={{ marginTop: 10 }}>
                      <button className="btn small" onClick={() => void chrome.runtime.openOptionsPage()}>
                        {t('cloud.openSettings')}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </>
          )}

          {step === 2 && (
            <>
              <h1 className="ob-title">{t('ob.hardware.title')}</h1>
              <p className="ob-desc">{t('ob.hardware.recommend', { tier: recommendTier })}</p>
              <div className="card" style={{ background: 'var(--card-bg-2)' }}>
                <div className="kv-rows">
                  <div className="setting-row">
                    <div className="st">
                      <span className="st-title">{t('ob.hardware.webgpu')}</span>
                      {hw.webgpu === 'unavailable' && hw.gpuReason && <span className="st-desc">{hw.gpuReason}</span>}
                    </div>
                    <div className="st-ctl">
                      <span className={`badge${hw.webgpu === 'available' ? ' ok' : ''}`}>
                        {hw.webgpu === 'checking'
                          ? t('common.loading')
                          : hw.webgpu === 'available'
                            ? t('ob.hardware.available')
                            : t('ob.hardware.unavailable')}
                      </span>
                    </div>
                  </div>
                  <div className="setting-row">
                    <div className="st">
                      <span className="st-title">{t('ob.hardware.cores')}</span>
                    </div>
                    <div className="st-ctl">
                      <span>{hw.cores ?? t('common.unknown')}</span>
                    </div>
                  </div>
                  <div className="setting-row">
                    <div className="st">
                      <span className="st-title">{t('ob.hardware.memory')}</span>
                    </div>
                    <div className="st-ctl">
                      <span>{hw.memoryGb ? `${hw.memoryGb} GB` : t('common.unknown')}</span>
                    </div>
                  </div>
                  <div className="setting-row">
                    <div className="st">
                      <span className="st-title">{t('ob.hardware.storage')}</span>
                    </div>
                    <div className="st-ctl">
                      <span>{hw.storageFree !== undefined ? formatBytes(hw.storageFree) : t('common.unknown')}</span>
                    </div>
                  </div>
                  <div className="setting-row">
                    <div className="st">
                      <span className="st-title">{t('ob.hardware.webgpuToggle')}</span>
                      <span className="st-desc">{t('ob.hardware.webgpuOffNote')}</span>
                    </div>
                    <div className="st-ctl">
                      <button
                        className="switch"
                        role="switch"
                        aria-checked={settings.gpu.webgpuEnabled}
                        aria-label={t('ob.hardware.webgpuToggle')}
                        disabled={hw.webgpu !== 'available'}
                        onClick={() => void patchSettings({ gpu: { webgpuEnabled: !settings.gpu.webgpuEnabled } })}
                      />
                    </div>
                  </div>
                </div>
              </div>

              <h2 className="op-section-title" style={{ marginTop: 18 }}>
                {t('ob.hardware.bigModels')}
              </h2>
              <div className="backend-card muted-card">
                <div className="backend-head">
                  <span>Whisper large-v3-turbo · Qwen3-ASR-0.6B</span>
                  <span className="badge">{t('ob.backend.cloudComing')}</span>
                </div>
                <p className="model-desc">{t('ob.hardware.bigDesc')}</p>
              </div>
            </>
          )}

          {step === 3 && (
            <>
              <h1 className="ob-title">{t('ob.prefs.title')}</h1>
              <div className="kv-rows">
                <div className="setting-row">
                  <div className="st">
                    <span className="st-title">{t('ob.prefs.playOriginal')}</span>
                    <span className="st-desc">{t('ob.prefs.playOriginalDesc')}</span>
                  </div>
                  <div className="st-ctl">
                    <button
                      className="switch"
                      role="switch"
                      aria-checked={settings.playOriginal}
                      aria-label={t('ob.prefs.playOriginal')}
                      onClick={() => void patchSettings({ playOriginal: !settings.playOriginal })}
                    />
                  </div>
                </div>

                <div className="setting-row">
                  <div className="st">
                    <span className="st-title">{t('ob.prefs.mode')}</span>
                    <span className="st-desc">{t(`mode.${settings.mode}.desc`)}</span>
                  </div>
                  <div className="st-ctl">
                    <div className="segmented" role="group" aria-label={t('ob.prefs.mode')}>
                      {(['fast', 'balanced', 'accurate'] as const).map((m) => (
                        <button key={m} aria-pressed={settings.mode === m} onClick={() => void patchSettings({ mode: m })}>
                          {t(`mode.${m}`)}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="setting-row">
                  <div className="st">
                    <span className="st-title">{t('ob.prefs.save')}</span>
                    <span className="st-desc">{t(`save.${settings.save.mode}.desc`)}</span>
                  </div>
                  <div className="st-ctl">
                    <div className="segmented" role="group" aria-label={t('ob.prefs.save')}>
                      {(['none', 'txt', 'md'] as const).map((m) => (
                        <button key={m} aria-pressed={settings.save.mode === m} onClick={() => void patchSettings({ save: { mode: m } })}>
                          {t(`save.${m}`)}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="setting-row">
                  <div className="st">
                    <span className="st-title">{t('ob.prefs.dir')}</span>
                    <span className="st-desc">{t('ob.prefs.dirNote')}</span>
                  </div>
                  <div className="st-ctl">
                    <input
                      className="input"
                      style={{ width: 160 }}
                      value={settings.save.dir}
                      aria-label={t('ob.prefs.dir')}
                      onChange={(e) => void patchSettings({ save: { dir: e.target.value } })}
                    />
                  </div>
                </div>
              </div>
            </>
          )}

          {step === 4 && (
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center', padding: '24px 0 10px' }}>
              <div
                style={{
                  width: 52,
                  height: 52,
                  borderRadius: '50%',
                  background: 'var(--accent-soft)',
                  color: 'var(--accent)',
                  display: 'grid',
                  placeItems: 'center',
                  marginBottom: 14,
                }}
              >
                <CheckIcon size={26} />
              </div>
              <h1 className="ob-title">{t('ob.done.title')}</h1>
              <p className="ob-desc" style={{ maxWidth: 460 }}>
                {t('ob.done.desc')}
              </p>
              <button className="btn" onClick={() => chrome.runtime.openOptionsPage()}>
                {t('ob.done.openSettings')}
              </button>
            </div>
          )}
        </div>

        <div className="ob-footer">
          {step < STEP_COUNT - 1 ? (
            <button className="btn ghost" onClick={() => void finish(true)}>
              {t('onboarding.skip')}
            </button>
          ) : (
            <span />
          )}
          <div className="row">
            {step > 0 && (
              <button className="btn" onClick={() => setStep((s) => Math.max(0, s - 1))}>
                {t('common.back')}
              </button>
            )}
            {step < STEP_COUNT - 1 ? (
              <button className="btn primary" onClick={() => setStep((s) => Math.min(STEP_COUNT - 1, s + 1))}>
                {step === 0 ? t('ob.welcome.start') : t('common.next')}
              </button>
            ) : (
              <button className="btn primary" onClick={() => void finish(false)}>
                {t('onboarding.finish')}
              </button>
            )}
          </div>
        </div>
      </div>
      <Toast text={toast} />
    </div>
  );
}
