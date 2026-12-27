import { defineConfig } from '@playwright/test';
const baseURL = 'http://127.0.0.1:18326';
export default defineConfig({
  testDir: './e2e-m3',
  workers: 1,
  use: { baseURL, headless: true, actionTimeout: 5000 },
  expect: { timeout: 5000 },
  webServer: { command: 'npm run dev -- --port 18326 --strictPort', url: baseURL, reuseExistingServer: false },
});
