# Edge 加载项商店提交资料（v0.1.1）

本目录放 Microsoft Edge Add-ons（Partner Center）提交所需的素材与可直接复制的文案。

## 1. 上传文件一览

| 字段 | 文件 | 规格 |
|---|---|---|
| 扩展包（Package） | `release/TabScribe-v0.1.1-edge-store-upload.zip` | **zip 根目录直接含 `manifest.json`**（与 GitHub Releases 那个带顶层文件夹的 zip 不同，商店只能用这一份） |
| 扩展徽标（Logo） | `docs/store/logo-300.png` | 300×300 PNG（1:1） |
| 截图 1 | `docs/store/screenshots/01-onboarding-welcome.png` | 1280×800 PNG（引导页 · 欢迎） |
| 截图 2 | `docs/store/screenshots/02-onboarding-backend.png` | 1280×800 PNG（引导页 · 选择识别方式） |
| 截图 3 | `docs/store/screenshots/03-options-backend.png` | 1280×800 PNG（设置页 · 识别后端） |
| 截图 4 | `docs/store/screenshots/04-options-appearance.png` | 1280×800 PNG（设置页 · 外观） |

> 截图需为 640×480 或 1280×800 PNG；最多 6 张；可选的小促销磁贴 440×280、大促销磁贴 1400×560 未提供（选填）。
> `release/` 在 `.gitignore` 中，zip 只存在本机；需要重新生成见第 6 节。

> **语言列表由扩展包决定**：Store listings 能选哪些语言，取决于 zip 里 `_locales/` 有哪些语言目录、以及 `manifest.json` 的 `name` / `description` 是否用 `__MSG_*__` 占位符并带 `default_locale`。v0.1.1 已加入 `_locales/zh_CN` 与 `_locales/en`（`default_locale: zh_CN`），上传后 Store listings 会出现 **中文（简体）** 与 **English (United States)** 两行，可分别填写文案（中文见第 3 节，英文见 `listing-en-US.md`）。若仍只显示 English (United States)，说明上传的还是旧包或旧提交，需要在 **Packages** 重新上传 v0.1.1 的 zip。

## 2. 提交流程

1. 用**个人 Microsoft 账号**（Outlook / Hotmail / Live，不能用工作/学校账号）登录 Partner Center 并注册 **Microsoft Edge 计划**：
   - 打开 **帐户设置 → 计划**（新版 Partner Center 界面叫「计划」，微软文档里的「程序 / Programs」就是它）：https://partner.microsoft.com/dashboard/v2/account-settings/partner-programs （也可点主页「注册计划」卡片）
   - 在「其他程序」列表的 **Microsoft Edge** 卡片点「开始」→ 新标签页打开「帐户信息」注册表单（国家/地区、帐户类型）
   - 国家/地区选中国；帐户类型选 **个人 (Individual)**（免费、验证快；公司账号需企业验证，要几天到几周）；点「下一个」后继续填发布者显示名称（会展示在商店，如 `Saturn-CAO`）、联系人、地址验证、同意协议 → 完成
   - 注册完成后，主页「工作区」会多出 **Edge** 卡片，从这里进开发者仪表板
   - ⚠️ 若点「入门」后又被跳回只有「我的访问权限」的空白主页（2026-11 起部分开发者遇到的 Partner Center 已知问题）：先换 InPrivate 窗口单独用个人账号打开 https://partner.microsoft.com/dashboard/microsoftedge/public/login 再试；仍不行则联系 `ext_dev_support@microsoft.com` 或在 microsoft/MicrosoftEdge-Extensions#905 反馈，需后台开通账号
2. 进入 Edge 工作区 → 点「新建扩展 / Create new extension」，上传扩展包 `TabScribe-v0.1.1-edge-store-upload.zip`（已创建过扩展则在左侧 **Packages / 包** 上传新版本 zip 替换旧包，版本号 0.1.1 高于 0.1.0）
3. 按下文字段填写（Store listings → 简体中文 zh-CN）
4. 保存草稿 → 提交审核（审核一般 1–7 个工作日，结果邮件通知）

## 3. 商店文案（可直接复制）

**扩展名称**（来自 manifest，商店自动读取）：`TabScribe · 标签页语音转文字`

**简短描述**（来自 manifest description，不可在后台单独改；要改需改 manifest 重新打包）：
`只抓单个标签页的声音，在浏览器内或云端流式转成文字；默认原声照常播放，可一键静音但转写继续。`

**类别**：`Productivity`（生产力）

**语言**：包内提供 `zh-CN`（默认）与 `en`；Store listings 里两行分别填写——中文（简体）用本节文案，English (United States) 用 `listing-en-US.md`

**搜索词（最多 7 个，每个 ≤30 字符）**：`语音转文字`、`标签页`、`实时字幕`、`语音识别`、`speech to text`、`transcribe`、`SenseVoice`

**网站 URL**：`https://github.com/Saturn-CAO/tabscribe`
**支持 URL**：`https://github.com/Saturn-CAO/tabscribe/issues`
**隐私政策 URL**：`https://github.com/Saturn-CAO/tabscribe/blob/main/PRIVACY.md`

**详细描述**（≥250 字符，≤10000 字符）：

```
TabScribe 只抓取你点选的那一个浏览器标签页的声音，实时转成文字显示在右侧边栏。不采集系统声音、不占用麦克风，不影响其他软件。

【主要功能】
· 只采当前标签页：点击工具栏图标，在右侧打开当前标签页的专属侧边栏；每个标签页一个独立面板与独立会话，可同时转写多个标签页。
· 本地离线识别：内置 sherpa-onnx 语音识别引擎（WASM，在浏览器内运行），4 个模型可选——SenseVoice-Small（默认，中文效果好、带标点）、Paraformer-zh-small（体积小、速度快）、Whisper-tiny / Whisper-base（多语言）。模型按需下载到本机，扩展包本身不含权重。
· 云端 API 识别（可选）：支持 Groq、硅基流动、自定义 OpenAI 兼容接口，填入自己的 API Key 即可使用，请求不经过任何第三方服务器。
· 原声照常播放：默认保留网页原声，可一键静音当前标签页但转写继续。
· 三档识别模式：极速 / 均衡 / 准确，按场景调整断句速度与准确度。
· 导出：实时字幕可复制、导出 TXT / Markdown；自动保存默认关闭，开启后定时写入下载目录。
· 外观：黑 / 白 / 米白三种底色，可选像素字体。

【隐私】
只采集你主动点选并点击图标开始的那个标签页。选择本地模型时，音频只在本机浏览器内识别、不会上传；选择云端 API 时，音频片段仅发送到你自行选择并配置的厂商。无账号、无遥测、无广告。

【系统要求】
Microsoft Edge / Chrome 138 及以上（Manifest V3）。首次使用本地模型需联网下载权重（SenseVoice 约 228 MB）。
```

## 4. 权限说明（如审核表单询问权限理由，可直接引用）

| 权限 | 理由 |
|---|---|
| `tabCapture` | 仅在你点击工具栏图标并点击「开始」后，采集你点选的当前标签页的声音用于实时转写；不采集系统声音与麦克风 |
| `offscreen` | Manifest V3 Service Worker 不能直接处理音频流，用 Offscreen 文档承载音频播放与识别 Worker |
| `sidePanel` | 显示转写字幕侧边栏 |
| `storage` | 保存扩展设置（后端、语言、模式、外观；云端 API Key 仅存本机） |
| `downloads` | 你开启自动保存或手动导出时，将 TXT / Markdown 写入本机下载目录 |
| `tabs` | 关联点击图标对应的标签页；被采集标签页关闭或跳转时自动停止会话 |
| `hf-mirror.com` / `huggingface.co` / `modelscope.cn` | 下载语音模型权重文件（数据文件，不含可执行代码） |
| `api.groq.com` / `api.siliconflow.cn` | 你选择对应云端识别服务时上传音频片段 |
| 可选权限 `https://*/*`、`http://localhost/*`、`http://127.0.0.1/*` | 你配置「自定义（OpenAI 兼容）」服务地址时，在设置页点「测试连接」按需申请 |

## 5. 给审核员的测试说明（Certification notes，建议填写）

```
您好，TabScribe 无需登录即可测试，测试步骤如下：
1. 安装扩展后会自动打开引导页，点击右下角「开始设置」→ 再点「完成」进入设置页（保持默认 SenseVoice-Small 即可）。
2. 打开任意可以播放声音的网页（例如任意在线视频/电台，或 https://www.w3schools.com/html/html5_audio.asp ），让页面开始播放。
3. 点击浏览器工具栏的 TabScribe 图标，右侧会打开当前标签页的专属侧边栏。
4. 点击侧边栏底部的电源按钮开始。首次启动会从 huggingface.co / hf-mirror.com 下载语音模型（SenseVoice 约 228 MB，需要联网；若 huggingface 无法访问会自动回退 hf-mirror），请等待进度条走完。模型加载完成后数秒内字幕区会出现转写文字。
5. 点击喇叭图标可静音当前标签页而转写继续；再点电源按钮结束会话。
6. 云端识别为可选项，需要用户自备第三方 API Key，非必须测试。
注意：模型权重不随扩展包分发，首次使用必须联网下载；核心推理代码（sherpa-onnx WASM）已打包在扩展内，扩展不加载远程可执行代码。
```

## 6. 后续更新 / 重新生成素材

```powershell
# 1) 构建
npm run build

# 2) 打「商店上传包」（manifest.json 在 zip 根目录）
Compress-Archive -Path dist\* -DestinationPath release\TabScribe-vX.Y.Z-edge-store-upload.zip -Force
```

- 更新版本时先改 `package.json` / `manifest.json` 的版本号（`npm run build` 会把 manifest 拷进 `dist/`）
- 截图：重跑 `node tests/ui-pages.mjs` 后从 `tests/shots/` 取，或用 Playwright 以 1280×800 视口重截；也可用临时脚本生成 logo（300×300，算法同 `scripts/gen-icons.mjs`）
