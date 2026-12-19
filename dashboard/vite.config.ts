import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

// moa dashboard: self-developed UI (no Vuetify/MDI/sass, no webfonts).
// Builds into ../webui, which the backend serves as the admin console.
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
    outDir: fileURLToPath(new URL('../webui', import.meta.url)),
    emptyOutDir: true,
    sourcemap: false,
    chunkSizeWarningLimit: 1024,
  },
  server: {
    host: '127.0.0.1',
    port: 5174,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3210/',
        changeOrigin: true,
        ws: true,
      },
    },
  },
});
