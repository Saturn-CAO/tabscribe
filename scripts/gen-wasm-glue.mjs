// 按模型清单生成每个本地模型专用的 sherpa-onnx wasm 胶水脚本：
// 上游预处理的胶水把 .data 的文件清单与偏移写死在 loadPackage(...) 里，
// 这里把该清单替换为「catalog 中各文件按顺序 + 内置 silero_vad.onnx」的等长布局，
// 运行时由 model-store 按同一布局拼接 OPFS 文件，得到唯一的 Blob URL 交给 locateFile('.data')。
// 输出：dist/wasm/sherpa/engine-<providerId>.js（在 npm run build 末尾执行）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalogPath = path.join(root, 'public/models/catalog.json');
const baseGluePath = path.join(root, 'public/wasm/sherpa/sherpa-onnx-wasm-main-vad-asr.js');
const sileroPath = path.join(root, 'public/wasm/sherpa/silero_vad.onnx');
const outDir = path.join(root, 'dist/wasm/sherpa');

const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
const baseGlue = fs.readFileSync(baseGluePath, 'utf8');
const sileroSize = fs.statSync(sileroPath).size;
const LOAD_PACKAGE_RE = /loadPackage\(\{files:\[[^\]]*\],remote_package_size:\d+\}\)/;
if (!LOAD_PACKAGE_RE.test(baseGlue)) {
  console.error('[gen-wasm-glue] 未在胶水脚本中找到 loadPackage 清单，无法生成模型变体');
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });
let count = 0;
for (const p of catalog.providers ?? []) {
  if (p.kind !== 'local' || !String(p.engine || '').startsWith('sherpa-onnx-')) continue;
  const files = p.files ?? [];
  if (files.length === 0) continue;
  let offset = 0;
  const entries = [];
  for (const f of files) {
    const name = f.enginePath || `/${f.path}`;
    entries.push(`{filename:${JSON.stringify(name)},start:${offset},end:${offset + f.size}}`);
    offset += f.size;
  }
  entries.push(`{filename:"/silero_vad.onnx",start:${offset},end:${offset + sileroSize}}`);
  offset += sileroSize;
  const replacement = `loadPackage({files:[${entries.join(',')}],remote_package_size:${offset}})`;
  const patched = baseGlue.replace(LOAD_PACKAGE_RE, replacement);
  const outFile = path.join(outDir, `engine-${p.id}.js`);
  fs.writeFileSync(outFile, patched);
  count++;
  console.log(`[gen-wasm-glue] ${p.id}: ${files.length + 1} files, ${(offset / 1024 / 1024).toFixed(1)} MB`);
}
if (count === 0) {
  console.error('[gen-wasm-glue] 没有生成任何模型胶水脚本');
  process.exit(1);
}
