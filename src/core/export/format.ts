// 导出文本格式化（TXT / Markdown）。时间戳默认不带，开启后每段行首带 [mm:ss]。

export interface ExportMeta {
  title: string;
  date: string; // YYYY-MM-DD
  source?: string;
}

export interface TimedLine {
  text: string;
  /** 会话内秒数（可选：兼容只传纯文本的调用方） */
  t0?: number;
}

export type LineInput = string | TimedLine;

/** 秒 → mm:ss（≥1 小时用 hh:mm:ss）。非法值按 0 处理。 */
export function formatClock(seconds: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(sec).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function normalizeLines(lines: LineInput[]): TimedLine[] {
  return lines
    .map((l) => (typeof l === 'string' ? { text: l } : l))
    .filter((l) => (l.text ?? '').trim().length > 0);
}

function withPrefix(line: TimedLine, withTime: boolean): string {
  if (!withTime || typeof line.t0 !== 'number') return line.text;
  return `[${formatClock(line.t0)}] ${line.text}`;
}

export function formatTxt(lines: LineInput[], withTime = false): string {
  return (
    normalizeLines(lines)
      .map((l) => withPrefix(l, withTime))
      .join('\n\n') + '\n'
  );
}

export function formatMarkdown(lines: LineInput[], meta: ExportMeta, withTime = false): string {
  const body = normalizeLines(lines)
    .map((l) => withPrefix(l, withTime))
    .join('\n\n');
  const metaLines: string[] = [];
  if (meta.source) metaLines.push(`来源：${meta.source}`);
  metaLines.push(`日期：${meta.date}`);
  const head = `# ${meta.title || '转写'}`;
  const quote = metaLines.length ? `\n\n> ${metaLines.join('  \n> ')}` : '';
  return `${head}${quote}\n\n${body}\n`;
}

const ILLEGAL = /[\\/:*?"<>|\u0000-\u001f]/g;

export function sanitizeFilenamePart(input: string): string {
  return input
    .replace(ILLEGAL, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim();
}

export function todayString(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 文件名模板：{title} {date}；非法字符替换；不含扩展名。 */
export function buildBaseFilename(template: string, title: string, date = todayString()): string {
  const safeTitle = sanitizeFilenamePart(title || '未命名').slice(0, 60) || '未命名';
  const raw = (template || '转写-{title}-{date}')
    .replace(/\{title\}/g, safeTitle)
    .replace(/\{date\}/g, date);
  const cleaned = sanitizeFilenamePart(raw).slice(0, 120);
  return cleaned || `转写-${safeTitle}-${date}`;
}

export function buildFilename(
  template: string,
  title: string,
  ext: 'txt' | 'md',
  date = todayString(),
): string {
  return `${buildBaseFilename(template, title, date)}.${ext}`;
}

/** 把保存目录 + 文件名拼成 chrome.downloads 的 filename（相对下载目录）。 */
export function joinDownloadPath(dir: string, filename: string): string {
  const cleanDir = (dir || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => sanitizeFilenamePart(s))
    .filter(Boolean)
    .join('/');
  return cleanDir ? `${cleanDir}/${filename}` : filename;
}
