import { defineConfig } from '@playwright/test';

const port = 18329;
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './e2e-atlas-live',
  workers: 1,
  use: { browserName: 'chromium', baseURL, headless: true, trace: 'retain-on-failure' },
  webServer: {
    command: `${process.env.PYTHON || 'python3'} ../tests/serve_m3_fixture.py --port ${port}`,
    url: `${baseURL}/api/atlas?op=versions`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
