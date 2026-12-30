// The browser tests (e2e/): the built web interface and the backend against two real TeamSpeak 6 servers.
// How to run them: CONTRIBUTING.md.
import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e',
  workers: 1, // they share the two TeamSpeak servers
  forbidOnly: !!process.env.CI,
  timeout: 45_000,
  expect: { timeout: 15_000 },
  reporter: 'list',
  use: { ...devices['Desktop Chrome'], baseURL: 'http://localhost:4173', locale: 'en-US', actionTimeout: 15_000, screenshot: 'only-on-failure' },
  webServer: [
    {
      // A new, empty database in a new folder for every run.
      command: 'export D=$(mktemp -d) && export DATABASE_URL=file:$D/e2e.db MUSIC_DIR=$D/music VIDEO_DIR=$D/video && pnpm exec prisma migrate deploy && exec node --import tsx src/index.ts',
      cwd: '../backend',
      env: { JWT_SECRET: 'only-for-the-browser-tests-0123456789', PORT: '3001' },
      url: 'http://localhost:3001/api/ready',
    },
    { command: 'pnpm exec vite preview --port 4173 --strictPort', url: 'http://localhost:4173' },
  ],
});
