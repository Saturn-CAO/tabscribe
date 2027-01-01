// 字幕摘要的数据类型（贯穿 prompt、编排、UI、导出）。

export type SummaryTemplateId = 'overview' | 'verdict' | 'outline' | 'denoise';
export type SummaryScenarioId = 'auto' | 'lesson' | 'meeting' | 'film' | 'podcast' | 'news';

export const SUMMARY_TEMPLATES: SummaryTemplateId[] = ['overview', 'verdict', 'outline', 'denoise'];
export const SUMMARY_SCENARIOS: SummaryScenarioId[] = ['auto', 'lesson', 'meeting', 'film', 'podcast', 'news'];

export type SummaryKeep = 'point' | 'empty';
export type VerdictLevel = 'watch' | 'skim' | 'skip';

export interface SummaryBlock {
  /** mm:ss 或 hh:mm:ss，来自字幕内部时间，不得由模型编造 */
  start: string;
  end: string;
  topic: string;
  gist: string;
  keep: SummaryKeep;
  /** map 阶段保留的数字/人名/承诺等原始事实（reduce 汇总进 key_facts） */
  facts?: string[];
}

export interface SummaryVerdict {
  level: VerdictLevel;
  reason: string;
}

export interface SummaryChapter {
  start: string;
  title: string;
}

export interface SummaryFact {
  type: string;
  text: string;
}

export interface SummaryResult {
  title: string;
  tldr: string;
  verdict: SummaryVerdict;
  blocks: SummaryBlock[];
  chapters: SummaryChapter[];
  key_facts: SummaryFact[];
}

/** 一条定稿字幕及其时间信息（秒，会话内累计音频时长） */
export interface TranscriptLine {
  text: string;
  t0: number;
  t1: number;
}

export interface SummaryChunk {
  index: number;
  t0: number;
  t1: number;
  lines: TranscriptLine[];
  /** 带 [mm:ss] 前缀的纯文本输入 */
  text: string;
}

export interface SummaryProgress {
  phase: 'map' | 'reduce' | 'done' | 'wait';
  done: number;
  total: number;
  /** phase === 'wait' 时：因免费接口限流正在等待的秒数（倒计时） */
  waitSec?: number;
}
