import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import pdfjsDecoders from './scripts/vite-pdfjs-decoders.mjs';

export default defineConfig({
  plugins: [react(), pdfjsDecoders()],
  // pdf.js runs its parser in a module worker; Vite bundles it into /assets on our own origin (no CDN).
  worker: { format: 'es' },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:8000',
        changeOrigin: true,
      },
      '/v1': {
        target: 'http://localhost:8000',
        changeOrigin: true,
      },
      '/docs': {
        target: 'http://localhost:8000',
        changeOrigin: true,
      },
      '/redoc': {
        target: 'http://localhost:8000',
        changeOrigin: true,
      },
      '/openapi.json': {
        target: 'http://localhost:8000',
        changeOrigin: true,
      },
    },
  },
});
