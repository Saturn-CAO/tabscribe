// 字幕切块：按时间顺序把定稿字幕切成 ~maxChars 的连续块，供 map 阶段逐块压缩。

import type { SummaryChunk, TranscriptLine } from './types';
import { formatClock } from '../export/format';

export interface ChunkOptions {
  /** 每块的最大字符数（单行超长时单独成块） */
  maxChars?: number;
  /** 末尾余量小于该字符数时并入上一块，避免产生只有一两句的碎块 */
  minTailChars?: number;
}

export function chunkLines(lines: TranscriptLine[], opts: ChunkOptions = {}): SummaryChunk[] {
  const maxChars = Math.max(200, opts.maxChars ?? 1200);
  const minTail = Math.max(0, opts.minTailChars ?? 200);
  const groups: TranscriptLine[][] = [];
  let cur: TranscriptLine[] = [];
  let curChars = 0;
  for (const line of lines) {
    const text = (line.text ?? '').trim();
    if (!text) continue;
    const item: TranscriptLine = { text, t0: Math.max(0, line.t0 || 0), t1: Math.max(line.t0 || 0, line.t1 || line.t0 || 0) };
    const len = text.length + 10; // 预留 [mm:ss] 前缀的消耗
    if (cur.length > 0 && curChars + len > maxChars) {
      groups.push(cur);
      cur = [];
      curChars = 0;
    }
    cur.push(item);
    curChars += len;
  }
  if (cur.length > 0) groups.push(cur);

  if (groups.length > 1) {
    const tail = groups[groups.length - 1];
    const tailChars = tail.reduce((s, l) => s + l.text.length, 0);
    if (tailChars < minTail) {
      const last = groups.pop()!;
      groups[groups.length - 1] = groups[groups.length - 1].concat(last);
    }
  }

  return groups.map((group, index) => {
    const t0 = group[0].t0;
    const t1 = group[group.length - 1].t1;
    const text = group.map((l) => `[${formatClock(l.t0)}] ${l.text}`).join('\n');
    return { index, t0, t1, lines: group, text };
  });
}
