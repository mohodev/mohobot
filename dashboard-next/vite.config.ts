import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

// moa dashboard-next: self-developed UI (no Vuetify/MDI/sass, no webfonts).
// Parallel-run phase builds into ../webui-next so the live webui/ (old
// dashboard) is untouched; the switch to webui/ is a later, separate step.
export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: [
      {
        find: '@',
        replacement: fileURLToPath(new URL('./src', import.meta.url)),
      },
    ],
  },
  base: '/',
  build: {
    outDir: fileURLToPath(new URL('../webui-next', import.meta.url)),
    emptyOutDir: true,
    sourcemap: false,
    chunkSizeWarningLimit: 1024,
  },
  server: {
    host: '127.0.0.1',
    port: 5175,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3210/',
        changeOrigin: true,
        ws: true,
      },
    },
  },
});
