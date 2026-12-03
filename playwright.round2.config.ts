// Launch test round 2 config: same local-only rules as playwright.launch.config.ts (reuses the
// running dev server, one worker, serial, no retries, headed Chrome). Specs: e2e/launch/round2/r2-*.spec.ts.
import { defineConfig, devices } from '@playwright/test';

const SAOC_ORIGIN = process.env.E2E_SAOC_ORIGIN ?? 'http://localhost:3002';
const SPEC_TIMEOUT_MS = 300_000;
const EXPECT_TIMEOUT_MS = 20_000;

export default defineConfig({
  testDir: './e2e/launch/round2',
  testMatch: /r2-.*\.spec\.ts/,
  globalSetup: './e2e/launch/global-setup.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  outputDir: `test-results/round2-${process.env.E2E_RUN_ID ?? 'run'}`,
  timeout: SPEC_TIMEOUT_MS,
  expect: { timeout: EXPECT_TIMEOUT_MS },
  reporter: [['list']],
  use: {
    baseURL: SAOC_ORIGIN,
    trace: 'off',
    channel: 'chrome',
    headless: false,
  },
  projects: [{ name: 'round2', use: { ...devices['Desktop Chrome'], channel: 'chrome' } }],
});
