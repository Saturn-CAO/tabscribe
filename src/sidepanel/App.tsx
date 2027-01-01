import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { t, languageLabel } from '../core/i18n';
import {
  sendMessage,
  type BroadcastMessage,
  type SessionQueryResponse,
  type SessionStartResponse,
  type TranscriptSnapshot,
} from '../core/messaging';
import { getSettings, onSettingsChanged } from '../core/storage/settings';
import {
  deepMerge,
  normalizeSettings,
  type AsrMode,
  type DeepPartial,
  type ProviderKind,
  type Settings,
} from '../core/storage/schema';
import {
  buildBaseFilename,
  buildFilename,
  formatClock,
  formatMarkdown,
  formatTxt,
  joinDownloadPath,
  todayString,
  type LineInput,
} from '../core/export/format';
import { downloadText } from '../core/export/download';
import { formatSummaryMarkdown, formatSummaryText } from '../core/summary/format';
import { generateSummary, summaryErrorText } from '../core/summary/orchestrator';
import { getSummaryProvider, SUMMARY_PROVIDERS } from '../core/summary/providers';
import type {
  SummaryProgress,
  SummaryResult,
  SummaryScenarioId,
  SummaryTemplateId,
  TranscriptLine,
} from '../core/summary/types';
import { SummaryPanel } from './SummaryPanel';
import { formatBytes, loadCatalog, type CatalogProvider } from '../core/asr/catalog';
import { CLOUD_PROVIDERS, getCloudProvider } from '../core/cloud/providers';
import { FREE_API_COLLECTION_URL } from '../core/cloud-candidates';
import { BG_COLORS, FONT_STACKS, TEXT_COLORS, effectiveFontSize } from '../shared/appearance';
import { Toast, useToast } from '../shared/components/Toast';
import {
  ArrowDownIcon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  ExportIcon,
  PowerIcon,
  SettingsIcon,
  VolumeOffIcon,
  VolumeOnIcon,
} from '../shared/components/Icons';
import { AppearancePanel } from './AppearancePanel';

type UiStatus = 'idle' | 'starting' | 'loading' | 'running' | 'stopping' | 'error';
type MenuKind = 'lang' | 'provider' | 'mode' | 'export' | null;

interface Line {
  id: number;
  text: string;
  t0: number;
  t1: number;
}

interface SessionMeta {
  tabTitle: string;
  tabUrl?: string;
  date: string;
  baseName: string;
  saveMode: Settings['save']['mode'];
  dir: string;
  /** 自动保存是否带时间戳（会话启动时冻结） */
  withTime: boolean;
}

/** 会话启动时冻结的配置：会话进行中面板用它渲染胶囊/菜单，不受其他面板或设置页的全局设置修改影响。 */
interface SessionConfig {
  kind: ProviderKind;
  providerId: string;
  language: string;
  mode: AsrMode;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

function openOptions(): void {
  void chrome.runtime.openOptionsPage();
}

function powerClass(status: UiStatus): string {
  if (status === 'running' || status === 'loading' || status === 'starting') return 'running';
  if (status === 'stopping') return 'busy';
  return '';
}

function ConfirmModal(props: {
  title: string;
  body: string;
  confirmText: string;
  cancelText: string;
  onConfirm: () => void;
  onCancel: () => void;
}): ReactNode {
  return (
    <div className="ts-modal-mask" role="presentation" onClick={props.onCancel}>
      <div className="ts-modal" role="dialog" aria-modal="true" aria-label={props.title} onClick={(e) => e.stopPropagation()}>
        <h3>{props.title}</h3>
        <p>{props.body}</p>
        <div className="actions">
          <button className="btn" onClick={props.onCancel}>
            {props.cancelText}
          </button>
          <button className="btn primary" onClick={props.onConfirm}>
            {props.confirmText}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function App() {
  // ---------- 设置 ----------
  const [settings, setSettingsState] = useState<Settings | null>(null);
  const settingsRef = useRef<Settings | null>(null);
  const [catalog, setCatalog] = useState<CatalogProvider[]>([]);

  // ---------- 会话 UI 状态 ----------
  const [status, setStatusState] = useState<UiStatus>('idle');
  const statusRef = useRef<UiStatus>('idle');
  const [errorText, setErrorText] = useState<string | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const linesRef = useRef<Line[]>([]);
  const lineSeq = useRef(0);
  const [partial, setPartial] = useState('');
  const partialRef = useRef('');
  const [progress, setProgress] = useState<{ loaded: number; total: number } | null>(null);
  const [loadingDetail, setLoadingDetail] = useState<string | null>(null);
  const [silentHint, setSilentHint] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);
  const bannerTimer = useRef<number | null>(null);
  const [autoScroll, setAutoScroll] = useState(true);
  const autoScrollRef = useRef(true);

  const sessionIdRef = useRef<string | null>(null);
  const sessionMetaRef = useRef<SessionMeta | null>(null);
  // 本会话的配置/静音状态（会话进行中与全局设置解耦，避免其他标签页修改设置影响本会话显示与行为）
  const [sessionCfg, setSessionCfg] = useState<SessionConfig | null>(null);
  const sessionCfgRef = useRef<SessionConfig | null>(null);
  const [sessionPlay, setSessionPlay] = useState<boolean | null>(null);
  const sessionPlayRef = useRef<boolean | null>(null);
  const lastTitleRef = useRef('');
  const lastUrlRef = useRef<string | undefined>(undefined);
  const autoSaveTimer = useRef<number | null>(null);
  const stopFallback = useRef<number | null>(null);
  const portRef = useRef<chrome.runtime.Port | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const [menu, setMenu] = useState<MenuKind>(null);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [exportWithTime, setExportWithTime] = useState(false);
  const [providerPrompt, setProviderPrompt] = useState<{ kind: 'local' | 'cloud'; providerId: string } | null>(null);

  // ---------- 摘要状态 ----------
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [summaryData, setSummaryData] = useState<SummaryResult | null>(null);
  const summaryDataRef = useRef<SummaryResult | null>(null);
  const [summaryBusy, setSummaryBusy] = useState(false);
  const [summaryProgress, setSummaryProgress] = useState<SummaryProgress | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [summaryShowTimeline, setSummaryShowTimeline] = useState(false);
  const [summaryExportTimeline, setSummaryExportTimeline] = useState(false);
  const summaryAbortRef = useRef<AbortController | null>(null);

  const { toast, showToast } = useToast(2000);
  // 测试钩子：以 ?tabId=N 打开时固定目标标签页（正常侧边栏不带该参数，走 active tab）
  const forcedTabIdRef = useRef<number | null>(null);
  // 当前面板绑定/所属的标签页（只接入、只控制这个标签页的会话；多个标签页面板可并行）
  const boundTabIdRef = useRef<number | null>(null);
  const boundWindowIdRef = useRef<number | null>(null);
  const tabSwitchSeqRef = useRef(0);
  const tabSwitchChainRef = useRef<Promise<void>>(Promise.resolve());
  useEffect(() => {
    const q = new URLSearchParams(location.search).get('tabId');
    if (q && /^\d+$/.test(q)) forcedTabIdRef.current = Number(q);
  }, []);

  /** 解析面板所属标签页（测试钩子优先，否则当前窗口活跃标签页）并缓存到 boundTabIdRef。 */
  const resolveBoundTab = useCallback(async (): Promise<chrome.tabs.Tab | undefined> => {
    if (forcedTabIdRef.current !== null) {
      boundTabIdRef.current = forcedTabIdRef.current;
      const tab = await chrome.tabs.get(forcedTabIdRef.current).catch(() => undefined);
      if (tab?.windowId !== undefined) boundWindowIdRef.current = tab.windowId;
      return tab;
    }
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.id !== undefined) {
        boundTabIdRef.current = tab.id;
        boundWindowIdRef.current = tab.windowId;
        return tab;
      }
    } catch {
      /* noop */
    }
    if (boundTabIdRef.current !== null) {
      return chrome.tabs.get(boundTabIdRef.current).catch(() => undefined);
    }
    return undefined;
  }, []);

  const applyStatus = useCallback((s: UiStatus) => {
    statusRef.current = s;
    setStatusState(s);
  }, []);

  const showBanner = useCallback((text: string, ms = 2500) => {
    setBanner(text);
    if (bannerTimer.current) window.clearTimeout(bannerTimer.current);
    bannerTimer.current = window.setTimeout(() => setBanner(null), ms);
  }, []);

  const clearSessionView = useCallback(() => {
    sessionCfgRef.current = null;
    setSessionCfg(null);
    sessionPlayRef.current = null;
    setSessionPlay(null);
  }, []);

  /** 清空摘要状态（开始新会话 / 面板切到别的标签页时调用） */
  const clearSummary = useCallback(() => {
    try {
      summaryAbortRef.current?.abort();
    } catch {
      /* noop */
    }
    summaryAbortRef.current = null;
    summaryDataRef.current = null;
    setSummaryData(null);
    setSummaryBusy(false);
    setSummaryProgress(null);
    setSummaryError(null);
    setSummaryOpen(false);
  }, []);

  const patchSettings = useCallback(async (patch: DeepPartial<Settings>) => {
    const cur = settingsRef.current;
    if (!cur) return;
    // 先乐观更新本地显示；实际写入交给 SW 串行合并（多个面板并发改设置不会互相覆盖）
    const optimistic = normalizeSettings(deepMerge(cur, patch));
    settingsRef.current = optimistic;
    setSettingsState(optimistic);
    const resp = await sendMessage<{ ok?: boolean; settings?: Settings }>({ type: 'settings.patch', patch });
    if (resp?.settings) {
      settingsRef.current = resp.settings;
      setSettingsState(resp.settings);
    }
  }, []);

  // ---------- 加载设置 / 清单 ----------
  useEffect(() => {
    let alive = true;
    getSettings().then((s) => {
      if (!alive) return;
      settingsRef.current = s;
      setSettingsState(s);
    });
    const off = onSettingsChanged((s) => {
      settingsRef.current = s;
      setSettingsState(s);
    });
    return () => {
      alive = false;
      off();
    };
  }, []);

  useEffect(() => {
    let alive = true;
    loadCatalog().then((list) => {
      if (alive) setCatalog(list);
    });
    return () => {
      alive = false;
    };
  }, []);

  // ---------- 保存辅助 ----------
  const computeMeta = useCallback(
    (
      title: string,
      url: string | undefined,
      st: Settings,
      frozen?: {
        fileBase?: string;
        saveMode?: Settings['save']['mode'];
        saveDir?: string;
        exportTimestamps?: boolean;
      },
    ): SessionMeta => {
      const date = todayString();
      return {
        tabTitle: title || '未命名',
        tabUrl: url,
        date,
        baseName: frozen?.fileBase || buildBaseFilename(st.save.filenameTemplate, title || '未命名', date),
        saveMode: frozen?.saveMode ?? st.save.mode,
        dir: frozen?.saveDir ?? st.save.dir,
        withTime: frozen?.exportTimestamps ?? st.timestamps.includeInExport === true,
      };
    },
    [],
  );

  const saveNow = useCallback(async (meta: SessionMeta): Promise<string | null> => {
    if (meta.saveMode === 'none') return null;
    const inputs: LineInput[] = linesRef.current.map((l) => ({ text: l.text, t0: l.t0 }));
    if (inputs.length === 0) return null;
    const ext = meta.saveMode;
    const content =
      ext === 'txt'
        ? formatTxt(inputs, meta.withTime)
        : formatMarkdown(inputs, { title: meta.tabTitle, date: meta.date, source: meta.tabUrl || meta.tabTitle }, meta.withTime);
    const filename = `${meta.baseName}.${ext}`;
    await downloadText(content, filename, {
      path: joinDownloadPath(meta.dir, filename),
      conflictAction: 'overwrite',
    });
    return filename;
  }, []);

  const scheduleAutoSave = useCallback(() => {
    const meta = sessionMetaRef.current;
    if (!meta || meta.saveMode === 'none') return;
    if (autoSaveTimer.current) return;
    autoSaveTimer.current = window.setTimeout(() => {
      autoSaveTimer.current = null;
      const m = sessionMetaRef.current;
      if (m) void saveNow(m).catch(() => {});
    }, 4000);
  }, [saveNow]);

  const clearTimers = useCallback(() => {
    if (autoSaveTimer.current) {
      window.clearTimeout(autoSaveTimer.current);
      autoSaveTimer.current = null;
    }
    if (stopFallback.current) {
      window.clearTimeout(stopFallback.current);
      stopFallback.current = null;
    }
  }, []);

  // ---------- 会话收尾 ----------
  const finishSession = useCallback(async () => {
    if (!sessionIdRef.current) return;
    sessionIdRef.current = null;
    clearTimers();
    clearSessionView();
    const meta = sessionMetaRef.current;
    sessionMetaRef.current = null;
    applyStatus('idle');
    setPartial('');
    partialRef.current = '';
    setProgress(null);
    setLoadingDetail(null);
    setSilentHint(false);
    setErrorText(null);
    let savedName: string | null = null;
    if (meta && meta.saveMode !== 'none' && linesRef.current.length > 0) {
      try {
        savedName = await saveNow(meta);
      } catch (e) {
        showToast(t('export.failed', { message: String((e as Error)?.message ?? e) }));
      }
    }
    if (savedName) showToast(t('export.saved', { filename: savedName }));
  }, [applyStatus, clearSessionView, clearTimers, saveNow, showToast]);

  const finishSessionWithError = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    sessionIdRef.current = null;
    clearTimers();
    clearSessionView();
    applyStatus('error');
    setPartial('');
    partialRef.current = '';
    setProgress(null);
    setLoadingDetail(null);
    setSilentHint(false);
    const meta = sessionMetaRef.current;
    sessionMetaRef.current = null;
    // 致命错误也尽量保存已定稿内容
    if (meta && meta.saveMode !== 'none' && linesRef.current.length > 0) {
      try {
        await saveNow(meta);
      } catch {
        /* noop */
      }
    }
  }, [applyStatus, clearSessionView, clearTimers, saveNow]);

  /** 面板切换到另一个标签页时：保存当前标签页的已定稿内容并释放本地 UI 状态（不停止后台会话）。 */
  const detachCurrent = useCallback(async () => {
    const hadSession = !!sessionIdRef.current;
    sessionIdRef.current = null;
    clearTimers();
    clearSessionView();
    const meta = sessionMetaRef.current;
    sessionMetaRef.current = null;
    if (hadSession && meta && meta.saveMode !== 'none' && linesRef.current.length > 0) {
      try {
        await saveNow(meta);
      } catch {
        /* noop */
      }
    }
    linesRef.current = [];
    setLines([]);
    partialRef.current = '';
    setPartial('');
    setErrorText(null);
    setProgress(null);
    setLoadingDetail(null);
    setSilentHint(false);
    setBanner(null);
    setMenu(null);
    setAppearanceOpen(false);
    clearSummary();
    applyStatus('idle');
  }, [applyStatus, clearSessionView, clearSummary, clearTimers, saveNow]);

  /** 接入指定标签页已有的会话（若存在且本面板当前空闲）：拉取快照回填字幕并恢复 running。 */
  const bindToTab = useCallback(
    async (tabId: number, isAlive?: () => boolean): Promise<void> => {
      boundTabIdRef.current = tabId;
      try {
        portRef.current?.postMessage({ type: 'bind', tabId });
      } catch {
        /* noop */
      }
      const resp = await sendMessage<SessionQueryResponse>({ type: 'session.query', tabId });
      if (isAlive && !isAlive()) return;
      if (boundTabIdRef.current !== tabId) return;
      const session = resp?.session ?? null;
      if (!session || session.tabId !== tabId) return;
      // 已有本地会话/正在开始：不要覆盖当前 UI 状态
      if (sessionIdRef.current || statusRef.current !== 'idle') return;
      sessionIdRef.current = session.sessionId;
      lastTitleRef.current = session.tabTitle;
      lastUrlRef.current = session.tabUrl;
      const st = settingsRef.current;
      const cfg: SessionConfig = {
        kind: session.kind,
        providerId: session.providerId,
        language: session.language ?? st?.language ?? 'auto',
        mode: session.mode ?? st?.mode ?? 'balanced',
      };
      sessionCfgRef.current = cfg;
      setSessionCfg(cfg);
      if (st) {
        sessionMetaRef.current = computeMeta(session.tabTitle, session.tabUrl, st, {
          fileBase: session.fileBase,
          saveMode: session.saveMode,
          saveDir: session.saveDir,
          exportTimestamps: session.exportTimestamps,
        });
      }
      const snap = await sendMessage<TranscriptSnapshot>({ type: 'transcript.snapshot', sessionId: session.sessionId });
      if (isAlive && !isAlive()) return;
      if (boundTabIdRef.current !== tabId || sessionIdRef.current !== session.sessionId) return;
      if (snap && Array.isArray(snap.lines)) {
        linesRef.current = snap.lines.map((l) => {
          const item = typeof l === 'string' ? { text: l, t0: 0, t1: 0 } : l;
          const t0 = typeof item.t0 === 'number' ? item.t0 : 0;
          const t1 = typeof item.t1 === 'number' ? item.t1 : t0;
          return { id: ++lineSeq.current, text: item.text, t0, t1 };
        });
        setLines(linesRef.current);
        partialRef.current = snap.partial || '';
        setPartial(partialRef.current);
        if (typeof snap.playOriginal === 'boolean') {
          sessionPlayRef.current = snap.playOriginal;
          setSessionPlay(snap.playOriginal);
        }
      }
      applyStatus('running');
      showBanner(t('hint.attached'), 2600);
    },
    [applyStatus, computeMeta, showBanner],
  );

  // ---------- 启动 / 停止 ----------
  const startSession = useCallback(async () => {
    const st = settingsRef.current;
    if (!st) return;
    const tab = await resolveBoundTab();
    if (!tab || tab.id === undefined) {
        setErrorText(t('error.captureDenied'));
        applyStatus('error');
        return;
      }
      clearTimers();
      linesRef.current = [];
      setLines([]);
      partialRef.current = '';
      setPartial('');
      sessionIdRef.current = null;
      setErrorText(null);
      setProgress(null);
      setLoadingDetail(null);
      setSilentHint(false);
      setBanner(null);
      setMenu(null);
      setAppearanceOpen(false);
      clearSummary();
      // 冻结本会话配置（后端/语言/模式/静音初值）：其他面板之后修改全局设置不影响本会话
      const cfg: SessionConfig = {
        kind: st.provider.kind,
        providerId: st.provider.id,
        language: st.language,
        mode: st.mode,
      };
      sessionCfgRef.current = cfg;
      setSessionCfg(cfg);
      sessionPlayRef.current = st.playOriginal;
      setSessionPlay(st.playOriginal);
      applyStatus('starting');

      lastTitleRef.current = tab.title || '';
      lastUrlRef.current = tab.url;
      sessionMetaRef.current = computeMeta(tab.title ?? '', tab.url, st);

      // 先在本页面（用户手势链内）拿 streamId；失败则交给后台重试并返回可读错误
      let streamId: string | undefined;
      try {
        const getStreamId = chrome.tabCapture.getMediaStreamId as unknown as (o: { targetTabId: number }) => Promise<string>;
        streamId = await getStreamId({ targetTabId: tab.id });
      } catch (e) {
        console.warn('[sidepanel] getMediaStreamId 失败，转由后台尝试', e);
      }

      const resp = await sendMessage<SessionStartResponse>({
        type: 'session.start',
        tabId: tab.id,
        streamId,
        tabTitle: tab.title ?? '',
        tabUrl: tab.url,
      });
      // 启动期间用户已切换到其他标签页：会话留在原标签页后台继续，不把状态/错误显示到新标签页
      if (boundTabIdRef.current !== tab.id) return;
      if (!resp || !resp.ok) {
        sessionMetaRef.current = null;
        clearSessionView();
        setErrorText(resp?.error || t('error.captureDenied'));
        applyStatus('error');
        return;
      }
      sessionIdRef.current = resp.sessionId!;
      if (resp.fileBase && sessionMetaRef.current) {
        sessionMetaRef.current = { ...sessionMetaRef.current, baseName: resp.fileBase };
      }
  }, [applyStatus, clearSessionView, clearSummary, clearTimers, computeMeta, resolveBoundTab]);

  const stopSession = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) {
      applyStatus('idle');
      return;
    }
    applyStatus('stopping');
    await sendMessage({ type: 'session.stop', sessionId: sid });
    if (stopFallback.current) window.clearTimeout(stopFallback.current);
    stopFallback.current = window.setTimeout(() => {
      stopFallback.current = null;
      if (statusRef.current === 'stopping' && sessionIdRef.current === sid) void finishSession();
    }, 4000);
  }, [applyStatus, finishSession]);

  const onPower = useCallback(() => {
    const s = statusRef.current;
    if (s === 'starting' || s === 'loading' || s === 'running') {
      void stopSession();
      return;
    }
    if (s === 'stopping') return;
    void startSession();
  }, [startSession, stopSession]);

  // ---------- 广播事件 ----------
  const handleMessage = useCallback(
    (msg: BroadcastMessage) => {
      if (!msg || typeof msg !== 'object') return;
      switch (msg.type) {
        case 'session.status': {
          if (msg.sessionId !== sessionIdRef.current) return;
          if (msg.state === 'starting') {
            applyStatus('starting');
            setLoadingDetail(null);
          } else if (msg.state === 'loading') {
            applyStatus('loading');
            setLoadingDetail(msg.detail ?? null);
          } else if (msg.state === 'ready' || msg.state === 'running') {
            applyStatus('running');
            setLoadingDetail(null);
            setProgress(null);
          } else if (msg.state === 'idle') {
            void finishSession();
          } else if (msg.state === 'error') {
            void finishSessionWithError();
          }
          break;
        }
        case 'transcript.partial': {
          if (msg.sessionId !== sessionIdRef.current) return;
          partialRef.current = msg.text;
          setPartial(msg.text);
          break;
        }
        case 'transcript.final': {
          if (msg.sessionId !== sessionIdRef.current) return;
          const text = msg.text.trim();
          if (text) {
            const t0 = typeof msg.t0 === 'number' ? msg.t0 : 0;
            const t1 = typeof msg.t1 === 'number' ? msg.t1 : t0;
            const line = { id: ++lineSeq.current, text, t0, t1 };
            linesRef.current = [...linesRef.current, line];
            setLines(linesRef.current);
            scheduleAutoSave();
          }
          partialRef.current = '';
          setPartial('');
          break;
        }
        case 'adapter.error': {
          if (msg.sessionId !== sessionIdRef.current) return;
          if (msg.fatal) {
            setErrorText(msg.message || t('common.error'));
            void finishSessionWithError();
          } else {
            // 非致命错误（如云端某段限流/网络抖动）：提示后继续，不中断会话
            showBanner(msg.message || t('common.error'), 4500);
          }
          break;
        }
        case 'model.progress': {
          if (msg.sessionId !== sessionIdRef.current) return;
          if (msg.total > 0) setProgress({ loaded: msg.loaded, total: msg.total });
          break;
        }
        case 'model.installed': {
          // 由 Service Worker 串行写入 settings.models.installed，各面板通过 onSettingsChanged 感知
          break;
        }
        case 'audio.silent': {
          if (msg.sessionId !== sessionIdRef.current) return;
          setSilentHint(msg.silent);
          break;
        }
        case 'session.ended': {
          if (msg.sessionId !== sessionIdRef.current) return;
          // status 消息通常先到；这里兜底
          if (statusRef.current !== 'error') void finishSession();
          break;
        }
        default:
          break;
      }
    },
    [applyStatus, finishSession, finishSessionWithError, scheduleAutoSave, showBanner],
  );

  const handlerRef = useRef(handleMessage);
  useEffect(() => {
    handlerRef.current = handleMessage;
  }, [handleMessage]);

  useEffect(() => {
    const listener = (msg: BroadcastMessage) => handlerRef.current(msg);
    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, []);

  // 侧边栏存活长连接 + 关闭通知（只通知本面板绑定的标签页）
  useEffect(() => {
    let disposed = false;
    const connect = () => {
      if (disposed) return;
      try {
        const p = chrome.runtime.connect({ name: 'sidepanel' });
        portRef.current = p;
        if (boundTabIdRef.current !== null) {
          try {
            p.postMessage({ type: 'bind', tabId: boundTabIdRef.current });
          } catch {
            /* noop */
          }
        }
        p.onDisconnect.addListener(() => {
          portRef.current = null;
          if (!disposed) window.setTimeout(connect, 800);
        });
      } catch {
        /* noop */
      }
    };
    connect();
    const onPageHide = () => {
      disposed = true;
      try {
        const tabId = boundTabIdRef.current ?? forcedTabIdRef.current ?? undefined;
        void chrome.runtime.sendMessage({ type: 'panel.closed', tabId }).catch(() => {});
      } catch {
        /* noop */
      }
    };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      disposed = true;
      window.removeEventListener('pagehide', onPageHide);
      try {
        portRef.current?.disconnect();
      } catch {
        /* noop */
      }
      portRef.current = null;
    };
  }, []);

  // 首次加载：只查本标签页是否有进行中的会话（有则接入并回填字幕；其他标签页的会话与本面板无关）
  const settingsLoaded = settings !== null;
  useEffect(() => {
    if (!settingsLoaded) return;
    let alive = true;
    (async () => {
      const tab = await resolveBoundTab();
      if (!alive || !tab || tab.id === undefined) return;
      await bindToTab(tab.id, () => alive);
    })().catch(() => {});
    return () => {
      alive = false;
    };
  }, [settingsLoaded, resolveBoundTab, bindToTab]);

  // 同一个侧边栏页面被浏览器复用于不同标签页时（多个标签页都启用了专属面板）：
  // 监听本窗口活跃标签页变化，切换到另一个标签页就把面板重新绑定到该标签页的会话（只影响显示，不停止原标签页后台会话）。
  // 仅在页面可见时执行：后台隐藏的面板实例不参与重绑，避免多个面板实例互相抢绑同一会话。
  useEffect(() => {
    const syncToActiveTab = () => {
      const seq = ++tabSwitchSeqRef.current;
      tabSwitchChainRef.current = tabSwitchChainRef.current
        .catch(() => {})
        .then(async () => {
          if (seq !== tabSwitchSeqRef.current) return;
          if (document.visibilityState === 'hidden') return;
          let active: chrome.tabs.Tab | undefined;
          try {
            const winId = boundWindowIdRef.current;
            [active] =
              winId !== null
                ? await chrome.tabs.query({ active: true, windowId: winId })
                : await chrome.tabs.query({ active: true, currentWindow: true });
          } catch {
            return;
          }
          if (seq !== tabSwitchSeqRef.current) return;
          if (!active || active.id === undefined || active.id === boundTabIdRef.current) return;
          await detachCurrent();
          if (seq !== tabSwitchSeqRef.current) return;
          boundWindowIdRef.current = active.windowId;
          await bindToTab(active.id);
        });
    };
    const onActivated = (info: chrome.tabs.TabActiveInfo) => {
      // 测试钩子页面固定目标标签页，不随浏览器活跃标签页变化
      if (forcedTabIdRef.current !== null) return;
      if (boundWindowIdRef.current !== null && info.windowId !== boundWindowIdRef.current) return;
      window.setTimeout(() => {
        if (document.visibilityState === 'hidden') return;
        syncToActiveTab();
      }, 30);
    };
    const onVisibility = () => {
      if (forcedTabIdRef.current !== null) return;
      if (document.visibilityState === 'visible') syncToActiveTab();
    };
    chrome.tabs.onActivated.addListener(onActivated);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      chrome.tabs.onActivated.removeListener(onActivated);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [bindToTab, detachCurrent]);

  // 自动滚动
  useLayoutEffect(() => {
    if (!autoScrollRef.current) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines, partial]);

  const onTranscriptScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight <= 40;
    if (near !== autoScrollRef.current) {
      autoScrollRef.current = near;
      setAutoScroll(near);
    }
  }, []);

  const backToBottom = useCallback(() => {
    const el = scrollRef.current;
    autoScrollRef.current = true;
    setAutoScroll(true);
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  // ---------- 顶栏动作 ----------
  const togglePlay = useCallback(async () => {
    const cur = settingsRef.current;
    if (!cur) return;
    const sid = sessionIdRef.current;
    if (sid && ['starting', 'loading', 'running'].includes(statusRef.current)) {
      // 会话进行中：只切换本标签页会话的播放增益（不写全局默认，不影响其他并发会话）
      const next = !(sessionPlayRef.current ?? cur.playOriginal);
      sessionPlayRef.current = next;
      setSessionPlay(next);
      await sendMessage({ type: 'playback.set', sessionId: sid, playOriginal: next });
      if (!next) showBanner(t('hint.muted'), 2600);
      else showToast(t('hint.unmuted'));
      return;
    }
    // 空闲时：修改的是新会话默认值
    const next = !cur.playOriginal;
    await patchSettings({ playOriginal: next });
    if (!next) showBanner(t('hint.muted'), 2600);
    else showToast(t('hint.unmuted'));
  }, [patchSettings, showBanner, showToast]);

  const chooseLanguage = useCallback(
    async (code: string) => {
      setMenu(null);
      const cur = settingsRef.current;
      if (!cur) return;
      // 会话中比较/显示用会话冻结配置；切换写入全局默认（下次开始生效），不改变正在运行的其他会话
      const eff = sessionCfgRef.current?.language ?? cur.language;
      if (eff === code) return;
      const active = ['running', 'loading', 'starting'].includes(statusRef.current);
      await patchSettings({ language: code });
      if (active) showToast(t('hint.languageNext'));
    },
    [patchSettings, showToast],
  );

  const chooseMode = useCallback(
    async (mode: AsrMode) => {
      setMenu(null);
      const cur = settingsRef.current;
      if (!cur) return;
      const eff = sessionCfgRef.current?.mode ?? cur.mode;
      if (eff === mode) return;
      const active =
        ['running', 'loading', 'starting'].includes(statusRef.current) || !!sessionIdRef.current;
      await patchSettings({ mode });
      if (active) showToast(t('hint.modeNext'));
    },
    [patchSettings, showToast],
  );

  const chooseProvider = useCallback(
    async (kind: 'local' | 'cloud', id: string) => {
      setMenu(null);
      const cur = settingsRef.current;
      if (!cur) return;
      const effKind = sessionCfgRef.current?.kind ?? cur.provider.kind;
      const effId = sessionCfgRef.current?.providerId ?? cur.provider.id;
      if (effKind === kind && effId === id) return;
      if (kind === 'cloud' && !(cur.cloud[id]?.apiKey ?? '').trim()) {
        openOptions();
        return;
      }
      const active = ['running', 'loading', 'starting'].includes(statusRef.current) || !!sessionIdRef.current;
      if (active) {
        setProviderPrompt({ kind, providerId: id });
        return;
      }
      await patchSettings({ provider: { kind, id } });
    },
    [patchSettings],
  );

  const confirmProviderSwitch = useCallback(async () => {
    const p = providerPrompt;
    setProviderPrompt(null);
    if (!p) return;
    await patchSettings({ provider: { kind: p.kind, id: p.providerId } });
    await startSession();
  }, [patchSettings, providerPrompt, startSession]);

  // ---------- 底栏动作 ----------
  const collectTimed = useCallback((): LineInput[] => {
    const arr: LineInput[] = linesRef.current.map((l) => ({ text: l.text, t0: l.t0 }));
    const p = partialRef.current.trim();
    if (p) arr.push(p);
    return arr;
  }, []);

  const collectTexts = useCallback((): string[] => {
    return collectTimed().map((l) => (typeof l === 'string' ? l : l.text));
  }, [collectTimed]);

  const copyLine = useCallback(
    async (text: string) => {
      const ok = await copyText(text);
      if (ok) showToast(t('transcript.copiedLine'));
    },
    [showToast],
  );

  const copyAll = useCallback(async () => {
    const texts = collectTexts();
    if (texts.length === 0) {
      showToast(t('transcript.emptyClipboard'));
      return;
    }
    const ok = await copyText(texts.join('\n\n'));
    if (ok) showToast(t('transcript.copiedAll'));
  }, [collectTexts, showToast]);

  const doExport = useCallback(
    async (mode: 'txt' | 'md', withTime?: boolean) => {
      setMenu(null);
      const st = settingsRef.current;
      if (!st) return;
      const inputs = collectTimed();
      if (inputs.length === 0) {
        showToast(t('export.empty'));
        return;
      }
      const inclTime = withTime ?? exportWithTime;
      let title = lastTitleRef.current;
      let url = lastUrlRef.current;
      if (!title) {
        try {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          title = tab?.title ?? '转写';
          url = tab?.url;
        } catch {
          title = '转写';
        }
      }
      // 会话进行中用该会话启动时冻结的保存配置与文件名主干，不受其他面板/设置页的修改影响
      const smeta = sessionMetaRef.current;
      const date = smeta?.date ?? todayString();
      const content =
        mode === 'txt'
          ? formatTxt(inputs, inclTime)
          : formatMarkdown(inputs, { title, date, source: url || title }, inclTime);
      const filename = smeta ? `${smeta.baseName}.${mode}` : buildFilename(st.save.filenameTemplate, title, mode, date);
      const dir = smeta?.dir ?? st.save.dir;
      try {
        await downloadText(content, filename, {
          path: joinDownloadPath(dir, filename),
          conflictAction: 'uniquify',
        });
        showToast(t('export.exported', { filename }));
      } catch (e) {
        showToast(t('export.failed', { message: String((e as Error)?.message ?? e) }));
      }
    },
    [collectTimed, exportWithTime, showToast],
  );

  const onExportClick = useCallback(() => {
    setAppearanceOpen(false);
    setExportWithTime(settingsRef.current?.timestamps.includeInExport === true);
    setMenu(menu === 'export' ? null : 'export');
  }, [menu]);

  const onExportContext = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setAppearanceOpen(false);
    setExportWithTime(settingsRef.current?.timestamps.includeInExport === true);
    setMenu('export');
  }, []);

  // ---------- 摘要动作 ----------
  const summaryTemplate: SummaryTemplateId = settings?.summary.template ?? 'overview';
  const summaryScenario: SummaryScenarioId = settings?.summary.scenario ?? 'auto';
  const summaryProvider = getSummaryProvider(settings?.summary.providerId ?? SUMMARY_PROVIDERS[0].id) ?? SUMMARY_PROVIDERS[0];

  const doGenerateSummary = useCallback(async () => {
    const st = settingsRef.current;
    if (!st) return;
    const lines: TranscriptLine[] = linesRef.current
      .filter((l) => l.text.trim().length > 0)
      .map((l) => ({ text: l.text, t0: l.t0, t1: l.t1 }));
    if (lines.length === 0) {
      setSummaryError(t('summary.empty'));
      return;
    }
    const provider = getSummaryProvider(st.summary.providerId) ?? SUMMARY_PROVIDERS[0];
    const entry = st.summaries?.[provider.id];
    if (provider.needsKey && !(entry?.apiKey ?? '').trim()) {
      setSummaryError(t('summary.needKey'));
      return;
    }
    try {
      summaryAbortRef.current?.abort();
    } catch {
      /* noop */
    }
    const ctrl = new AbortController();
    summaryAbortRef.current = ctrl;
    setSummaryError(null);
    setSummaryBusy(true);
    setSummaryProgress({ phase: 'map', done: 0, total: 0 });
    try {
      const res = await generateSummary({
        lines,
        provider,
        entry,
        scenario: st.summary.scenario,
        template: st.summary.template,
        signal: ctrl.signal,
        onProgress: (p) => {
          if (summaryAbortRef.current === ctrl) setSummaryProgress(p);
        },
      });
      if (summaryAbortRef.current !== ctrl) return;
      summaryDataRef.current = res;
      setSummaryData(res);
    } catch (e) {
      if (summaryAbortRef.current !== ctrl) return;
      setSummaryError(summaryErrorText(e));
    } finally {
      if (summaryAbortRef.current === ctrl) {
        summaryAbortRef.current = null;
        setSummaryBusy(false);
        setSummaryProgress(null);
      }
    }
  }, []);

  const onSummaryClick = useCallback(() => {
    if (summaryOpen) {
      setSummaryOpen(false);
      return;
    }
    setMenu(null);
    setAppearanceOpen(false);
    setSummaryExportTimeline(settingsRef.current?.timestamps.includeInExport === true);
    setSummaryOpen(true);
    if (!summaryDataRef.current && !summaryBusy) void doGenerateSummary();
  }, [doGenerateSummary, summaryBusy, summaryOpen]);

  const copySummary = useCallback(async () => {
    const data = summaryDataRef.current;
    if (!data) return;
    const ok = await copyText(formatSummaryText(data, summaryShowTimeline));
    if (ok) showToast(t('summary.copied'));
  }, [showToast, summaryShowTimeline]);

  const exportSummary = useCallback(
    async (mode: 'txt' | 'md') => {
      const data = summaryDataRef.current;
      const st = settingsRef.current;
      if (!data || !st) return;
      const title = lastTitleRef.current || '摘要';
      const url = lastUrlRef.current;
      const smeta = sessionMetaRef.current;
      const date = smeta?.date ?? todayString();
      const content =
        mode === 'txt'
          ? formatSummaryText(data, summaryExportTimeline)
          : formatSummaryMarkdown(data, summaryExportTimeline, { title, date, source: url || title });
      const base = smeta?.baseName
        ? `${smeta.baseName}-摘要`
        : buildBaseFilename(st.save.filenameTemplate, `${title}-摘要`, date);
      const filename = `${base}.${mode}`;
      const dir = smeta?.dir ?? st.save.dir;
      try {
        await downloadText(content, filename, {
          path: joinDownloadPath(dir, filename),
          conflictAction: 'uniquify',
        });
        showToast(t('summary.exported', { filename }));
      } catch (e) {
        showToast(t('export.failed', { message: String((e as Error)?.message ?? e) }));
      }
    },
    [showToast, summaryExportTimeline],
  );

  // ---------- 派生数据 ----------
  // 会话进行中显示该会话启动时冻结的配置；空闲时显示全局设置
  const effKind = sessionCfg?.kind ?? settings?.provider.kind;
  const effProviderId = sessionCfg?.providerId ?? settings?.provider.id;
  const effLanguage = sessionCfg?.language ?? settings?.language ?? 'auto';
  const effMode: AsrMode = sessionCfg?.mode ?? settings?.mode ?? 'balanced';
  const playing = sessionPlay !== null ? sessionPlay : !!settings?.playOriginal;
  const showTs = settings?.timestamps.showInTranscript === true;

  const isCloud = effKind === 'cloud';
  const cloudProvider = useMemo(
    () => (isCloud && effProviderId ? getCloudProvider(effProviderId) : undefined),
    [isCloud, effProviderId],
  );
  const provider: CatalogProvider | undefined = useMemo(
    () => (isCloud ? undefined : catalog.find((p) => p.id === effProviderId)),
    [catalog, effProviderId, isCloud],
  );
  const languages = cloudProvider ? cloudProvider.languages : (provider?.languages ?? ['auto', 'zh', 'en']);
  const cloudApiKey = cloudProvider ? (settings?.cloud[cloudProvider.id]?.apiKey ?? '').trim() : '';
  const installed = cloudProvider ? cloudApiKey.length > 0 : !!(settings && effProviderId && settings.models.installed[effProviderId]);
  const providerShort = cloudProvider
    ? cloudProvider.shortName
    : provider
      ? provider.name.replace(/-Small$/i, '').replace(/-int8$/i, '')
      : (effProviderId?.split('.').pop() ?? '模型');
  const providerPillText = settings && effKind
    ? `${t(effKind === 'local' ? 'provider.kind.local' : 'provider.kind.cloud')}·${providerShort}`
    : '—';

  const ap = settings?.appearance;
  const rootStyle = ap
    ? ({
        '--ts-bg': BG_COLORS[ap.background],
        '--ts-fg': TEXT_COLORS[ap.textColor],
        '--ts-font-size': `${effectiveFontSize(ap)}px`,
        '--ts-font': FONT_STACKS[ap.font],
      } as CSSProperties)
    : undefined;

  const busy = status === 'starting' || status === 'loading' || status === 'stopping';
  const active = status === 'running' || status === 'loading' || status === 'starting'; // 会话进行中（含加载）
  const hasContent = lines.length > 0 || partial.trim().length > 0;
  const pct = progress && progress.total > 0 ? Math.min(99, Math.round((progress.loaded / progress.total) * 100)) : null;
  const downloading = status === 'loading' && pct !== null && progress !== null && progress.loaded < progress.total;

  let statusLine: ReactNode = null;
  if (status === 'starting') {
    statusLine = <span>{t('status.starting')}</span>;
  } else if (status === 'loading') {
    if (downloading && pct !== null && progress) {
      statusLine = (
        <span>
          {t('status.downloading', { percent: pct })} · {formatBytes(progress.loaded)} / {formatBytes(progress.total)}
        </span>
      );
    } else if (loadingDetail === '准备模型') {
      statusLine = <span>{t('status.preparing')}</span>;
    } else {
      statusLine = <span>{t('status.loadingModel')}</span>;
    }
  } else if (banner) {
    statusLine = <span>{banner}</span>;
  } else if (silentHint && status === 'running') {
    statusLine = (
      <span className="warn">{t('empty.noAudio')}</span>
    );
  }

  const closeOverlays = () => {
    setMenu(null);
    setAppearanceOpen(false);
  };

  const showEmpty = !hasContent;

  return (
    <div className="sp" style={rootStyle}>
      {/* 顶栏 */}
      <header className="sp-top">
        <button
          className="sp-pill"
          title={t('topbar.language')}
          aria-label={t('topbar.language')}
          aria-haspopup="menu"
          aria-expanded={menu === 'lang'}
          onClick={() => {
            setAppearanceOpen(false);
            setMenu(menu === 'lang' ? null : 'lang');
          }}
        >
          <span>{languageLabel(effLanguage)}</span>
          <ChevronDownIcon size={14} />
        </button>

        <button
          className="sp-pill"
          title={t('topbar.provider')}
          aria-label={t('topbar.provider')}
          aria-haspopup="menu"
          aria-expanded={menu === 'provider'}
          onClick={() => {
            setAppearanceOpen(false);
            setMenu(menu === 'provider' ? null : 'provider');
          }}
        >
          <span>{providerPillText}</span>
          <ChevronDownIcon size={14} />
        </button>

        <button
          className="sp-pill sp-pill-mode"
          title={t('topbar.mode')}
          aria-label={t('topbar.mode')}
          aria-haspopup="menu"
          aria-expanded={menu === 'mode'}
          onClick={() => {
            setAppearanceOpen(false);
            setMenu(menu === 'mode' ? null : 'mode');
          }}
        >
          <span>{t(`mode.${effMode}`)}</span>
          <ChevronDownIcon size={14} />
        </button>

        <span className="spacer" />

        <button
          className={`sp-icon-btn sp-play${playing ? ' on' : ''}`}
          title={playing ? t('topbar.playOn') : t('topbar.playOff')}
          aria-label={playing ? t('topbar.playOn') : t('topbar.playOff')}
          aria-pressed={playing}
          onClick={() => void togglePlay()}
        >
          {playing ? <VolumeOnIcon size={20} /> : <VolumeOffIcon size={20} />}
        </button>

        <button
          className={`sp-icon-btn sp-power ${powerClass(status)}`}
          title={active ? t('topbar.stop') : t('topbar.start')}
          aria-label={active ? t('topbar.stop') : t('topbar.start')}
          onClick={onPower}
        >
          <PowerIcon size={18} />
        </button>
      </header>

      {/* 状态条 */}
      {(statusLine || status === 'starting' || status === 'loading') && (
        <div className="sp-status" role="status" aria-live="polite">
          {(status === 'starting' || status === 'loading') && (
            <div
              className={`sp-loadbar${downloading ? ' determinate' : ''}`}
              style={downloading && pct !== null ? ({ '--pct': `${pct}%` } as CSSProperties) : undefined}
            />
          )}
          {statusLine && <div className="sp-status-line">{statusLine}</div>}
        </div>
      )}

      {/* 字幕区 / 摘要视图 */}
      {summaryOpen ? (
        <SummaryPanel
          data={summaryData}
          busy={summaryBusy}
          progress={summaryProgress}
          error={summaryError}
          template={summaryTemplate}
          scenario={summaryScenario}
          showTimeline={summaryShowTimeline}
          exportTimeline={summaryExportTimeline}
          providerName={summaryProvider.name}
          hasLines={lines.length > 0}
          onBack={() => setSummaryOpen(false)}
          onGenerate={() => void doGenerateSummary()}
          onTemplateChange={(v) => void patchSettings({ summary: { template: v } })}
          onScenarioChange={(v) => void patchSettings({ summary: { scenario: v } })}
          onToggleTimeline={setSummaryShowTimeline}
          onToggleExportTimeline={setSummaryExportTimeline}
          onCopy={() => void copySummary()}
          onExport={(m) => void exportSummary(m)}
          onOpenSettings={openOptions}
        />
      ) : (
      <div className="sp-transcript-wrap">
        <div className="sp-transcript" ref={scrollRef} onScroll={onTranscriptScroll}>
          {status === 'error' && hasContent && (
            <div className="sp-error-inline" role="alert">
              <span>{errorText || t('common.error')}</span>
              <button className="sp-text-btn primary" onClick={() => void startSession()}>
                {t('common.retry')}
              </button>
              <button className="sp-text-btn" onClick={openOptions}>
                {t('common.goSettings')}
              </button>
            </div>
          )}
          {showEmpty ? (
            <div className="sp-empty">
              {status === 'error' ? (
                <div className="sp-empty-error">
                  <h4>{t('empty.errorTitle')}</h4>
                  <p>{errorText || t('common.error')}</p>
                  <div className="sp-empty-actions">
                    <button className="sp-text-btn primary" onClick={() => void startSession()}>
                      {t('common.retry')}
                    </button>
                    <button className="sp-text-btn" onClick={openOptions}>
                      {t('common.goSettings')}
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <p className="sp-empty-title">{status === 'running' ? t('empty.listening') : t('empty.hint')}</p>
                  <p className="sp-empty-sub">
                    {cloudProvider ? cloudProvider.name : provider ? provider.name : providerShort} · {languageLabel(effLanguage)}
                  </p>
                  {!installed && cloudProvider && (
                    <p className="sp-empty-sub">
                      {t('empty.cloudNotConfigured')} ·{' '}
                      <button className="sp-link" onClick={openOptions}>
                        {t('common.goSettings')}
                      </button>
                    </p>
                  )}
                  {!installed && provider && !cloudProvider && (
                    <p className="sp-empty-sub">
                      {t('empty.notReadyWithSize', { size: formatBytes(provider.sizeBytes) })} ·{' '}
                      <button className="sp-link" onClick={openOptions}>
                        {t('common.goSettings')}
                      </button>
                    </p>
                  )}
                </>
              )}
            </div>
          ) : (
            <>
              {lines.map((l) => (
                <p key={l.id} className="sp-line" title={t('transcript.copiedLine')} onClick={() => void copyLine(l.text)}>
                  {showTs && <span className="sp-time">[{formatClock(l.t0)}] </span>}
                  {l.text}
                </p>
              ))}
              {partial && <p className="sp-line partial">{partial}</p>}
            </>
          )}
        </div>
        {!autoScroll && hasContent && (
          <button className="sp-back-bottom" aria-label={t('transcript.backToBottom')} title={t('transcript.backToBottom')} onClick={backToBottom}>
            <ArrowDownIcon size={18} />
          </button>
        )}
      </div>
      )}

      {/* 底栏 */}
      <footer className="sp-bottom">
        <button className="sp-icon-btn" aria-label={t('action.settings')} title={t('action.settings')} onClick={openOptions}>
          <SettingsIcon size={20} />
        </button>
        <button
          className="sp-icon-btn"
          aria-label={t('action.appearance')}
          title={t('action.appearance')}
          aria-pressed={appearanceOpen}
          onClick={() => {
            setMenu(null);
            setAppearanceOpen((v) => !v);
          }}
        >
          <span style={{ fontFamily: 'var(--ui-font)', fontSize: 15, fontWeight: 600, letterSpacing: 0.2 }}>Aa</span>
        </button>
        <button
          className="sp-icon-btn"
          aria-label={t('action.copyAll')}
          title={t('action.copyAll')}
          disabled={!hasContent}
          onClick={() => void copyAll()}
        >
          <CopyIcon size={20} />
        </button>
        <button
          className={`sp-icon-btn${summaryOpen ? ' on' : ''}`}
          aria-label={t('action.summary')}
          title={t('action.summary')}
          aria-pressed={summaryOpen}
          disabled={!hasContent && !summaryOpen}
          onClick={onSummaryClick}
        >
          <span className="sp-sum-glyph" aria-hidden="true">
            ✦
          </span>
        </button>
        <button
          className="sp-icon-btn"
          aria-label={t('action.export')}
          title={t('action.export')}
          disabled={!hasContent}
          onClick={onExportClick}
          onContextMenu={onExportContext}
        >
          <ExportIcon size={20} />
        </button>
      </footer>

      {/* 遮罩：点击关闭弹层 */}
      {(menu || appearanceOpen) && <div className="sp-overlay" onClick={closeOverlays} />}

      {/* 语言菜单 */}
      {menu === 'lang' && (
        <div className="sp-pop sp-menu" style={{ top: 50, left: 10 }} role="menu" aria-label={t('topbar.language')}>
          <div className="sp-menu-title">{t('topbar.language')}</div>
          {languages.map((code) => (
            <button key={code} className="menu-item" role="menuitemradio" aria-checked={effLanguage === code} onClick={() => void chooseLanguage(code)}>
              <span className="check" style={{ visibility: effLanguage === code ? 'visible' : 'hidden' }}>
                <CheckIcon size={15} />
              </span>
              <span>{languageLabel(code)}</span>
            </button>
          ))}
        </div>
      )}

      {/* 后端菜单 */}
      {menu === 'provider' && (
        <div className="sp-pop sp-menu" style={{ top: 50, left: 10, maxWidth: 'calc(100% - 20px)' }} role="menu" aria-label={t('topbar.provider')}>
          <div className="sp-menu-title">{t('backend.local')}</div>
          {(catalog.length ? catalog : []).map((p) => {
            const isInstalled = !!settings?.models.installed[p.id];
            const selected = effKind === 'local' && effProviderId === p.id;
            return (
              <button
                key={p.id}
                className="menu-item"
                role="menuitemradio"
                aria-checked={selected}
                onClick={() => void chooseProvider('local', p.id)}
              >
                <span className="check" style={{ visibility: selected ? 'visible' : 'hidden' }}>
                  <CheckIcon size={15} />
                </span>
                <span className="mi-main">
                  <span>{p.name}</span>
                  <span className="mi-sub">
                    {t(`streaming.${p.streaming}`)} · {formatBytes(p.sizeBytes)} · {isInstalled ? t('common.installed') : t('common.notInstalled')}
                  </span>
                </span>
              </button>
            );
          })}
          <div className="menu-sep" />
          <div className="sp-menu-title">{t('backend.cloud')}</div>
          {CLOUD_PROVIDERS.map((cp) => {
            const entry = settings?.cloud[cp.id];
            const configured = !!(entry?.apiKey ?? '').trim();
            const selected = effKind === 'cloud' && effProviderId === cp.id;
            const model = (entry?.model ?? '').trim() || cp.defaultModel;
            return (
              <button
                key={cp.id}
                className="menu-item"
                role="menuitemradio"
                aria-checked={selected}
                onClick={() => void chooseProvider('cloud', cp.id)}
              >
                <span className="check" style={{ visibility: selected ? 'visible' : 'hidden' }}>
                  <CheckIcon size={15} />
                </span>
                <span className="mi-main">
                  <span>{cp.name}</span>
                  <span className="mi-sub">
                    {configured
                      ? `${t('cloud.configured')} · ${model || t('cloud.modelPlaceholder')}`
                      : `${t('cloud.notConfigured')} · ${t('cloud.openSettings')}`}
                  </span>
                </span>
              </button>
            );
          })}
          <div className="menu-sep" />
          <button
            className="menu-item"
            role="menuitem"
            onClick={() => {
              void chrome.tabs.create({ url: FREE_API_COLLECTION_URL });
              setMenu(null);
            }}
          >
            <span className="check" style={{ visibility: 'hidden' }}>
              <CheckIcon size={15} />
            </span>
            <span className="mi-main">
              <span>{t('cloud.collectionName')}</span>
              <span className="mi-sub">{t('cloud.collectionOpen')}</span>
            </span>
          </button>
        </div>
      )}

      {/* 识别模式菜单 */}
      {menu === 'mode' && (
        <div
          className="sp-pop sp-menu"
          style={{ top: 50, left: 10, maxWidth: 'calc(100% - 20px)', minWidth: 200 }}
          role="menu"
          aria-label={t('topbar.mode')}
        >
          <div className="sp-menu-title">{t('topbar.mode')}</div>
          {(['fast', 'balanced', 'accurate'] as const).map((m) => {
            const selected = effMode === m;
            return (
              <button
                key={m}
                className="menu-item"
                role="menuitemradio"
                aria-checked={selected}
                data-mode={m}
                onClick={() => void chooseMode(m)}
              >
                <span className="check" style={{ visibility: selected ? 'visible' : 'hidden' }}>
                  <CheckIcon size={15} />
                </span>
                <span className="mi-main">
                  <span>{t(`mode.${m}`)}</span>
                  <span className="mi-sub">{t(`mode.${m}.desc`)}</span>
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* 导出菜单 */}
      {menu === 'export' && (
        <div className="sp-pop sp-menu" style={{ bottom: 54, right: 8, minWidth: 188 }} role="menu" aria-label={t('action.export')}>
          <label className="menu-check">
            <input type="checkbox" checked={exportWithTime} onChange={(e) => setExportWithTime(e.target.checked)} />
            <span>{t('export.withTimestamps')}</span>
          </label>
          <div className="menu-sep" />
          <button className="menu-item" role="menuitem" data-export="txt" onClick={() => void doExport('txt')}>
            {t('export.menuTxt')}
          </button>
          <button className="menu-item" role="menuitem" data-export="md" onClick={() => void doExport('md')}>
            {t('export.menuMd')}
          </button>
        </div>
      )}

      {/* 外观弹层 */}
      {appearanceOpen && ap && (
        <AppearancePanel
          appearance={ap}
          showTimestamps={settings?.timestamps.showInTranscript === true}
          onToggleTimestamps={(v) => void patchSettings({ timestamps: { showInTranscript: v } })}
          onChange={(patch) => void patchSettings({ appearance: patch })}
          onClose={() => setAppearanceOpen(false)}
        />
      )}

      {/* 切换后端确认 */}
      {providerPrompt && (
        <ConfirmModal
          title={t('providerSwitch.title')}
          body={t('providerSwitch.body')}
          confirmText={t('providerSwitch.confirm')}
          cancelText={t('providerSwitch.cancel')}
          onConfirm={() => void confirmProviderSwitch()}
          onCancel={() => setProviderPrompt(null)}
        />
      )}

      <Toast text={toast} />

      {/* 状态探针（供端到端测试读取） */}
      <span hidden aria-hidden="true" data-status={status} data-busy={busy ? '1' : '0'} data-active={active ? '1' : '0'} />
    </div>
  );
}
