// Service Worker：权限、路由与生命周期。不碰音频、不做识别。
import {
  MAX_LOCAL_SESSIONS,
  MAX_SESSIONS,
  broadcast,
  type SessionInfo,
  type SessionStartResponse,
  type ToOffscreenMessage,
  type ToSwMessage,
} from '../core/messaging';
import { buildBaseFilename, todayString } from '../core/export/format';
import { getSettings, updateSettings } from '../core/storage/settings';
import type { DeepPartial, Settings } from '../core/storage/schema';

const SESSIONS_KEY = 'tabscribe.sessions';
const LEGACY_SESSION_KEY = 'tabscribe.session';
const LAST_CLICK_KEY = 'tabscribe.lastClicked';
const PANEL_TABS_KEY = 'tabscribe.panelTabs';
const OFFSCREEN_PATH = 'offscreen/index.html';
const PANEL_PATH = 'sidepanel/index.html';

type SessionMap = Record<string, SessionInfo>;

// ---------- 会话表（storage.session 持久化，多标签页并行） ----------

async function readSessions(): Promise<SessionMap> {
  try {
    const got = await chrome.storage.session.get(SESSIONS_KEY);
    const v = got[SESSIONS_KEY];
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as SessionMap;
    return {};
  } catch {
    return {};
  }
}

async function writeSessions(map: SessionMap): Promise<void> {
  if (Object.keys(map).length === 0) await chrome.storage.session.remove(SESSIONS_KEY);
  else await chrome.storage.session.set({ [SESSIONS_KEY]: map });
}

/** 会话表的串行读-改-写，避免并发 start/stop 相互覆盖。 */
let sessionChain: Promise<unknown> = Promise.resolve();
function mutateSessions<T>(fn: (draft: SessionMap) => T): Promise<T> {
  const run = async (): Promise<T> => {
    const draft: SessionMap = { ...(await readSessions()) };
    const result = fn(draft);
    await writeSessions(draft);
    return result;
  };
  const p = sessionChain.then(run, run);
  sessionChain = p.then(
    () => undefined,
    () => undefined,
  );
  return p;
}

/** 设置写入的串行队列：多个面板并发 patch 不同字段时，各自读最新值合并写回，避免互相覆盖。 */
let settingsChain: Promise<unknown> = Promise.resolve();
function patchSettingsSerialized(patch: DeepPartial<Settings>): Promise<Settings> {
  const run = () => updateSettings(patch);
  const p = settingsChain.then(run, run);
  settingsChain = p.then(
    () => undefined,
    () => undefined,
  );
  return p;
}

async function findSessionByTab(tabId: number): Promise<SessionInfo | null> {
  const map = await readSessions();
  return Object.values(map).find((s) => s.tabId === tabId) ?? null;
}

async function listSessions(): Promise<SessionInfo[]> {
  return Object.values(await readSessions());
}

async function removeSession(sessionId: string): Promise<void> {
  await mutateSessions((draft) => {
    delete draft[sessionId];
  });
}

/** 同一标签页的启动/停止串行（重开同一标签页时确保旧会话先清理完）；不同标签页互不阻塞。 */
const tabLocks = new Map<number, Promise<void>>();
function withTabLock<T>(tabId: number, fn: () => Promise<T>): Promise<T> {
  const prev = tabLocks.get(tabId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  tabLocks.set(tabId, tail);
  void tail.then(() => {
    if (tabLocks.get(tabId) === tail) tabLocks.delete(tabId);
  });
  return next;
}

async function hasOffscreen(): Promise<boolean> {
  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'] as chrome.runtime.ContextType[],
    });
    return contexts.length > 0;
  } catch {
    return false;
  }
}

async function ensureOffscreen(): Promise<void> {
  if (await hasOffscreen()) return;
  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: [
        'USER_MEDIA',
        'AUDIO_PLAYBACK',
        'WORKERS',
      ] as unknown as chrome.offscreen.Reason[],
      justification: '采集所选标签页音频、播放原声并运行本地语音识别 Worker',
    });
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    if (!msg.includes('Only a single offscreen')) throw e;
  }
}

async function closeOffscreenIfIdle(): Promise<void> {
  if ((await listSessions()).length > 0) return;
  try {
    if (await hasOffscreen()) await chrome.offscreen.closeDocument();
  } catch {
    /* noop */
  }
}

/** 向 Offscreen 发消息；文档刚创建时可能尚未注册监听，做短暂重试。 */
async function sendToOffscreen(msg: ToOffscreenMessage, attempts = 25): Promise<{ ok?: boolean; error?: string } | undefined> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = (await chrome.runtime.sendMessage(msg)) as { ok?: boolean; error?: string } | undefined;
      if (res && typeof res === 'object' && 'ok' in res) return res;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (lastErr) console.warn('[SW] sendToOffscreen 失败', lastErr);
  return undefined;
}

function tabCaptureErrorText(raw: string): string {
  const s = raw || '';
  // 顺序要紧：未授权提示原文里也带 "extension" 字样，必须先匹配
  if (/not been invoked|activeTab|invoked for the current page|permission/i.test(s)) {
    return '未获得当前标签页的采集权限，请从扩展图标打开侧边栏后重试';
  }
  if (/chrome:\/\/|edge:\/\/|webstore|chrome web store|chrome pages cannot be captured/i.test(s)) {
    return '当前标签页无法采集（浏览器内部页面、扩展商店或受保护页面）';
  }
  if (/no audio|not producing audio|audio/i.test(s)) {
    return '当前标签页没有可采集的音频';
  }
  return s || '无法采集当前标签页音频';
}

/** 停止单个会话（只清理该标签页的采集与 Worker；其他标签页会话不受影响）。 */
async function stopSessionById(sessionId: string, reason: string): Promise<void> {
  const removed = await mutateSessions((draft) => {
    const info = draft[sessionId];
    if (!info) return null;
    delete draft[sessionId];
    return info;
  });
  if (!removed) return;

  if (await hasOffscreen()) {
    try {
      await sendToOffscreen({ type: 'offscreen.stop', sessionId }, 8);
    } catch {
      /* noop */
    }
  }
  await closeOffscreenIfIdle();
  // Offscreen 正常停止时也会广播 idle / session.ended；重复的 idle 会被侧边栏按 sessionId 过滤（此时已置空）
  // 若 Offscreen 已不存在（异常残留），这里的广播保证面板能回到 idle
  broadcast({ type: 'session.status', sessionId, state: 'idle', detail: reason });
}

async function startSession(msg: Extract<ToSwMessage, { type: 'session.start' }>): Promise<SessionStartResponse> {
  return withTabLock(msg.tabId, async () => {
    // 同一标签页再次开始：只重开该标签页（先停旧会话），其他标签页会话继续
    const prev = await findSessionByTab(msg.tabId);
    if (prev) await stopSessionById(prev.sessionId, 'restart');

    // 采集前检查该标签页是否已有本扩展未停止的采集（例如异常残留的会话），避免重复采集同一标签页。
    // 注意：Chrome 的 getCapturedTabs() 只返回本扩展发起的采集，无法据此检测 Audio Translator 等其他扩展的采集。
    try {
      const caps = await new Promise<chrome.tabCapture.CaptureInfo[]>((resolve) => {
        chrome.tabCapture.getCapturedTabs((list) => resolve(list ?? []));
      });
      const busy = caps.find(
        (c) => c.tabId === msg.tabId && c.status !== 'stopped' && c.status !== 'error',
      );
      if (busy) {
        return {
          ok: false,
          errorCode: 'TAB_ALREADY_CAPTURED',
          error: '该标签页已有一个正在进行的采集任务，请先停止后再开始转写',
        };
      }
    } catch {
      /* 查询失败不阻塞启动 */
    }

    let streamId = msg.streamId;
    if (!streamId) {
      try {
        const getStreamId = chrome.tabCapture.getMediaStreamId as unknown as (o: { targetTabId: number }) => Promise<string>;
        streamId = await getStreamId({ targetTabId: msg.tabId });
      } catch (e) {
        return {
          ok: false,
          errorCode: 'TAB_CAPTURE_FAILED',
          error: tabCaptureErrorText(String((e as Error)?.message ?? e)),
        };
      }
    }

    let tabTitle = msg.tabTitle ?? '';
    let tabUrl = msg.tabUrl;
    try {
      const tab = await chrome.tabs.get(msg.tabId);
      if (!tabTitle) tabTitle = tab.title ?? '';
      if (!tabUrl) tabUrl = tab.url ?? '';
    } catch {
      /* 标签页可能已关闭 */
    }

    const settings = await getSettings();
    const sessionId = crypto.randomUUID();
    const startedAt = Date.now();
    const rawFileBase = buildBaseFilename(
      settings.save.filenameTemplate,
      tabTitle || '未命名标签页',
      todayString(new Date(startedAt)),
    );
    const info: SessionInfo = {
      sessionId,
      tabId: msg.tabId,
      tabTitle: tabTitle || '未命名标签页',
      tabUrl,
      startedAt,
      providerId: settings.provider.id,
      kind: settings.provider.kind,
      // 冻结本会话启动时的配置：其他面板/设置页修改全局设置不影响正在运行的会话
      mode: settings.mode,
      language: settings.language,
      fileBase: rawFileBase,
      saveMode: settings.save.mode,
      saveDir: settings.save.dir,
      // 自动保存是否带时间戳：会话启动时冻结（见 docs/01 FR-46）
      exportTimestamps: settings.timestamps?.includeInExport === true,
    };

    // 原子检查并发上限、占位并预留不重复的自动保存文件名主干（同名标签页并行时追加 -2/-3…）
    const reserve = await mutateSessions<{ error: SessionStartResponse } | { fileBase: string }>((draft) => {
      const list = Object.values(draft);
      if (list.length >= MAX_SESSIONS) {
        return {
          error: {
            ok: false,
            errorCode: 'SESSION_LIMIT',
            error: `同时转写的标签页最多 ${MAX_SESSIONS} 个，请先停止一个`,
          },
        };
      }
      if (info.kind === 'local' && list.filter((s) => s.kind === 'local').length >= MAX_LOCAL_SESSIONS) {
        return {
          error: {
            ok: false,
            errorCode: 'LOCAL_SESSION_LIMIT',
            error: `本地模型同时转写最多 ${MAX_LOCAL_SESSIONS} 个标签页，请先停止一个，或改用云端后端`,
          },
        };
      }
      const used = new Set(list.map((s) => s.fileBase).filter((b): b is string => !!b));
      let fileBase = rawFileBase;
      if (used.has(fileBase)) {
        for (let i = 2; ; i++) {
          const cand = `${rawFileBase}-${i}`;
          if (!used.has(cand)) {
            fileBase = cand;
            break;
          }
        }
      }
      info.fileBase = fileBase;
      draft[sessionId] = info;
      return { fileBase };
    });
    if ('error' in reserve) return reserve.error;

    try {
      await ensureOffscreen();
      const res = await sendToOffscreen({
        type: 'offscreen.start',
        sessionId,
        streamId,
        tabId: msg.tabId,
        tabTitle: info.tabTitle,
        tabUrl,
        settings,
      });
      if (!res) {
        await removeSession(sessionId);
        await closeOffscreenIfIdle();
        return { ok: false, errorCode: 'OFFSCREEN_NOT_READY', error: '音频采集服务未就绪，请重试' };
      }
      if (res.ok === false) {
        await removeSession(sessionId);
        await closeOffscreenIfIdle();
        return { ok: false, errorCode: 'OFFSCREEN_START_FAILED', error: res.error || '启动采集失败' };
      }
    } catch (e) {
      await removeSession(sessionId);
      await closeOffscreenIfIdle();
      return { ok: false, errorCode: 'START_FAILED', error: String((e as Error)?.message ?? e) };
    }

    return { ok: true, sessionId, fileBase: info.fileBase };
  });
}

// ---------- 安装 / 图标 ----------

/**
 * 侧边栏严格绑定「点击过图标的标签页」：
 * - 关闭全局默认面板（所有标签页默认没有面板，切到没点过图标的标签页不会显示面板）；
 * - 不在 onActivated / onCreated / onUpdated / onStartup 里为标签页预启用面板：
 *   Chrome/Edge 在某标签页启用了专属面板且窗口侧边栏处于打开状态时，切到该标签页会自动显示面板；
 * - 只有用户点击某标签页上的扩展图标时，才为该标签页启用并打开面板；多开时各自保留自己的面板，互不释放；
 * - 安装/启动时清理旧版本遗留的按标签页启用与旧会话键。
 */
async function initSidePanelDefaults(): Promise<void> {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
  } catch {
    /* noop */
  }
  try {
    await chrome.sidePanel.setOptions({ enabled: false });
  } catch {
    /* noop */
  }
  // 清掉旧版本/异常退出可能遗留的按标签页启用，避免切到那些标签页时面板跟随出现
  try {
    const tabs = await chrome.tabs.query({});
    await Promise.all(
      tabs.map((t) =>
        t.id === undefined
          ? Promise.resolve()
          : chrome.sidePanel.setOptions({ tabId: t.id, enabled: false }).catch(() => {}),
      ),
    );
  } catch {
    /* noop */
  }
  try {
    await chrome.storage.session.remove([PANEL_TABS_KEY, LEGACY_SESSION_KEY, SESSIONS_KEY]);
  } catch {
    /* noop */
  }
}

async function rememberPanelTab(tabId: number): Promise<void> {
  try {
    const got = await chrome.storage.session.get(PANEL_TABS_KEY);
    const list = Array.isArray(got[PANEL_TABS_KEY]) ? (got[PANEL_TABS_KEY] as number[]) : [];
    if (!list.includes(tabId)) {
      await chrome.storage.session.set({ [PANEL_TABS_KEY]: [...list, tabId] });
    }
  } catch {
    /* noop */
  }
}

async function removePanelTab(tabId: number): Promise<void> {
  try {
    const got = await chrome.storage.session.get(PANEL_TABS_KEY);
    const list = Array.isArray(got[PANEL_TABS_KEY]) ? (got[PANEL_TABS_KEY] as number[]) : [];
    if (list.includes(tabId)) {
      await chrome.storage.session.set({ [PANEL_TABS_KEY]: list.filter((id) => id !== tabId) });
    }
  } catch {
    /* noop */
  }
}

chrome.runtime.onInstalled.addListener(async (details) => {
  await initSidePanelDefaults();
  // 首次安装：写入默认配置并打开引导页
  await getSettings();
  if (details.reason === 'install') {
    try {
      await chrome.tabs.create({ url: chrome.runtime.getURL('onboarding/index.html') });
    } catch {
      /* noop */
    }
  }
});

chrome.runtime.onStartup.addListener(() => {
  void initSidePanelDefaults();
});

// Edge 159 的 sidePanel 崩溃规避（详见 docs/05）：
// 侧边栏已显示其他扩展的 tab-specific 面板（如 Audio Translator）时，直接 open({ tabId }) 会让 Edge 主进程 CHECK 崩溃；
// 改为：先临时全局启用（带路径）+ open({ windowId }) 打开，成功后再把面板“钉回”该标签页专属并把全局默认关掉。
const IS_EDGE = /\bEdg\//.test(typeof navigator !== 'undefined' ? navigator.userAgent : '');

chrome.action.onClicked.addListener((tab) => {
  const tabId = tab.id;
  if (tabId === undefined) return;
  if (IS_EDGE) {
    try {
      void chrome.sidePanel.setOptions({ enabled: true, path: PANEL_PATH }).catch(() => {});
    } catch {
      /* noop */
    }
    let openPromise: Promise<void> | undefined;
    try {
      openPromise = chrome.sidePanel.open({ windowId: tab.windowId });
    } catch (e) {
      console.warn('[SW] 打开侧边栏失败', e);
    }
    void Promise.resolve(openPromise)
      .then(async () => {
        // 顺序要紧：必须等 open 成功后再设 tab 专属，然后才能关全局默认，否则面板会被直接关掉或触发 Edge 崩溃
        await chrome.sidePanel.setOptions({ tabId, path: PANEL_PATH, enabled: true });
        await chrome.sidePanel.setOptions({ enabled: false });
        await rememberPanelTab(tabId);
      })
      .catch((e) => console.warn('[SW] 打开侧边栏失败', e));
  } else {
    // Chromium：沿用同步的 tab-specific setOptions + open({ tabId })
    try {
      void chrome.sidePanel.setOptions({ tabId, path: PANEL_PATH, enabled: true }).catch(() => {});
    } catch {
      /* noop */
    }
    try {
      const p = chrome.sidePanel.open({ tabId });
      if (p && typeof p.catch === 'function') p.catch((e) => console.warn('[SW] 打开侧边栏失败', e));
    } catch (e) {
      console.warn('[SW] 打开侧边栏失败', e);
    }
    void rememberPanelTab(tabId);
  }
  try {
    void chrome.storage.session.set({ [LAST_CLICK_KEY]: { tabId, ts: Date.now() } });
  } catch {
    /* noop */
  }
});

// ---------- 消息 ----------

chrome.runtime.onMessage.addListener((msg: ToSwMessage | { type: string }, _sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;
  const m = msg as ToSwMessage;

  if (m.type === 'settings.patch') {
    const patch = (m as Extract<ToSwMessage, { type: 'settings.patch' }>).patch ?? {};
    patchSettingsSerialized(patch)
      .then((settings) => sendResponse({ ok: true, settings }))
      .catch((e) => sendResponse({ ok: false, error: String((e as Error)?.message ?? e) }));
    return true;
  }
  if ((msg as { type: string }).type === 'model.installed') {
    const inst = msg as unknown as { providerId?: string; version?: string; sizeBytes?: number };
    if (inst.providerId && inst.version) {
      const providerId = inst.providerId;
      const version = inst.version;
      const size = inst.sizeBytes ?? 0;
      patchSettingsSerialized({ models: { installed: { [providerId]: { version, size } } } })
        .then(() => sendResponse({ ok: true }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }
    return false;
  }
  if (m.type === 'session.start') {
    startSession(m)
      .then((res) => sendResponse(res))
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (m.type === 'session.stop') {
    (async () => {
      if (m.sessionId) {
        const map = await readSessions();
        if (!map[m.sessionId]) {
          sendResponse({ ok: true });
          return;
        }
        await stopSessionById(m.sessionId, 'user');
      } else {
        for (const s of await listSessions()) await stopSessionById(s.sessionId, 'user');
      }
      sendResponse({ ok: true });
    })().catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (m.type === 'session.query') {
    (async () => {
      const list = await listSessions();
      const session =
        m.tabId !== undefined
          ? list.find((s) => s.tabId === m.tabId) ?? null
          : list.slice().sort((a, b) => a.startedAt - b.startedAt)[0] ?? null;
      sendResponse({ session, sessions: list });
    })().catch(() => sendResponse({ session: null, sessions: [] }));
    return true;
  }
  if (m.type === 'panel.closed') {
    maybeStopOnPanelGone(m.tabId, 'panel-closed')
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if ((msg as { type: string }).type === 'session.ended') {
    const ended = msg as unknown as { sessionId: string };
    (async () => {
      await removeSession(ended.sessionId);
      await closeOffscreenIfIdle();
      sendResponse({ ok: true });
    })().catch(() => sendResponse({ ok: false }));
    return true;
  }
  return false;
});

/**
 * 侧边栏页面消失时调用（pagehide 或长连接断开）。
 * 由于侧边栏按标签页隔离且支持多标签页并行：切到其他标签页时面板会被隐藏、页面被销毁；
 * 若该会话所在标签页仍是活跃标签，则视为用户关闭了该标签页的侧边栏 → 只停止这个标签页的会话；
 * 若用户只是切到了别的标签页 → 保留后台会话，切回原标签页时面板会自动恢复并接入。
 */
async function maybeStopOnPanelGone(rawTabId: number | undefined, reason: string): Promise<void> {
  let tabId = rawTabId;
  if (tabId === undefined) {
    // 兼容未带 tabId 的旧页面：仅在只有一个会话时按该会话处理，避免误停
    const list = await listSessions();
    if (list.length !== 1) return;
    tabId = list[0].tabId;
  }
  const targetTabId = tabId;
  const s = await findSessionByTab(targetTabId);
  if (!s) return;
  // 给切换标签页留出事件顺序余量，再判断会话标签页是否仍为活跃
  await new Promise((r) => setTimeout(r, 350));
  const again = await findSessionByTab(targetTabId);
  if (!again || again.sessionId !== s.sessionId) return;
  let stillActive = true;
  try {
    const tab = await chrome.tabs.get(targetTabId);
    stillActive = !!tab.active;
  } catch {
    stillActive = true;
  }
  if (!stillActive) return;
  await stopSessionById(again.sessionId, reason);
  // 用户主动关闭了该标签页的面板：禁用其专属面板并移除记录，避免之后切回该标签页时面板又自动弹出
  try {
    await chrome.sidePanel.setOptions({ tabId: targetTabId, enabled: false });
  } catch {
    /* noop */
  }
  await removePanelTab(targetTabId);
}

// 侧边栏长连接：端口绑定 tabId 后，断开时只检查该标签页的会话
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'sidepanel') return;
  let tabId: number | undefined;
  port.onMessage.addListener((msg: { type?: string; tabId?: number } | null) => {
    if (msg && msg.type === 'bind' && typeof msg.tabId === 'number') tabId = msg.tabId;
  });
  port.onDisconnect.addListener(() => {
    if (tabId === undefined) return;
    void maybeStopOnPanelGone(tabId, 'panel-disconnected').catch(() => {});
  });
});

// ---------- 标签页事件 ----------

// 注意：不在 onActivated / onCreated / onUpdated 里为活跃标签页启用面板。
// 只有用户点击扩展图标（action.onClicked）才会启用该标签页的专属面板；否则切到哪个标签页都会弹出面板。

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo.url) return;
  void (async () => {
    const s = await findSessionByTab(tabId);
    if (s && s.tabUrl !== changeInfo.url) {
      await withTabLock(tabId, () => stopSessionById(s.sessionId, 'tab-navigated'));
    }
  })();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void (async () => {
    await withTabLock(tabId, async () => {
      const s = await findSessionByTab(tabId);
      if (s) await stopSessionById(s.sessionId, 'tab-closed');
    });
    await removePanelTab(tabId);
  })();
});
