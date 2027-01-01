import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.resolve(root, 'src'),
  publicDir: path.resolve(root, 'public'),
  base: './',
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(root, 'src'),
    },
  },
  build: {
    outDir: path.resolve(root, 'dist'),
    emptyOutDir: true,
    target: 'chrome138',
    sourcemap: false,
    modulePreload: false,
    rollupOptions: {
      input: {
        sidepanel: path.resolve(root, 'src/sidepanel/index.html'),
        onboarding: path.resolve(root, 'src/onboarding/index.html'),
        options: path.resolve(root, 'src/options/index.html'),
        offscreen: path.resolve(root, 'src/offscreen/index.html'),
        'service-worker': path.resolve(root, 'src/background/service-worker.ts'),
      },
      output: {
        entryFileNames: (chunk) =>
          chunk.name === 'service-worker'
            ? 'background/service-worker.js'
            : 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
});
