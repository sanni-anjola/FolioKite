import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: 'tests/ui',
  webServer: {
    command: 'pnpm dev:web',
    url: 'http://localhost:1420',
    reuseExistingServer: !process.env.CI,
  },
  use: {
    baseURL: 'http://localhost:1420',
    channel: process.env.CI ? 'chromium' : 'chrome',
    viewport: { width: 1160, height: 800 },
  },
  reporter: 'list',
})
