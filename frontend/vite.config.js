import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, globalThis.process.cwd(), '')
  const apiUrl = env.VITE_API_URL

  if (mode === 'production' && !String(apiUrl || '').trim()) {
    throw new Error(
      'VITE_API_URL must be set for production builds (e.g. https://wifi-automation-backend.onrender.com). ' +
        'Configure it in Render (Static Site environment variables / render.yaml) so every frontend API ' +
        'request reaches the deployed backend.',
    )
  }

  return {
    plugins: [react()],
    server: {
      proxy: {
        '/api': {
          target: 'http://localhost:5000',
          credentials: true,
        },
      },
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks: undefined,
        },
      },
    },
  }
})
