// 通过 chrome.downloads 写出文本文件（TXT / Markdown，UTF-8）。

export interface DownloadTextOptions {
  /** 相对下载目录的完整路径，如 转写/转写-xxx.md */
  path: string;
  conflictAction?: 'overwrite' | 'uniquify';
}

const MIME: Record<string, string> = {
  txt: 'text/plain;charset=utf-8',
  md: 'text/markdown;charset=utf-8',
};

export async function downloadText(content: string, filename: string, opts: DownloadTextOptions): Promise<number> {
  const ext = filename.split('.').pop()?.toLowerCase() ?? 'txt';
  const blob = new Blob([content], { type: MIME[ext] ?? MIME.txt });
  const url = URL.createObjectURL(blob);
  try {
    const id = await chrome.downloads.download({
      url,
      filename: opts.path,
      saveAs: false,
      conflictAction: opts.conflictAction ?? 'overwrite',
    });
    if (id === undefined) throw new Error('downloads.download 未返回 id');
    return id;
  } finally {
    // 给浏览器留出读取时间后再回收
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}
