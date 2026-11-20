import { defineConfig, devices } from '@playwright/test';

const baseURL = process.env.E2E_BASE_URL || 'http://localhost:5173';

/**
 * A staging rehearsal points this suite at a deployed stack. Booting the local
 * dev server in that case would quietly test the machine running the rehearsal
 * instead of staging — the suite would pass against a laptop and prove nothing
 * about the host.
 *
 * CI ONLY. Every spec in `e2e-live/` signs in as `admin@live-e2e.test` over rows
 * created by `backend/scripts/seed-fullstack-e2e.mjs`. Pointed at a live host it
 * either fails for lack of the seed or — if someone ran the seed there — writes
 * test waybills into real data under a known-password admin. The production
 * rehearsal uses the unauthenticated smoke in `deploy/live-smoke` instead.
 */
const isExternalTarget = !/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(baseURL);

export default defineConfig({
  testDir: './e2e-live',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  reporter: process.env.CI ? 'github' : 'list',
  timeout: 60000,
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
  ],
  ...(isExternalTarget
    ? {}
    : {
        webServer: {
          command: 'npm run dev',
          url: 'http://localhost:5173',
          reuseExistingServer: !process.env.CI,
          timeout: 45000,
        },
      }),
});
