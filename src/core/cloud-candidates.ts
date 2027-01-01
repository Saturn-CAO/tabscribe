// 云端 API 候选厂商（docs/03 6.4）：只保留「每天都有免费额度」的服务；只送一次性注册额度的厂商不再列出。
// 这里仅展示并跳转官网获取 Key（接口格式与 OpenAI /audio/transcriptions 不同，暂未内置适配，后续按需接入）；
// 已实现适配器的 OpenAI 兼容后端见 src/core/cloud/providers.ts。
export interface CloudCandidate {
  id: string;
  name: string;
  chinese: '强' | '较强' | '一般';
  streaming: boolean;
  freeQuotaKey: string; // 直接展示中文说明（短）
  freeQuota: string;
  consoleUrl: string;
  consoleLabel: string;
}

export const CLOUD_CANDIDATES: CloudCandidate[] = [
  {
    id: 'cloud.gemini',
    name: 'Google AI Studio（Gemini Transcribe）',
    chinese: '一般',
    streaming: true,
    freeQuota: '免费层每日限额（按项目，次日重置）',
    freeQuotaKey: '',
    consoleUrl: 'https://aistudio.google.com/apikey',
    consoleLabel: 'aistudio.google.com/apikey',
  },
  {
    id: 'cloud.cloudflare',
    name: 'Cloudflare Workers AI（Whisper）',
    chinese: '一般',
    streaming: false,
    freeQuota: '每天 10,000 Neurons 免费（UTC 0 点重置）',
    freeQuotaKey: '',
    consoleUrl: 'https://dash.cloudflare.com/',
    consoleLabel: 'dash.cloudflare.com',
  },
];

export const FREE_API_COLLECTION_URL = 'https://github.com/RitOnchain/awesome-free-ai-apis';
export const FREE_API_SPEECH_URL =
  'https://github.com/RitOnchain/awesome-free-ai-apis/blob/main/models/speech-and-audio.md';
