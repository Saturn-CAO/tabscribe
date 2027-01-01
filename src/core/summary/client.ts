// 摘要后端客户端：OpenAI 兼容 /chat/completions。请求直接由扩展页面发往用户选择的服务。
import { resolveSummaryEndpoint, type SummaryProvider } from './providers';
import type { ChatMessage } from './prompt';

export interface SummaryEntry {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
}

export interface ChatCompletionResult {
  text: string;
  /** OpenAI 兼容的 finish_reason：'stop' 正常结束；'length' 表示输出被长度上限截断（免费公共接口实测会截断在 1500 tokens） */
  finishReason: string;
}

export class SummaryHttpError extends Error {
  status: number;
  /** 429/402 限流时服务端建议的等待秒数（优先取 Retry-After 头，其次解析报错文字里的 "Retry after Ns"） */
  retryAfterSec?: number;
  constructor(status: number, message: string, retryAfterSec?: number) {
    super(message);
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

/** 解析限流等待秒数：优先 Retry-After 响应头，其次从 OpenAI 兼容报错正文里找 "Retry after 22s"。 */
function parseRetryAfter(res: Response, body: string): number | undefined {
  const h = res.headers?.get?.('retry-after');
  if (h && /^\d+$/.test(h.trim())) return Number(h.trim());
  const m = /retry after\s+(\d+)\s*s/i.exec(body || '');
  if (m) return Number(m[1]);
  const m2 = /wait\s+(\d+)\s*s/i.exec(body || '');
  if (m2) return Number(m2[1]);
  return undefined;
}

export interface ResolvedSummaryRequest {
  endpoint: string;
  model: string;
  apiKey: string;
  needsKey: boolean;
}

export function resolveSummaryRequest(p: SummaryProvider, entry: SummaryEntry | undefined): ResolvedSummaryRequest {
  const e = entry ?? {};
  return {
    endpoint: resolveSummaryEndpoint(p, e.baseUrl),
    model: (e.model ?? '').trim() || p.defaultModel,
    apiKey: (e.apiKey ?? '').trim(),
    needsKey: p.needsKey,
  };
}

function extractError(body: string): string {
  try {
    const j = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
    if (typeof j.error === 'string') return j.error;
    if (j.error && typeof j.error.message === 'string') return j.error.message;
    if (typeof j.message === 'string') return j.message;
  } catch {
    /* 非 JSON */
  }
  return body.slice(0, 200);
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text;
        }
        return '';
      })
      .join('');
  }
  return '';
}

export function summaryHttpErrorText(e: SummaryHttpError): string {
  const detail = e.message ? `：${e.message}` : '';
  // Pollinations 等免费公共接口用 402 + Retry-After 表示匿名限流（如 1 次/45 秒/网络）
  if (e.status === 402 || (e.status === 429 && e.retryAfterSec)) {
    const wait =
      typeof e.retryAfterSec === 'number' && e.retryAfterSec > 0
        ? `，约 ${e.retryAfterSec} 秒后可重试`
        : '';
    return `免费接口限流（HTTP ${e.status}${wait}）：${e.message || '请求过于频繁'}。免费公共接口每 45 秒仅 1 次回复；可在 设置 → 摘要后端 改用自备 Key 的服务（Groq / 硅基流动 / 自定义）`;
  }
  if (e.status === 429) {
    return `摘要接口限流（HTTP 429）${detail}。请稍后再试或换用其他摘要后端`;
  }
  if (e.status === 401 || e.status === 403) return `摘要 API Key 无效或无权限（HTTP ${e.status}）${detail}`;
  if (e.status === 400 || e.status === 404) {
    return `摘要接口拒绝了请求（HTTP ${e.status}）${detail}（请检查 Base URL、模型名与模型权限，需为 OpenAI 兼容 /chat/completions）`;
  }
  return `摘要接口出错（HTTP ${e.status}）${detail}`;
}

export async function chatCompletion(opts: {
  provider: SummaryProvider;
  entry?: SummaryEntry;
  messages: ChatMessage[];
  signal?: AbortSignal;
  timeoutMs?: number;
  maxTokens?: number;
}): Promise<ChatCompletionResult> {
  const { provider, entry, messages } = opts;
  const cfg = resolveSummaryRequest(provider, entry);
  if (!cfg.endpoint) throw new Error('请先在设置中填写摘要接口地址（Base URL）');
  if (!cfg.model) throw new Error('请先在设置中填写摘要模型名');
  if (cfg.needsKey && !cfg.apiKey) throw new Error('未配置摘要 API Key，请在设置 → 摘要后端中填写');

  const ctrl = new AbortController();
  const timer = setTimeout(() => {
    try {
      ctrl.abort();
    } catch {
      /* noop */
    }
  }, opts.timeoutMs ?? 90_000);
  const onAbort = () => {
    try {
      ctrl.abort();
    } catch {
      /* noop */
    }
  };
  if (opts.signal) {
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener('abort', onAbort, { once: true });
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;

  try {
    let res: Response;
    try {
      res = await fetch(cfg.endpoint, {
        method: 'POST',
        headers,
        signal: ctrl.signal,
        body: JSON.stringify({
          model: cfg.model,
          messages,
          temperature: 0.2,
          max_tokens: opts.maxTokens ?? 2000,
          stream: false,
        }),
      });
    } catch (e) {
      if (opts.signal?.aborted) throw new Error('已取消摘要');
      const msg = String((e as Error)?.message ?? e);
      if (/abort/i.test(msg) && !opts.signal?.aborted) throw new Error('摘要请求超时，请检查网络或稍后重试');
      throw new Error(`网络请求失败：${msg}（自定义地址请先在设置页点“测试连接”授权该域名，并检查网络/接口地址）`);
    }
    const text = await res.text();
    if (!res.ok) throw new SummaryHttpError(res.status, extractError(text) || `HTTP ${res.status}`, parseRetryAfter(res, text));
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error('摘要服务返回了非 JSON 内容，请检查接口地址是否为 OpenAI 兼容 /chat/completions');
    }
    const choice = (json as {
      choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }>;
    })?.choices?.[0];
    const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : '';
    const out = contentToText(choice?.message?.content).trim();
    if (!out) {
      throw new Error(
        finishReason === 'length' ? '摘要模型输出达到长度上限被截断且没有返回内容' : '摘要服务返回了空内容',
      );
    }
    return { text: out, finishReason };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

export interface SummaryTestResult {
  ok: boolean;
  message: string;
}

/** 设置页「测试连接」：发一条极短的对话请求验证 Key / 地址 / 模型 / 授权是否可用。 */
export async function testSummaryConnection(provider: SummaryProvider, entry: SummaryEntry | undefined): Promise<SummaryTestResult> {
  try {
    const cfg = resolveSummaryRequest(provider, entry);
    if (!cfg.endpoint) return { ok: false, message: '请先填写 Base URL（接口地址）' };
    if (!cfg.model) return { ok: false, message: '请先填写模型名' };
    if (cfg.needsKey && !cfg.apiKey) return { ok: false, message: '请先填写 API Key' };
    await chatCompletion({
      provider,
      entry,
      messages: [{ role: 'user', content: 'ping' }],
      timeoutMs: 25_000,
      maxTokens: 4,
    });
    return { ok: true, message: '连接成功，摘要接口可用' };
  } catch (e) {
    if (e instanceof SummaryHttpError) {
      // 限流（402/429）说明地址与鉴权都通了，只是免费额度暂时用完：按“可达但限流”提示，不算连接失败
      if (e.status === 402 || e.status === 429) {
        const wait = e.retryAfterSec ? `，约 ${e.retryAfterSec} 秒后可再试` : '';
        return {
          ok: true,
          message: `接口可达，但当前触发限流（HTTP ${e.status}${wait}）。免费公共接口每 45 秒仅 1 次回复，正式使用建议改用自备 Key 的服务。`,
        };
      }
      return { ok: false, message: summaryHttpErrorText(e) };
    }
    return { ok: false, message: String((e as Error)?.message ?? e) };
  }
}
