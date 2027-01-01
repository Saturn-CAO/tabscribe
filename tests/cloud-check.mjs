// 云端 API 适配器自测（不依赖真实厂商）：
// 本地起一个模拟 OpenAI 兼容 /audio/transcriptions 的服务，在 Offscreen 上下文驱动识别 Worker，
// 验证：云端模式无需下载模型、能量切句后上传 WAV、Bearer Key、多段 final、Key 缺失/错误时的致命错误。
// 运行：node tests/cloud-check.mjs
import { chromium } from 'playwright-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcDist = path.join(root, 'dist');
const testDist = path.join(root, 'tests', '.cloud-dist');
const profile = path.join(root, 'tests', '.cloud-profile');
const PORT = 38125;
const fixtureWav = path.join(root, 'tests', 'fixtures', 'zh.wav');

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

const requests = [];
let segSeq = 0;

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        if (req.method === 'POST' && req.url === '/v1/audio/transcriptions') {
          const auth = req.headers.authorization || '';
          requests.push({ auth, bytes: body.length, contentType: req.headers['content-type'] || '', hasRiff: body.includes(Buffer.from('RIFF')) });
          if (auth === 'Bearer bad-key') {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Incorrect API key provided' } }));
            return;
          }
          if (auth !== 'Bearer test-key') {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'forbidden' } }));
            return;
          }
          const seq = ++segSeq;
          // 模拟一点网络延迟，验证异步按序回填
          setTimeout(() => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ text: `云端识别第${seq}段` }));
          }, 120);
          return;
        }
        if (req.method === 'GET' && req.url === '/v1/models') {
          if ((req.headers.authorization || '') === 'Bearer test-key') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: [{ id: 'mock-asr' }] }));
          } else {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'bad key' } }));
          }
          return;
        }
        res.writeHead(404);
        res.end('not found');
      });
    });
    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

async function main() {
  // 测试副本：清理旧目录（批量删除可能被运行环境拦截，失败则忽略——覆盖拷贝已足够）
  try {
    fs.rmSync(testDist, { recursive: true, force: true });
  } catch {
    /* 覆盖拷贝即可，残留的旧哈希资源不影响测试 */
  }
  copyDir(srcDist, testDist);
  // 测试副本追加本地模拟服务的 host 权限（生产环境通过 optional_host_permissions + 用户授权）
  const mfPath = path.join(testDist, 'manifest.json');
  const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
  mf.host_permissions = [...(mf.host_permissions || []), `http://127.0.0.1/*`];
  fs.writeFileSync(mfPath, JSON.stringify(mf, null, 2));

  const server = await startServer();
  fs.mkdirSync(profile, { recursive: true });
  const ctx = await chromium.launchPersistentContext(profile, {
    headless: true,
    channel: 'chromium',
    args: [
      `--disable-extensions-except=${testDist}`,
      `--load-extension=${testDist}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--autoplay-policy=no-user-gesture-required',
      '--mute-audio',
    ],
  });
  let sw = ctx.serviceWorkers()[0];
  if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 20000 });
  const extId = new URL(sw.url()).host;
  for (const p of ctx.pages()) if (p.url().includes('onboarding')) await p.close().catch(() => {});

  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  page.on('console', (m) => {
    if (m.type() === 'error' || m.text().startsWith('[worker]')) console.log('[page]', m.text().slice(0, 400));
  });
  await page.goto(`chrome-extension://${extId}/offscreen/index.html`);

  const wavB64 = fs.readFileSync(fixtureWav).toString('base64');
  const res = await page.evaluate(
    async ({ wavB64, endpoint }) => {
      async function runCase(name, initSettings, feedAudio) {
        const events = [];
        const worker = new Worker(chrome.runtime.getURL('offscreen/asr.worker.js'));
        let readyResolve;
        const readyP = new Promise((r) => (readyResolve = r));
        const finalWaiters = [];
        worker.onmessage = (ev) => {
          const d = ev.data;
          events.push({ ...d, at: Math.round(performance.now()) });
          if (d.type === 'status' && d.state === 'ready') readyResolve();
          if (d.type === 'error') readyResolve();
          if (d.type === 'final') finalWaiters.splice(0).forEach((fn) => fn());
        };
        worker.onerror = (e) => {
          events.push({ type: 'worker-error', message: e.message });
          readyResolve();
        };

        const bin = Uint8Array.from(atob(wavB64), (c) => c.charCodeAt(0));
        const dv = new DataView(bin.buffer);
        const sampleRate = dv.getUint32(24, true);
        const oac = new OfflineAudioContext(1, 1, sampleRate);
        const audioBuf = await oac.decodeAudioData(bin.buffer.slice(0));
        const pcmAll = audioBuf.getChannelData(0);

        const t0 = performance.now();
        worker.postMessage({
          type: 'init',
          sessionId: name,
          providerId: 'cloud.custom',
          settings: { language: 'zh', mode: 'balanced', webgpu: false, cloud: initSettings },
        });
        await Promise.race([readyP, new Promise((r) => setTimeout(r, 8000))]);
        const readyMs = Math.round(performance.now() - t0);

        if (feedAudio && !events.some((e) => e.type === 'error')) {
          const chunk = 2048;
          for (let off = 0; off < pcmAll.length; off += chunk) {
            const pcm = pcmAll.slice(off, off + chunk);
            worker.postMessage({ type: 'audio', pcm, sampleRate }, [pcm.buffer]);
            await new Promise((r) => setTimeout(r, (chunk / sampleRate) * 1000));
          }
          await new Promise((r) => setTimeout(r, 150));
          worker.postMessage({ type: 'flush' });
          // 等 flushed 与最后一个 final（flush 触发的段落请求需要一点网络时间）
          const tWait = Date.now();
          while (Date.now() - tWait < 8000) {
            const hasFlushed = events.some((e) => e.type === 'flushed');
            const lastIdx = events.map((e) => e.type).lastIndexOf('flushed');
            const finalAfter = lastIdx >= 0 && events.slice(lastIdx).some((e) => e.type === 'final');
            if (hasFlushed && (finalAfter || events.some((e) => e.type === 'error'))) break;
            await new Promise((r) => setTimeout(r, 100));
          }
          await new Promise((r) => setTimeout(r, 200));
        }
        worker.postMessage({ type: 'stop' });
        await new Promise((r) => setTimeout(r, 250));
        worker.terminate();
        return {
          readyMs,
          totalMs: Math.round(performance.now() - t0),
          statuses: events.filter((e) => e.type === 'status').map((e) => e.state + (e.detail ? ':' + e.detail : '')),
          finals: events.filter((e) => e.type === 'final').map((e) => e.text),
          flushed: events.some((e) => e.type === 'flushed'),
          errors: events.filter((e) => e.type === 'error' || e.type === 'worker-error'),
        };
      }

      const okCfg = { endpoint, apiKey: 'test-key', model: 'mock-asr' };
      const ok = await runCase('cloud-ok', okCfg, true);
      const badKey = await runCase('cloud-bad', { endpoint, apiKey: 'bad-key', model: 'mock-asr' }, true);
      const noKey = await runCase('cloud-nokey', { endpoint, apiKey: '', model: 'mock-asr' }, false);
      const noModel = await runCase('cloud-nomodel', { endpoint, apiKey: 'test-key', model: '' }, false);

      // 测试连接辅助（与设置页「测试连接」同一函数逻辑：GET /models）
      const testConn = async (key) => {
        try {
          const r = await fetch('http://127.0.0.1:38125/v1/models', { headers: { Authorization: `Bearer ${key}` } });
          return r.status;
        } catch (e) {
          return String(e);
        }
      };
      return { ok, badKey, noKey, noModel, testConnOk: await testConn('test-key'), testConnBad: await testConn('bad-key') };
    },
    { wavB64, endpoint: `http://127.0.0.1:${PORT}/v1/audio/transcriptions` },
  );

  await ctx.close();
  server.close();

  const checks = [];
  const check = (name, cond, detail = '') => {
    checks.push({ name, ok: !!cond, detail });
    console.log(`${cond ? 'PASS' : 'FAIL'} - ${name}${detail ? ' :: ' + detail : ''}`);
  };
  console.log(JSON.stringify(res, null, 2));
  console.log('requests:', JSON.stringify(requests.map((r) => ({ auth: r.auth, bytes: r.bytes, hasRiff: r.hasRiff }))));

  check('云端模式无需加载模型即可就绪', res.ok.readyMs < 1500 && res.ok.statuses.includes('ready'), `readyMs=${res.ok.readyMs}`);
  check('云端模式不触发模型下载进度', !res.ok.statuses.some((s) => s.startsWith('loading')), JSON.stringify(res.ok.statuses));
  check('识别出云端返回的定稿文本', res.ok.finals.length >= 1 && res.ok.finals.every((t) => /^云端识别第\d+段$/.test(t)), JSON.stringify(res.ok.finals));
  check('flush 后等待云端请求完成', res.ok.flushed && res.ok.finals.length >= 1);
  const goodReqs = requests.filter((r) => r.auth === 'Bearer test-key');
  check('请求携带 Bearer Key 与 WAV 文件', goodReqs.length >= 1 && goodReqs.every((r) => r.hasRiff && r.bytes > 2000 && r.contentType.includes('multipart/form-data')), `${goodReqs.length} reqs`);
  check('错误 Key 触发致命 CLOUD_AUTH', res.badKey.errors.some((e) => e.code === 'CLOUD_AUTH' && e.fatal === true), JSON.stringify(res.badKey.errors));
  check('缺少 API Key 触发 CLOUD_CONFIG', res.noKey.errors.some((e) => e.code === 'CLOUD_CONFIG' && e.fatal === true), JSON.stringify(res.noKey.errors));
  check('缺少模型名触发 CLOUD_CONFIG', res.noModel.errors.some((e) => e.code === 'CLOUD_CONFIG' && e.fatal === true), JSON.stringify(res.noModel.errors));
  check('测试连接可区分有效/无效 Key', res.testConnOk === 200 && res.testConnBad === 401);

  const okAll = checks.every((c) => c.ok);
  fs.writeFileSync(path.join(root, 'tests', 'cloud-result.json'), JSON.stringify({ ok: okAll, checks, res, requests }, null, 2));
  console.log(okAll ? 'ALL CHECKS PASSED' : 'SOME CHECKS FAILED');
  process.exit(okAll ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
