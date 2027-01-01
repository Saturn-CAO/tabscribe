// 构建收尾：拷贝 manifest.json；校验关键产物存在。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');

fs.mkdirSync(dist, { recursive: true });
fs.copyFileSync(path.join(root, 'manifest.json'), path.join(dist, 'manifest.json'));

const required = [
  'manifest.json',
  'background/service-worker.js',
  'offscreen/index.html',
  'offscreen/asr.worker.js',
  'sidepanel/index.html',
  'onboarding/index.html',
  'options/index.html',
  'audio/pcm-worklet.js',
  'wasm/sherpa/sherpa-onnx-wasm-main-vad-asr.wasm',
  'wasm/sherpa/sherpa-onnx-vad.js',
  'wasm/sherpa/silero_vad.onnx',
  'fonts/fusion-pixel-12px-zh_hans.woff2',
  'fonts/FusionPixel-LICENSE-OFL.txt',
  'models/catalog.json',
];

const missing = required.filter((f) => !fs.existsSync(path.join(dist, f)));
if (missing.length) {
  console.error('[copy-static] 缺少构建产物：\n  ' + missing.join('\n  '));
  process.exit(1);
}
console.log(`[copy-static] manifest 已拷贝；${required.length} 项关键产物齐全。`);
