// 本地模型文件仓库（OPFS）：下载、断点续传、校验、拼装 sherpa .data。
// 在识别 Worker（下载 + 拼装）与设置/引导页（预下载、删除、统计）中共用。

import type { CatalogFile, CatalogProvider } from './catalog';
import { extUrl } from '../ext-url';

export const OPFS_MODELS_DIR = 'tabscribe-models';

/**
 * 引擎内嵌的 .data 布局：catalog 中各文件按顺序拼接，末尾追加内置的 Silero VAD。
 *   /<enginePath of file 0>  0 .. size0
 *   /<enginePath of file 1>  ...
 *   /silero_vad.onnx         ...（随扩展打包，约 629KB）
 * 运行时按同一顺序拼接 OPFS 中的模型文件与内置 silero，得到等长 Blob；
 * 对应的胶水脚本由 scripts/gen-wasm-glue.mjs 按此布局生成。
 */
export const SILERO_VAD = { url: 'wasm/sherpa/silero_vad.onnx', size: 643854, enginePath: '/silero_vad.onnx' } as const;

export function supportsThisEngine(provider: CatalogProvider): boolean {
  return provider.kind === 'local' && typeof provider.engine === 'string' && provider.engine.startsWith('sherpa-onnx-') && provider.engine.endsWith('-wasm');
}

export async function getModelsRoot(create = true): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(OPFS_MODELS_DIR, { create: !!create });
}

export async function getProviderDir(providerId: string, version: string, create = true): Promise<FileSystemDirectoryHandle> {
  const models = await getModelsRoot(create);
  const pid = await models.getDirectoryHandle(providerId, { create: !!create });
  return pid.getDirectoryHandle(version, { create: !!create });
}

async function existingSize(dir: FileSystemDirectoryHandle, name: string): Promise<number> {
  try {
    const fh = await dir.getFileHandle(name);
    return (await fh.getFile()).size;
  } catch {
    return 0;
  }
}

async function resetFile(dir: FileSystemDirectoryHandle, name: string): Promise<void> {
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.close();
}

async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(d))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function fetchOnce(
  url: string,
  dir: FileSystemDirectoryHandle,
  file: CatalogFile,
  onFileLoaded: (loaded: number) => void,
): Promise<void> {
  let have = await existingSize(dir, file.path);
  if (have > file.size) {
    await resetFile(dir, file.path);
    have = 0;
  }
  if (have === file.size && file.size > 0) {
    onFileLoaded(file.size);
    return;
  }

  const headers: Record<string, string> = {};
  if (have > 0) headers['Range'] = `bytes=${have}-`;

  const res = await fetch(url, { headers, cache: 'no-store' });
  if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`);
  if (!res.body) throw new Error('响应无内容');

  const append = have > 0 && res.status === 206;
  if (have > 0 && !append) have = 0;

  const fh = await dir.getFileHandle(file.path, { create: true });
  const writable = await fh.createWritable({ keepExistingData: append });
  if (append) await writable.seek(have);

  let loaded = have;
  let ok = false;
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (loaded + value.byteLength > file.size + 64) {
        throw new Error(`模型文件大小超出预期（>${file.size}）`);
      }
      await writable.write(value);
      loaded += value.byteLength;
      onFileLoaded(loaded);
    }
    await writable.close();
    ok = true;
  } finally {
    if (!ok) {
      // 保留已写分片，供下次 Range 续传
      try {
        await writable.close();
      } catch {
        /* noop */
      }
    }
  }
  if (loaded !== file.size) {
    throw new Error(`模型文件不完整：${loaded}/${file.size}`);
  }
}

async function ensureFile(
  dir: FileSystemDirectoryHandle,
  file: CatalogFile,
  onFileLoaded: (loaded: number) => void,
): Promise<void> {
  const have = await existingSize(dir, file.path);
  if (have === file.size && file.size > 0) {
    onFileLoaded(file.size);
    return;
  }
  let lastErr: unknown = null;
  for (const url of file.urls) {
    try {
      await fetchOnce(url, dir, file, onFileLoaded);
      // 可选 SHA256 校验
      if (file.sha256) {
        const fh = await dir.getFileHandle(file.path);
        const hex = await sha256Hex(await (await fh.getFile()).arrayBuffer());
        if (hex !== file.sha256) {
          await resetFile(dir, file.path);
          throw new Error(`${file.path} 校验失败，已清除，请重试`);
        }
      }
      return;
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(`下载 ${file.path} 失败：${String((lastErr as Error)?.message ?? lastErr)}`);
}

export interface EnsureResult {
  version: string;
  /** 本次新写入的字节数（已安装时为 0） */
  downloaded: number;
}

/** 确保 provider 的所有模型文件已下载到 OPFS（缺失则下载，支持断点续传与换源）。 */
export async function ensureProviderFiles(
  provider: CatalogProvider,
  onProgress?: (loaded: number, total: number, fileLoaded: number, fileTotal: number) => void,
): Promise<EnsureResult> {
  if (!supportsThisEngine(provider)) throw new Error(`暂不支持的识别引擎：${provider.engine}`);
  const files = provider.files ?? [];
  if (files.length === 0) throw new Error('模型清单为空');
  for (const f of files) {
    if (f.size <= 0 || !f.urls?.length) throw new Error(`模型清单项无效：${f.path}`);
  }

  const version = provider.version || 'v1';
  const dir = await getProviderDir(provider.id, version, true);
  const total = files.reduce((s, f) => s + f.size, 0);
  let completed = 0;
  let downloaded = 0;
  let lastSent = -1;
  let lastAt = 0;

  const report = (fileLoaded: number) => {
    const loaded = completed + fileLoaded;
    const now = performance.now();
    if (loaded >= total || lastSent < 0 || now - lastAt > 150) {
      lastAt = now;
      lastSent = loaded;
      onProgress?.(loaded, total, fileLoaded, total);
    }
  };

  for (const file of files) {
    let sawReset = false;
    await ensureFile(dir, file, (l) => {
      if (l === 0) sawReset = true;
      report(l);
      downloaded = Math.max(downloaded, completed + l);
    });
    void sawReset;
    completed += file.size;
  }
  onProgress?.(total, total, total, total);
  return { version, downloaded: Math.min(downloaded, total) };
}

/** 拼装模型对应的 .data 等长 Blob（模型来自 OPFS，Silero VAD 内置）。返回 blob URL。 */
export async function buildModelDataUrl(provider: CatalogProvider, version: string): Promise<string> {
  const files = provider.files ?? [];
  if (files.length === 0) throw new Error('模型清单缺少必需文件');
  const modelTotal = files.reduce((s, f) => s + f.size, 0);
  if ((provider.sizeBytes ?? 0) !== modelTotal) {
    throw new Error('模型清单与当前识别引擎版本不匹配');
  }

  const dir = await getProviderDir(provider.id, version, false);
  const parts: Blob[] = [];
  let total = 0;
  for (const f of files) {
    const blob = await (await dir.getFileHandle(f.path)).getFile();
    if (blob.size !== f.size) throw new Error(`本地模型文件不完整（${f.path}），请重新下载`);
    parts.push(blob);
    total += blob.size;
  }
  const sileroRes = await fetch(extUrl(SILERO_VAD.url));
  if (!sileroRes.ok) throw new Error('内置 Silero VAD 资源缺失');
  const sileroBlob = await sileroRes.blob();
  if (sileroBlob.size !== SILERO_VAD.size) throw new Error('内置 Silero VAD 大小异常');
  parts.push(sileroBlob);
  total += sileroBlob.size;

  const blob = new Blob(parts);
  if (blob.size !== total) {
    throw new Error(`模型打包大小异常：${blob.size}/${total}`);
  }
  return URL.createObjectURL(blob);
}

/** 判断模型是否已完整安装（按文件大小）。 */
export async function isProviderInstalled(provider: CatalogProvider): Promise<boolean> {
  if (!provider.files?.length) return false;
  try {
    const dir = await getProviderDir(provider.id, provider.version || 'v1', false);
    for (const f of provider.files) {
      if ((await existingSize(dir, f.path)) !== f.size) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** 已安装模型占用空间（字节）。 */
export async function installedSize(providerId: string): Promise<number> {
  let total = 0;
  try {
    const models = await getModelsRoot(false);
    const pid = await models.getDirectoryHandle(providerId, { create: false });
    const anyPid = pid as unknown as { values(): AsyncIterable<FileSystemHandle> };
    for await (const handle of anyPid.values()) {
      if (handle.kind !== 'directory') continue;
      const anyVer = handle as unknown as { values(): AsyncIterable<FileSystemHandle> };
      for await (const fh of anyVer.values()) {
        if (fh.kind !== 'file') continue;
        try {
          total += (await (fh as FileSystemFileHandle).getFile()).size;
        } catch {
          /* noop */
        }
      }
    }
  } catch {
    /* noop */
  }
  return total;
}

/** 删除某个 provider 的全部模型文件。 */
export async function removeProviderFiles(providerId: string): Promise<void> {
  try {
    const models = await getModelsRoot(false);
    await models.removeEntry(providerId, { recursive: true });
  } catch {
    /* 不存在时忽略 */
  }
}

/** 删除全部模型。 */
export async function removeAllProviderFiles(): Promise<void> {
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(OPFS_MODELS_DIR, { recursive: true });
  } catch {
    /* noop */
  }
}
