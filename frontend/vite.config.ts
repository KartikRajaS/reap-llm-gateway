import { defineConfig, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';

const sseProxy = (): ProxyOptions => ({
  target: 'http://localhost:4000',
  changeOrigin: true,
  configure: (proxy) => {
    proxy.on('proxyRes', (proxyRes, _req, res) => {
      const contentType = String(proxyRes.headers['content-type'] || '');
      if (contentType.includes('text/event-stream')) {
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('X-Accel-Buffering', 'no');
      }
    });
  },
});

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': sseProxy(),
      '/v1': sseProxy(),
      '/mcp': sseProxy(),
      '/health': {
        target: 'http://localhost:4000',
        changeOrigin: true,
      },
      '/healthz': {
        target: 'http://localhost:4000',
        changeOrigin: true,
      },
      '/readyz': {
        target: 'http://localhost:4000',
        changeOrigin: true,
      },
    },
  },
});
