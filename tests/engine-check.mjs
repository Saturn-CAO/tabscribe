// 引擎自测：加载扩展，在 Offscreen 页面的上下文里直接驱动识别 Worker，
// 用仓库自带的 test_wavs/zh.wav 验证「OPFS 下载模型 → 拼装 .data → SenseVoice 出字」。
// 运行：node tests/engine-check.mjs [语言] [providerId，默认 local.sensevoice]
import { chromium } from 'playwright-core';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const profile = path.join(root, 'tests', '.e2e-profile'); // 与 e2e 共用 profile，模型只下载一次
const lang = process.argv[2] || 'zh';
const providerId = process.argv[3] || 'local.sensevoice';

async function main() {
  fs.mkdirSync(profile, { recursive: true });
  const ctx = await chromium.launchPersistentContext(profile, {
    headless: true,
    channel: 'chromium',
    args: [
      `--disable-extensions-except=${dist}`,
      `--load-extension=${dist}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--autoplay-policy=no-user-gesture-required',
      '--mute-audio',
    ],
  });
  let sw = ctx.serviceWorkers()[0];
  if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 20000 });
  const extId = new URL(sw.url()).host;
  console.log('[engine-check] extension id:', extId);
  for (const p of ctx.pages()) {
    if (p.url().includes('onboarding')) await p.close().catch(() => {});
  }

  const page = await ctx.newPage();
  page.on('console', (m) => {
    const t = m.text();
    if (t.startsWith('[sherpa') && t.length > 300) return;
    if (t.startsWith('[worker]')) console.log(t);
    else if (m.type() === 'error' || m.type() === 'warning') console.log('[page]', t.slice(0, 600));
  });
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await page.goto(`chrome-extension://${extId}/offscreen/index.html`);

  const wavB64 = fs.readFileSync(path.join(root, 'tests/fixtures/zh.wav')).toString('base64');
  const res = await page.evaluate(async ({ wavB64, lang, providerId }) => {
    const events = [];
    let tEvent = 0;
    const worker = new Worker(chrome.runtime.getURL('offscreen/asr.worker.js'));
    let readyResolve;
    let flushedResolve;
    const readyP = new Promise((r) => (readyResolve = r));
    const flushedP = new Promise((r) => (flushedResolve = r));
    worker.onmessage = (ev) => {
      const d = ev.data;
      events.push({ ...d, at: Math.round(performance.now() - tEvent) });
      if (d.type === 'status' || d.type === 'error' || d.type === 'model-ready') {
        console.log('[worker]', JSON.stringify(d).slice(0, 300));
      }
      if ((d.type === 'status' && d.state === 'ready') || d.type === 'error') readyResolve();
      if (d.type === 'flushed') flushedResolve();
    };
    worker.onerror = (e) => {
      events.push({ type: 'worker-error', message: e.message });
      readyResolve();
      flushedResolve();
    };

    const bin = Uint8Array.from(atob(wavB64), (c) => c.charCodeAt(0));
    const dv = new DataView(bin.buffer);
    const sampleRate = dv.getUint32(24, true);
    const oac = new OfflineAudioContext(1, 1, sampleRate);
    const audioBuf = await oac.decodeAudioData(bin.buffer.slice(0));
    const pcmAll = audioBuf.getChannelData(0);

    const t0 = performance.now();
    tEvent = t0;
    worker.postMessage({
      type: 'init',
      sessionId: 'test',
      providerId,
      settings: { language: lang, mode: 'balanced', webgpu: false },
    });
    for (let i = 0; i < 2000; i++) {
      const done = await Promise.race([readyP.then(() => true), new Promise((r) => setTimeout(() => r(false), 500))]);
      if (done) break;
    }
    const readyMs = Math.round(performance.now() - t0);
    if (events.some((e) => e.type === 'error')) {
      worker.postMessage({ type: 'stop' });
      return { phase: 'init-failed', errors: events.filter((e) => e.type === 'error') };
    }

    // 按实时节奏喂 2048 样本/块
    const chunk = 2048;
    for (let off = 0; off < pcmAll.length; off += chunk) {
      const pcm = pcmAll.slice(off, off + chunk);
      worker.postMessage({ type: 'audio', pcm, sampleRate }, [pcm.buffer]);
      await new Promise((r) => setTimeout(r, (chunk / sampleRate) * 1000));
    }
    await new Promise((r) => setTimeout(r, 200));
    worker.postMessage({ type: 'flush' });
    await Promise.race([flushedP, new Promise((r) => setTimeout(r, 20000))]);
    const totalMs = Math.round(performance.now() - t0);
    worker.postMessage({ type: 'stop' });
    await new Promise((r) => setTimeout(r, 300));

    const finals = events.filter((e) => e.type === 'final').map((e) => e.text);
    const partials = events.filter((e) => e.type === 'partial' && e.text).map((e) => e.text);
    const errors = events.filter((e) => e.type === 'error' || e.type === 'worker-error');
    return {
      sampleRate,
      durSec: +(pcmAll.length / sampleRate).toFixed(2),
      readyMs,
      totalMs,
      finals,
      numPartials: partials.length,
      lastPartials: partials.slice(-4),
      errors,
      timeline: events.filter((e) => ['final', 'error', 'status'].includes(e.type)).map((e) => `${e.type}:${e.text || e.state || e.message || ''}@${e.at}`),
    };
  }, { wavB64, lang, providerId });

  console.log(JSON.stringify(res, null, 2));
  await ctx.close();
  if (res.errors.length || res.finals.length === 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
