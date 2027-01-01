// 三档识别模式（极速 / 均衡 / 准确）行为自测：
// 1) 用仓库自带 zh.wav 的语音段拼出「短静音 0.65s + 长静音 1.10s」的音频，直接驱动识别 Worker，
//    验证三档基础 VAD 切句真实分档：极速（0.45s 断句）→ 3 段；均衡（0.8s）→ 2 段；准确（1.4s）→ 1 段。
// 2) 连续说话 11.5s + 0.35s 短停顿（均衡模式）：验证临时字幕累积展示当前整段（不只最近几秒），
//    且段长超过 6s 阈值后，0.35s 短停顿（< 基础 0.8s 阈值）即触发自适应收句定稿（无需等 flush）。
// 运行：node tests/mode-check.mjs（复用 tests/.e2e-profile 中已下载的 SenseVoice 模型）
import { chromium } from 'playwright-core';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const profile = path.join(root, 'tests', '.e2e-profile');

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
  for (const p of ctx.pages()) {
    if (p.url().includes('onboarding')) await p.close().catch(() => {});
  }

  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  page.on('console', (m) => {
    const text = m.text();
    if (text.startsWith('[sherpa') && text.length > 300) return;
    if (text.startsWith('[worker]')) console.log(text);
    else if (m.type() === 'error') console.log('[page]', text.slice(0, 400));
  });
  await page.goto(`chrome-extension://${extId}/offscreen/index.html`);

  const wavB64 = fs.readFileSync(path.join(root, 'tests/fixtures/zh.wav')).toString('base64');
  const res = await page.evaluate(async ({ wavB64 }) => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const bin = Uint8Array.from(atob(wavB64), (c) => c.charCodeAt(0));
    const dv = new DataView(bin.buffer);
    const sr = dv.getUint32(24, true);
    const oac = new OfflineAudioContext(1, 1, sr);
    const buf = await oac.decodeAudioData(bin.buffer.slice(0));
    const all = buf.getChannelData(0);
    // 只取语音段 0.70s–5.10s（去掉原文件首尾静音），便于用合成静音间隔控制 VAD 切句
    const clip = all.slice(Math.round(0.7 * sr), Math.round(5.1 * sr));
    const gap1 = Math.round(0.65 * sr);
    const gap2 = Math.round(1.1 * sr);
    const tail = Math.round(0.3 * sr);
    const audio = new Float32Array(clip.length * 3 + gap1 + gap2 + tail);
    let off = 0;
    for (let i = 0; i < 3; i++) {
      audio.set(clip, off);
      off += clip.length;
      if (i === 0) off += gap1;
      if (i === 1) off += gap2;
    }

    async function runMode(mode) {
      const events = [];
      const worker = new Worker(chrome.runtime.getURL('offscreen/asr.worker.js'));
      let readyResolve;
      let flushedResolve;
      const readyP = new Promise((r) => (readyResolve = r));
      const flushedP = new Promise((r) => (flushedResolve = r));
      worker.onmessage = (ev) => {
        const d = ev.data;
        events.push(d);
        if ((d.type === 'status' && d.state === 'ready') || d.type === 'error') readyResolve();
        if (d.type === 'flushed') flushedResolve();
      };
      worker.onerror = (e) => {
        events.push({ type: 'worker-error', message: e.message });
        readyResolve();
        flushedResolve();
      };
      worker.postMessage({
        type: 'init',
        sessionId: 'mode-check-' + mode,
        providerId: 'local.sensevoice',
        settings: { language: 'zh', mode, webgpu: false },
      });
      for (let i = 0; i < 600; i++) {
        const done = await Promise.race([readyP.then(() => true), sleep(100).then(() => false)]);
        if (done) break;
      }
      if (events.some((e) => e.type === 'error')) {
        worker.postMessage({ type: 'stop' });
        await sleep(100);
        worker.terminate();
        return { mode, errors: events.filter((e) => e.type === 'error') };
      }
      const t0 = performance.now();
      const chunk = 2048;
      for (let i = 0; i < audio.length; i += chunk) {
        const pcm = audio.slice(i, i + chunk);
        worker.postMessage({ type: 'audio', pcm, sampleRate: sr }, [pcm.buffer]);
      }
      worker.postMessage({ type: 'flush' });
      await Promise.race([flushedP, sleep(120000)]);
      const elapsed = Math.round(performance.now() - t0);
      await sleep(50);
      worker.postMessage({ type: 'stop' });
      await sleep(100);
      worker.terminate();
      const finals = events.filter((e) => e.type === 'final').map((e) => e.text);
      const partials = events.filter((e) => e.type === 'partial' && e.text).map((e) => e.text);
      return {
        mode,
        elapsedMs: elapsed,
        finals,
        numFinals: finals.length,
        numPartials: partials.length,
        lastPartials: partials.slice(-2),
        errors: events.filter((e) => e.type === 'error' || e.type === 'worker-error'),
      };
    }

    // 连续说话（不加静音间隙）11.5s + 0.35s 短停顿（< 均衡基础 0.8s 阈值）：
    // 1) 临时字幕（partial）整段累积、不只显示最近几秒；
    // 2) 说话超过阈值（均衡 6s）后，0.35s 短停顿就触发自适应收句定稿（不必等 flush）。
    async function runPreviewCheck() {
      const dur = 11.5;
      const pause = 0.35;
      const audio = new Float32Array(Math.round((dur + pause) * sr));
      for (let off = 0; off < Math.round(dur * sr); off += clip.length) {
        audio.set(clip.subarray(0, Math.min(clip.length, Math.round(dur * sr) - off)), off);
      }
      const events = [];
      const worker = new Worker(chrome.runtime.getURL('offscreen/asr.worker.js'));
      let readyResolve;
      let flushedResolve;
      const readyP = new Promise((r) => (readyResolve = r));
      const flushedP = new Promise((r) => (flushedResolve = r));
      worker.onmessage = (ev) => {
        const d = ev.data;
        events.push(d);
        if ((d.type === 'status' && d.state === 'ready') || d.type === 'error') readyResolve();
        if (d.type === 'flushed') flushedResolve();
      };
      worker.postMessage({
        type: 'init',
        sessionId: 'mode-check-preview',
        providerId: 'local.sensevoice',
        settings: { language: 'zh', mode: 'balanced', webgpu: false },
      });
      for (let i = 0; i < 600; i++) {
        const done = await Promise.race([readyP.then(() => true), sleep(100).then(() => false)]);
        if (done) break;
      }
      const chunk = 2048;
      for (let i = 0; i < audio.length; i += chunk) {
        const pcm = audio.slice(i, i + chunk);
        const ms = (pcm.length / sr) * 1000; // 必须在 transfer 之前计算，transfer 后 pcm.length 会变 0
        worker.postMessage({ type: 'audio', pcm, sampleRate: sr }, [pcm.buffer]);
        await sleep(ms);
      }
      // 先不发 flush：若自适应断句生效，短停顿会先产生 final；否则要等 flush 才有 final
      let finalsBeforeFlush = 0;
      for (let i = 0; i < 80; i++) {
        finalsBeforeFlush = events.filter((e) => e.type === 'final').length;
        if (finalsBeforeFlush > 0) break;
        await sleep(100);
      }
      worker.postMessage({ type: 'flush' });
      await Promise.race([flushedP, sleep(60000)]);
      await sleep(50);
      worker.postMessage({ type: 'stop' });
      await sleep(100);
      worker.terminate();
      const partials = events.filter((e) => e.type === 'partial' && e.text).map((e) => e.text);
      const finals = events.filter((e) => e.type === 'final').map((e) => e.text);
      return {
        numPartials: partials.length,
        partials: partials.slice(-3),
        finals,
        finalsBeforeFlush,
        errors: events.filter((e) => e.type === 'error' || e.type === 'worker-error'),
      };
    }

    const out = {};
    for (const mode of ['fast', 'balanced', 'accurate']) out[mode] = await runMode(mode);
    out.preview = await runPreviewCheck();
    return out;
  }, { wavB64 });

  console.log(JSON.stringify(res, null, 2));
  const modes = ['fast', 'balanced', 'accurate'];
  const noErrors = modes.every((m) => res[m] && Array.isArray(res[m].errors) && res[m].errors.length === 0);
  const hasText = modes.every((m) => (res[m]?.numFinals || 0) >= 1 && res[m].finals.join('').length >= 4);
  const counts = modes.map((m) => res[m]?.numFinals || 0);
  const ordered = counts[0] > counts[1] && counts[1] > counts[2];
  const pv = res.preview || {};
  const lastPartial = (pv.partials || [])[pv.partials ? pv.partials.length - 1 : 0] || '';
  const phraseCount = (lastPartial.match(/下午5点/g) || []).length;
  const previewOk =
    Array.isArray(pv.errors) && pv.errors.length === 0 && (pv.finals || []).length >= 1 && lastPartial.length >= 20 && phraseCount >= 2;
  const adaptiveOk = Array.isArray(pv.errors) && pv.errors.length === 0 && (pv.finalsBeforeFlush || 0) >= 1;
  const checks = [
    ['三档均无错误且识别出文本', noErrors && hasText],
    ['VAD 切句真实分档：极速 > 均衡 > 准确 的定稿段数', ordered],
    ['连续说话时预览累积展示当前整段（不只最近几秒）', previewOk],
    ['超过阈值后短静音（0.35s < 基础 0.8s）即收句定稿（自适应断句，无硬性最长截断）', adaptiveOk],
  ];
  let ok = true;
  for (const [name, pass, detail] of checks) {
    const info = detail || (name.startsWith('连续') ? `lastPartial=${lastPartial}` : name.startsWith('超过') ? `finalsBeforeFlush=${pv.finalsBeforeFlush}` : `finals=${JSON.stringify(counts)}`);
    console.log(`${pass ? 'PASS' : 'FAIL'} - ${name} :: ${info}`);
    if (!pass) ok = false;
  }
  console.log(ok ? 'ALL CHECKS PASSED' : 'MODE CHECK FAILED');
  await ctx.close();
  if (!ok) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
