// 页面冒烟：引导页 5 步 + 设置页 7 个分组在真实扩展上下文里渲染、交互无异常。
// 运行：node tests/ui-pages.mjs
import { chromium } from 'playwright-core';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const profile = path.join(root, 'tests', '.ui-profile');
const shotsDir = path.join(root, 'tests', 'shots');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[ui ${new Date().toISOString().slice(11, 19)}]`, ...a);

const results = { checks: [], ok: true };
const check = (name, cond, detail = '') => {
  results.checks.push({ name, ok: !!cond, detail });
  if (!cond) results.ok = false;
  log(`${cond ? 'PASS' : 'FAIL'} - ${name}${detail ? ' :: ' + detail : ''}`);
};

async function main() {
  fs.mkdirSync(shotsDir, { recursive: true });
  const ctx = await chromium.launchPersistentContext(profile, {
    headless: true,
    channel: 'chromium',
    viewport: { width: 1100, height: 820 },
    args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--no-first-run', '--mute-audio'],
  });
  let sw = ctx.serviceWorkers()[0];
  if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 20000 });
  const extId = new URL(sw.url()).host;
  log('extension id:', extId);

  const errors = [];
  const hookPage = (p, label) => {
    p.on('pageerror', (e) => {
      errors.push(`${label}: ${e.message}`);
      log(`[pageerror:${label}]`, e.message);
    });
    p.on('console', (m) => {
      if (m.type() === 'error') log(`[console.error:${label}]`, m.text().slice(0, 300));
    });
  };

  // ---------- 引导页：安装后自动打开 ----------
  let ob = ctx.pages().find((p) => p.url().includes('onboarding'));
  if (!ob) {
    await sleep(800);
    ob = ctx.pages().find((p) => p.url().includes('onboarding'));
  }
  if (!ob) {
    ob = await ctx.newPage();
    await ob.goto(`chrome-extension://${extId}/onboarding/index.html`, { waitUntil: 'load' });
  }
  hookPage(ob, 'onboarding');
  await ob.waitForSelector('.ob-page', { timeout: 10000 });
  await ob.waitForSelector('.ob-dot', { timeout: 10000 }).catch(() => {});
  await sleep(400);
  check('引导页第 1 步（欢迎）渲染', (await ob.locator('.ob-title').innerText()).length > 0);
  await ob.screenshot({ path: path.join(shotsDir, '10-onboarding-1-welcome.png') });

  const totalSteps = await ob.locator('.ob-dot').count();
  check('引导页共 5 步', totalSteps === 5, `dots=${totalSteps}`);

  const seenTitles = [];
  for (let i = 0; i < totalSteps - 1; i++) {
    await ob.locator('.ob-footer .btn.primary').click();
    await sleep(500);
    const title = await ob.locator('.ob-title').first().innerText().catch(() => '');
    seenTitles.push(title);
    if (i === 0) await ob.screenshot({ path: path.join(shotsDir, '11-onboarding-2-backend.png') });
    if (i === 1) await ob.screenshot({ path: path.join(shotsDir, '12-onboarding-3-hardware.png') });
    if (i === 2) await ob.screenshot({ path: path.join(shotsDir, '13-onboarding-4-defaults.png') });
    if (i === 3) await ob.screenshot({ path: path.join(shotsDir, '14-onboarding-5-done.png') });
  }
  log('onboarding step titles:', JSON.stringify(seenTitles));
  check('引导页后续 4 步均有标题', seenTitles.filter((t) => t.trim().length > 0).length === 4);

  // 第 5 步点击“完成” → 写 onboardingDone 并关闭页面自身
  const doneBtn = ob.locator('.ob-footer .btn.primary');
  await doneBtn.click();
  await sleep(800);
  const onboardingDone = await sw.evaluate(async () => {
    const got = await chrome.storage.local.get('settings');
    return !!(got.settings && got.settings.onboardingDone);
  });
  check('引导页完成后写入 onboardingDone', onboardingDone);

  // ---------- 设置页：7 个分组 ----------
  const op = await ctx.newPage();
  hookPage(op, 'options');
  await op.goto(`chrome-extension://${extId}/options/index.html`, { waitUntil: 'load' });
  await op.waitForSelector('.op-shell', { timeout: 10000 });
  await sleep(300);
  const navCount = await op.locator('.op-nav-btn').count();
  check('设置页左侧 7 个分组', navCount === 7, `nav=${navCount}`);
  await op.screenshot({ path: path.join(shotsDir, '20-options-backend.png') });

  // 识别后端页：多个本地模型 + 云端 API 配置
  const backendText = await op.locator('.op-main').innerText();
  check(
    '本地模型列表包含多个模型',
    ['SenseVoice-Small', 'Paraformer-zh-small', 'Whisper-tiny', 'Whisper-base'].every((n) => backendText.includes(n)),
  );
  check(
    '云端模型只列每日/长期免费服务，且含 GitHub 合集',
    ['Groq Whisper', '硅基流动 SenseVoice', '自定义（OpenAI 兼容）', 'GitHub · 免费 AI API 合集'].every((n) => backendText.includes(n)) &&
      !['OpenAI 语音转写', '阿里云百炼', 'Deepgram', '讯飞开放平台', '火山引擎'].some((n) => backendText.includes(n)),
  );
  check(
    '云端 API 区可配置（不再是「即将支持」）',
    ['Groq Whisper', '硅基流动 SenseVoice', '自定义（OpenAI 兼容）', '测试连接'].every((n) => backendText.includes(n)) &&
      !backendText.includes('即将支持'),
  );
  check(
    '摘要后端区包含免费接口与自备 Key 选项',
    ['摘要后端', '免费公共接口（无需 Key）', 'Groq（每天有免费额度）', '硅基流动（含免费模型）', '自定义（OpenAI 兼容对话接口）'].every((n) =>
      backendText.includes(n),
    ),
  );
  const keyInputs = op.locator('input[type="password"]');
  check(
    '识别与摘要后端均有 API Key 输入框（云端 3 + 摘要 4）',
    (await keyInputs.count()) === 7,
    `count=${await keyInputs.count()}`,
  );
  await keyInputs.first().fill('sk-ui-test-key');
  await sleep(350);
  const cloudSaved = await sw.evaluate(async () => (await chrome.storage.local.get('settings')).settings?.cloud?.['cloud.groq']?.apiKey);
  check('填写云端 API Key 即时保存到 storage', cloudSaved === 'sk-ui-test-key', String(cloudSaved));
  await keyInputs.first().fill('');
  await sleep(300);
  await op.locator('.cloud-list').last().scrollIntoViewIfNeeded().catch(() => {});
  await op.screenshot({ path: path.join(shotsDir, '20b-options-cloud.png') });

  const navNames = [];
  for (let i = 0; i < navCount; i++) {
    await op.locator('.op-nav-btn').nth(i).click();
    await sleep(250);
    const cur = await op.locator('.op-nav-btn').nth(i).getAttribute('aria-current');
    navNames.push(cur);
    if (i === 2) await op.screenshot({ path: path.join(shotsDir, '21-options-save.png') });
    if (i === 3) await op.screenshot({ path: path.join(shotsDir, '22-options-appearance.png') });
    if (i === 4) await op.screenshot({ path: path.join(shotsDir, '23-options-privacy.png') });
    if (i === 5) await op.screenshot({ path: path.join(shotsDir, '24-options-diag.png') });
  }
  check('设置页 7 个分组均可切换', navNames.every((v) => v === 'page' || v === 'true'), JSON.stringify(navNames));

  // 在“默认行为”里切换语言、在“保存”里改目录，验证持久化
  await op.locator('.op-nav-btn').nth(1).click();
  await sleep(200);
  const langSel = op.locator('select').first();
  if (await langSel.count()) {
    await langSel.selectOption('en');
    await sleep(300);
    const lang = await sw.evaluate(async () => (await chrome.storage.local.get('settings')).settings?.language);
    check('设置页切换语言写入 storage', lang === 'en', String(lang));
    await langSel.selectOption('zh');
    await sleep(200);
  } else {
    check('设置页存在语言下拉', false, '未找到 select');
  }

  check('页面无未捕获异常', errors.length === 0, errors.join(' | '));

  fs.writeFileSync(path.join(root, 'tests', 'ui-result.json'), JSON.stringify(results, null, 2));
  await ctx.close().catch(() => {});
  log(results.ok ? 'ALL UI CHECKS PASSED' : 'SOME UI CHECKS FAILED');
  process.exit(results.ok ? 0 : 1);
}

main().catch((e) => {
  console.error('[ui] fatal:', e);
  process.exit(1);
});
