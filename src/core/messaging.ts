import type { AsrMode, DeepPartial, ProviderKind, Settings } from './storage/schema';
import type { TranscriptLine } from './summary/types';

/** 同时运行的转写会话上限（本地模型每个会话独立 Worker + 一份 WASM 模型，内存随并发线性增长）。 */
export const MAX_SESSIONS = 5;
export const MAX_LOCAL_SESSIONS = 3;

/** 会话状态（对外） */
export type SessionState = 'idle' | 'starting' | 'loading' | 'ready' | 'running' | 'stopping' | 'error';

export interface SessionInfo {
  sessionId: string;
  tabId: number;
  tabTitle: string;
  tabUrl?: string;
  startedAt: number;
  providerId: string;
  kind: ProviderKind;
  /** 以下字段在会话启动时冻结：进行中的会话不受其他面板/设置页修改全局设置影响 */
  mode?: AsrMode;
  language?: string;
  /** 自动保存文件名主干（同名标签页并行时 SW 会在会话表锁内追加 -2/-3 序号避免互相覆盖） */
  fileBase?: string;
  saveMode?: Settings['save']['mode'];
  saveDir?: string;
  /** 自动保存是否带时间戳（会话启动时冻结，见 FR-22 / FR-46） */
  exportTimestamps?: boolean;
}

/** SidePanel → Service Worker */
export type ToSwMessage =
  | { type: 'session.start'; tabId: number; streamId?: string; tabTitle?: string; tabUrl?: string }
  | { type: 'session.stop'; sessionId?: string }
  | { type: 'session.query'; tabId?: number }
  | { type: 'panel.closed'; tabId?: number }
  | { type: 'settings.patch'; patch: DeepPartial<Settings> };

/** Service Worker → Offscreen */
export type ToOffscreenMessage =
  | {
      type: 'offscreen.start';
      sessionId: string;
      streamId: string;
      tabId: number;
      tabTitle: string;
      tabUrl?: string;
      settings: Settings;
    }
  | { type: 'offscreen.stop'; sessionId: string };

/** SidePanel → Offscreen（广播，即时生效 / 查询） */
export type ToOffscreenLiveMessage =
  | { type: 'playback.set'; sessionId: string; playOriginal: boolean }
  | { type: 'transcript.snapshot'; sessionId: string };

export interface TranscriptSnapshot {
  lines: TranscriptLine[];
  partial: string;
  /** 该会话当前的静音状态（面板重建/接入时恢复图标）；未知会话时为 undefined */
  playOriginal?: boolean;
}

/** Offscreen / SW → 所有扩展页面（广播） */
export type BroadcastMessage =
  | {
      type: 'session.status';
      sessionId: string;
      state: SessionState;
      providerId?: string;
      mode?: AsrMode;
      detail?: string;
    }
  | { type: 'transcript.partial'; sessionId: string; text: string }
  | { type: 'transcript.final'; sessionId: string; text: string; t0?: number; t1?: number }
  | { type: 'adapter.error'; sessionId: string; code: string; message: string; fatal: boolean }
  | { type: 'model.progress'; sessionId: string; providerId: string; loaded: number; total: number }
  | { type: 'model.installed'; providerId: string; version: string; sizeBytes: number }
  | { type: 'session.ended'; sessionId: string; reason?: string }
  | { type: 'audio.silent'; sessionId: string; silent: boolean };

export type AnyMessage =
  | ToSwMessage
  | ToOffscreenMessage
  | ToOffscreenLiveMessage
  | BroadcastMessage;

export interface SessionStartResponse {
  ok: boolean;
  sessionId?: string;
  /** 本次会话预留的自动保存文件名主干（与并发会话不重复） */
  fileBase?: string;
  error?: string;
  errorCode?: string;
}

export interface SessionQueryResponse {
  session: SessionInfo | null;
  sessions?: SessionInfo[];
}

export async function sendMessage<T = unknown>(msg: AnyMessage): Promise<T | undefined> {
  try {
    return (await chrome.runtime.sendMessage(msg)) as T | undefined;
  } catch {
    // 没有接收方（例如侧边栏已关闭）时忽略
    return undefined;
  }
}

/** 广播给所有扩展页面；无接收方导致的错误直接吞掉。 */
export function broadcast(msg: BroadcastMessage): void {
  chrome.runtime.sendMessage(msg).catch(() => {
    /* no receiver */
  });
}
