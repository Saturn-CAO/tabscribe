// 摘要后端预设（OpenAI 兼容 /chat/completions 对话接口）。
// 两类：免费公共接口（无需 Key）+ 用户自备 Key 的服务（Groq / 硅基流动 / 自定义）。
// 与云端识别后端（/audio/transcriptions）相互独立：同一家可以填不同的 Key。

export interface SummaryProvider {
  id: string;
  name: string;
  shortName: string;
  defaultBaseUrl: string;
  defaultModel: string;
  models: string[];
  /** 是否需要用户填写自己的 API Key（免费公共接口不需要） */
  needsKey: boolean;
  consoleUrl: string;
  consoleLabel: string;
  note: string;
  custom?: boolean;
  /** 免费公共接口：无需 Key，但属于第三方公共服务，可用性不保证 */
  free?: boolean;
}

export const SUMMARY_PROVIDERS: SummaryProvider[] = [
  {
    id: 'summary.free',
    name: '免费公共接口（无需 Key）',
    shortName: '免费接口',
    defaultBaseUrl: 'https://text.pollinations.ai/openai',
    defaultModel: 'openai',
    models: ['openai', 'openai-fast'],
    needsKey: false,
    consoleUrl: '',
    consoleLabel: '',
    note: '无需注册与 Key 的公共免费对话接口，开箱即用；注意匿名限流较严（每 45 秒仅 1 次回复，按网络计）：长视频多段摘要会自动等待重试，耗时较长；重要内容或高频使用建议改用自备 Key 的服务（Groq / 硅基流动）。属于第三方公共服务，可能限流或不可用。摘要只发送文字稿，不发送音频。',
    free: true,
  },
  {
    id: 'summary.groq',
    name: 'Groq（每天有免费额度）',
    shortName: 'Groq',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.3-70b-versatile',
    models: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'openai/gpt-oss-20b'],
    needsKey: true,
    consoleUrl: 'https://console.groq.com/keys',
    consoleLabel: 'console.groq.com/keys',
    note: '每天有免费额度（速率限制内免费），速度快；海外服务，国内直连可能打不开，需自备网络环境并登录 Groq 账号。与识别后端不共用 Key，需在下方单独填写。',
  },
  {
    id: 'summary.siliconflow',
    name: '硅基流动（含免费模型）',
    shortName: '硅基流动',
    defaultBaseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'Qwen/Qwen2.5-7B-Instruct',
    models: ['Qwen/Qwen2.5-7B-Instruct', 'Qwen/Qwen2.5-14B-Instruct', 'deepseek-ai/DeepSeek-V3'],
    needsKey: true,
    consoleUrl: 'https://cloud.siliconflow.cn/account/ak',
    consoleLabel: 'cloud.siliconflow.cn/account/ak',
    note: '国内直连，部分小模型长期免费（以官网当前免费模型列表为准）；可填自己的 API Key 并自由更换模型名。',
  },
  {
    id: 'summary.custom',
    name: '自定义（OpenAI 兼容对话接口）',
    shortName: '自定义',
    defaultBaseUrl: '',
    defaultModel: '',
    models: [],
    needsKey: true,
    consoleUrl: '',
    consoleLabel: '',
    note: '填写兼容 /chat/completions 的服务地址、模型名与 Key；OpenAI 等付费服务或中转/自建服务都走这里。',
    custom: true,
  },
];

export function getSummaryProvider(id: string): SummaryProvider | undefined {
  return SUMMARY_PROVIDERS.find((p) => p.id === id);
}

export function summaryBaseUrl(p: SummaryProvider, baseUrl?: string): string {
  return ((baseUrl ?? '').trim() || p.defaultBaseUrl).replace(/\/+$/, '');
}

/** 解析最终对话接口地址：base 或缺省时拼 /chat/completions。 */
export function resolveSummaryEndpoint(p: SummaryProvider, baseUrl?: string): string {
  const base = summaryBaseUrl(p, baseUrl);
  if (!base) return '';
  return /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`;
}
