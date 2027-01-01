// 端到端验证（Playwright + 内置 Chromium，headless）：
//   扩展加载 → 侧边栏页启动会话 → tabCapture 采集测试音频页 → 本地 SenseVoice 出字
//   → 静音切换 → 停止 → 自动保存 TXT → 校验文件内容（无时间戳）。
// 运行：node tests/e2e.mjs
import { chromium } from 'playwright-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const profile = path.join(root, 'tests', '.e2e-profile');
const downloadsDir = path.join(profile, 'Downloads');
const shotsDir = path.join(root, 'tests', 'shots');
const fixtureWav = path.join(root, 'tests', 'fixtures', 'zh.wav');
const PORT = 38123;
const TITLE = 'TabScribe 测试音频页';

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = (req.url || '').split('?')[0];
      if (url === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>${TITLE}</title></head>` +
            `<body><h1>测试音频</h1><p>用于验证 TabScribe 的标签页采集与转写。</p>` +
            `<audio id="a" src="/zh.wav" loop preload="auto"></audio></body></html>`,
        );
        return;
      }
      if (url === '/moved') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><meta charset="utf-8"><title>已跳转</title></head><body><p>moved</p></body></html>`);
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
      res.writeHead(404);
      res.end('not found');
    });
    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[e2e ${new Date().toISOString().slice(11, 19)}]`, ...a);

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

/**
 * 生成 e2e 专用构建副本（不污染 dist 产物）：
 * 只在 offscreen 入口脚本头部注入 getUserMedia 桩，用测试页的 captureStream() 模拟标签页音频流。
 */
function prepareTestDist(testDist) {
  try {
    fs.rmSync(testDist, { recursive: true, force: true });
  } catch {
    /* 批量删除可能被运行环境拦截；覆盖拷贝即可 */
  }
  copyDir(dist, testDist);
  const html = fs.readFileSync(path.join(testDist, 'offscreen', 'index.html'), 'utf8');
  const m = html.match(/src="([^"]*offscreen[^"]*\.js)"/);
  if (!m) throw new Error('未在 offscreen/index.html 中找到入口脚本');
  const rel = m[1].replace(/^\.\.\//, '');
  const entry = path.join(testDist, rel);
  const banner =
    `;(() => { const md = navigator.mediaDevices; if (!md) return; ` +
    `md.getUserMedia = async () => { const el = document.createElement('audio'); ` +
    `el.crossOrigin = 'anonymous'; el.src = 'http://127.0.0.1:${PORT}/zh.wav'; el.loop = true; el.preload = 'auto'; ` +
    `document.documentElement.appendChild(el); await el.play(); ` +
    `window.__e2eCaptureStub = (window.__e2eCaptureStub || 0) + 1; return el.captureStream(); }; })();\n`;
  fs.writeFileSync(entry, banner + fs.readFileSync(entry, 'utf8'));
  log('test dist ready:', testDist, 'entry:', rel);
}

async function main() {
  const testDist = path.join(root, 'tests', '.e2e-dist');
  const server = await startServer();
  fs.mkdirSync(profile, { recursive: true });
  // 复用测试 profile 时清掉 Service Worker 脚本/数据库缓存，避免 Chrome 继续执行旧版 SW 脚本
  try {
    fs.rmSync(path.join(profile, 'Default', 'Service Worker'), { recursive: true, force: true });
  } catch {
    /* noop */
  }
  fs.mkdirSync(downloadsDir, { recursive: true });
  fs.mkdirSync(shotsDir, { recursive: true });
  prepareTestDist(testDist);

  const results = { checks: [], lines: [], ok: true };
  const check = (name, cond, detail = '') => {
    results.checks.push({ name, ok: !!cond, detail });
    if (!cond) results.ok = false;
    log(`${cond ? 'PASS' : 'FAIL'} - ${name}${detail ? ' :: ' + detail : ''}`);
  };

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
  log('extension id:', extId);

  // ---------- 自动化边界桩 ----------
  // chrome.tabCapture 要求扩展先被用户“调用”（点击工具栏图标 / activeTab），
  // Playwright 无法点击浏览器工具栏，所以只打桩两处采集边界，其余链路全部真跑：
  //   1) 侧边栏页：getMediaStreamId 返回占位 ID；
  //   2) Offscreen 页：prepareTestDist() 注入的 getUserMedia 桩用测试音频页的 captureStream() 代替标签页流。
  await ctx.addInitScript(() => {
    if (location.protocol === 'chrome-extension:' && location.pathname.endsWith('/sidepanel/index.html')) {
      try {
        chrome.tabCapture.getMediaStreamId = async () => 'e2e-stream-id';
      } catch {
        try {
          Object.defineProperty(chrome.tabCapture, 'getMediaStreamId', {
            value: async () => 'e2e-stream-id',
            configurable: true,
          });
        } catch {
          /* ignore */
        }
      }
      // 记录 chrome.downloads.download 的入参（Playwright 会把落盘文件改成 GUID 名，
      // 这里在调用侧校验扩展实际传入的目录 + 文件名模板）
      try {
        window.__tsDlCalls = [];
        const orig = chrome.downloads.download.bind(chrome.downloads);
        chrome.downloads.download = (opts, cb) => {
          try {
            window.__tsDlCalls.push({ filename: opts && opts.filename, conflictAction: opts && opts.conflictAction, t: Date.now() });
          } catch {
            /* ignore */
          }
          return orig(opts, cb);
        };
      } catch {
        /* ignore */
      }
    }
  });

  // 关掉安装时自动打开的引导页
  for (const p of ctx.pages()) {
    if (p.url().includes('onboarding')) await p.close().catch(() => {});
  }
  const closeOnboarding = async () => {
    for (const p of ctx.pages()) {
      if (p.url().includes('onboarding')) await p.close().catch(() => {});
    }
  };
  await sleep(500);
  await closeOnboarding();

  // ---------- 测试音频页 ----------
  const audioPage = await ctx.newPage();
  await audioPage.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'load' });
  await audioPage.evaluate(async () => {
    const a = document.getElementById('a');
    try {
      a.muted = false;
      a.volume = 1;
      await a.play();
    } catch (e) {
      document.title = 'play-failed:' + e.message;
    }
  });
  await sleep(600);
  const audioInfo = await audioPage.evaluate(() => {
    const a = document.getElementById('a');
    return { paused: a.paused, duration: a.duration, currentTime: a.currentTime, readyState: a.readyState };
  });
  log('audio page:', JSON.stringify(audioInfo));
  check('测试音频页开始播放', audioInfo.paused === false);

  const tabsInfo = await sw.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    return tabs.map((t) => ({ id: t.id, url: t.url, title: t.title, active: t.active }));
  });
  const audioTab = tabsInfo.find((t) => (t.url || '').startsWith(`http://127.0.0.1:${PORT}`));
  log('audio tab:', JSON.stringify(audioTab));
  if (!audioTab) throw new Error('未找到测试音频标签页');

  // 回归：切到其他标签页时不应为其预启用专属侧边栏（否则每个标签页都会跟随出现面板并弹「切换标签页？」）
  const otherPage = await ctx.newPage();
  await otherPage.goto(`http://127.0.0.1:${PORT}/moved`, { waitUntil: 'load' });
  await sleep(500);
  const otherTab = (await sw.evaluate(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url, active: t.active })))).find(
    (t) => (t.url || '').endsWith('/moved'),
  );
  const activeTabNow = (await sw.evaluate(async () => (await chrome.tabs.query({})).find((t) => t.active))).id;
  const panelOpts = await sw.evaluate(
    async ({ otherId, activeId }) => ({
      other: await chrome.sidePanel.getOptions({ tabId: otherId }).catch(() => ({})),
      active: await chrome.sidePanel.getOptions({ tabId: activeId }).catch(() => ({})),
    }),
    { otherId: otherTab.id, activeId: activeTabNow },
  );
  check(
    '切换标签页不会预启用专属侧边栏（不跟随显示/不弹切换询问）',
    panelOpts.other?.enabled !== true && panelOpts.active?.enabled !== true,
    JSON.stringify(panelOpts),
  );
  await otherPage.close().catch(() => {});
  await sw.evaluate(async (id) => {
    await chrome.tabs.update(id, { active: true });
  }, audioTab.id);

  // ---------- 打开侧边栏页面（?tabId= 测试钩子） ----------
  await closeOnboarding();
  const sp = await ctx.newPage();
  const pageErrors = [];
  sp.on('pageerror', (e) => {
    pageErrors.push(e.message);
    log('[pageerror]', e.message);
  });
  sp.on('console', (m) => {
    if (m.type() === 'error') log('[console.error]', m.text().slice(0, 300));
  });
  await sp.goto(`chrome-extension://${extId}/sidepanel/index.html?tabId=${audioTab.id}`, { waitUntil: 'load' });
  await sp.waitForSelector('.sp-power');

  // 预置会话配置：保存为 TXT 到「转写」目录，语言中文
  await sp.evaluate(async () => {
    const got = await chrome.storage.local.get('settings');
    const s = got.settings || {};
    s.onboardingDone = true;
    s.provider = { kind: 'local', id: 'local.sensevoice' };
    s.language = 'zh';
    s.mode = 'balanced';
    s.playOriginal = true;
    s.save = { mode: 'txt', dir: '转写', filenameTemplate: '转写-{title}-{date}' };
    await chrome.storage.local.set({ settings: s });
  });
  await sp.reload({ waitUntil: 'load' });
  await sp.waitForSelector('.sp-power');
  await sp.screenshot({ path: path.join(shotsDir, '01-sidepanel-idle.png') });

  // 后端菜单：应列出多个本地模型与云端 API
  await sp.locator('.sp-pill').nth(1).click();
  await sleep(250);
  const providerMenuText = await sp.locator('.sp-pop.sp-menu').innerText().catch(() => '');
  await sp.screenshot({ path: path.join(shotsDir, '01b-sidepanel-provider-menu.png') });
  check(
    '后端菜单包含多个本地模型与云端 API',
    ['SenseVoice-Small', 'Paraformer-zh-small', 'Whisper-tiny', 'Whisper-base', 'Groq Whisper', '硅基流动 SenseVoice', '自定义（OpenAI 兼容）', 'GitHub · 免费 AI API 合集'].every(
      (n) => providerMenuText.includes(n),
    ) && !providerMenuText.includes('OpenAI 语音转写'),
    providerMenuText.replace(/\s+/g, ' ').slice(0, 220),
  );
  await sp.locator('.sp-overlay').click({ position: { x: 6, y: 6 } });
  await sleep(150);

  // 识别模式菜单：侧边栏顶栏可切换三档并持久化
  await sp.locator('.sp-pill').nth(2).click();
  await sleep(250);
  const modeMenuText = await sp.locator('.sp-pop.sp-menu').innerText().catch(() => '');
  await sp.screenshot({ path: path.join(shotsDir, '01c-sidepanel-mode-menu.png') });
  check(
    '侧边栏识别模式菜单包含三档及说明',
    ['极速', '均衡', '准确', '整段重识别'].every((n) => modeMenuText.includes(n)),
    modeMenuText.replace(/\s+/g, ' ').slice(0, 160),
  );
  await sp.locator('.sp-pop.sp-menu .menu-item').nth(2).click();
  await sleep(200);
  const modeAfter = await sp.evaluate(async () => (await chrome.storage.local.get('settings')).settings?.mode);
  const modePillText = (await sp.locator('.sp-pill').nth(2).innerText()).trim();
  check(
    '侧边栏切换识别模式为「准确」并写入设置',
    modeAfter === 'accurate' && modePillText === '准确',
    `mode=${modeAfter} pill=${modePillText}`,
  );
  await sp.locator('.sp-pill').nth(2).click();
  await sleep(200);
  await sp.locator('.sp-pop.sp-menu .menu-item').nth(1).click();
  await sleep(200);
  const modeRestored = await sp.evaluate(async () => (await chrome.storage.local.get('settings')).settings?.mode);
  const modePillRestored = (await sp.locator('.sp-pill').nth(2).innerText()).trim();
  check(
    '侧边栏切回识别模式「均衡」',
    modeRestored === 'balanced' && modePillRestored === '均衡',
    `mode=${modeRestored} pill=${modePillRestored}`,
  );

  const getStatus = () => sp.evaluate(() => document.querySelector('[data-status]')?.getAttribute('data-status') || '');
  const getProgressText = () => sp.evaluate(() => document.querySelector('.sp-status-line')?.textContent || '');
  const getLines = () => sp.evaluate(() => Array.from(document.querySelectorAll('.sp-line')).map((el) => el.textContent || ''));

  // ---------- 点击开始 ----------
  log('clicking power (start)...');
  await sp.locator('.sp-power').click();

  const t0 = Date.now();
  let lastLog = 0;
  let running = false;
  while (Date.now() - t0 < 420000) {
    const st = await getStatus();
    if (st === 'running') {
      running = true;
      break;
    }
    if (st === 'error') {
      const err = await sp.evaluate(() => document.querySelector('.sp-empty-error')?.textContent || '');
      log('status=error:', err);
      break;
    }
    if (Date.now() - lastLog > 3000) {
      lastLog = Date.now();
      log(`status=${st} ${(await getProgressText()).slice(0, 80)}`);
    }
    await sleep(400);
  }
  check('会话进入 running 状态', running, `elapsed=${Math.round((Date.now() - t0) / 1000)}s`);
  log('pages now:', JSON.stringify(ctx.pages().map((p) => p.url())));
  if (running) await sp.screenshot({ path: path.join(shotsDir, '02-sidepanel-running.png') });

  // 等待出现定稿字幕
  let lines = [];
  if (running) {
    const t1 = Date.now();
    while (Date.now() - t1 < 90000) {
      lines = (await getLines()).filter((x) => x.trim().length > 0);
      if (lines.length >= 1) break;
      await sleep(500);
    }
  }
  results.lines = lines;
  log('lines:', JSON.stringify(lines));
  check('识别出至少一条定稿字幕', lines.length >= 1);
  check('字幕为中文内容', lines.some((l) => /[\u4e00-\u9fff]/.test(l)), lines[0] || '');

  // 自动保存：会话中按 4s 节流写入一次，停止收尾时再写一次。
  // 自动化的侧边栏页是后台标签，Chrome 会对隐藏页定时器做节流，所以最多等 15s。
  let autoSaved = false;
  {
    const tAuto = Date.now();
    while (Date.now() - tAuto < 15000) {
      const calls = await sp.evaluate(() => window.__tsDlCalls || []);
      if (calls.length >= 1 && (await getStatus()) === 'running') {
        autoSaved = true;
        break;
      }
      await sleep(300);
    }
    check('会话进行中已触发自动保存（节流写入）', autoSaved, `waited=${Math.round((Date.now() - tAuto) / 1000)}s`);
  }

  // ---------- 静音切换（会话级：不改全局默认） ----------
  if (running) {
    await sp.locator('.sp-play').click();
    await sleep(500);
    const muted = await sp.evaluate(async (tabId) => {
      const s = (await chrome.storage.local.get('settings')).settings;
      const banner = document.querySelector('.sp-status-line')?.textContent || '';
      const btn = document.querySelector('.sp-play');
      const q = await chrome.runtime.sendMessage({ type: 'session.query', tabId });
      const snap = q?.session ? await chrome.runtime.sendMessage({ type: 'transcript.snapshot', sessionId: q.session.sessionId }) : null;
      return {
        playOriginal: s?.playOriginal,
        banner,
        pressed: btn?.getAttribute('aria-pressed'),
        on: !!btn?.classList.contains('on'),
        snapPlay: snap?.playOriginal,
      };
    }, audioTab.id);
    check(
      '点击播放原声 → 本会话静音（不写全局设置，保留新会话默认值）',
      muted.playOriginal === true && muted.pressed === 'false' && muted.on === false && muted.snapPlay === false,
      JSON.stringify(muted),
    );
    check('静音提示文案 “已静音，转写继续”', muted.banner.includes('已静音，转写继续'), muted.banner);
    await sp.screenshot({ path: path.join(shotsDir, '03-sidepanel-muted.png') });

    const before = lines.length;
    const t2 = Date.now();
    while (Date.now() - t2 < 20000) {
      lines = (await getLines()).filter((x) => x.trim().length > 0);
      if (lines.length > before) break;
      await sleep(500);
    }
    check('静音后转写继续（定稿行数增加）', lines.length > before, `${before} -> ${lines.length}`);

    await sp.locator('.sp-play').click();
    await sleep(400);
    const unmuted = await sp.evaluate(async () => {
      const s = (await chrome.storage.local.get('settings')).settings;
      const btn = document.querySelector('.sp-play');
      return { playOriginal: s?.playOriginal, pressed: btn?.getAttribute('aria-pressed'), on: !!btn?.classList.contains('on') };
    });
    check(
      '再次点击恢复本会话播放原声（仍不改全局默认）',
      unmuted.playOriginal === true && unmuted.pressed === 'true' && unmuted.on === true,
      JSON.stringify(unmuted),
    );
    results.lines = lines;
  }

  // ---------- 外观弹层 ----------
  await sp.locator('button[title="外观"]').click();
  await sp.waitForSelector('.ap');
  await sp.screenshot({ path: path.join(shotsDir, '04-sidepanel-appearance.png') });
  await sp.locator('.ap-swatch').nth(1).click(); // 白底
  await sleep(300);
  const apState = await sp.evaluate(async () => {
    const s = (await chrome.storage.local.get('settings')).settings;
    return { bg: document.querySelector('.sp')?.style.getPropertyValue('--ts-bg'), background: s?.appearance?.background, lowWarn: !!document.querySelector('.ap-warn') };
  });
  log('appearance:', JSON.stringify(apState));
  check('外观底色即时生效（--ts-bg=#FFFFFF）', apState.bg?.toLowerCase() === '#ffffff', String(apState.bg));
  check('白底白字触发低对比提示', apState.lowWarn === true);
  // 一键切高对比
  await sp.locator('.ap-warn button').click();
  await sleep(300);
  const fixed = await sp.evaluate(async () => (await chrome.storage.local.get('settings')).settings?.appearance);
  check('一键切换为高对比（白底黑字）', fixed?.textColor === 'black', JSON.stringify(fixed));
  // 还原黑底白字
  await sp.locator('.ap-swatch').nth(2).click();
  await sp.locator('.ap-swatch').nth(1).evaluate(() => {}); // noop
  await sp.evaluate(async () => {
    const got = await chrome.storage.local.get('settings');
    const s = got.settings;
    s.appearance = { background: 'black', font: 'pixel', textColor: 'white', fontSize: 24 };
    s.playOriginal = true;
    await chrome.storage.local.set({ settings: s });
  });
  await sp.locator('.ap-head button').click();
  await sleep(300);

  // ---------- 停止 ----------
  const stopAt = Date.now();
  await sp.locator('.sp-power').click();
  const t3 = Date.now();
  let stopped = false;
  while (Date.now() - t3 < 30000) {
    if ((await getStatus()) === 'idle') {
      stopped = true;
      break;
    }
    await sleep(300);
  }
  check('点击电源键停止，返回 idle', stopped);
  await sleep(800);
  await sp.screenshot({ path: path.join(shotsDir, '05-sidepanel-stopped.png') });

  // ---------- 校验自动保存的 TXT ----------
  const dls = await sp.evaluate(async () => {
    const list = await chrome.downloads.search({ orderBy: ['-startTime'], limit: 5 });
    return list.map((d) => ({ filename: d.filename, state: d.state, exists: d.exists, error: d.error, mime: d.mime }));
  });
  log('downloads:', JSON.stringify(dls));
  const dlCalls = await sp.evaluate(() => window.__tsDlCalls || []);
  log('downloads.download calls:', JSON.stringify(dlCalls));
  const callsBeforeStop = dlCalls.filter((c) => c.t < stopAt);
  check(
    '会话进行中已自动保存（节流写入），停止收尾再写一次',
    callsBeforeStop.length >= 1 && dlCalls.length > callsBeforeStop.length,
    JSON.stringify(dlCalls.map((c) => new Date(c.t).toISOString().slice(11, 19))),
  );
  const today = new Date();
  const ymd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const expectedName = `转写/转写-${TITLE}-${ymd}.txt`;
  check(
    '保存文件名符合模板 转写-{标题}-{日期}.txt 且位于「转写」目录',
    dlCalls.some((c) => c.filename === expectedName),
    JSON.stringify(dlCalls.map((c) => c.filename)),
  );
  const existing = dls.filter((d) => d.exists && fs.existsSync(d.filename));
  const withText = existing
    .map((d) => ({ path: d.filename, content: fs.readFileSync(d.filename, 'utf8') }))
    .filter((x) => /[\u4e00-\u9fff]/.test(x.content));
  const saved = withText[0];
  check('已通过 chrome.downloads 写入 TXT（含中文内容）', !!saved, saved ? saved.path : 'none');
  if (saved) {
    const content = saved.content;
    log('saved content:\n' + content);
    check('TXT 无时间戳', !/\b\d{1,2}:\d{2}(:\d{2})?\b/.test(content));
  }

  check('页面无未捕获异常', pageErrors.length === 0, pageErrors.join(' | '));
  check('UI 上有定稿字幕（DOM）', (await sp.locator('.sp-line').count()) >= 1);

  // ---------- 边界 1：关闭侧边栏页 → 自动停止并释放 Offscreen ----------
  const waitStatus = async (page, want, ms) => {
    const t = Date.now();
    while (Date.now() - t < ms) {
      const st = await page.evaluate(() => document.querySelector('[data-status]')?.getAttribute('data-status') || '');
      if (st === want) return true;
      await sleep(300);
    }
    return false;
  };
  const sp2 = await ctx.newPage();
  await sp2.goto(`chrome-extension://${extId}/sidepanel/index.html?tabId=${audioTab.id}`, { waitUntil: 'load' });
  await sp2.waitForSelector('.sp-power');
  await sp2.locator('.sp-power').click();
  const running2 = await waitStatus(sp2, 'running', 30000);
  check('再次启动会话进入 running', running2);
  if (running2) {
    // 真实侧边栏面板只会在其所属标签页处于活跃状态时被用户关闭；测试里面板是独立页面，先把目标标签页置为活跃
    await sw.evaluate(async (id) => {
      await chrome.tabs.update(id, { active: true });
    }, audioTab.id);
    await sleep(200);
    await sp2.close();
    await sleep(2500);
    const afterClose = await sw.evaluate(async () => {
      const s = await chrome.storage.session.get('tabscribe.sessions');
      const map = s['tabscribe.sessions'] || {};
      const ctxs = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      return { hasSession: Object.keys(map).length > 0, offscreen: ctxs.length };
    });
    check('关闭侧边栏页后自动停止并释放 Offscreen', !afterClose.hasSession && afterClose.offscreen === 0, JSON.stringify(afterClose));
  }

  // ---------- 边界 2：被采集标签页跳转 → 自动停止 ----------
  await audioPage.goto(`http://127.0.0.1:${PORT}/moved`, { waitUntil: 'domcontentloaded' });
  // 等一会让 SW 的 tabs.onUpdated 生效
  await sleep(1500);
  const sp3 = await ctx.newPage();
  await sp3.goto(`chrome-extension://${extId}/sidepanel/index.html?tabId=${audioTab.id}`, { waitUntil: 'load' });
  await sp3.waitForSelector('.sp-power');
  await sp3.locator('.sp-power').click();
  const running3 = await waitStatus(sp3, 'running', 30000);
  check('跳转前重新启动会话进入 running', running3);
  if (running3) {
    await audioPage.goto(`http://127.0.0.1:${PORT}/?again=1`, { waitUntil: 'domcontentloaded' });
    const backIdle = await waitStatus(sp3, 'idle', 12000);
    check('被采集标签页跳转后会话自动停止（UI 回 idle）', backIdle);
    const swState = await sw.evaluate(async () => {
      const s = await chrome.storage.session.get('tabscribe.sessions');
      const map = s['tabscribe.sessions'] || {};
      const ctxs = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      return { hasSession: Object.keys(map).length > 0, offscreen: ctxs.length };
    });
    check('标签页跳转后 SW 会话与 Offscreen 已清理', !swState.hasSession && swState.offscreen === 0, JSON.stringify(swState));
  }
  await sp3.close().catch(() => {});

  // ---------- 多标签页并行转写（多开） ----------
  log('multi-session: preparing two audio tabs...');
  const audioPageB = await ctx.newPage();
  // 与 A 页使用同一标题（同名标签页），顺便验证并行会话的自动保存文件名自动避让
  await audioPageB.goto(`http://127.0.0.1:${PORT}/?multi=b`, { waitUntil: 'load' });
  const tabList = await sw.evaluate(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url || '' })));
  const tabIdA = tabList.find((t) => t.url.startsWith(`http://127.0.0.1:${PORT}`) && !t.url.includes('multi=b'))?.id;
  const tabIdB = tabList.find((t) => t.url.includes('multi=b'))?.id;
  log('multi-session tabs:', JSON.stringify({ tabIdA, tabIdB }));
  if (tabIdA !== undefined && tabIdB !== undefined) {
    const getLinesOf = (page) =>
      page.evaluate(() => Array.from(document.querySelectorAll('.sp-line')).map((el) => el.textContent || ''));

    // 标签页 A：先跑起来
    const spA = await ctx.newPage();
    await spA.goto(`chrome-extension://${extId}/sidepanel/index.html?tabId=${tabIdA}`, { waitUntil: 'load' });
    await spA.waitForSelector('.sp-power');
    await spA.locator('.sp-power').click();
    const aRunning = await waitStatus(spA, 'running', 60000);
    check('多开：标签页 A 会话进入 running', aRunning);

    // 标签页 B：新面板应独立空闲、不弹「切换标签页？」询问，也不影响 A
    const spB = await ctx.newPage();
    await spB.goto(`chrome-extension://${extId}/sidepanel/index.html?tabId=${tabIdB}`, { waitUntil: 'load' });
    await spB.waitForSelector('.sp-power');
    await sleep(700);
    const bInit = await spB.evaluate(() => ({
      status: document.querySelector('[data-status]')?.getAttribute('data-status') || '',
      modal: !!document.querySelector('.ts-modal'),
    }));
    check('多开：新标签页面板独立空闲且不弹切换询问', bInit.status === 'idle' && !bInit.modal, JSON.stringify(bInit));
    await spB.locator('.sp-power').click();
    const bRunning = await waitStatus(spB, 'running', 90000);
    const aStillRunning = await waitStatus(spA, 'running', 3000);
    check('多开：标签页 B 开始后与 A 同时 running', bRunning && aStillRunning, JSON.stringify({ bRunning, aStillRunning }));

    const dual = await sw.evaluate(async () => {
      const s = await chrome.storage.session.get('tabscribe.sessions');
      return Object.values(s['tabscribe.sessions'] || {}).map((x) => ({ tabId: x.tabId, kind: x.kind }));
    });
    check(
      '多开：会话表同时存在 A、B 两个独立会话',
      dual.length === 2 && dual.some((d) => d.tabId === tabIdA) && dual.some((d) => d.tabId === tabIdB),
      JSON.stringify(dual),
    );

    const fileBases = await sw.evaluate(async () => {
      const s = await chrome.storage.session.get('tabscribe.sessions');
      return Object.values(s['tabscribe.sessions'] || {}).map((x) => ({
        tabId: x.tabId,
        fileBase: x.fileBase,
        mode: x.mode,
        language: x.language,
      }));
    });
    const fbA = fileBases.find((x) => x.tabId === tabIdA)?.fileBase || '';
    const fbB = fileBases.find((x) => x.tabId === tabIdB)?.fileBase || '';
    check(
      '隔离：同名标签页并行会话自动分配不冲突的保存文件名（-2）',
      !!fbA && !!fbB && fbA !== fbB && fbB.endsWith('-2'),
      JSON.stringify({ fbA, fbB }),
    );

    let linesA = [];
    let linesB = [];
    {
      const t = Date.now();
      while (Date.now() - t < 120000) {
        linesA = (await getLinesOf(spA)).filter((x) => x.trim());
        linesB = (await getLinesOf(spB)).filter((x) => x.trim());
        if (linesA.length >= 1 && linesB.length >= 1) break;
        await sleep(600);
      }
    }
    check(
      '多开：两个标签页同时识别出中文定稿',
      linesA.length >= 1 &&
        linesB.length >= 1 &&
        linesA.some((x) => /[\u4e00-\u9fff]/.test(x)) &&
        linesB.some((x) => /[\u4e00-\u9fff]/.test(x)),
      `A=${JSON.stringify(linesA.slice(0, 1))} B=${JSON.stringify(linesB.slice(0, 1))}`,
    );

    const probePanel = (page, tabId) =>
      page.evaluate(async (tid) => {
        const s = (await chrome.storage.local.get('settings')).settings;
        const btn = document.querySelector('.sp-play');
        const pillMode = document.querySelector('.sp-pill-mode span')?.textContent || '';
        const status = document.querySelector('[data-status]')?.getAttribute('data-status') || '';
        const q = await chrome.runtime.sendMessage({ type: 'session.query', tabId: tid });
        const snap = q?.session
          ? await chrome.runtime.sendMessage({ type: 'transcript.snapshot', sessionId: q.session.sessionId })
          : null;
        return {
          status,
          modePill: pillMode,
          pressed: btn?.getAttribute('aria-pressed'),
          on: !!btn?.classList.contains('on'),
          snapPlay: snap?.playOriginal,
          globalPlay: s?.playOriginal,
          globalMode: s?.mode,
        };
      }, tabId);

    // 隔离 1：只静音 B，不影响 A 与全局默认
    const isoBefore = { a: await probePanel(spA, tabIdA), b: await probePanel(spB, tabIdB) };
    await spB.locator('.sp-play').click();
    await sleep(600);
    const isoMutedB = await probePanel(spB, tabIdB);
    const isoAfterA = await probePanel(spA, tabIdA);
    check(
      '隔离：静音 B 只作用于 B 会话，A 的按钮/会话状态与全局默认不变',
      isoBefore.b.pressed === 'true' &&
        isoMutedB.pressed === 'false' &&
        isoMutedB.snapPlay === false &&
        isoAfterA.pressed === 'true' &&
        isoAfterA.snapPlay === true &&
        isoMutedB.globalPlay === true &&
        isoAfterA.globalPlay === true,
      JSON.stringify({ isoBefore, isoMutedB, isoAfterA }),
    );
    await spB.locator('.sp-play').click();
    await sleep(400);

    // 隔离 2：B 会话中切换模式只写全局默认（下次生效），不改变 A/B 正在运行的会话与胶囊显示
    await spB.locator('.sp-pill-mode').click();
    await spB.locator('.sp-menu [data-mode="accurate"]').click();
    await sleep(600);
    const isoModeB = await probePanel(spB, tabIdB);
    const isoModeA = await probePanel(spA, tabIdA);
    check(
      '隔离：B 切换识别模式不改变 A 的运行中会话与胶囊，B 当前会话胶囊也保持启动时模式',
      isoModeB.globalMode === 'accurate' &&
        isoModeA.modePill === '均衡' &&
        isoModeB.modePill === '均衡' &&
        isoModeA.status === 'running' &&
        isoModeB.status === 'running',
      JSON.stringify({ isoModeA, isoModeB }),
    );
    // 还原全局模式默认值
    await sw.evaluate(async () => {
      const got = await chrome.storage.local.get('settings');
      got.settings.mode = 'balanced';
      await chrome.storage.local.set({ settings: got.settings });
    });
    await sleep(300);

    // 只停止 A：B 应继续运行，Offscreen 保留
    await spA.locator('.sp-power').click();
    const aStopped = await waitStatus(spA, 'idle', 30000);
    await sleep(1200);
    const bStill = await spB.evaluate(() => document.querySelector('[data-status]')?.getAttribute('data-status') || '');
    const afterA = await sw.evaluate(async () => {
      const s = await chrome.storage.session.get('tabscribe.sessions');
      const list = Object.values(s['tabscribe.sessions'] || {});
      const ctxs = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      return { count: list.length, tabs: list.map((x) => x.tabId), offscreen: ctxs.length };
    });
    check(
      '多开：停止 A 后 B 保持 running，只清理 A 的会话（Offscreen 保留）',
      aStopped && bStill === 'running' && afterA.count === 1 && afterA.tabs.includes(tabIdB) && afterA.offscreen === 1,
      JSON.stringify({ aStopped, bStill, afterA }),
    );

    // 停止 B：全部结束，释放 Offscreen
    await spB.locator('.sp-power').click();
    const bStopped = await waitStatus(spB, 'idle', 30000);
    await sleep(1500);
    const afterB = await sw.evaluate(async () => {
      const s = await chrome.storage.session.get('tabscribe.sessions');
      const list = Object.values(s['tabscribe.sessions'] || {});
      const ctxs = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      return { count: list.length, offscreen: ctxs.length };
    });
    check('多开：停止 B 后全部会话结束并释放 Offscreen', bStopped && afterB.count === 0 && afterB.offscreen === 0, JSON.stringify({ bStopped, afterB }));

    // 并发上限校验：占位 3 个本地会话后，第 4 个本地会话应在启动采集前被拒绝
    await sw.evaluate(async () => {
      const fake = {};
      for (let i = 0; i < 3; i++) {
        fake[`fake-${i}`] = {
          sessionId: `fake-${i}`,
          tabId: 990000 + i,
          tabTitle: 'fake',
          startedAt: Date.now(),
          providerId: 'local.sensevoice',
          kind: 'local',
        };
      }
      await chrome.storage.session.set({ 'tabscribe.sessions': fake });
    });
    const limitResp = await spB.evaluate(
      async (tabId) =>
        await chrome.runtime.sendMessage({ type: 'session.start', tabId, streamId: 'fake-stream', tabTitle: 'limit', tabUrl: 'http://127.0.0.1/' }),
      tabIdB,
    );
    check(
      '多开：本地会话达到上限（3）时第 4 个被拒绝并提示',
      limitResp && limitResp.ok === false && limitResp.errorCode === 'LOCAL_SESSION_LIMIT',
      JSON.stringify(limitResp),
    );
    await sw.evaluate(async () => {
      await chrome.storage.session.remove('tabscribe.sessions');
    });

    await spA.close().catch(() => {});
    await spB.close().catch(() => {});
    await audioPageB.close().catch(() => {});
  } else {
    check('多开：找到两个测试标签页', false, JSON.stringify(tabList));
  }

  fs.writeFileSync(path.join(root, 'tests', 'e2e-result.json'), JSON.stringify(results, null, 2));
  await ctx.close().catch(() => {});
  server.close();
  log(results.ok ? 'ALL CHECKS PASSED' : 'SOME CHECKS FAILED');
  process.exit(results.ok ? 0 : 1);
}

main().catch((e) => {
  console.error('[e2e] fatal:', e);
  process.exit(1);
});
