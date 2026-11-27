import { defineConfig } from 'vite'
import tailwind from '@tailwindcss/vite'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  plugins:[tailwind()],
  resolve:{alias:{'@':fileURLToPath(new URL('./src',import.meta.url))}},
  server: {
    host: '127.0.0.1',
    proxy: process.env.PARAREPO_DEV_API ? {
      '/api/local/agents': {target: process.env.PARAREPO_DEV_AGENT_API || process.env.PARAREPO_DEV_API, changeOrigin: false},
      '/api': {target: process.env.PARAREPO_DEV_API, changeOrigin: false},
    } : undefined,
  },
})
