import { defineConfig } from 'vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));

// 识别 Worker 单独构建为 classic worker（IIFE，单文件）：
// emscripten 的胶水脚本通过 importScripts 在运行时加载，不能用 module worker 打包。
export default defineConfig({
  root: path.resolve(root, 'src'),
  publicDir: false,
  build: {
    outDir: path.resolve(root, 'dist'),
    emptyOutDir: false,
    target: 'chrome138',
    sourcemap: false,
    rollupOptions: {
      input: path.resolve(root, 'src/offscreen/asr.worker.ts'),
      output: {
        format: 'iife',
        inlineDynamicImports: true,
        entryFileNames: 'offscreen/asr.worker.js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
});
