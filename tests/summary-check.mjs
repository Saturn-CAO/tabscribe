// 摘要与时间戳端到端自测（不依赖真实厂商 / 不下载本地模型）：
//   本地模拟 OpenAI 兼容 ASR + 对话接口，扩展侧边栏真实采集测试音频页：
//   - 云端 ASR 出定稿并带会话内时间 t0/t1（来源音频帧，非模型编造）
//   - ✦ 生成摘要：map（逐块压缩）→ reduce（合并）→ 覆盖校验重试（第一次故意漏一个 topic）
//   - 摘要视图：默认隐藏时间轴、打开后显示；空信息段标“无新信息”；导出带/不带时间轴
//   - 字幕时间戳：外观面板开关 → 字幕行前 [mm:ss]；导出菜单“包含时间戳”勾选生效、默认不带
//   - 摘要 Key 缺失时给出明确错误，不崩溃
// 运行：node tests/summary-check.mjs
import { chromium } from 'playwright-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const testDist = path.join(root, 'tests', '.summary-dist');
const profile = path.join(root, 'tests', '.summary-profile');
const downloadsDir = path.join(profile, 'Downloads');
const fixtureWav = path.join(root, 'tests', 'fixtures', 'zh.wav');
const PORT = 38127;
const TITLE = 'TabScribe 摘要测试页';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[summary ${new Date().toISOString().slice(11, 19)}]`, ...a);

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

const chatRequests = [];
let asrSeq = 0;
let reduceCount = 0;

const MAP_BLOCKS = [
  { start: '00:00', end: '00:02', topic: '开场', gist: '介绍课程安排', keep: 'point', facts: ['124 元'] },
  { start: '00:02', end: '00:05', topic: '闲聊', gist: '重复寒暄，无新信息', keep: 'empty' },
];
const REDUCE_FULL = {
  title: '测试摘要',
  tldr: '只讲了一件事：课程安排与价格。',
  verdict: { level: 'skim', reason: '只有开场有信息' },
  blocks: [
    { start: '00:00', end: '00:02', topic: '开场', gist: '介绍课程安排', keep: 'point' },
    { start: '00:02', end: '00:05', topic: '闲聊', gist: '无新信息', keep: 'empty' },
  ],
  chapters: [{ start: '00:00', title: '开场' }],
  key_facts: [{ type: '数字', text: '124 元' }],
};

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = (req.url || '').split('?')[0];
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        if (url === '/') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(
            `<!doctype html><html><head><meta charset="utf-8"><title>${TITLE}</title></head>` +
              `<body><h1>摘要测试音频</h1><audio id="a" src="/zh.wav" loop preload="auto"></audio></body></html>`,
          );
          return;
        }
        if (url === '/zh.wav') {
          const buf = fs.readFileSync(fixtureWav);
          res.writeHead(200, {
            'content-type': 'audio/wav',
            'content-length': buf.length,
            'accept-ranges': 'bytes',
            'cache-control': 'no-store',
            'access-control-allow-origin': '*',
          });
          res.end(buf);
          return;
        }
        if (req.method === 'POST' && url === '/v1/audio/transcriptions') {
          const auth = req.headers.authorization || '';
          if (auth !== 'Bearer test-key') {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'bad key' } }));
            return;
          }
          const n = ++asrSeq;
          setTimeout(() => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ text: `云端识别第${n}段` }));
          }, 100);
          return;
        }
        if (req.method === 'POST' && url === '/v1/chat/completions') {
          const auth = req.headers.authorization || '';
          let payload = {};
          try {
            payload = JSON.parse(body.toString('utf8'));
          } catch {
            /* ignore */
          }
          const msgs = Array.isArray(payload.messages) ? payload.messages : [];
          const sys = String(msgs[0]?.content ?? '');
          const user = String(msgs[msgs.length - 1]?.content ?? '');
          const isMap = sys.includes('长视频字幕压缩助手');
          chatRequests.push({ kind: isMap ? 'map' : 'reduce', auth, model: payload.model, user, at: Date.now() });
          if (auth && auth !== 'Bearer test-key') {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'bad key' } }));
            return;
          }
          let content;
          if (isMap) {
            content = JSON.stringify({ blocks: MAP_BLOCKS });
          } else {
            reduceCount += 1;
            // 第 1 次 reduce 模拟免费公共接口匿名限流（402 + Retry-After: 1），验证自动等待重试；
            // 第 2 次故意漏掉「闲聊」主题，触发覆盖校验重试；第 3 次返回完整结果
            if (reduceCount === 1) {
              res.writeHead(402, { 'content-type': 'application/json', 'retry-after': '2' });
              res.end(
                JSON.stringify({
                  status: 402,
                  success: false,
                  error: {
                    code: 'FREE_LIMIT',
                    message: 'Free limit reached: 1 reply every 45 seconds per network. Retry after 2s',
                  },
                }),
              );
              return;
            }
            const partial = { ...REDUCE_FULL, blocks: [REDUCE_FULL.blocks[0]] };
            content = JSON.stringify(reduceCount === 2 ? partial : REDUCE_FULL);
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
          return;
        }
        res.writeHead(404);
        res.end('not found');
      });
    });
    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

function newestFile(dir) {
  let best = null;
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else {
        const st = fs.statSync(p);
        if (!best || st.mtimeMs > best.mtimeMs) best = { path: p, mtimeMs: st.mtimeMs };
      }
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return best ? best.path : null;
}

async function waitForNewest(prevPath, timeoutMs = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const f = newestFile(downloadsDir);
    if (f && f !== prevPath) {
      await sleep(150);
      return f;
    }
    await sleep(150);
  }
  return null;
}

async function main() {
  try {
    fs.rmSync(testDist, { recursive: true, force: true });
  } catch {
    /* 覆盖拷贝即可 */
  }
  copyDir(dist, testDist);
  const mfPath = path.join(testDist, 'manifest.json');
  const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
  mf.host_permissions = [...(mf.host_permissions || []), 'http://127.0.0.1/*'];
  fs.writeFileSync(mfPath, JSON.stringify(mf, null, 2));

  // 注入 getUserMedia 桩：用测试音频页的 captureStream() 模拟标签页音频流
  const html = fs.readFileSync(path.join(testDist, 'offscreen', 'index.html'), 'utf8');
  const m = html.match(/src="([^"]*offscreen[^"]*\.js)"/);
  if (!m) throw new Error('未找到 offscreen 入口脚本');
  const rel = m[1].replace(/^\.\.\//, '');
  const entry = path.join(testDist, rel);
  const banner =
    `;(() => { const md = navigator.mediaDevices; if (!md) return; ` +
    `md.getUserMedia = async () => { const el = document.createElement('audio'); ` +
    `el.crossOrigin = 'anonymous'; el.src = 'http://127.0.0.1:${PORT}/zh.wav'; el.loop = true; el.preload = 'auto'; ` +
    `document.documentElement.appendChild(el); await el.play(); return el.captureStream(); }; })();\n`;
  fs.writeFileSync(entry, banner + fs.readFileSync(entry, 'utf8'));

  const server = await startServer();
  try {
    fs.rmSync(path.join(profile, 'Default', 'Service Worker'), { recursive: true, force: true });
  } catch {
    /* noop */
  }
  fs.mkdirSync(downloadsDir, { recursive: true });

  const ctx = await chromium.launchPersistentContext(profile, {
    headless: true,
    channel: 'chromium',
    downloadsPath: downloadsDir,
    acceptDownloads: true,
    viewport: { width: 420, height: 900 },
    args: [
      `--disable-extensions-except=${testDist}`,
      `--load-extension=${testDist}`,
      '--autoplay-policy=no-user-gesture-required',
      '--no-first-run',
      '--no-default-browser-check',
      '--mute-audio',
    ],
  });

  let sw = ctx.serviceWorkers()[0];
  if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 20000 });
  const extId = new URL(sw.url()).host;
  for (const p of ctx.pages()) if (p.url().includes('onboarding')) await p.close().catch(() => {});
  await sleep(400);

  await ctx.addInitScript(() => {
    if (location.protocol === 'chrome-extension:' && location.pathname.endsWith('/sidepanel/index.html')) {
      try {
        chrome.tabCapture.getMediaStreamId = async () => 'summary-stream-id';
      } catch {
        /* ignore */
      }
    }
  });

  const audioPage = await ctx.newPage();
  await audioPage.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'load' });
  await audioPage.evaluate(async () => {
    const a = document.getElementById('a');
    try {
      a.muted = false;
      a.volume = 1;
      await a.play();
    } catch {
      /* ignore */
    }
  });
  await sleep(500);
  const audioTab = (await sw.evaluate(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url })))).find((t) =>
    (t.url || '').startsWith(`http://127.0.0.1:${PORT}`),
  );
  if (!audioTab) throw new Error('未找到测试音频标签页');

  const sp = await ctx.newPage();
  const pageErrors = [];
  sp.on('pageerror', (e) => {
    pageErrors.push(e.message);
    log('[pageerror]', e.message);
  });
  await sp.goto(`chrome-extension://${extId}/sidepanel/index.html?tabId=${audioTab.id}`, { waitUntil: 'load' });
  await sp.waitForSelector('.sp-power');

  await sp.evaluate(async (base) => {
    const got = await chrome.storage.local.get('settings');
    const s = got.settings || {};
    s.onboardingDone = true;
    s.provider = { kind: 'cloud', id: 'cloud.custom' };
    s.cloud = s.cloud || {};
    s.cloud['cloud.custom'] = { apiKey: 'test-key', baseUrl: `${base}/v1`, model: 'mock-asr' };
    s.summaries = s.summaries || {};
    s.summaries['summary.custom'] = { apiKey: 'test-key', baseUrl: `${base}/v1`, model: 'mock-chat' };
    s.summary = { providerId: 'summary.custom', template: 'overview', scenario: 'lesson' };
    s.language = 'zh';
    s.mode = 'balanced';
    s.playOriginal = true;
    s.save = { mode: 'none', dir: '转写', filenameTemplate: '转写-{title}-{date}' };
    s.timestamps = { showInTranscript: false, includeInExport: false };
    await chrome.storage.local.set({ settings: s });
  }, `http://127.0.0.1:${PORT}`);
  await sp.reload({ waitUntil: 'load' });
  await sp.waitForSelector('.sp-power');
  await sleep(300);

  const checks = [];
  const check = (name, cond, detail = '') => {
    checks.push({ name, ok: !!cond, detail });
    log(`${cond ? 'PASS' : 'FAIL'} - ${name}${detail ? ' :: ' + detail : ''}`);
  };

  // ---------- 开始转写 ----------
  await sp.locator('.sp-power').click();
  await sp.waitForFunction(() => document.querySelectorAll('.sp-line').length >= 1, null, { timeout: 25000 });
  await sleep(800);

  const snap = await sp.evaluate(async (tabId) => {
    const q = await chrome.runtime.sendMessage({ type: 'session.query', tabId });
    if (!q?.session) return null;
    return chrome.runtime.sendMessage({ type: 'transcript.snapshot', sessionId: q.session.sessionId });
  }, audioTab.id);
  const firstLine = snap?.lines?.[0];
  check(
    '定稿字幕带会话内时间 t0/t1（t1 ≥ t0）',
    !!firstLine && typeof firstLine.t0 === 'number' && typeof firstLine.t1 === 'number' && firstLine.t1 >= firstLine.t0,
    JSON.stringify(firstLine),
  );

  // ---------- 生成摘要 ----------
  await sp.locator('button[title="摘要"]').click();
  // 轮询期间收集进度条文案，验证限流等待的秒数会逐秒递减
  const waitLabels = new Set();
  const tGen = Date.now();
  while (Date.now() - tGen < 15000) {
    if ((await sp.locator('.sm-title').count()) > 0) break;
    const busyText = await sp.locator('.sm-busy').innerText().catch(() => '');
    if (busyText) waitLabels.add(busyText.replace(/\s+/g, ' ').trim());
    await sleep(200);
  }
  await sp.waitForSelector('.sm-title', { timeout: 20000 });
  const waitSecs = [...waitLabels]
    .map((s) => {
      const m = /等待 (\d+) 秒/.exec(s);
      return m ? Number(m[1]) : null;
    })
    .filter((n) => n !== null);
  check(
    '限流等待的倒计时数字逐秒更新（不会停在初始值）',
    waitSecs.length >= 2 && waitSecs[0] > waitSecs[waitSecs.length - 1],
    JSON.stringify([...waitLabels]),
  );
  const title = (await sp.locator('.sm-title').innerText()).trim();
  check('摘要视图渲染标题', title === '测试摘要', title);

  const mapReqs = chatRequests.filter((r) => r.kind === 'map');
  const reduceReqs = chatRequests.filter((r) => r.kind === 'reduce');
  check('先走 map 逐块压缩（请求带 [mm:ss] 真实时间与场景提示）', mapReqs.length >= 1 && mapReqs[0].user.includes('[00:') && mapReqs[0].user.includes('场景提示'), JSON.stringify(mapReqs[0]?.user?.slice(0, 80)));
  check('携带摘要接口 Key 与模型', mapReqs[0]?.auth === 'Bearer test-key' && mapReqs[0]?.model === 'mock-chat', `${mapReqs[0]?.auth} / ${mapReqs[0]?.model}`);
  check(
    '限流（402 + Retry-After）→ 自动等待后重试同一次 reduce',
    reduceReqs.length >= 2 && reduceReqs[1].at - reduceReqs[0].at >= 2800,
    `gap=${reduceReqs[1]?.at - reduceReqs[0]?.at}ms`,
  );
  check(
    'reduce 漏主题 → 自动带缺失提示重试一次',
    reduceReqs.length === 3 && reduceReqs[2].user.includes('漏掉') && reduceReqs[2].user.includes('闲聊'),
    `reduceCount=${reduceReqs.length}`,
  );

  const blocksText = await sp.locator('.sm-body').innerText();
  check('摘要包含全部条目不丢主题（含“闲聊”空信息段）', blocksText.includes('开场') && blocksText.includes('闲聊') && blocksText.includes('无新信息'));
  check('关键信息单列', blocksText.includes('124 元') && blocksText.includes('关键信息'));
  check('默认不显示时间轴', (await sp.locator('.sm-body .sm-time').count()) === 0);

  // 打开时间轴显示（只切渲染，不重新请求模型）
  const beforeToggle = chatRequests.length;
  await sp.locator('.sm-opts .sm-check input').check();
  await sleep(200);
  const timeCount = await sp.locator('.sm-body .sm-time').count();
  check('打开“时间轴”后逐条显示时间', timeCount >= 1, `count=${timeCount}`);
  check('切换时间轴不触发新的模型请求', chatRequests.length === beforeToggle);

  // 导出摘要（带时间轴）
  const prev1 = newestFile(downloadsDir);
  await sp.locator('.sm-actions .sm-check input').check();
  await sp.getByRole('button', { name: '导出 TXT' }).click();
  const sumFile = await waitForNewest(prev1);
  const sumContent = sumFile ? fs.readFileSync(sumFile, 'utf8') : '';
  check('导出摘要 TXT 落盘', !!sumFile && sumContent.includes('测试摘要'));
  check('摘要导出带时间轴（含 [00:00]）', sumContent.includes('[00:00'), sumContent.slice(0, 120).replace(/\n/g, ' / '));

  // 返回字幕
  await sp.locator('.sm-toolbar .sp-text-btn').first().click();
  await sp.waitForSelector('.sp-transcript');

  // ---------- 字幕时间戳 ----------
  await sp.locator('button[title="外观"]').click();
  await sp.waitForSelector('.ap');
  const prev2 = newestFile(downloadsDir);
  await sp.locator('.ap-ts-row .ap-switch').click();
  await sleep(250);
  await sp.locator('.ap-head button').click();
  await sleep(200);

  const lineTimes = await sp.evaluate(() => Array.from(document.querySelectorAll('.sp-line .sp-time')).map((el) => el.textContent || ''));
  check('外观面板打开“显示时间戳”后字幕行前显示 [mm:ss]', lineTimes.length >= 1 && /^\[\d{2}:\d{2}\]\s?$/.test(lineTimes[0]), JSON.stringify(lineTimes[0]));

  // 导出带时间戳
  await sp.locator('button[title="导出"]').click();
  await sp.waitForSelector('.menu-check input');
  await sp.locator('.menu-check input').check();
  await sp.locator('[data-export="txt"]').click();
  const tsFile = await waitForNewest(prev2);
  const tsContent = tsFile ? fs.readFileSync(tsFile, 'utf8') : '';
  check('导出菜单勾选“包含时间戳” → 每段行首 [mm:ss]', /^\[\d{2}:\d{2}\] /m.test(tsContent), tsContent.slice(0, 80).replace(/\n/g, ' / '));

  // 导出不带时间戳（取消勾选）
  const prev3 = newestFile(downloadsDir);
  await sp.locator('button[title="导出"]').click();
  await sp.waitForSelector('.menu-check input');
  await sp.locator('.menu-check input').uncheck();
  await sp.locator('[data-export="txt"]').click();
  const plainFile = await waitForNewest(prev3);
  const plainContent = plainFile ? fs.readFileSync(plainFile, 'utf8') : '';
  check('取消勾选 → 导出不含时间戳', plainContent.includes('云端识别第') && !/^\[\d{2}:\d{2}\]/m.test(plainContent));

  // ---------- 摘要 Key 缺失的错误提示 ----------
  await sp.evaluate(async () => {
    const got = await chrome.storage.local.get('settings');
    const s = got.settings;
    s.summaries['summary.custom'] = { apiKey: '', baseUrl: s.summaries['summary.custom'].baseUrl, model: 'mock-chat' };
    await chrome.storage.local.set({ settings: s });
  });
  await sleep(250);
  await sp.locator('button[title="摘要"]').click();
  await sp.waitForSelector('.sm-view');
  // 已有摘要数据时点“重新生成”
  await sp.locator('.sm-toolbar .sp-text-btn.primary').click();
  await sp.waitForSelector('.sm-error', { timeout: 8000 });
  const errText = await sp.locator('.sm-error').innerText();
  check('摘要 Key 缺失时给出明确错误（提示去设置填写）', errText.includes('摘要后端未配置') && errText.includes('设置'), errText.replace(/\n/g, ' '));

  check('页面无未捕获异常', pageErrors.length === 0, JSON.stringify(pageErrors));

  await ctx.close();
  server.close();

  const okAll = checks.every((c) => c.ok);
  fs.writeFileSync(path.join(root, 'tests', 'summary-result.json'), JSON.stringify({ ok: okAll, checks, chatRequests }, null, 2));
  console.log(okAll ? 'ALL CHECKS PASSED' : 'SOME CHECKS FAILED');
  process.exit(okAll ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
