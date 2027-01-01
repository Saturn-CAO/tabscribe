// 摘要的复制 / 导出文本（纯文本与带时间轴两种形态）。
import type { SummaryResult } from './types';

const VERDICT_LABEL: Record<string, string> = { watch: '精看', skim: '扫一眼', skip: '跳过' };

function ts(start: string, end: string, withTimeline: boolean): string {
  if (!withTimeline) return '';
  if (start && end && start !== end) return `[${start}-${end}] `;
  return start ? `[${start}] ` : '';
}

/** 纯文本形态：既用于复制，也用于导出 .txt。 */
export function formatSummaryText(r: SummaryResult, withTimeline: boolean): string {
  const out: string[] = [];
  out.push(r.title || '摘要');
  if (r.tldr) out.push(r.tldr);
  const verdict = r.verdict?.level ? `${VERDICT_LABEL[r.verdict.level] ?? r.verdict.level}${r.verdict.reason ? `：${r.verdict.reason}` : ''}` : '';
  if (verdict) out.push(`结论：${verdict}`);
  out.push('');
  out.push('—— 分段 ——');
  for (const b of r.blocks) {
    const prefix = ts(b.start, b.end, withTimeline);
    if (b.keep === 'empty') {
      out.push(`${prefix}${b.topic}：${b.gist || '无新信息'}`);
    } else {
      out.push(`${prefix}${b.topic}：${b.gist}`);
    }
  }
  if (r.key_facts.length > 0) {
    out.push('');
    out.push('—— 关键信息 ——');
    for (const f of r.key_facts) {
      out.push(`· [${f.type}] ${f.text}`);
    }
  }
  if (r.chapters.length > 0) {
    out.push('');
    out.push('—— 章节 ——');
    for (const c of r.chapters) {
      out.push(withTimeline ? `[${c.start}] ${c.title}` : `· ${c.title}`);
    }
  }
  return out.join('\n') + '\n';
}

export interface SummaryExportMeta {
  title: string;
  date: string;
  source?: string;
}

/** Markdown 形态：用于导出 .md。 */
export function formatSummaryMarkdown(r: SummaryResult, withTimeline: boolean, meta: SummaryExportMeta): string {
  const out: string[] = [];
  out.push(`# ${meta.title || r.title || '摘要'}`);
  const metaLines: string[] = [];
  if (meta.source) metaLines.push(`来源：${meta.source}`);
  metaLines.push(`日期：${meta.date}`);
  out.push('');
  out.push(`> ${metaLines.join('  \n> ')}`);
  out.push('');
  if (r.tldr) out.push(r.tldr);
  if (r.verdict?.level) {
    out.push('');
    const label = VERDICT_LABEL[r.verdict.level] ?? r.verdict.level;
    out.push(`**结论：${label}**${r.verdict.reason ? ` — ${r.verdict.reason}` : ''}`);
  }
  out.push('');
  out.push('## 分段');
  for (const b of r.blocks) {
    const prefix = ts(b.start, b.end, withTimeline);
    out.push(`- ${prefix}**${b.topic}**：${b.gist || '无新信息'}`);
  }
  if (r.key_facts.length > 0) {
    out.push('');
    out.push('## 关键信息');
    for (const f of r.key_facts) out.push(`- [${f.type}] ${f.text}`);
  }
  if (r.chapters.length > 0) {
    out.push('');
    out.push('## 章节');
    for (const c of r.chapters) {
      out.push(withTimeline ? `- [${c.start}] ${c.title}` : `- ${c.title}`);
    }
  }
  return out.join('\n') + '\n';
}
