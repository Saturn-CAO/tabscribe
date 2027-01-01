// 识别 Worker（classic worker）：加载 sherpa-onnx WASM（SenseVoice + Silero VAD），
// 消费 16k 帧：VAD 切句 → 整句定稿；句内整段重解码 → 临时字幕；超阈值后短静音自适应收句。
// 模型权重按需下载到 OPFS，不进扩展包；引擎代码（js/wasm）随扩展打包。

import { StreamingResampler } from '../core/audio/resample';
import {
  buildModelDataUrl,
  ensureProviderFiles,
  supportsThisEngine,
} from '../core/asr/model-store';
import type { CatalogProvider } from '../core/asr/catalog';
import { MODE_PROFILES, getModeProfile, type ModeProfile } from '../core/asr/modes';
import { extUrl } from '../core/ext-url';

// ---------- worker 全局 ----------
const scope = self as unknown as {
  postMessage: (msg: unknown, transfer?: Transferable[]) => void;
  onmessage: ((ev: MessageEvent) => void) | null;
  importScripts: (...urls: string[]) => void;
  close: () => void;
};

const VAD_SAMPLE_RATE = 16000;
const VAD_BLOCK = 1600; // 100ms 一次喂 VAD
const MAX_QUEUED_SECONDS = 25;

type Phase = 'idle' | 'preparing' | 'loading' | 'ready' | 'stopped';

interface SettingsPayload {
  language: string;
  mode: 'fast' | 'balanced' | 'accurate';
  webgpu: boolean;
  modelVersion?: string;
  cloud?: {
    endpoint: string;
    apiKey: string;
    model: string;
  };
}

let phase: Phase = 'idle';
let providerId = '';
let engineKind = '';
let settings: SettingsPayload = { language: 'auto', mode: 'balanced', webgpu: false };
let modeProfile: ModeProfile = MODE_PROFILES.balanced;

let recognizer: any = null;
let vad: any = null;
let vadStream: any = null;
let ModuleRef: any = null;
let dataUrl: string | null = null;

const resampler = new StreamingResampler();
let resamplerInited = false;
const queuedAudio: Array<{ pcm: Float32Array; sampleRate: number }> = [];
let queuedSamples = 0;
let acc16 = new Float32Array(0);

let lastPartialAt = 0;
let lastDecodeMs = 0;
let lastPartialText = '';

// 自适应断句状态：段超过阈值后，遇到短静音就强制收句（替代硬性最长时长截断）
let adaptiveActive = false;
let adaptiveArmed = false;
let adaptiveSegBlocks = 0;
let adaptiveSilenceBlocks = 0;

function resetAdaptiveState(): void {
  adaptiveActive = false;
  adaptiveArmed = false;
  adaptiveSegBlocks = 0;
  adaptiveSilenceBlocks = 0;
}

// 会话内音频累计时间（秒）：由喂入的 PCM 帧数与采样率得到，不依赖识别服务返回时间戳。
let audioSec = 0;
let lastFinalEndSec = 0;

// ---------- 云端模式状态 ----------
let cloudMode = false;
let cloudHalted = false;
const CLOUD_FRAME = 1600; // 100ms @16k
let cloudAcc = new Float32Array(0);
let cloudSegs: Float32Array[] = [];
let cloudSpeechSamples = 0;
let cloudSilence = 0;
let cloudHasSpeech = false;
const cloudQueue: Array<{ pcm: Float32Array; t0: number; t1: number }> = [];
let cloudBusy = false;
let cloudAbort: AbortController | null = null;
let cloudFlushWaiters: Array<() => void> = [];

function post(msg: unknown, transfer?: Transferable[]): void {
  try {
    scope.postMessage(msg, transfer);
  } catch {
    scope.postMessage(msg);
  }
}

function postPartial(text: string): void {
  if (text === lastPartialText) return;
  lastPartialText = text;
  post({ type: 'partial', text });
}

function postFinal(text: string, t0?: number, t1?: number): void {
  const t = text.trim();
  if (!t) return;
  const a = typeof t0 === 'number' && Number.isFinite(t0) ? Math.max(0, t0) : 0;
  const b = typeof t1 === 'number' && Number.isFinite(t1) ? Math.max(a, t1) : a;
  post({ type: 'final', text: t, t0: Math.round(a * 100) / 100, t1: Math.round(b * 100) / 100 });
}

function fail(code: string, message: string): void {
  post({ type: 'error', code, message, fatal: true });
}

function ensureResampler(sampleRate: number): void {
  if (resamplerInited) return;
  resampler.reset(sampleRate || 48000, VAD_SAMPLE_RATE);
  resamplerInited = true;
}

// ---------- 模型准备与引擎加载 ----------

async function loadProviderMeta(id: string): Promise<CatalogProvider> {
  const res = await fetch(extUrl('models/catalog.json'));
  if (!res.ok) throw new Error('读取模型清单失败');
  const data = (await res.json()) as { providers?: CatalogProvider[] };
  const provider = (data.providers ?? []).find((p) => p.id === id);
  if (!provider) throw new Error(`未找到模型：${id}`);
  if (!supportsThisEngine(provider)) throw new Error(`当前版本尚不支持该识别引擎：${provider.engine}`);
  return provider;
}

function loadEngine(localDataUrl: string, providerId: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const base = extUrl('wasm/sherpa/');
    let settled = false;
    const settle = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve();
    };

    try {
      scope.importScripts(
        base + 'sherpa-onnx-online-stream.js',
        base + 'sherpa-onnx-asr.js',
        base + 'sherpa-onnx-vad.js',
      );
    } catch (e) {
      settle(new Error(`加载识别引擎脚本失败：${String(e)}`));
      return;
    }

    const g = globalThis as any;
    g.Module = {
      locateFile: (path: string) => (path.endsWith('.data') ? localDataUrl : base + path),
      setStatus: (s: string) => {
        if (s && s !== 'Running...') console.log('[sherpa status]', s);
      },
      print: (s: string) => console.log('[sherpa]', s),
      printErr: (s: string) => console.warn('[sherpa]', s),
      onRuntimeInitialized: () => {
        ModuleRef = g.Module;
        settle();
      },
      onAbort: (what: string) => settle(new Error(`引擎初始化中断：${what}`)),
    };

    try {
      // 每个模型使用按 catalog 生成的文件清单胶水（scripts/gen-wasm-glue.mjs）
      scope.importScripts(base + `engine-${providerId}.js`);
    } catch (e) {
      settle(new Error(`加载识别引擎失败：${String(e)}`));
      return;
    }

    setTimeout(() => settle(new Error('识别引擎加载超时')), 90_000);
  });
}

function languageForSenseVoice(lang: string): string {
  const supported = ['zh', 'en', 'ja', 'ko', 'yue'];
  return supported.includes(lang) ? lang : '';
}

/** 按模型引擎组装 sherpa-onnx OfflineRecognizer 的 modelConfig。 */
function buildModelConfig(): Record<string, unknown> {
  const lang = settings.language;
  if (engineKind === 'sherpa-onnx-sensevoice-wasm') {
    return {
      debug: 0,
      tokens: './tokens.txt',
      senseVoice: {
        model: './sense-voice.onnx',
        language: languageForSenseVoice(lang),
        useInverseTextNormalization: 1,
      },
    };
  }
  if (engineKind === 'sherpa-onnx-paraformer-wasm') {
    return {
      debug: 0,
      tokens: './tokens.txt',
      paraformer: { model: './paraformer.onnx' },
    };
  }
  if (engineKind === 'sherpa-onnx-whisper-wasm') {
    // Whisper 支持的语言代码；粤语按中文处理
    const wl = ['zh', 'en', 'ja', 'ko'].includes(lang) ? lang : lang === 'yue' ? 'zh' : '';
    return {
      debug: 0,
      tokens: './tokens.txt',
      whisper: {
        encoder: './whisper-encoder.onnx',
        decoder: './whisper-decoder.onnx',
        language: wl,
        task: 'transcribe',
      },
    };
  }
  throw new Error(`不支持的识别引擎：${engineKind || '未知'}`);
}

function createPipeline(): void {
  const g = globalThis as any;
  const M = ModuleRef || g.Module;

  const createVad = g[Symbol.for('sherpaOnnx.createVad')];
  const OfflineRecognizer = g[Symbol.for('sherpaOnnx.OfflineRecognizer')];
  if (typeof createVad !== 'function' || typeof OfflineRecognizer !== 'function') {
    throw new Error('识别引擎脚本未正确加载');
  }

  const vadCfg = modeProfile.vad;
  vad = createVad(M, {
    sileroVad: {
      model: 'silero_vad.onnx',
      threshold: vadCfg.threshold,
      minSilenceDuration: vadCfg.minSilenceSec,
      minSpeechDuration: vadCfg.minSpeechSec,
      maxSpeechDuration: vadCfg.maxSpeechSec,
      windowSize: 512,
    },
    tenVad: { model: '' },
    fireRedVad: { model: '' },
    sampleRate: VAD_SAMPLE_RATE,
    numThreads: 1,
    provider: 'cpu',
    debug: 0,
    bufferSizeInSeconds: Math.max(30, Math.ceil(vadCfg.maxSpeechSec + 10)),
  });
  vadStream = vad.createStream();

  recognizer = new OfflineRecognizer({ modelConfig: buildModelConfig() }, M);
}

// ---------- 识别流水线 ----------

function decodeSamples(samples: Float32Array): string {
  if (!recognizer || samples.length === 0) return '';
  const stream = recognizer.createStream();
  try {
    stream.acceptWaveform(VAD_SAMPLE_RATE, samples);
    recognizer.decode(stream);
    const res = recognizer.getResult(stream);
    return String(res?.text ?? '').trim();
  } finally {
    try {
      stream.free();
    } catch {
      /* noop */
    }
  }
}

function finalizeSegment(samples: Float32Array, t0: number, t1: number): void {
  if (!samples || samples.length === 0) return;
  const text = decodeSamples(samples);
  postPartial('');
  postFinal(text, t0, t1);
  resetAdaptiveState();
}

function popVadSegments(): void {
  if (!vad || !vadStream) return;
  // 先把本轮出队的段全部取出，再按音频时间从后往前分配时间（同批出队的段共享当前 audioSec）
  const popped: Float32Array[] = [];
  while (!vad.isEmpty(vadStream)) {
    const seg = vad.front(vadStream);
    vad.pop(vadStream);
    if (seg && seg.samples && seg.samples.length > 0) popped.push(seg.samples);
  }
  if (popped.length === 0) return;
  const times: Array<{ t0: number; t1: number }> = new Array(popped.length);
  let end = Math.max(audioSec, lastFinalEndSec);
  for (let i = popped.length - 1; i >= 0; i--) {
    const dur = popped[i].length / VAD_SAMPLE_RATE;
    const t1 = end;
    const t0 = Math.max(lastFinalEndSec, t1 - dur);
    times[i] = { t0, t1 };
    end = t0;
  }
  for (let i = 0; i < popped.length; i++) finalizeSegment(popped[i], times[i].t0, times[i].t1);
  lastFinalEndSec = Math.max(lastFinalEndSec, Math.max(...times.map((x) => x.t1)));
}

function drainVad(): void {
  if (!vad || !vadStream) return;
  while (vad.isReady(vadStream)) {
    vad.process(vadStream);
    popVadSegments();
  }
}

function maybePartial(): void {
  if (!vad || !vadStream) return;
  if (!modeProfile.partial.enabled) {
    if (lastPartialText) postPartial('');
    return;
  }
  let detected = false;
  try {
    detected = vad.isDetected(vadStream);
  } catch {
    detected = false;
  }
  if (!detected) {
    if (lastPartialText) postPartial('');
    return;
  }
  const now = performance.now();
  const interval = Math.max(modeProfile.partial.minIntervalMs, lastDecodeMs * modeProfile.partial.intervalFactor);
  if (now - lastPartialAt < interval) return;

  let samples: Float32Array = new Float32Array(0);
  try {
    const cur = vad.currentSegment(vadStream);
    samples = cur?.samples ?? new Float32Array(0);
  } catch {
    samples = new Float32Array(0);
  }
  if (samples.length < VAD_BLOCK) return; // 少于 100ms 不出预览
  // 预览始终使用当前 VAD 段的全部音频（不截断尾部）：连续说话时字幕只增不减，
  // 不会出现“前面的字滑出窗口、只剩最近几句”的情况。段长不设常规上限，超阈值后由自适应短静音收句。

  const t0 = performance.now();
  const text = decodeSamples(samples);
  lastDecodeMs = performance.now() - t0;
  lastPartialAt = performance.now();
  if (text) postPartial(text);
  else if (lastPartialText) postPartial('');
}

function blockRms(block: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < block.length; i++) sum += block[i] * block[i];
  return Math.sqrt(sum / Math.max(1, block.length));
}

/** 超过阈值后用短静音收句：flush 当前段 → 出队定稿 → 复位 VAD 流继续下一段。 */
function forceAdaptiveCut(): void {
  if (!vad || !vadStream) return;
  try {
    vad.flush(vadStream);
    popVadSegments();
    try {
      vad.reset(vadStream);
    } catch {
      /* noop */
    }
  } catch (e) {
    console.warn('[worker] 自适应切句失败', e);
  }
  if (lastPartialText) postPartial('');
  resetAdaptiveState();
}

/**
 * 自适应断句（替代硬性最长时长）：
 * 当前 VAD 段持续超过 adaptive.afterSec 后进入 armed；之后一旦检测到
 * ≥ adaptive.silenceSec 的低能量停顿，立刻把当前段收句定稿（不等基础 minSilence）。
 */
function maybeAdaptiveCut(block: Float32Array): void {
  if (!vad || !vadStream) return;
  const cfg = modeProfile.adaptive;
  let detected = false;
  try {
    detected = vad.isDetected(vadStream);
  } catch {
    detected = false;
  }
  if (!adaptiveActive) {
    if (!detected) return;
    adaptiveActive = true;
    adaptiveSegBlocks = 1;
    adaptiveSilenceBlocks = 0;
  } else {
    adaptiveSegBlocks += 1;
  }
  if (blockRms(block) < cfg.silenceRms) adaptiveSilenceBlocks += 1;
  else adaptiveSilenceBlocks = 0;
  if (!adaptiveArmed && (adaptiveSegBlocks - 1) * 0.1 >= cfg.afterSec) adaptiveArmed = true;
  if (adaptiveArmed && adaptiveSilenceBlocks * 0.1 >= cfg.silenceSec) {
    forceAdaptiveCut();
  }
}

function consume16k(block: Float32Array): void {
  if (!vad || !vadStream) return;
  // 必须喂给流对象：vad.acceptWaveform 是已弃用的检测器级接口，不驱动 stream 状态
  vadStream.acceptWaveform(VAD_SAMPLE_RATE, block);
  drainVad();
  maybeAdaptiveCut(block);
  maybePartial();
}

function feed16k(pcm: Float32Array): void {
  if (pcm.length === 0) return;
  const merged = new Float32Array(acc16.length + pcm.length);
  merged.set(acc16, 0);
  merged.set(pcm, acc16.length);
  let offset = 0;
  while (merged.length - offset >= VAD_BLOCK) {
    consume16k(merged.subarray(offset, offset + VAD_BLOCK));
    offset += VAD_BLOCK;
  }
  acc16 = merged.slice(offset);
}

// ---------- 云端模式：能量切句 + WAV 上传 ----------

function cloudLanguage(): string {
  const lang = settings.language;
  if (!lang || lang === 'auto') return '';
  if (lang === 'yue') return /siliconflow|sensevoice/i.test(settings.cloud?.endpoint ?? '') ? 'yue' : 'zh';
  return lang;
}

function encodeWav16k(samples: Float32Array): Blob {
  const dataSize = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const dv = new DataView(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  dv.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, 16000, true);
  dv.setUint32(28, 32000, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  writeStr(36, 'data');
  dv.setUint32(40, dataSize, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    dv.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

class CloudHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function extractCloudError(text: string): string {
  try {
    const j = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
    if (typeof j.error === 'string') return j.error;
    if (j.error && typeof j.error.message === 'string') return j.error.message;
    if (typeof j.message === 'string') return j.message;
  } catch {
    /* 非 JSON */
  }
  return text.slice(0, 200);
}

async function requestCloudTranscription(samples: Float32Array): Promise<string> {
  const cfg = settings.cloud;
  if (!cfg) throw new Error('云端配置缺失');
  const ctrl = new AbortController();
  cloudAbort = ctrl;
  const timeout = setTimeout(() => {
    try {
      ctrl.abort();
    } catch {
      /* noop */
    }
  }, 30_000);
  try {
    const fd = new FormData();
    fd.append('file', encodeWav16k(samples), 'audio.wav');
    fd.append('model', cfg.model);
    const lang = cloudLanguage();
    if (lang) fd.append('language', lang);
    let res: Response;
    try {
      res = await fetch(cfg.endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.apiKey}` },
        body: fd,
        signal: ctrl.signal,
      });
    } catch (e) {
      throw new Error(`网络请求失败：${String((e as Error)?.message ?? e)}`);
    }
    const text = await res.text();
    if (!res.ok) throw new CloudHttpError(res.status, extractCloudError(text) || `HTTP ${res.status}`);
    try {
      const j = JSON.parse(text) as { text?: string };
      return String(j.text ?? '').trim();
    } catch {
      return text.trim();
    }
  } finally {
    clearTimeout(timeout);
    if (cloudAbort === ctrl) cloudAbort = null;
  }
}

function resolveCloudFlushWaiters(): void {
  if (cloudBusy || cloudQueue.length > 0) return;
  cloudFlushWaiters.splice(0).forEach((fn) => fn());
}

function cloudFail(code: string, message: string): void {
  cloudHalted = true;
  try {
    cloudAbort?.abort();
  } catch {
    /* noop */
  }
  cloudQueue.length = 0;
  resolveCloudFlushWaiters();
  fail(code, message);
}

function handleCloudError(e: unknown): void {
  const status = e instanceof CloudHttpError ? e.status : 0;
  const msg = String((e as Error)?.message ?? e);
  if (status === 401 || status === 403) {
    cloudFail('CLOUD_AUTH', `云端 API Key 无效或无权限（HTTP ${status}）：${msg}`);
    return;
  }
  if (status === 400 || status === 404) {
    cloudFail('CLOUD_REQUEST', `云端接口拒绝了请求（HTTP ${status}）：${msg}`);
    return;
  }
  if (status === 429) {
    post({ type: 'error', code: 'CLOUD_RATE_LIMIT', message: '云端接口限流（HTTP 429），本段已跳过，稍后继续', fatal: false });
    return;
  }
  post({ type: 'error', code: 'CLOUD_FAILED', message: `云端识别失败，本段已跳过：${msg}`, fatal: false });
}

async function pumpCloud(): Promise<void> {
  if (cloudBusy || cloudHalted) {
    resolveCloudFlushWaiters();
    return;
  }
  const seg = cloudQueue.shift();
  if (!seg) {
    resolveCloudFlushWaiters();
    return;
  }
  cloudBusy = true;
  try {
    const text = await requestCloudTranscription(seg.pcm);
    if (text && !cloudHalted && phase !== 'stopped') {
      postPartial('');
      postFinal(text, seg.t0, seg.t1);
    }
  } catch (e) {
    if (!cloudHalted && phase !== 'stopped') handleCloudError(e);
  } finally {
    cloudBusy = false;
    if (cloudHalted) {
      cloudQueue.length = 0;
      resolveCloudFlushWaiters();
    } else {
      void pumpCloud();
    }
  }
}

function cloudResetSegment(): void {
  cloudSegs = [];
  cloudSpeechSamples = 0;
  cloudSilence = 0;
  cloudHasSpeech = false;
}

function cloudCutSegment(): void {
  if (!cloudHasSpeech) {
    cloudResetSegment();
    return;
  }
  const total = cloudSegs.reduce((s, a) => s + a.length, 0);
  const merged = new Float32Array(total);
  let off = 0;
  for (const a of cloudSegs) {
    merged.set(a, off);
    off += a.length;
  }
  cloudResetSegment();
  if (merged.length >= 0.2 * VAD_SAMPLE_RATE) {
    const dur = merged.length / VAD_SAMPLE_RATE;
    const t1 = Math.max(audioSec, lastFinalEndSec);
    const t0 = Math.max(lastFinalEndSec, t1 - dur);
    lastFinalEndSec = t1;
    cloudQueue.push({ pcm: merged, t0, t1 });
    void pumpCloud();
  }
}

function cloudProcessFrame(frame: Float32Array): void {
  const cfg = modeProfile.cloud;
  const silenceCut = Math.round((cfg.silenceCutMs / 1000) * VAD_SAMPLE_RATE);
  const maxSegment = Math.round((cfg.maxSegmentMs / 1000) * VAD_SAMPLE_RATE);
  let sum = 0;
  for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
  const rms = Math.sqrt(sum / frame.length);
  if (rms >= cfg.speechRms) {
    cloudSegs.push(frame.slice());
    cloudSpeechSamples += frame.length;
    cloudSilence = 0;
    cloudHasSpeech = true;
    if (cloudSpeechSamples >= maxSegment) cloudCutSegment();
    return;
  }
  if (!cloudHasSpeech) return;
  cloudSegs.push(frame.slice());
  cloudSilence += frame.length;
  if (cloudSilence >= silenceCut || cloudSpeechSamples + cloudSilence >= maxSegment) cloudCutSegment();
}

function cloudFeed16k(pcm: Float32Array): void {
  if (pcm.length === 0) return;
  const merged = new Float32Array(cloudAcc.length + pcm.length);
  merged.set(cloudAcc, 0);
  merged.set(pcm, cloudAcc.length);
  let off = 0;
  while (merged.length - off >= CLOUD_FRAME) {
    cloudProcessFrame(merged.subarray(off, off + CLOUD_FRAME));
    off += CLOUD_FRAME;
  }
  cloudAcc = merged.slice(off);
}

function handleAudio(pcm: Float32Array, sampleRate: number): void {
  // 会话内音频时间轴：按实际收到的 PCM 帧累计（设备采样率）
  audioSec += pcm.length / (sampleRate || 48000);
  if (phase === 'ready') {
    ensureResampler(sampleRate);
    const out = resampler.process(pcm);
    if (cloudMode) cloudFeed16k(out);
    else feed16k(out);
    return;
  }
  // 引擎加载期间先缓存（最多 25 秒），就绪后补喂
  queuedAudio.push({ pcm, sampleRate });
  queuedSamples += pcm.length;
  const maxQueued = (sampleRate || 48000) * MAX_QUEUED_SECONDS;
  while (queuedSamples > maxQueued && queuedAudio.length > 0) {
    const dropped = queuedAudio.shift()!;
    queuedSamples -= dropped.pcm.length;
  }
}

function drainQueued(): void {
  if (queuedAudio.length === 0) return;
  const items = queuedAudio.splice(0);
  queuedSamples = 0;
  for (const it of items) {
    if (phase !== 'ready') return;
    ensureResampler(it.sampleRate);
    const out = resampler.process(it.pcm);
    if (cloudMode) cloudFeed16k(out);
    else feed16k(out);
  }
}

function flush(): void {
  if (cloudMode) {
    if (cloudHalted) {
      post({ type: 'flushed' });
      return;
    }
    if (cloudAcc.length > 0) {
      if (cloudHasSpeech) {
        cloudSegs.push(cloudAcc.slice());
        cloudSpeechSamples += cloudAcc.length;
      }
      cloudAcc = new Float32Array(0);
    }
    cloudCutSegment();
    if (!cloudBusy && cloudQueue.length === 0) {
      post({ type: 'flushed' });
      return;
    }
    cloudFlushWaiters.push(() => {
      if (phase !== 'stopped') post({ type: 'flushed' });
    });
    if (!cloudBusy) void pumpCloud();
    return;
  }
  if (phase === 'ready' && vad && vadStream) {
    try {
      vad.flush(vadStream);
      drainVad();
      popVadSegments();
      if (lastPartialText) postPartial('');
    } catch (e) {
      console.warn('[worker] flush 失败', e);
    }
  }
  resetAdaptiveState();
  post({ type: 'flushed' });
}

function stopEngine(): void {
  phase = 'stopped';
  cloudHalted = true;
  try {
    cloudAbort?.abort();
  } catch {
    /* noop */
  }
  cloudQueue.length = 0;
  cloudSegs = [];
  cloudAcc = new Float32Array(0);
  resolveCloudFlushWaiters();
  resetAdaptiveState();
  try {
    vad?.free?.();
  } catch {
    /* noop */
  }
  try {
    recognizer?.free?.();
  } catch {
    /* noop */
  }
  vad = null;
  vadStream = null;
  recognizer = null;
  if (dataUrl) {
    try {
      URL.revokeObjectURL(dataUrl);
    } catch {
      /* noop */
    }
    dataUrl = null;
  }
  post({ type: 'stopped' });
}

async function initSession(msg: { providerId: string; settings: SettingsPayload }): Promise<void> {
  providerId = msg.providerId;
  settings = msg.settings;
  modeProfile = getModeProfile(settings.mode);
  phase = 'preparing';
  cloudMode = providerId.startsWith('cloud.');
  cloudHalted = false;
  audioSec = 0;
  lastFinalEndSec = 0;

  if (cloudMode) {
    const cfg = settings.cloud;
    if (!cfg || !cfg.apiKey) {
      fail('CLOUD_CONFIG', '未配置云端 API Key，请在设置中填写');
      return;
    }
    if (!cfg.endpoint || !cfg.model) {
      fail('CLOUD_CONFIG', '云端接口配置不完整，请在设置中检查 Base URL 与模型名');
      return;
    }
    phase = 'ready';
    post({ type: 'status', state: 'ready' });
    drainQueued();
    return;
  }

  post({ type: 'status', state: 'loading', detail: '准备模型' });

  try {
    const provider = await loadProviderMeta(providerId);
    engineKind = provider.engine;
    const version = provider.version || 'v1';
    let lastProgressAt = 0;
    let lastSent = -1;
    const result = await ensureProviderFiles(provider, (loaded, total) => {
      const now = performance.now();
      if (loaded >= total || lastSent < 0 || now - lastProgressAt > 150) {
        lastProgressAt = now;
        lastSent = loaded;
        post({ type: 'progress', providerId, loaded, total });
      }
    });
    post({ type: 'model-ready', providerId, version, sizeBytes: provider.sizeBytes });

    phase = 'loading';
    post({ type: 'status', state: 'loading', detail: '加载模型' });
    dataUrl = await buildModelDataUrl(provider, result.version ?? version);
    await loadEngine(dataUrl, providerId);
    createPipeline();
    phase = 'ready';
    post({ type: 'status', state: 'ready' });
    drainQueued();
  } catch (e) {
    const err = e as Error;
    console.error('[worker] 初始化失败', err);
    fail('MODEL_INIT_FAILED', err?.message ? `本地模型初始化失败：${err.message}` : '本地模型初始化失败');
  }
}

scope.onmessage = (ev: MessageEvent) => {
  const msg = ev.data as
    | { type: 'init'; providerId: string; settings: SettingsPayload; sessionId?: string }
    | { type: 'audio'; pcm: Float32Array; sampleRate: number }
    | { type: 'flush' }
    | { type: 'stop' };
  if (!msg || typeof msg !== 'object') return;
  switch (msg.type) {
    case 'init':
      void initSession(msg);
      break;
    case 'audio':
      try {
        handleAudio(msg.pcm, msg.sampleRate);
      } catch (e) {
        console.error('[worker] 处理音频失败', e);
      }
      break;
    case 'flush':
      flush();
      break;
    case 'stop':
      stopEngine();
      break;
    default:
      break;
  }
};
