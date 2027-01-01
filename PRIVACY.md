# TabScribe 隐私政策 / Privacy Policy

最后更新：2027-01-01

TabScribe（标签页语音转文字扩展）以「最小化数据接触」为原则设计：**不收集、不上传任何个人数据**，没有账号、没有遥测、没有统计、没有广告。只有在**你主动启用**云端识别或摘要时，才会把音频/文字稿发往**你在设置里选择的**服务。

## 1. 我们收集哪些数据

**不收集。** 扩展不会把任何数据发送给开发者，也不包含任何分析/崩溃上报/广告 SDK。

## 2. 音频的处理方式

- **本地模型**：音频在浏览器内由 `sherpa-onnx` WASM 引擎识别，**不离开你的设备**，无网络上传。
- **云端 API（用户自行选择并配置时）**：音频被切成小段（16 kHz 单声道 WAV），**直接发送到你本人在设置中配置的厂商地址**（如 Groq、硅基流动，或你填写的任意 OpenAI 兼容端点），并使用**你自己填写的 API Key**。请求不经过任何开发者或第三方服务器。
- **摘要（仅在用户点击生成时）**：只发送**文字稿**（不发送音频）到**你选择的**摘要服务（免费 API 提供的服务，或你自己填写 Key 的服务地址），适用该服务商的隐私政策；不生成摘要时不产生任何网络请求。

## 3. 数据保存在哪里

全部保存在本机浏览器存储中，卸载扩展即随之删除：

- 设置、云端 API Key：`chrome.storage.local`（仅本机）
- 已下载的模型权重：浏览器 OPFS（Origin Private File System）
- 转写文本：默认不保存；仅当你主动复制、导出或开启「自动保存」时写入本机下载目录
- 摘要：默认不保存，仅在内存中展示；仅当你主动复制或导出时写入本机
- 时间戳：仅在内存中记录，用于字幕显示、导出与摘要定位，不上传

## 4. 权限及用途

| 权限 | 用途 |
|---|---|
| `tabCapture` | 采集你点选的标签页的声音（仅在点击图标并开始后） |
| `offscreen` | 在后台文档处理音频流与识别 |
| `sidePanel` | 显示转写侧边栏 |
| `storage` | 保存扩展设置（含云端 Key，仅本机） |
| `downloads` | 你开启自动保存或手动导出时保存 TXT / Markdown |
| `tabs` | 关联图标点击的标签页；标签页关闭 / 跳转时停止对应会话 |
| `hf-mirror.com`、`huggingface.co`、`modelscope.cn` | 下载语音模型权重文件 |
| `api.groq.com`、`api.siliconflow.cn` | 你选择对应云端识别或摘要服务时上传音频片段或发送文字稿 |
| 可选权限（按需申请） | 你配置「自定义（OpenAI 兼容）」识别或摘要服务地址时申请访问该地址 |

## 5. 第三方

- 模型权重从 Hugging Face / hf-mirror / ModelScope 下载时，相关站点会收到常规 HTTP 请求信息（IP、User-Agent），适用其各自隐私政策。
- 使用云端识别时将音频发送至你选择的厂商，适用该厂商的隐私政策。
- 使用摘要时将文字稿发送至你选择的摘要服务，适用该服务商的隐私政策。

## 6. 联系方式

问题或反馈：https://github.com/Saturn-CAO/tabscribe/issues

---

## English summary

TabScribe collects **no** personal data and has no analytics, accounts, or ads. Audio is transcribed **locally** in the browser (WASM) unless you explicitly configure a cloud provider, in which case audio segments are sent **directly to the provider you chose** with **your own API key**. When you generate a summary, only the **transcript text** (never audio) is sent to the summary service you selected. Settings and keys stay in local `chrome.storage`; downloaded model weights stay in OPFS; transcripts and summaries are never saved unless you enable saving or export. Timestamps are kept in memory only. Uninstalling the extension removes all local data.
