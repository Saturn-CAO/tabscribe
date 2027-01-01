import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { t, languageLabel } from '../core/i18n';
import { getSettings, onSettingsChanged, resetSettings, setSettings as persistSettings } from '../core/storage/settings';
import { deepMerge, normalizeSettings, type DeepPartial, type Settings } from '../core/storage/schema';
import { buildFilename, todayString } from '../core/export/format';
import { formatBytes, loadCatalog, type CatalogProvider } from '../core/asr/catalog';
import {
  ensureProviderFiles,
  installedSize,
  isProviderInstalled,
  removeAllProviderFiles,
  removeProviderFiles,
} from '../core/asr/model-store';
import { CLOUD_CANDIDATES, FREE_API_COLLECTION_URL } from '../core/cloud-candidates';
import { CLOUD_PROVIDERS, cloudBaseUrl, getCloudProvider, type CloudProvider } from '../core/cloud/providers';
import { originPatternForUrl, testCloudConnection } from '../core/cloud/client';
import { SUMMARY_PROVIDERS, summaryBaseUrl, type SummaryProvider } from '../core/summary/providers';
import { resolveSummaryRequest, testSummaryConnection } from '../core/summary/client';
import { AppearanceEditor } from '../shared/components/AppearanceEditor';
import { Toast, useToast } from '../shared/components/Toast';
import { CheckIcon } from '../shared/components/Icons';

type TabKey = 'backend' | 'behavior' | 'save' | 'appearance' | 'privacy' | 'diag' | 'about';

interface InstallState {
  status: 'idle' | 'downloading' | 'done' | 'error';
  loaded: number;
  total: number;
  error?: string;
}

interface WebgpuState {
  status: 'checking' | 'available' | 'unavailable';
  reason?: string;
}

interface LastError {
  ts: number;
  code: string;
  message: string;
}

interface CloudTestState {
  status: 'testing' | 'ok' | 'fail';
  message?: string;
}

const TABS: TabKey[] = ['backend', 'behavior', 'save', 'appearance', 'privacy', 'diag', 'about'];

function browserInfo(): { name: string; major: number; ua: string } {
  const ua = navigator.userAgent;
  const edg = ua.match(/Edg\/(\d+)/);
  if (edg) return { name: 'Microsoft Edge', major: Number(edg[1]), ua };
  const chrome = ua.match(/Chrome\/(\d+)/);
  if (chrome) return { name: 'Chrome', major: Number(chrome[1]), ua };
  return { name: 'Chromium', major: 0, ua };
}

export default function App() {
  const [tab, setTab] = useState<TabKey>('backend');
  const [settings, setSettings] = useState<Settings | null>(null);
  const settingsRef = useRef<Settings | null>(null);
  const [catalog, setCatalog] = useState<CatalogProvider[]>([]);
  const [installs, setInstalls] = useState<Record<string, InstallState>>({});
  const [webgpu, setWebgpu] = useState<WebgpuState>({ status: 'checking' });
  const [lastError, setLastError] = useState<LastError | null>(null);
  const [modelSizes, setModelSizes] = useState<Record<string, number>>({});
  const [cloudTest, setCloudTest] = useState<Record<string, CloudTestState>>({});
  const [summaryTest, setSummaryTest] = useState<Record<string, CloudTestState>>({});
  const { toast, showToast } = useToast(2400);

  const applyNext = useCallback(async (next: Settings) => {
    const normalized = normalizeSettings(next);
    settingsRef.current = normalized;
    setSettings(normalized);
    await persistSettings(normalized);
  }, []);

  const patchSettings = useCallback(
    async (patch: DeepPartial<Settings>) => {
      const cur = settingsRef.current;
      if (!cur) return;
      await applyNext(deepMerge(cur, patch));
    },
    [applyNext],
  );

  /** 用于需要删除键（如 models.installed[id]）的修改 */
  const mutateSettings = useCallback(
    async (mutator: (cur: Settings) => Settings) => {
      const cur = settingsRef.current;
      if (!cur) return;
      await applyNext(mutator(cur));
    },
    [applyNext],
  );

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
    chrome.storage.local.get('tabscribe.lastError').then((r) => {
      if (alive && r['tabscribe.lastError']) setLastError(r['tabscribe.lastError'] as LastError);
    });
    const onStorage = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && changes['tabscribe.lastError']?.newValue) {
        setLastError(changes['tabscribe.lastError'].newValue as LastError);
      }
    };
    chrome.storage.onChanged.addListener(onStorage);
    return () => {
      alive = false;
      off();
      chrome.storage.onChanged.removeListener(onStorage);
    };
  }, []);

  // WebGPU 检测
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const nav = navigator as unknown as { gpu?: { requestAdapter(): Promise<unknown | null> } };
        if (!nav.gpu) {
          if (alive) setWebgpu({ status: 'unavailable', reason: 'navigator.gpu 不存在' });
          return;
        }
        const adapter = await nav.gpu.requestAdapter();
        if (alive) {
          if (adapter) setWebgpu({ status: 'available' });
          else setWebgpu({ status: 'unavailable', reason: '未获取到 GPU 适配器' });
        }
      } catch (e) {
        if (alive) setWebgpu({ status: 'unavailable', reason: String((e as Error)?.message ?? e) });
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  // 读取各已安装模型实际占用
  useEffect(() => {
    if (!settings) return;
    let alive = true;
    (async () => {
      const ids = Object.keys(settings.models.installed);
      const entries = await Promise.all(ids.map(async (id) => [id, await installedSize(id).catch(() => 0)] as const));
      if (!alive) return;
      const map: Record<string, number> = {};
      for (const [id, size] of entries) map[id] = size;
      setModelSizes(map);
    })();
    return () => {
      alive = false;
    };
  }, [settings]);

  const installProvider = useCallback(
    async (p: CatalogProvider) => {
      if (installs[p.id]?.status === 'downloading') return;
      setInstalls((prev) => ({ ...prev, [p.id]: { status: 'downloading', loaded: 0, total: p.sizeBytes } }));
      try {
        const res = await ensureProviderFiles(p, (loaded, total) => {
          setInstalls((prev) => ({ ...prev, [p.id]: { status: 'downloading', loaded, total } }));
        });
        await mutateSettings((cur) => ({
          ...cur,
          models: {
            ...cur.models,
            installed: { ...cur.models.installed, [p.id]: { version: res.version, size: p.sizeBytes } },
          },
        }));
        setInstalls((prev) => ({ ...prev, [p.id]: { status: 'done', loaded: p.sizeBytes, total: p.sizeBytes } }));
        showToast(t('common.installed'));
      } catch (e) {
        setInstalls((prev) => ({
          ...prev,
          [p.id]: { status: 'error', loaded: 0, total: p.sizeBytes, error: String((e as Error)?.message ?? e) },
        }));
      }
    },
    [installs, mutateSettings, showToast],
  );

  const deleteProvider = useCallback(
    async (p: CatalogProvider) => {
      if (!window.confirm(t('opt.backend.deleteConfirm', { name: p.name }))) return;
      await removeProviderFiles(p.id);
      await mutateSettings((cur) => {
        const installed = { ...cur.models.installed };
        delete installed[p.id];
        return { ...cur, models: { ...cur.models, installed } };
      });
      setInstalls((prev) => {
        const next = { ...prev };
        delete next[p.id];
        return next;
      });
      showToast(t('opt.models.deleted'));
    },
    [mutateSettings, showToast],
  );

  const deleteAllModels = useCallback(async () => {
    if (!window.confirm(t('opt.privacy.deleteModels') + '？')) return;
    await removeAllProviderFiles();
    await mutateSettings((cur) => ({ ...cur, models: { ...cur.models, installed: {} } }));
    showToast(t('opt.privacy.deleteModelsDone'));
  }, [mutateSettings, showToast]);

  const resetConfig = useCallback(async () => {
    if (!window.confirm(t('opt.privacy.resetConfirm'))) return;
    const base = await resetSettings();
    // 模型文件仍留在磁盘：按 OPFS 实际状态回填 installed
    const installed: Settings['models']['installed'] = {};
    for (const p of catalog) {
      try {
        if (await isProviderInstalled(p)) {
          installed[p.id] = { version: p.version || 'v1', size: p.sizeBytes };
        }
      } catch {
        /* noop */
      }
    }
    await applyNext({ ...base, models: { ...base.models, installed } });
    showToast(t('opt.privacy.resetDone'));
  }, [applyNext, catalog, showToast]);

  // 云端 API：请求该服务地址的访问授权（自定义地址需要 optional_host_permissions），再用 /models 测试 Key
  const testCloud = useCallback(
    async (p: CloudProvider) => {
      const entry = settingsRef.current?.cloud[p.id] ?? { apiKey: '' };
      if (!(entry.apiKey ?? '').trim()) {
        setCloudTest((prev) => ({ ...prev, [p.id]: { status: 'fail', message: t('cloud.needKey') } }));
        return;
      }
      const pattern = originPatternForUrl(cloudBaseUrl(p, entry.baseUrl));
      setCloudTest((prev) => ({ ...prev, [p.id]: { status: 'testing' } }));
      if (pattern) {
        try {
          // 必须在用户手势内首先调用 request；已由 host_permissions 覆盖的地址会直接返回 true
          const granted = await chrome.permissions.request({ origins: [pattern] });
          if (!granted) {
            setCloudTest((prev) => ({
              ...prev,
              [p.id]: { status: 'fail', message: t('cloud.permissionDenied', { origin: pattern }) },
            }));
            return;
          }
        } catch (e) {
          setCloudTest((prev) => ({
            ...prev,
            [p.id]: { status: 'fail', message: t('cloud.permissionError', { message: String((e as Error)?.message ?? e) }) },
          }));
          return;
        }
      }
      const res = await testCloudConnection(p, entry);
      setCloudTest((prev) => ({ ...prev, [p.id]: { status: res.ok ? 'ok' : 'fail', message: res.message } }));
    },
    [],
  );

  // 摘要后端：与云端识别类似，自定义地址需要按需申请域名授权，再用一条极短对话请求验证连通性
  const testSummary = useCallback(
    async (p: SummaryProvider) => {
      const entry = settingsRef.current?.summaries?.[p.id] ?? {};
      const cfg = resolveSummaryRequest(p, entry);
      if (p.needsKey && !cfg.apiKey) {
        setSummaryTest((prev) => ({ ...prev, [p.id]: { status: 'fail', message: t('cloud.needKey') } }));
        return;
      }
      if (!cfg.endpoint) {
        setSummaryTest((prev) => ({ ...prev, [p.id]: { status: 'fail', message: '请先填写 Base URL（接口地址）' } }));
        return;
      }
      const pattern = originPatternForUrl(summaryBaseUrl(p, entry.baseUrl));
      setSummaryTest((prev) => ({ ...prev, [p.id]: { status: 'testing' } }));
      if (pattern) {
        try {
          const granted = await chrome.permissions.request({ origins: [pattern] });
          if (!granted) {
            setSummaryTest((prev) => ({
              ...prev,
              [p.id]: { status: 'fail', message: t('cloud.permissionDenied', { origin: pattern }) },
            }));
            return;
          }
        } catch (e) {
          setSummaryTest((prev) => ({
            ...prev,
            [p.id]: { status: 'fail', message: t('cloud.permissionError', { message: String((e as Error)?.message ?? e) }) },
          }));
          return;
        }
      }
      const res = await testSummaryConnection(p, entry);
      setSummaryTest((prev) => ({ ...prev, [p.id]: { status: res.ok ? 'ok' : 'fail', message: res.message } }));
    },
    [],
  );

  const browser = useMemo(browserInfo, []);
  const manifestVersion = chrome.runtime.getManifest().version;
  const compatOk = browser.major >= 138;

  const diagText = useMemo(() => {
    const lines = [
      `TabScribe ${manifestVersion}`,
      `Browser: ${browser.name} ${browser.major}`,
      `UA: ${browser.ua}`,
      `Compat(>=138): ${compatOk ? 'ok' : 'too low'}`,
      `WebGPU: ${webgpu.status}${webgpu.reason ? ` (${webgpu.reason})` : ''}`,
      `LastError: ${lastError ? `${new Date(lastError.ts).toISOString()} [${lastError.code}] ${lastError.message}` : 'none'}`,
    ];
    return lines.join('\n');
  }, [browser, compatOk, lastError, manifestVersion, webgpu]);

  if (!settings) {
    return (
      <div className="page" style={{ padding: 40 }}>
        <span className="muted">{t('opt.loading')}</span>
      </div>
    );
  }

  const provider = catalog.find((p) => p.id === settings.provider.id);
  const selectedCloud = settings.provider.kind === 'cloud' ? getCloudProvider(settings.provider.id) : undefined;
  const languages = selectedCloud ? selectedCloud.languages : (provider?.languages ?? ['auto', 'zh', 'en']);
  const installedIds = Object.keys(settings.models.installed);
  const totalModelSize = installedIds.reduce((s, id) => s + (modelSizes[id] || settings.models.installed[id]?.size || 0), 0);
  const templatePreview = buildFilename(settings.save.filenameTemplate, '示例标签页标题', 'txt', todayString());

  return (
    <div className="op-shell">
      <aside className="op-side">
        <div className="op-brand">
          <img src={chrome.runtime.getURL('icons/icon48.png')} alt="" />
          TabScribe
        </div>
        {TABS.map((k) => (
          <button key={k} className="op-nav-btn" aria-current={tab === k} onClick={() => setTab(k)}>
            {t(`options.nav.${k}`)}
          </button>
        ))}
      </aside>

      <main className="op-main">
        <h1 className="op-h1">{t('options.title')}</h1>
        <p className="op-sub">{t('options.subtitle')}</p>

        {/* ---------------- 识别后端 ---------------- */}
        {tab === 'backend' && (
          <>
            <div className="op-section-title">{t('opt.backend.localTitle')}</div>
            {catalog.map((p) => {
              const isCurrent = settings.provider.id === p.id;
              const isInstalled = !!settings.models.installed[p.id];
              const inst = installs[p.id];
              const downloading = inst?.status === 'downloading';
              const pctVal = inst && inst.total > 0 ? Math.min(100, Math.round((inst.loaded / inst.total) * 100)) : 0;
              return (
                <div className="card" key={p.id} style={isCurrent ? { borderColor: 'var(--accent)' } : undefined}>
                  <div className="op-card-head">
                    <div className="grow">
                      <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                        <span className="model-name">{p.name}</span>
                        {p.recommended && <span className="badge accent">{t('common.recommended')}</span>}
                        {isCurrent && <span className="badge accent">{t('opt.backend.current')}</span>}
                        {isInstalled ? <span className="badge ok">{t('common.installed')}</span> : <span className="badge">{t('common.notInstalled')}</span>}
                      </div>
                      <p className="model-desc" style={{ marginTop: 6 }}>
                        {p.description}
                      </p>
                      <div className="tag-list" style={{ marginTop: 10 }}>
                        <span className="badge">{t(`streaming.${p.streaming}`)}</span>
                        {p.license && <span className="badge">{p.license}</span>}
                        <span className="badge">{formatBytes(p.sizeBytes)}</span>
                        {p.minMemoryMB && <span className="badge">内存 ≥ {p.minMemoryMB} MB</span>}
                        {p.needsWebGPU && <span className="badge">需要 WebGPU</span>}
                        {(p.languages ?? []).map((code) => (
                          <span className="badge" key={code}>
                            {languageLabel(code)}
                          </span>
                        ))}
                      </div>
                    </div>
                    <div className="stack" style={{ alignItems: 'flex-end', flex: 'none' }}>
                      {!isCurrent && (
                        <button className="btn small" onClick={() => void patchSettings({ provider: { kind: 'local', id: p.id } })}>
                          {t('opt.backend.setCurrent')}
                        </button>
                      )}
                      {isInstalled ? (
                        <button className="btn small danger" disabled={downloading} onClick={() => void deleteProvider(p)}>
                          {t('common.delete')}
                        </button>
                      ) : (
                        <button className="btn small primary" disabled={downloading} onClick={() => void installProvider(p)}>
                          {downloading ? t('common.installing') : inst?.status === 'error' ? t('common.retry') : t('common.install')}
                        </button>
                      )}
                    </div>
                  </div>

                  {downloading && inst && (
                    <div style={{ marginTop: 12 }}>
                      <div className="progress">
                        <div style={{ width: `${pctVal}%` }} />
                      </div>
                      <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
                        {t('status.downloading', { percent: pctVal })} · {formatBytes(inst.loaded)} / {formatBytes(inst.total)}
                      </div>
                    </div>
                  )}
                  {inst?.status === 'error' && (
                    <div style={{ marginTop: 8, fontSize: 12, color: 'var(--danger)', wordBreak: 'break-word' }}>{inst.error}</div>
                  )}
                  <p className="op-note">
                    {t('ob.backend.downloadNote', { size: formatBytes(p.sizeBytes) })}
                    {p.licenseUrl && (
                      <>
                        {' '}
                        <a href={p.licenseUrl} target="_blank" rel="noreferrer">
                          {p.license} ↗
                        </a>
                      </>
                    )}
                  </p>
                </div>
              );
            })}

            <div className="op-section-title">{t('opt.backend.mode')}</div>
            <div className="card">
              <div className="setting-row column">
                <div className="segmented" role="group" aria-label={t('opt.backend.mode')}>
                  {(['fast', 'balanced', 'accurate'] as const).map((m) => (
                    <button key={m} aria-pressed={settings.mode === m} onClick={() => void patchSettings({ mode: m })}>
                      {t(`mode.${m}`)}
                    </button>
                  ))}
                </div>
                <span className="st-desc">{t('opt.backend.modeDesc')}</span>
              </div>
            </div>

            <div className="op-section-title">{t('opt.backend.webgpu')}</div>
            <div className="card">
              <div className="setting-row">
                <div className="st">
                  <span className="st-title">{t('opt.backend.webgpu')}</span>
                  <span className="st-desc">
                    {webgpu.status === 'unavailable' ? t('opt.backend.webgpuUnavailable', { reason: webgpu.reason ?? t('common.unknown') }) : t('opt.backend.webgpuDesc')}
                  </span>
                </div>
                <div className="st-ctl">
                  <button
                    className="switch"
                    role="switch"
                    aria-checked={settings.gpu.webgpuEnabled}
                    aria-label={t('opt.backend.webgpu')}
                    disabled={webgpu.status !== 'available'}
                    onClick={() => void patchSettings({ gpu: { webgpuEnabled: !settings.gpu.webgpuEnabled } })}
                  />
                </div>
              </div>
            </div>

            <div className="op-section-title">{t('opt.backend.cloudTitle')}</div>
            <p className="op-note" style={{ marginTop: 0, marginBottom: 10 }}>
              {t('opt.backend.cloudNote')}
            </p>
            {CLOUD_PROVIDERS.map((cp) => {
              const entry = settings.cloud[cp.id] ?? { apiKey: '' };
              const isCurrent = settings.provider.kind === 'cloud' && settings.provider.id === cp.id;
              const configured = (entry.apiKey ?? '').trim().length > 0;
              const ct = cloudTest[cp.id];
              return (
                <div className="card" key={cp.id} style={isCurrent ? { borderColor: 'var(--accent)' } : undefined}>
                  <div className="op-card-head">
                    <div className="grow">
                      <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                        <span className="model-name">{cp.name}</span>
                        {isCurrent && <span className="badge accent">{t('opt.backend.current')}</span>}
                        {configured ? <span className="badge ok">{t('cloud.configured')}</span> : <span className="badge">{t('cloud.notConfigured')}</span>}
                      </div>
                      <p className="model-desc" style={{ marginTop: 6 }}>
                        {cp.note}
                      </p>
                      {cp.consoleUrl && (
                        <p className="op-note">
                          {t('cloud.getKeyAt')}{' '}
                          <a href={cp.consoleUrl} target="_blank" rel="noreferrer">
                            {cp.consoleLabel} ↗
                          </a>
                        </p>
                      )}
                    </div>
                    <div className="stack" style={{ alignItems: 'flex-end', flex: 'none' }}>
                      {!isCurrent && (
                        <button
                          className="btn small"
                          disabled={!configured}
                          onClick={() => void patchSettings({ provider: { kind: 'cloud', id: cp.id } })}
                        >
                          {t('opt.backend.setCurrent')}
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="kv-rows" style={{ marginTop: 8 }}>
                    <div className="setting-row">
                      <span className="st-title">{t('cloud.apiKey')}</span>
                      <input
                        className="input"
                        style={{ width: 300 }}
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                        value={entry.apiKey ?? ''}
                        placeholder={t('cloud.apiKeyPlaceholder')}
                        aria-label={`${cp.name} ${t('cloud.apiKey')}`}
                        onChange={(e) => void patchSettings({ cloud: { [cp.id]: { apiKey: e.target.value } } })}
                      />
                    </div>
                    <div className="setting-row">
                      <span className="st-title">{t('cloud.model')}</span>
                      <input
                        className="input"
                        style={{ width: 300 }}
                        list={`cloud-models-${cp.id}`}
                        spellCheck={false}
                        value={entry.model ?? ''}
                        placeholder={cp.defaultModel || t('cloud.modelPlaceholder')}
                        aria-label={`${cp.name} ${t('cloud.model')}`}
                        onChange={(e) => void patchSettings({ cloud: { [cp.id]: { model: e.target.value } } })}
                      />
                      <datalist id={`cloud-models-${cp.id}`}>
                        {cp.models.map((m) => (
                          <option key={m} value={m} />
                        ))}
                      </datalist>
                    </div>
                    <div className="setting-row">
                      <span className="st-title">{t('cloud.baseUrl')}</span>
                      <input
                        className="input"
                        style={{ width: 300 }}
                        spellCheck={false}
                        value={entry.baseUrl ?? ''}
                        placeholder={cp.defaultBaseUrl || 'https://api.example.com/v1'}
                        aria-label={`${cp.name} ${t('cloud.baseUrl')}`}
                        onChange={(e) => void patchSettings({ cloud: { [cp.id]: { baseUrl: e.target.value } } })}
                      />
                    </div>
                  </div>

                  <div style={{ marginTop: 10, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    <button className="btn small" disabled={ct?.status === 'testing'} onClick={() => void testCloud(cp)}>
                      {ct?.status === 'testing' ? t('cloud.testing') : t('cloud.test')}
                    </button>
                    {ct?.message && (
                      <span style={{ fontSize: 12, color: ct.status === 'ok' ? 'var(--ok)' : 'var(--danger)', wordBreak: 'break-word' }}>
                        {ct.message}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}

            <div className="card">
              <p className="op-note" style={{ marginTop: 0 }}>
                {t('cloud.moreVendors')}
              </p>
              <div className="cloud-list" style={{ marginTop: 8 }}>
                {CLOUD_CANDIDATES.filter((c) => !CLOUD_PROVIDERS.some((p) => p.id === c.id && !p.custom)).map((c) => (
                  <div className="cloud-mini" key={c.id}>
                    <div className="cm-top">
                      <span className="cm-name">{c.name}</span>
                      <a href={c.consoleUrl} target="_blank" rel="noreferrer">
                        {t('ob.aboutConsoleLink')}
                      </a>
                    </div>
                    <span className="cm-meta">{t('ob.cloudMeta', { chinese: c.chinese, streaming: c.streaming ? t('streaming.true') : t('ob.cloudFileLevel'), quota: c.freeQuota })}</span>
                  </div>
                ))}
              </div>
              <div className="cloud-list" style={{ marginTop: 10 }}>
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
            </div>

            <div className="op-section-title" style={{ marginTop: 26 }}>
              {t('opt.summary.title')}
            </div>
            <p className="op-note" style={{ marginTop: 0, marginBottom: 10 }}>
              {t('opt.summary.note')}
            </p>
            {SUMMARY_PROVIDERS.map((sp) => {
              const entry = settings.summaries?.[sp.id] ?? {};
              const isCurrent = settings.summary.providerId === sp.id;
              const configured = sp.needsKey ? (entry.apiKey ?? '').trim().length > 0 : true;
              const st = summaryTest[sp.id];
              return (
                <div className="card" key={sp.id} style={isCurrent ? { borderColor: 'var(--accent)' } : undefined}>
                  <div className="op-card-head">
                    <div className="grow">
                      <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                        <span className="model-name">{sp.name}</span>
                        {isCurrent && <span className="badge accent">{t('opt.summary.current')}</span>}
                        {configured ? (
                          <span className="badge ok">{t('cloud.configured')}</span>
                        ) : (
                          <span className="badge">{t('cloud.notConfigured')}</span>
                        )}
                      </div>
                      <p className="model-desc" style={{ marginTop: 6 }}>
                        {sp.note}
                      </p>
                      {sp.consoleUrl && (
                        <p className="op-note">
                          {t('cloud.getKeyAt')}{' '}
                          <a href={sp.consoleUrl} target="_blank" rel="noreferrer">
                            {sp.consoleLabel} ↗
                          </a>
                        </p>
                      )}
                    </div>
                    <div className="stack" style={{ alignItems: 'flex-end', flex: 'none' }}>
                      {!isCurrent && (
                        <button
                          className="btn small"
                          onClick={() => void patchSettings({ summary: { providerId: sp.id } })}
                        >
                          {t('opt.summary.setCurrent')}
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="kv-rows" style={{ marginTop: 8 }}>
                    <div className="setting-row">
                      <span className="st-title">{t('cloud.apiKey')}</span>
                      <input
                        className="input"
                        style={{ width: 300 }}
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                        value={entry.apiKey ?? ''}
                        placeholder={sp.needsKey ? t('cloud.apiKeyPlaceholder') : t('opt.summary.keyOptional')}
                        aria-label={`${sp.name} ${t('cloud.apiKey')}`}
                        onChange={(e) => void patchSettings({ summaries: { [sp.id]: { apiKey: e.target.value } } })}
                      />
                    </div>
                    <div className="setting-row">
                      <span className="st-title">{t('cloud.model')}</span>
                      <input
                        className="input"
                        style={{ width: 300 }}
                        list={`summary-models-${sp.id}`}
                        spellCheck={false}
                        value={entry.model ?? ''}
                        placeholder={sp.defaultModel || t('opt.summary.modelPlaceholder')}
                        aria-label={`${sp.name} ${t('cloud.model')}`}
                        onChange={(e) => void patchSettings({ summaries: { [sp.id]: { model: e.target.value } } })}
                      />
                      <datalist id={`summary-models-${sp.id}`}>
                        {sp.models.map((m) => (
                          <option key={m} value={m} />
                        ))}
                      </datalist>
                    </div>
                    <div className="setting-row">
                      <span className="st-title">{t('cloud.baseUrl')}</span>
                      <input
                        className="input"
                        style={{ width: 300 }}
                        spellCheck={false}
                        value={entry.baseUrl ?? ''}
                        placeholder={sp.defaultBaseUrl || 'https://api.example.com/v1'}
                        aria-label={`${sp.name} ${t('cloud.baseUrl')}`}
                        onChange={(e) => void patchSettings({ summaries: { [sp.id]: { baseUrl: e.target.value } } })}
                      />
                    </div>
                  </div>

                  <div style={{ marginTop: 10, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    <button className="btn small" disabled={st?.status === 'testing'} onClick={() => void testSummary(sp)}>
                      {st?.status === 'testing' ? t('opt.summary.testing') : t('opt.summary.test')}
                    </button>
                    {st?.message && (
                      <span style={{ fontSize: 12, color: st.status === 'ok' ? 'var(--ok)' : 'var(--danger)', wordBreak: 'break-word' }}>
                        {st.message}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </>
        )}

        {/* ---------------- 默认行为 ---------------- */}
        {tab === 'behavior' && (
          <div className="card">
            <div className="kv-rows">
              <div className="setting-row">
                <div className="st">
                  <span className="st-title">{t('opt.behavior.language')}</span>
                  <span className="st-desc">{t('opt.behavior.langNote')}</span>
                </div>
                <div className="st-ctl">
                  <select
                    className="input"
                    style={{ width: 150 }}
                    value={settings.language}
                    aria-label={t('opt.behavior.language')}
                    onChange={(e) => void patchSettings({ language: e.target.value })}
                  >
                    {languages.map((code) => (
                      <option key={code} value={code}>
                        {languageLabel(code)}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="setting-row">
                <div className="st">
                  <span className="st-title">{t('opt.behavior.playOriginal')}</span>
                  <span className="st-desc">{t('opt.behavior.playOriginalNote')}</span>
                </div>
                <div className="st-ctl">
                  <button
                    className="switch"
                    role="switch"
                    aria-checked={settings.playOriginal}
                    aria-label={t('opt.behavior.playOriginal')}
                    onClick={() => void patchSettings({ playOriginal: !settings.playOriginal })}
                  />
                </div>
              </div>

              <div className="setting-row">
                <div className="st">
                  <span className="st-title">{t('opt.behavior.showTimestamps')}</span>
                  <span className="st-desc">{t('opt.behavior.showTimestampsNote')}</span>
                </div>
                <div className="st-ctl">
                  <button
                    className="switch"
                    role="switch"
                    aria-checked={settings.timestamps.showInTranscript}
                    aria-label={t('opt.behavior.showTimestamps')}
                    onClick={() =>
                      void patchSettings({ timestamps: { showInTranscript: !settings.timestamps.showInTranscript } })
                    }
                  />
                </div>
              </div>

              <div className="setting-row">
                <div className="st">
                  <span className="st-title">{t('opt.behavior.exportTimestamps')}</span>
                  <span className="st-desc">{t('opt.behavior.exportTimestampsNote')}</span>
                </div>
                <div className="st-ctl">
                  <button
                    className="switch"
                    role="switch"
                    aria-checked={settings.timestamps.includeInExport}
                    aria-label={t('opt.behavior.exportTimestamps')}
                    onClick={() =>
                      void patchSettings({ timestamps: { includeInExport: !settings.timestamps.includeInExport } })
                    }
                  />
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ---------------- 保存 ---------------- */}
        {tab === 'save' && (
          <div className="card">
            <div className="kv-rows">
              <div className="setting-row">
                <div className="st">
                  <span className="st-title">{t('opt.behavior.save')}</span>
                  <span className="st-desc">{t(`save.${settings.save.mode}.desc`)}</span>
                </div>
                <div className="st-ctl">
                  <div className="segmented" role="group" aria-label={t('opt.behavior.save')}>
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
                  <span className="st-title">{t('opt.behavior.dir')}</span>
                  <span className="st-desc">{t('ob.prefs.dirNote')}</span>
                </div>
                <div className="st-ctl">
                  <input
                    className="input"
                    style={{ width: 180 }}
                    value={settings.save.dir}
                    aria-label={t('opt.behavior.dir')}
                    onChange={(e) => void patchSettings({ save: { dir: e.target.value } })}
                  />
                </div>
              </div>

              <div className="setting-row">
                <div className="st">
                  <span className="st-title">{t('opt.behavior.filenameTemplate')}</span>
                  <span className="st-desc">{t('opt.behavior.filenameHint')}</span>
                  <span className="st-desc">{t('opt.behavior.filenamePreview', { name: templatePreview })}</span>
                </div>
                <div className="st-ctl">
                  <input
                    className="input"
                    style={{ width: 240 }}
                    value={settings.save.filenameTemplate}
                    aria-label={t('opt.behavior.filenameTemplate')}
                    onChange={(e) => void patchSettings({ save: { filenameTemplate: e.target.value } })}
                  />
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ---------------- 外观 ---------------- */}
        {tab === 'appearance' && (
          <div className="card">
            <AppearanceEditor appearance={settings.appearance} onChange={(patch) => void patchSettings({ appearance: patch })} />
          </div>
        )}

        {/* ---------------- 数据与隐私 ---------------- */}
        {tab === 'privacy' && (
          <>
            <div className="op-section-title">{t('opt.privacy.models')}</div>
            <div className="card">
              {installedIds.length === 0 ? (
                <div className="muted">{t('opt.privacy.modelsNone')}</div>
              ) : (
                <div className="kv-rows">
                  {installedIds.map((id) => {
                    const meta = catalog.find((p) => p.id === id);
                    return (
                      <div className="setting-row" key={id}>
                        <div className="st">
                          <span className="st-title">{meta?.name ?? id}</span>
                          <span className="st-desc">{t('opt.privacy.modelsSize', { size: formatBytes(modelSizes[id] || settings.models.installed[id]?.size) })}</span>
                        </div>
                        <div className="st-ctl">
                          <span className="badge ok">
                            <CheckIcon size={12} /> {t('common.installed')}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                  <div className="setting-row">
                    <div className="st">
                      <span className="st-title">{t('opt.privacy.modelsSize', { size: formatBytes(totalModelSize) })}</span>
                    </div>
                    <div className="st-ctl">
                      <button className="btn small danger" onClick={() => void deleteAllModels()}>
                        {t('opt.privacy.deleteModels')}
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>

            <div className="op-section-title">{t('opt.privacy.reset')}</div>
            <div className="card">
              <div className="setting-row" style={{ paddingTop: 0 }}>
                <div className="st">
                  <span className="st-desc">{t('opt.privacy.statement')}</span>
                </div>
                <div className="st-ctl">
                  <button className="btn small danger" onClick={() => void resetConfig()}>
                    {t('opt.privacy.reset')}
                  </button>
                </div>
              </div>
            </div>

            <div className="op-section-title">{t('opt.privacy.licenses')}</div>
            <div className="card">
              <div className="kv-rows">
                <div className="setting-row">
                  <span className="st-desc">{t('opt.privacy.licensePixel')}</span>
                </div>
                <div className="setting-row">
                  <span className="st-desc">{t('opt.privacy.licenseEngine')}</span>
                </div>
                <div className="setting-row">
                  <span className="st-desc">{t('opt.privacy.licenseModel')}</span>
                </div>
              </div>
            </div>
          </>
        )}

        {/* ---------------- 诊断 ---------------- */}
        {tab === 'diag' && (
          <div className="card">
            <div className="kv-rows">
              <div className="setting-row">
                <span className="st-title">{t('opt.diag.version')}</span>
                <span>{manifestVersion}</span>
              </div>
              <div className="setting-row">
                <span className="st-title">{t('opt.diag.browser')}</span>
                <span>
                  {browser.name} {browser.major || ''}
                </span>
              </div>
              <div className="setting-row">
                <span className="st-title">{t('opt.diag.compat')}</span>
                <span className={`badge${compatOk ? ' ok' : ''}`}>{compatOk ? t('opt.diag.compatOk') : t('opt.diag.compatLow')}</span>
              </div>
              <div className="setting-row">
                <span className="st-title">{t('opt.diag.webgpu')}</span>
                <span>{webgpu.status === 'available' ? t('ob.hardware.available') : webgpu.status === 'checking' ? t('common.loading') : `${t('ob.hardware.unavailable')}${webgpu.reason ? `（${webgpu.reason}）` : ''}`}</span>
              </div>
              <div className="setting-row column">
                <span className="st-title">{t('opt.diag.lastError')}</span>
                <span className="st-desc" style={{ wordBreak: 'break-word' }}>
                  {lastError ? `${new Date(lastError.ts).toLocaleString()} · [${lastError.code}] ${lastError.message}` : t('opt.diag.noError')}
                </span>
              </div>
            </div>
            <div style={{ marginTop: 12 }}>
              <button
                className="btn small"
                onClick={() => {
                  void navigator.clipboard.writeText(diagText).then(
                    () => showToast(t('opt.diag.copied')),
                    () => showToast(t('opt.diag.copied')),
                  );
                }}
              >
                {t('opt.diag.copyLog')}
              </button>
            </div>
          </div>
        )}

        {/* ---------------- 关于 ---------------- */}
        {tab === 'about' && (
          <>
            <div className="card">
              <div className="row" style={{ alignItems: 'flex-start', gap: 12 }}>
                <img src={chrome.runtime.getURL('icons/icon128.png')} alt="" style={{ width: 44, height: 44, borderRadius: 10 }} />
                <div className="grow">
                  <div className="model-name">TabScribe</div>
                  <p className="model-desc" style={{ marginTop: 4 }}>
                    {t('opt.about.desc')}
                  </p>
                  <p className="op-note">{t('opt.about.docs')}</p>
                </div>
              </div>
              <div style={{ marginTop: 14 }}>
                <button
                  className="btn small"
                  onClick={() => {
                    void chrome.tabs.create({ url: chrome.runtime.getURL('onboarding/index.html') });
                  }}
                >
                  {t('opt.about.reopen')}
                </button>
              </div>
            </div>
            <div className="op-section-title">{t('opt.about.versions')}</div>
            <div className="card">
              <div className="kv-rows">
                <div className="setting-row">
                  <span className="st-desc">{t('opt.privacy.licensePixel')}</span>
                </div>
                <div className="setting-row">
                  <span className="st-desc">{t('opt.privacy.licenseEngine')}</span>
                </div>
                <div className="setting-row">
                  <span className="st-desc">{t('opt.privacy.licenseModel')}</span>
                </div>
              </div>
            </div>
          </>
        )}
      </main>
      <Toast text={toast} />
    </div>
  );
}
