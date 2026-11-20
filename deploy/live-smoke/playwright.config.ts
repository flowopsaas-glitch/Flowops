import { defineConfig, devices } from "@playwright/test";

/**
 * Browser smoke for a DEPLOYED stack (runbook §1.6).
 *
 * Deliberately separate from `playwright.config.ts` (local dev) and
 * `playwright.live.config.ts` (CI's seeded full-stack suite): this suite runs
 * against whatever is actually serving the domain, signs nobody in, and writes
 * nothing. It is executed inside a container by `deploy/staging-rehearsal.sh`
 * so the host needs no Node toolchain.
 */
export default defineConfig({
  testDir: ".",
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  reporter: "list",
  timeout: 60_000,
  use: {
    baseURL: process.env.E2E_BASE_URL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
