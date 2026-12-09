import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const API_TARGET = process.env.LACE_API_URL ?? 'http://localhost:4400';

export default defineConfig({
  root: 'src/web',
  plugins: [react()],
  // One bundle is fine for an internal tool; the limit only silences the size hint.
  build: { outDir: '../../dist/web', emptyOutDir: true, chunkSizeWarningLimit: 900 },
  server: {
    port: 5173,
    strictPort: true,
    // A pattern, not the plain prefix '/api', which would also catch the source file /api.ts.
    proxy: { '^/api/': { target: API_TARGET, changeOrigin: true } },
  },
});
