// 云端 API 客户端辅助：设置页「测试连接」使用。
// 转写请求在识别 Worker 中发起（见 offscreen/asr.worker.ts），这里只做连接检查与错误文案。

import type { CloudProvider } from './providers';
import { cloudBaseUrl } from './providers';

export interface CloudEntry {
  apiKey: string;
  model?: string;
  baseUrl?: string;
}

export interface CloudTestResult {
  ok: boolean;
  message: string;
}

function extractError(body: string): string {
  try {
    const j = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
    if (typeof j.error === 'string') return j.error;
    if (j.error && typeof j.error.message === 'string') return j.error.message;
    if (typeof j.message === 'string') return j.message;
  } catch {
    /* 非 JSON */
  }
  return body.slice(0, 200);
}

/** 用 GET {base}/models 验证 Key 与网络连通性（OpenAI / Groq / 硅基流动均支持）。 */
export async function testCloudConnection(p: CloudProvider, entry: CloudEntry): Promise<CloudTestResult> {
  const key = (entry.apiKey ?? '').trim();
  if (!key) return { ok: false, message: '请先填写 API Key' };
  const base = cloudBaseUrl(p, entry.baseUrl);
  if (!base) return { ok: false, message: '请先填写 Base URL（接口地址）' };
  try {
    const res = await fetch(`${base}/models`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    if (res.ok) return { ok: true, message: '连接成功，API Key 可用' };
    const body = await res.text().catch(() => '');
    const detail = body ? extractError(body) : '';
    if (res.status === 401 || res.status === 403) {
      return { ok: false, message: `API Key 无效或无权限（HTTP ${res.status}）${detail ? `：${detail}` : ''}` };
    }
    return { ok: false, message: `HTTP ${res.status}${detail ? `：${detail}` : ''}` };
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    return { ok: false, message: `网络请求失败：${msg}（请检查接口地址与访问授权）` };
  }
}

export function originPatternForUrl(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return `${u.protocol}//${u.hostname}/*`;
  } catch {
    return null;
  }
}
