// 设置 schema 与默认值（唯一配置来源：chrome.storage.local）。
import { CLOUD_PROVIDERS } from '../cloud/providers';
import { SUMMARY_PROVIDERS } from '../summary/providers';
import {
  SUMMARY_SCENARIOS,
  SUMMARY_TEMPLATES,
  type SummaryScenarioId,
  type SummaryTemplateId,
} from '../summary/types';

export type ProviderKind = 'local' | 'cloud';

export interface ProviderRef {
  kind: ProviderKind;
  id: string;
}

export type AsrMode = 'fast' | 'balanced' | 'accurate';

export type BackgroundKey = 'cream' | 'white' | 'black';
export type FontKey = 'pixel' | 'sans' | 'serif' | 'mono' | 'round';
export type TextColorKey = 'black' | 'white';
export type SaveMode = 'none' | 'txt' | 'md';

export interface InstalledModel {
  version: string;
  size: number;
}

export interface Settings {
  schemaVersion: 1;
  provider: ProviderRef;
  language: string; // 'auto' | 'zh' | 'en' | 'ja' | 'ko' | 'yue' ...
  mode: AsrMode;
  playOriginal: boolean;
  save: {
    mode: SaveMode;
    dir: string; // 相对下载目录，例如 '转写'
    filenameTemplate: string; // '转写-{title}-{date}'
  };
  appearance: {
    background: BackgroundKey;
    font: FontKey;
    textColor: TextColorKey;
    fontSize: number; // 14–48
  };
  gpu: {
    webgpuEnabled: boolean;
  };
  models: {
    installed: Record<string, InstalledModel>;
    enabledBigModels: string[];
  };
  cloud: Record<string, { apiKey: string; model?: string; baseUrl?: string }>;
  /** 时间戳：默认不显示、导出默认不带（FR-22） */
  timestamps: {
    showInTranscript: boolean;
    includeInExport: boolean;
  };
  /** 摘要：默认后端 / 模板 / 场景；后端条目在 summaries 里按 providerId 存 */
  summary: {
    providerId: string;
    template: SummaryTemplateId;
    scenario: SummaryScenarioId;
  };
  summaries: Record<string, { apiKey?: string; model?: string; baseUrl?: string }>;
  onboardingDone: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  schemaVersion: 1,
  provider: { kind: 'local', id: 'local.sensevoice' },
  language: 'auto',
  mode: 'balanced',
  playOriginal: true,
  save: {
    mode: 'none',
    dir: '转写',
    filenameTemplate: '转写-{title}-{date}',
  },
  appearance: {
    background: 'black',
    font: 'pixel',
    textColor: 'white',
    fontSize: 24,
  },
  gpu: { webgpuEnabled: false },
  models: { installed: {}, enabledBigModels: [] },
  cloud: {},
  timestamps: { showInTranscript: false, includeInExport: false },
  summary: { providerId: 'summary.free', template: 'overview', scenario: 'auto' },
  summaries: {},
  onboardingDone: false,
};

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? (T[K] extends Array<infer _U> ? T[K] : DeepPartial<T[K]>) : T[K];
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function deepMerge<T>(base: T, patch: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(patch)) {
    return (patch === undefined ? base : (patch as T));
  }
  const out: Record<string, unknown> = { ...base };
  for (const key of Object.keys(patch)) {
    const pv = patch[key];
    if (pv === undefined) continue;
    const bv = (base as Record<string, unknown>)[key];
    out[key] = isPlainObject(bv) && isPlainObject(pv) ? deepMerge(bv, pv) : pv;
  }
  return out as T;
}

/** 把不可信输入规整为合法 Settings（合并默认值并做基本范围校验）。 */
export function normalizeSettings(raw: unknown): Settings {
  const merged = deepMerge(DEFAULT_SETTINGS, isPlainObject(raw) ? raw : {});
  // 基本校验
  if (!['fast', 'balanced', 'accurate'].includes(merged.mode)) merged.mode = 'balanced';
  if (!['none', 'txt', 'md'].includes(merged.save.mode)) merged.save.mode = 'none';
  if (!['cream', 'white', 'black'].includes(merged.appearance.background)) merged.appearance.background = 'black';
  if (!['pixel', 'sans', 'serif', 'mono', 'round'].includes(merged.appearance.font)) merged.appearance.font = 'pixel';
  if (!['black', 'white'].includes(merged.appearance.textColor)) merged.appearance.textColor = 'white';
  const fs = Number(merged.appearance.fontSize);
  merged.appearance.fontSize = Number.isFinite(fs) ? Math.min(48, Math.max(14, Math.round(fs))) : 24;
  if (typeof merged.save.dir !== 'string' || !merged.save.dir.trim()) merged.save.dir = '转写';
  if (typeof merged.save.filenameTemplate !== 'string' || !merged.save.filenameTemplate.trim()) {
    merged.save.filenameTemplate = '转写-{title}-{date}';
  }
  if (!isPlainObject(merged.models)) merged.models = { installed: {}, enabledBigModels: [] };
  if (!isPlainObject(merged.models.installed)) merged.models.installed = {};
  if (!Array.isArray(merged.models.enabledBigModels)) merged.models.enabledBigModels = [];
  if (!isPlainObject(merged.cloud)) merged.cloud = {};
  if (!isPlainObject(merged.timestamps)) merged.timestamps = { showInTranscript: false, includeInExport: false };
  merged.timestamps.showInTranscript = merged.timestamps.showInTranscript === true;
  merged.timestamps.includeInExport = merged.timestamps.includeInExport === true;
  if (!isPlainObject(merged.summary)) merged.summary = { ...DEFAULT_SETTINGS.summary };
  if (!SUMMARY_PROVIDERS.some((p) => p.id === merged.summary.providerId)) {
    merged.summary.providerId = DEFAULT_SETTINGS.summary.providerId;
  }
  if (!(SUMMARY_TEMPLATES as string[]).includes(merged.summary.template)) {
    merged.summary.template = DEFAULT_SETTINGS.summary.template;
  }
  if (!(SUMMARY_SCENARIOS as string[]).includes(merged.summary.scenario)) {
    merged.summary.scenario = DEFAULT_SETTINGS.summary.scenario;
  }
  if (!isPlainObject(merged.summaries)) merged.summaries = {};
  // 已移除的云端后端（如旧版的 cloud.openai）或非法 provider → 回退默认本地模型
  const pv = merged.provider as unknown;
  const prov = isPlainObject(pv) ? pv : {};
  const pid = typeof prov.id === 'string' ? prov.id : '';
  const validLocal = prov.kind === 'local' && pid.startsWith('local.');
  const validCloud = prov.kind === 'cloud' && CLOUD_PROVIDERS.some((c) => c.id === pid);
  if (!validLocal && !validCloud) merged.provider = { ...DEFAULT_SETTINGS.provider };
  merged.schemaVersion = 1;
  return merged;
}
