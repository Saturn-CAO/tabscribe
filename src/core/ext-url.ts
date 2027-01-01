// 解析扩展内资源 URL。
// 扩展页面里直接用 chrome.runtime.getURL；在识别 Worker（classic worker）中
// 可能没有 chrome 全局，此时按 Worker 自身位置（<根>/offscreen/asr.worker.js）回退解析。
export function extUrl(path: string): string {
  const c = (globalThis as { chrome?: { runtime?: { getURL?: (p: string) => string } } }).chrome;
  if (c?.runtime?.getURL) {
    try {
      return c.runtime.getURL(path);
    } catch {
      /* 回退到相对解析 */
    }
  }
  const base = (globalThis as { location?: { href?: string } }).location?.href;
  if (base) {
    try {
      return new URL('../' + path.replace(/^\/+/, ''), base).toString();
    } catch {
      /* noop */
    }
  }
  return path;
}
