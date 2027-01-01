// 云端 API 预设（OpenAI 兼容 /audio/transcriptions 接口）。
// 只收录「每天有免费额度」或「长期免费」的服务；只送一次性注册额度的厂商不列入（可用自定义接入）。
// 用户只需填写自己的 API Key 即可使用；自定义接口可填写任意兼容服务地址。

export interface CloudProvider {
  id: string;
  name: string;
  shortName: string;
  defaultBaseUrl: string;
  defaultModel: string;
  models: string[];
  languages: string[];
  consoleUrl: string;
  consoleLabel: string;
  /** 说明 / 免费额度提示 */
  note: string;
  custom?: boolean;
}

export const CLOUD_PROVIDERS: CloudProvider[] = [
  {
    id: 'cloud.groq',
    name: 'Groq Whisper',
    shortName: 'Groq',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'whisper-large-v3-turbo',
    models: ['whisper-large-v3-turbo', 'whisper-large-v3'],
    languages: ['auto', 'zh', 'en', 'ja', 'ko'],
    consoleUrl: 'https://console.groq.com/keys',
    consoleLabel: 'console.groq.com/keys',
    note: '每天有免费额度（约 100 次请求/天、2 小时音频/天，次日重置，无需绑卡）；Whisper large 系列速度很快。海外服务，国内直连可能打不开，需自备网络环境并登录 Groq 账号。',
  },
  {
    id: 'cloud.siliconflow',
    name: '硅基流动 SenseVoice',
    shortName: '硅基流动',
    defaultBaseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'FunAudioLLM/SenseVoiceSmall',
    models: ['FunAudioLLM/SenseVoiceSmall', 'TeleAI/TeleSpeechASR'],
    languages: ['auto', 'zh', 'en', 'ja', 'ko', 'yue'],
    consoleUrl: 'https://cloud.siliconflow.cn/account/ak',
    consoleLabel: 'cloud.siliconflow.cn/account/ak',
    note: 'SenseVoiceSmall 长期 0 元免费（不是注册一次性赠金）；国内直连、支持粤语，中文效果好。',
  },
  {
    id: 'cloud.custom',
    name: '自定义（OpenAI 兼容）',
    shortName: '自定义',
    defaultBaseUrl: '',
    defaultModel: '',
    models: [],
    languages: ['auto', 'zh', 'en', 'ja', 'ko', 'yue'],
    consoleUrl: '',
    consoleLabel: '',
    note: '填写兼容 /audio/transcriptions 的服务地址、模型名与 Key；OpenAI 等付费服务或其他中转/自建服务都走这里。',
    custom: true,
  },
];

export function getCloudProvider(id: string): CloudProvider | undefined {
  return CLOUD_PROVIDERS.find((p) => p.id === id);
}

export function isCloudProviderId(id: string): boolean {
  return id.startsWith('cloud.');
}

/** 解析最终的转写接口地址（未填 baseUrl 时用预设默认值）。 */
export function resolveCloudEndpoint(p: CloudProvider, baseUrl?: string): string {
  const base = ((baseUrl ?? '').trim() || p.defaultBaseUrl).replace(/\/+$/, '');
  if (!base) return '';
  return /\/audio\/transcriptions$/i.test(base) ? base : `${base}/audio/transcriptions`;
}

export function cloudBaseUrl(p: CloudProvider, baseUrl?: string): string {
  return ((baseUrl ?? '').trim() || p.defaultBaseUrl).replace(/\/+$/, '');
}
