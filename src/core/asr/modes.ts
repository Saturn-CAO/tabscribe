// 识别模式三档的实际策略（见 docs/03 3.3）。
// 识别 Worker 启动时按 settings.mode 读取，直接作用于 Silero VAD 基础切句、
// 超阈值后的短静音自适应收句、整段预览频率，以及云端模式的能量切句参数。
import type { AsrMode } from '../storage/schema';

export interface ModeProfile {
  vad: {
    threshold: number;
    minSilenceSec: number;
    minSpeechSec: number;
    /** 仅作极端无停顿场景的安全上限（120s），正常靠 adaptive 在停顿处收句 */
    maxSpeechSec: number;
  };
  /** 自适应断句：当前段超过 afterSec 后，遇到 ≥ silenceSec 的短静音就收句定稿 */
  adaptive: {
    afterSec: number;
    silenceSec: number;
    silenceRms: number;
  };
  partial: {
    enabled: boolean;
    minIntervalMs: number;
    intervalFactor: number;
  };
  cloud: {
    silenceCutMs: number;
    maxSegmentMs: number;
    speechRms: number;
  };
}

export const MODE_PROFILES: Record<AsrMode, ModeProfile> = {
  // 极速：短句快切 + 高频整段预览，出字最快、单次解码最短，但上下文少、准确度略低。
  fast: {
    vad: { threshold: 0.55, minSilenceSec: 0.45, minSpeechSec: 0.2, maxSpeechSec: 120 },
    adaptive: { afterSec: 4, silenceSec: 0.2, silenceRms: 0.007 },
    partial: { enabled: true, minIntervalMs: 280, intervalFactor: 1.2 },
    cloud: { silenceCutMs: 500, maxSegmentMs: 12000, speechRms: 0.007 },
  },
  // 均衡：默认，整段实时预览 + 句末整句定稿。
  balanced: {
    vad: { threshold: 0.5, minSilenceSec: 0.8, minSpeechSec: 0.25, maxSpeechSec: 120 },
    adaptive: { afterSec: 6, silenceSec: 0.3, silenceRms: 0.006 },
    partial: { enabled: true, minIntervalMs: 420, intervalFactor: 1.4 },
    cloud: { silenceCutMs: 800, maxSegmentMs: 20000, speechRms: 0.006 },
  },
  // 准确：更长句上下文（1.4s 才断句、更低阈值更易捕获轻声）+ 降频预览把 CPU 留给整段重识别。
  accurate: {
    vad: { threshold: 0.45, minSilenceSec: 1.4, minSpeechSec: 0.25, maxSpeechSec: 120 },
    adaptive: { afterSec: 12, silenceSec: 0.4, silenceRms: 0.0045 },
    partial: { enabled: true, minIntervalMs: 650, intervalFactor: 1.6 },
    cloud: { silenceCutMs: 1400, maxSegmentMs: 28000, speechRms: 0.0045 },
  },
};

export function getModeProfile(mode: string | undefined | null): ModeProfile {
  return MODE_PROFILES[(mode ?? 'balanced') as AsrMode] ?? MODE_PROFILES.balanced;
}
