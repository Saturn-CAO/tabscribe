// 识别适配层统一类型（见 docs/02 第 4 节）。

export type AsrEvent =
  | { type: 'partial'; text: string }
  | { type: 'final'; text: string; t0?: number; t1?: number }
  | { type: 'status'; state: 'loading' | 'ready' | 'reconnecting' | 'closed'; detail?: string }
  | { type: 'error'; code: string; message: string; fatal: boolean };

export interface ProviderMeta {
  id: string; // 'local.sensevoice' | 'cloud.dashscope' ...
  kind: 'local' | 'cloud';
  name: string;
  streaming: 'true' | 'quasi';
  languages: string[]; // ['auto', 'zh', 'en', ...]
  sizeBytes?: number;
  needsWebGPU?: boolean;
  recommended?: boolean;
  license?: string;
  freeQuota?: string;
}

export interface AsrAdapter {
  readonly meta: ProviderMeta;
  init(cfg: AdapterConfig, emit: (e: AsrEvent) => void): Promise<void>;
  start(): Promise<void>;
  /** 16k 单声道 PCM；由适配器决定是否内部缓冲/切句 */
  sendAudio(pcm: Int16Array): void;
  /** 句末或停止前强制把缓冲内容定稿 */
  flush(): Promise<void>;
  stop(): Promise<void>;
}

export interface AdapterConfig {
  language: string; // 'auto' | 'zh' | ...
  mode: 'fast' | 'balanced' | 'accurate';
  webgpu: boolean;
  cloud?: { apiKey: string; region?: string; model?: string };
  onDownloadProgress?: (p: { loaded: number; total: number }) => void;
}
