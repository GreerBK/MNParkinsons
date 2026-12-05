import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig(({ mode }) => ({
  plugins: [
    react(),
    {
      name: 'omit-impeccable-live',
      apply: (_config, { command, mode }) => command === 'build' || mode === 'test',
      // The Live picker adds a localhost script to the dev shell while a session is open.
      transformIndexHtml: {
        order: 'pre',
        handler: html => html.replace(/<!-- impeccable-live-start -->[\s\S]*?<!-- impeccable-live-end -->/g, ''),
      },
    },
  ],
  // Browser tests use fixtures and should never load local or shell credentials.
  ...(mode === 'test' && { envDir: false, envPrefix: [] }),
}))
