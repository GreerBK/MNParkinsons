import { defineConfig } from '@playwright/test'

const port = 4187
const baseURL = `http://127.0.0.1:${port}`

export default defineConfig({
  testDir: './tests',
  use: {
    baseURL,
    viewport: { width: 390, height: 844 },
    serviceWorkers: 'block',
  },
  webServer: {
    command: `npm run dev -- --mode test --host 127.0.0.1 --port ${port} --strictPort`,
    url: baseURL,
  },
})
