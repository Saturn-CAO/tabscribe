// Offscreen 文档：消费 tabCapture 的 streamId，播放原声 / 静默采集，重采样交给识别 Worker。
// 该页面无界面，仅由 Service Worker 通过 chrome.offscreen 创建。

import type { Settings } from '../core/storage/schema';
import { MAX_LOCAL_SESSIONS, broadcast, type ToOffscreenLiveMessage, type ToOffscreenMessage } from '../core/messaging';
import { getCloudProvider, isCloudProviderId, resolveCloudEndpoint } from '../core/cloud/providers';
import type { TranscriptLine } from '../core/summary/types';

interface WorkerStatusData {
  type: 'status';
  state: 'loading' | 'ready' | 'reconnecting' | 'closed';
  detail?: string;
}
interface WorkerData {
  type: 'status' | 'progress' | 'partial' | 'final' | 'error' | 'flushed' | 'stopped' | 'log' | 'model-ready';
  state?: string;
  providerId?: string;
  loaded?: number;
  total?: number;
  text?: string;
  /** final 事件：一段字幕在会话内音频时间轴上的起止秒数（来自识别 Worker） */
  t0?: number;
  t1?: number;
  code?: string;
  message?: string;
  fatal?: boolean;
  detail?: string;
  version?: string;
  sizeBytes?: number;
}

interface ActiveSession {
  sessionId: string;
  providerId: string;
  mode: Settings['mode'];
  stream: MediaStream;
  ctx: AudioContext;
  src: MediaStreamAudioSourceNode;
  playbackGain: GainNode;
  worklet: AudioWorkletNode;
  worker: Worker;
  playing: boolean;
  stopping: boolean;
  sentRunning: boolean;
  /** 已定稿字幕与当前临时字幕（侧边栏页面重建时用于恢复） */
  lines: TranscriptLine[];
  partial: string;
  /** 检测「标签页是否真的有声音」 */
  loudMs: number;
  totalMs: number;
  silent: boolean;
  flushWaiters: Array<() => void>;
}

/** 并发会话表：每个标签页一个会话，各自独立的流 / AudioContext / Worklet / 识别 Worker。 */
const sessions = new Map<string, ActiveSession>();
/** 正在启动（尚未放入 sessions）的本地会话数，用于并发上限的原子判断。 */
let startingLocal = 0;

function emitStatus(
  sessionId: string,
  state: 'idle' | 'starting' | 'loading' | 'ready' | 'running' | 'stopping' | 'error',
  providerId?: string,
  mode?: Settings['mode'],
  detail?: string,
): void {
  broadcast({ type: 'session.status', sessionId, state, providerId, mode, detail });
}

function applyPlayback(s: ActiveSession, on: boolean): void {
  s.playing = on;
  const g = s.playbackGain.gain;
  const t = s.ctx.currentTime;
  try {
    g.cancelScheduledValues(t);
    g.setTargetAtTime(on ? 1 : 0, t, 0.012);
  } catch {
    g.value = on ? 1 : 0;
  }
}

function handleWorkerData(s: ActiveSession, data: WorkerData): void {
  switch (data.type) {
    case 'status': {
      if (data.state === 'loading') {
        emitStatus(s.sessionId, 'loading', s.providerId, s.mode, data.detail);
      } else if (data.state === 'ready') {
        emitStatus(s.sessionId, 'ready', s.providerId, s.mode, data.detail);
      } else if (data.state === 'closed') {
        // stop 期间无需再报状态
      } else {
        emitStatus(s.sessionId, 'running', s.providerId, s.mode, data.detail);
      }
      break;
    }
    case 'progress':
      if (data.providerId && typeof data.loaded === 'number' && typeof data.total === 'number') {
        // 带 sessionId：并发会话各自只显示自己会话的模型下载进度，避免相互覆盖
        broadcast({
          type: 'model.progress',
          sessionId: s.sessionId,
          providerId: data.providerId,
          loaded: data.loaded,
          total: data.total,
        });
      }
      break;
    case 'model-ready':
      if (data.providerId && data.version) {
        broadcast({
          type: 'model.installed',
          providerId: data.providerId,
          version: data.version,
          sizeBytes: data.sizeBytes ?? 0,
        });
      }
      break;
    case 'partial':
      s.partial = data.text ?? '';
      broadcast({ type: 'transcript.partial', sessionId: s.sessionId, text: s.partial });
      break;
    case 'final': {
      const t = (data.text ?? '').trim();
      const t0 = typeof data.t0 === 'number' && Number.isFinite(data.t0) ? Math.max(0, data.t0) : 0;
      const t1 = typeof data.t1 === 'number' && Number.isFinite(data.t1) ? Math.max(t0, data.t1) : t0;
      if (t) s.lines.push({ text: t, t0, t1 });
      s.partial = '';
      broadcast({ type: 'transcript.final', sessionId: s.sessionId, text: data.text ?? '', t0, t1 });
      break;
    }
    case 'flushed':
      s.flushWaiters.splice(0).forEach((fn) => fn());
      break;
    case 'error': {
      // 记录最近一次错误（仅本机 storage.local，供设置页诊断查看）
      try {
        chrome.storage.local.set({
          'tabscribe.lastError': { ts: Date.now(), code: data.code ?? 'ADAPTER_ERROR', message: data.message ?? '识别出错' },
        });
      } catch {
        /* noop */
      }
      // fatal 错误：清理当前会话，但先把错误报出去
      broadcast({
        type: 'adapter.error',
        sessionId: s.sessionId,
        code: data.code ?? 'ADAPTER_ERROR',
        message: data.message ?? '识别出错',
        fatal: data.fatal !== false,
      });
      if (data.fatal !== false) {
        void stopSession(s.sessionId, 'error', 'error');
      }
      break;
    }
    default:
      break;
  }
}

async function startSession(
  msg: Extract<ToOffscreenMessage, { type: 'offscreen.start' }>,
): Promise<{ ok: boolean; error?: string; errorCode?: string }> {
  const { sessionId, streamId, settings } = msg;
  const providerId = settings.provider.id;
  const mode = settings.mode;
  const isLocal = !isCloudProviderId(providerId);

  if (sessions.has(sessionId)) await stopSession(sessionId, 'restart', 'idle');

  // 本地会话并发上限：在第一个 await 之前同步占位，避免并发启动同时通过检查
  if (isLocal) {
    let localActive = 0;
    for (const s of sessions.values()) if (!isCloudProviderId(s.providerId)) localActive += 1;
    if (localActive + startingLocal >= MAX_LOCAL_SESSIONS) {
      return {
        ok: false,
        errorCode: 'LOCAL_SESSION_LIMIT',
        error: `本地模型同时转写最多 ${MAX_LOCAL_SESSIONS} 个标签页，请先停止一个，或改用云端后端`,
      };
    }
    startingLocal += 1;
  }
  let slotHeld = isLocal;
  const releaseSlot = () => {
    if (!slotHeld) return;
    slotHeld = false;
    startingLocal = Math.max(0, startingLocal - 1);
  };
  emitStatus(sessionId, 'starting', providerId, mode);

  let stream: MediaStream;
  try {
    const constraints = {
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId,
        },
      },
      video: false,
    } as unknown as MediaStreamConstraints;
    stream = await navigator.mediaDevices.getUserMedia(constraints);
  } catch (e) {
    releaseSlot();
    const err = e as Error;
    broadcast({
      type: 'adapter.error',
      sessionId,
      code: 'CAPTURE_FAILED',
      message: `无法采集标签页音频：${err?.message ?? err}`,
      fatal: true,
    });
    return { ok: false, error: err?.message ?? String(e), errorCode: 'CAPTURE_FAILED' };
  }

  let ctx: AudioContext | null = null;
  let worker: Worker | null = null;
  try {
    ctx = new AudioContext();
    // 静默采集与原声播放共用同一个设备采样率上下文，识别路径独立重采样。
    ctx.resume().catch(() => {});
    const src = ctx.createMediaStreamSource(stream);

    // 播放路径：source → gain → destination（gain=0 即完全静音）
    const playbackGain = ctx.createGain();
    playbackGain.gain.value = settings.playOriginal ? 1 : 0;
    src.connect(playbackGain);
    playbackGain.connect(ctx.destination);

    // 识别路径：source → AudioWorklet（分块）→ Worker
    await ctx.audioWorklet.addModule(chrome.runtime.getURL('audio/pcm-worklet.js'));
    const worklet = new AudioWorkletNode(ctx, 'tabscribe-pcm-recorder', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
      processorOptions: { chunkSamples: 2048 },
    });
    // 接到 destination（processor 不写输出，天然静音），确保音频图持续拉取该节点
    worklet.connect(ctx.destination);
    src.connect(worklet);

    worker = new Worker(chrome.runtime.getURL('offscreen/asr.worker.js'));

    const session: ActiveSession = {
      sessionId,
      providerId,
      mode,
      stream,
      ctx,
      src,
      playbackGain,
      worklet,
      worker,
      playing: settings.playOriginal,
      stopping: false,
      sentRunning: false,
      lines: [],
      partial: '',
      loudMs: 0,
      totalMs: 0,
      silent: false,
      flushWaiters: [],
    };
    sessions.set(sessionId, session);
    // 已正式计入 sessions，释放“启动中”占位
    releaseSlot();

    worker.onmessage = (ev: MessageEvent<WorkerData>) => handleWorkerData(session, ev.data);
    worker.onerror = (ev) => {
      broadcast({
        type: 'adapter.error',
        sessionId,
        code: 'WORKER_CRASHED',
        message: `识别 Worker 异常：${ev.message || '未知错误'}`,
        fatal: true,
      });
      void stopSession(sessionId, 'error', 'error');
    };

    worklet.port.onmessage = (ev: MessageEvent<{ pcm: Float32Array; sampleRate: number }>) => {
      if (sessions.get(sessionId) !== session || session.stopping) return;
      const { pcm, sampleRate } = ev.data;
      if (!(pcm instanceof Float32Array) || !pcm.length) return;
      // 粗略判断标签页是否真的有声音（RMS）
      let sum = 0;
      for (let i = 0; i < pcm.length; i++) sum += pcm[i] * pcm[i];
      const rms = Math.sqrt(sum / pcm.length);
      const ms = (pcm.length / sampleRate) * 1000;
      session.totalMs += ms;
      if (rms > 0.0008) session.loudMs += ms;
      if (session.totalMs >= 2500) {
        const nowSilent = session.loudMs / session.totalMs < 0.02;
        if (nowSilent !== session.silent) {
          session.silent = nowSilent;
          broadcast({ type: 'audio.silent', sessionId, silent: nowSilent });
        }
        // 滑动窗口：每个周期重新开始统计
        if (session.totalMs >= 4000) {
          session.totalMs = 0;
          session.loudMs = 0;
        }
      }
      session.worker.postMessage({ type: 'audio', pcm, sampleRate }, [pcm.buffer]);
    };

    const cloudPayload = (() => {
      if (!isCloudProviderId(providerId)) return undefined;
      const p = getCloudProvider(providerId);
      const entry = settings.cloud?.[providerId];
      return {
        endpoint: p ? resolveCloudEndpoint(p, entry?.baseUrl) : '',
        apiKey: (entry?.apiKey ?? '').trim(),
        model: (entry?.model ?? '').trim() || p?.defaultModel || '',
      };
    })();

    worker.postMessage({
      type: 'init',
      sessionId,
      providerId,
      settings: {
        language: settings.language,
        mode: settings.mode,
        webgpu: settings.gpu.webgpuEnabled,
        modelVersion: settings.models.installed[providerId]?.version,
        cloud: cloudPayload,
      },
    });

    return { ok: true };
  } catch (e) {
    // 启动中途失败：清理已拿到的资源
    try {
      stream.getTracks().forEach((t) => t.stop());
    } catch {
      /* noop */
    }
    try {
      worker?.terminate();
    } catch {
      /* noop */
    }
    try {
      await ctx?.close();
    } catch {
      /* noop */
    }
    releaseSlot();
    const err = e as Error;
    broadcast({
      type: 'adapter.error',
      sessionId,
      code: 'START_FAILED',
      message: `启动失败：${err?.message ?? err}`,
      fatal: true,
    });
    return { ok: false, error: err?.message ?? String(e), errorCode: 'START_FAILED' };
  }
}

async function stopSession(sessionId: string, reason: string, finalState: 'idle' | 'error' = 'idle'): Promise<void> {
  const s = sessions.get(sessionId);
  if (!s || s.stopping) return;
  s.stopping = true;
  sessions.delete(sessionId);

  try {
    s.worklet.port.onmessage = null;
  } catch {
    /* noop */
  }

  // 让 Worker 把缓冲内容定稿（本地立即完成；云端需等待最后一个分段的请求，最多 6s）
  try {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => resolve(), 6000);
      s.flushWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
      s.worker.postMessage({ type: 'flush' });
    });
  } catch {
    /* noop */
  }

  try {
    s.worker.postMessage({ type: 'stop' });
  } catch {
    /* noop */
  }
  setTimeout(() => {
    try {
      s.worker.terminate();
    } catch {
      /* noop */
    }
  }, 30);

  try {
    s.worklet.disconnect();
  } catch {
    /* noop */
  }
  try {
    s.src.disconnect();
  } catch {
    /* noop */
  }
  try {
    s.playbackGain.disconnect();
  } catch {
    /* noop */
  }
  try {
    s.stream.getTracks().forEach((t) => t.stop());
  } catch {
    /* noop */
  }
  try {
    await s.ctx.close();
  } catch {
    /* noop */
  }

  emitStatus(sessionId, finalState, s.providerId, s.mode);
  broadcast({ type: 'session.ended', sessionId, reason });
}

chrome.runtime.onMessage.addListener((msg: ToOffscreenMessage | ToOffscreenLiveMessage | { type: string }, _sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;

  if (msg.type === 'offscreen.start') {
    startSession(msg as Extract<ToOffscreenMessage, { type: 'offscreen.start' }>)
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg.type === 'offscreen.stop') {
    const m = msg as Extract<ToOffscreenMessage, { type: 'offscreen.stop' }>;
    stopSession(m.sessionId, 'stop')
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg.type === 'transcript.snapshot') {
    const m = msg as { sessionId?: string };
    const s = m.sessionId ? sessions.get(m.sessionId) ?? null : null;
    sendResponse(
      s
        ? { lines: s.lines.slice(), partial: s.partial, playOriginal: s.playing }
        : { lines: [], partial: '' },
    );
    return false;
  }
  if (msg.type === 'playback.set') {
    const m = msg as Extract<ToOffscreenLiveMessage, { type: 'playback.set' }>;
    // 只切换目标会话的播放增益：并发会话各自静音互不影响
    const s = m.sessionId ? sessions.get(m.sessionId) : undefined;
    if (s && !s.stopping) applyPlayback(s, !!m.playOriginal);
    sendResponse({ ok: true });
    return false;
  }
  return false;
});

// 页面卸载时兜底释放资源（全部会话）
window.addEventListener('pagehide', () => {
  for (const s of sessions.values()) {
    try {
      s.stream.getTracks().forEach((t) => t.stop());
      s.worker.terminate();
      void s.ctx.close();
    } catch {
      /* noop */
    }
  }
  sessions.clear();
});
