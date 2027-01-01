// 摘要编排：切块 → 逐块 map 压缩 → 合并 reduce → 覆盖率校验（必要时重试/兜底补齐）。
import { chunkLines } from './chunk';
import {
  buildCoverageNote,
  buildFallbackResult,
  buildJsonRetryNote,
  buildMapMessages,
  buildReduceMessages,
  findMissingTopics,
  formatClock,
  mergeMissingBlocks,
  parseMapResponse,
  parseSummaryResult,
} from './prompt';
import {
  chatCompletion,
  SummaryHttpError,
  summaryHttpErrorText,
  type SummaryEntry,
} from './client';
import type { SummaryProvider } from './providers';
import type {
  SummaryBlock,
  SummaryProgress,
  SummaryResult,
  SummaryScenarioId,
  SummaryTemplateId,
  TranscriptLine,
} from './types';

export interface GenerateSummaryOptions {
  lines: TranscriptLine[];
  provider: SummaryProvider;
  entry?: SummaryEntry;
  scenario?: SummaryScenarioId;
  template?: SummaryTemplateId;
  signal?: AbortSignal;
  onProgress?: (p: SummaryProgress) => void;
  maxCharsPerChunk?: number;
}

const MAP_TIMEOUT_MS = 120_000;
const REDUCE_TIMEOUT_MS = 120_000;

/** 限流（402/429）时最多自动等待多久：够免费公共接口 1 次/45 秒的节奏，再长就改为报错让用户决定 */
const MAX_RATE_LIMIT_WAIT_SEC = 90;
const DEFAULT_RETRY_MS = 1500;

/** 可中断的等待：按秒回调倒计时（用于限流等待时让 UI 的数字逐秒递减）。 */
async function sleepWithCountdown(
  ms: number,
  signal?: AbortSignal,
  onTick?: (remainingSec: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('已取消摘要'));
      return;
    }
    const start = Date.now();
    let lastSec = Math.ceil(ms / 1000);
    if (onTick) onTick(lastSec);
    let timer: ReturnType<typeof setInterval> | null = null;
    const onAbort = () => {
      cleanup();
      reject(new Error('已取消摘要'));
    };
    const cleanup = () => {
      if (timer !== null) clearInterval(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    timer = setInterval(() => {
      const left = ms - (Date.now() - start);
      if (left <= 0) {
        cleanup();
        resolve();
        return;
      }
      const sec = Math.ceil(left / 1000);
      if (sec !== lastSec) {
        lastSec = sec;
        onTick?.(sec);
      }
    }, 250);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 计算重试等待毫秒数；返回 0 表示不重试。 */
function retryWaitMs(e: unknown): number {
  if (e instanceof SummaryHttpError) {
    // 402 / 429：按服务端给的 Retry-After（或报错里的 Retry after Ns）等待，超过上限则不自动等
    if (e.status === 402 || e.status === 429) {
      const sec = e.retryAfterSec;
      if (typeof sec === 'number' && sec > 0 && sec <= MAX_RATE_LIMIT_WAIT_SEC) return (sec + 1) * 1000;
      if (e.status === 429 && sec === undefined) return DEFAULT_RETRY_MS;
      return 0;
    }
    return e.status >= 500 ? DEFAULT_RETRY_MS : 0;
  }
  const msg = String((e as Error)?.message ?? e);
  return /网络请求失败|超时/.test(msg) ? DEFAULT_RETRY_MS : 0;
}

async function withRetry<T>(
  fn: () => Promise<T>,
  signal?: AbortSignal,
  onWait?: (sec: number) => void,
): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (signal?.aborted) throw e;
    const waitMs = retryWaitMs(e);
    if (waitMs <= 0) throw e;
    // 限流等待（≥2 秒）逐秒回调倒计时，UI 的数字持续递减；短暂重试（1.5 秒）不打扰 UI
    await sleepWithCountdown(waitMs, signal, waitMs >= 2000 ? onWait : undefined);
    return await fn();
  }
}

/** 统一错误文案，供 UI 直接展示。 */
export function summaryErrorText(e: unknown): string {
  if (e instanceof SummaryHttpError) return summaryHttpErrorText(e);
  return String((e as Error)?.message ?? e);
}

export async function generateSummary(opts: GenerateSummaryOptions): Promise<SummaryResult> {
  const { provider, entry, signal } = opts;
  const scenario: SummaryScenarioId = opts.scenario ?? 'auto';
  const template: SummaryTemplateId = opts.template ?? 'overview';
  const lines = opts.lines.filter((l) => (l.text ?? '').trim().length > 0);
  if (lines.length === 0) throw new Error('暂无可摘要的字幕内容');

  const chunks = chunkLines(lines, { maxChars: opts.maxCharsPerChunk ?? 1200 });
  const total = chunks.length + 1;
  const report = (phase: SummaryProgress['phase'], done: number) => {
    opts.onProgress?.({ phase, done, total });
  };
  /** 限流等待时向 UI 报告倒计时（phase=wait，done 表示当前进度位置） */
  const reportWait = (done: number) => (sec: number) => {
    opts.onProgress?.({ phase: 'wait', done, total, waitSec: sec });
  };

  // ---------- map：逐块压缩（串行，避免免费接口并发限流） ----------
  const mapBlocks: SummaryBlock[] = [];
  for (let i = 0; i < chunks.length; i++) {
    report('map', i);
    const chunk = chunks[i];
    const messages = buildMapMessages(chunk.text, scenario, template);
    const call = () =>
      chatCompletion({
        provider,
        entry,
        messages,
        signal,
        timeoutMs: MAP_TIMEOUT_MS,
        maxTokens: 1400,
      });
    let blocks: SummaryBlock[];
    try {
      blocks = parseMapResponse((await withRetry(call, signal, reportWait(i))).text);
    } catch (e) {
      // HTTP 错误（限流等待后仍失败 / Key 无效等）直接上抛；
      // 非 HTTP 错误多半是模型没按 JSON 输出：再试一次，仍失败则抛出
      if (e instanceof SummaryHttpError || signal?.aborted) throw e;
      blocks = parseMapResponse((await withRetry(call, signal, reportWait(i))).text);
    }
    const fallbackStart = formatClock(chunk.t0);
    const fallbackEnd = formatClock(chunk.t1);
    mapBlocks.push(
      ...blocks.map((b) => ({
        ...b,
        start: b.start || fallbackStart,
        end: b.end || fallbackEnd,
      })),
    );
    report('map', i + 1);
  }

  // ---------- reduce：合并成稿 ----------
  report('reduce', chunks.length);
  const reduceCall = (extraNote?: string) => () =>
    chatCompletion({
      provider,
      entry,
      messages: buildReduceMessages(mapBlocks, scenario, template, extraNote),
      signal,
      timeoutMs: REDUCE_TIMEOUT_MS,
      maxTokens: 2200,
    });
  const runReduce = async (extraNote?: string) => {
    const res = await withRetry(reduceCall(extraNote), signal, reportWait(chunks.length));
    return { text: res.text, truncated: res.finishReason === 'length' };
  };

  let result: SummaryResult;
  let truncated = false;
  let usedFallback = false;
  try {
    const first = await runReduce();
    truncated = first.truncated;
    result = parseSummaryResult(first.text, mapBlocks);
  } catch (e) {
    // HTTP 错误（限流等待后仍失败 / Key 无效 / 用户取消）直接上抛
    if (e instanceof SummaryHttpError || signal?.aborted) throw e;
    // 非 HTTP 错误：模型没按 JSON 输出（免费公共接口输出过长被截断是常见原因）。
    // 带“只输出 JSON + 精简”提示重试一次；仍失败则用分段结果兜底，不让前面各段白跑。
    try {
      const second = await runReduce(buildJsonRetryNote());
      truncated = second.truncated;
      result = parseSummaryResult(second.text, mapBlocks);
    } catch (e2) {
      if (e2 instanceof SummaryHttpError || signal?.aborted) throw e2;
      result = buildFallbackResult(mapBlocks);
      truncated = true;
      usedFallback = true;
    }
  }

  // ---------- 覆盖率校验：有主题消失则带提示重试一次（输出被截断/走兜底时跳过，直接由下方补齐） ----------
  if (!truncated && !usedFallback) {
    const missing = findMissingTopics(mapBlocks, result.blocks);
    if (missing.length > 0) {
      try {
        const retriedRaw = await runReduce(buildCoverageNote(missing));
        const retried = parseSummaryResult(retriedRaw.text, mapBlocks);
        if (findMissingTopics(mapBlocks, retried.blocks).length < missing.length) {
          result = retried;
        }
      } catch {
        /* 重试失败则沿用第一次结果，由下方兜底补齐 */
      }
    }
  }

  // ---------- 兜底：仍缺失的输入条目直接补回，并用输入 facts 补齐 key_facts（样样俱到优先） ----------
  result = mergeMissingBlocks(result, mapBlocks);

  report('done', total);
  return result;
}
