// 本地模型清单（catalog.json，扩展内置元数据，不含权重）。

export interface CatalogFile {
  /** OPFS 中的文件名 */
  path: string;
  /** 引擎内存文件系统中的路径（仅兼容 sherpa 打包元数据） */
  enginePath?: string;
  size: number;
  sha256?: string;
  urls: string[];
}

export interface CatalogProvider {
  id: string;
  kind: 'local' | 'cloud';
  name: string;
  displayName?: string;
  engine: string;
  streaming: 'true' | 'quasi';
  languages: string[];
  recommended?: boolean;
  big?: boolean;
  needsWebGPU?: boolean;
  license?: string;
  licenseUrl?: string;
  version: string;
  sizeBytes: number;
  minMemoryMB?: number;
  description?: string;
  freeQuota?: string;
  files?: CatalogFile[];
  /** 当前版本扩展是否已实现该后端 */
  available?: boolean;
}

let cached: CatalogProvider[] | null = null;

export async function loadCatalog(): Promise<CatalogProvider[]> {
  if (cached) return cached;
  try {
    const res = await fetch(chrome.runtime.getURL('models/catalog.json'));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { providers?: CatalogProvider[] };
    cached = (data.providers ?? []).map((p) => ({
      ...p,
      available: p.available !== false && p.kind === 'local',
    }));
  } catch (e) {
    console.warn('[catalog] 读取失败', e);
    cached = [];
  }
  return cached;
}

export async function getProvider(id: string): Promise<CatalogProvider | undefined> {
  return (await loadCatalog()).find((p) => p.id === id);
}

export function formatBytes(n: number | undefined): string {
  if (!n || n <= 0) return '—';
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}
