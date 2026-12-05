// Launch E2E suite config. Local only: no dev-server block (the lead's already-running dev server on
// :3002 is reused, never started or stopped here), one worker, serial, no retries. The origin
// guard lives in e2e/launch/global-setup.ts. See docs/launch-e2e.md.
import { defineConfig, devices } from '@playwright/test';

const SAOC_ORIGIN = process.env.E2E_SAOC_ORIGIN ?? 'http://localhost:3002';
const SPEC_TIMEOUT_MS = 300_000;
const EXPECT_TIMEOUT_MS = 20_000;

export default defineConfig({
  testDir: './e2e/launch',
  testMatch: /launch-\d+-.*\.spec\.ts/,
  globalSetup: './e2e/launch/global-setup.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: SPEC_TIMEOUT_MS,
  expect: { timeout: EXPECT_TIMEOUT_MS },
  reporter: [['list']],
  use: {
    baseURL: SAOC_ORIGIN,
    trace: 'retain-on-failure',
    // Chrome channel, headed: pay.ozow.com answers 403 to headless Chromium.
    channel: 'chrome',
    headless: false,
  },
  projects: [{ name: 'launch', use: { ...devices['Desktop Chrome'], channel: 'chrome' } }],
});
