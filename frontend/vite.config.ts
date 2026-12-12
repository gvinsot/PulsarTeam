import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'vendor', test: /[\\/]node_modules[\\/](?:react|react-dom)[\\/]/ },
            { name: 'icons', test: /[\\/]node_modules[\\/]lucide-react[\\/]/ },
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:3001',
      '/socket.io': {
        target: 'http://localhost:3001',
        ws: true,
      },
      // Terminal WebSocket for CLI runners. It authenticates with the session
      // cookie, so it has to come from the same origin as the SPA — proxying
      // it here is what makes the terminal usable under `vite dev`.
      '/ws': {
        target: 'http://localhost:3001',
        ws: true,
      },
    },
  },
});
