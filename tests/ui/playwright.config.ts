import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { defineConfig } from '@playwright/test';

async function unusedPort(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
  if (!address || typeof address === 'string') throw new Error('No loopback port available');
  return String(address.port);
}

function installedBrowser() {
  const windowsRoots = [
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA,
  ].filter(root => root !== undefined);
  const candidates = {
    win32: [
      ...windowsRoots.map(root => join(root, 'Google', 'Chrome', 'Application', 'chrome.exe')),
      ...windowsRoots.map(root => join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe')),
    ],
    darwin: [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ],
    linux: [
      '/opt/google/chrome/chrome',
      '/opt/microsoft/msedge/msedge',
      '/usr/bin/google-chrome',
      '/usr/bin/microsoft-edge',
    ],
  };
  return (candidates[process.platform as keyof typeof candidates] ?? []).find(existsSync);
}

// Reuse these values when Playwright reloads the config in a worker.
const runId = process.env.TASKS_MCP_UI_RUN ??= randomUUID();
if (!/^[a-f0-9-]{36}$/.test(runId)) throw new Error('Invalid UI test run ID');
const executablePath = installedBrowser();
const repoRoot = resolve(import.meta.dirname, '..', '..');

function appProject(port: string, name: string) {
  const baseURL = `http://127.0.0.1:${port}`;
  return {
    name,
    use: { baseURL },
    webServer: {
      cwd: repoRoot,
      command: 'node --import tsx src/server.ts',
      url: `${baseURL}/health/ready`,
      env: { PORT: port, TRACKER_DB: join(tmpdir(), `tasks-mcp-ui-${runId}-${name}.sqlite`) },
      timeout: 120_000,
      reuseExistingServer: false,
      stdout: 'pipe' as const,
      stderr: 'pipe' as const,
    },
  };
}

const populatedPort = process.env.TASKS_MCP_UI_PORT ??= await unusedPort();
const firstRunPort = process.env.TASKS_MCP_UI_FIRST_RUN_PORT ??= await unusedPort();
const firstRunSpec = '**/first-run.spec.ts';
const teamSpec = '**/team-recovery.spec.ts';

export default defineConfig({
  testDir: import.meta.dirname,
  outputDir: join(repoRoot, 'test-results'),
  globalSetup: join(import.meta.dirname, 'build-web.ts'),
  globalTeardown: join(import.meta.dirname, 'cleanup.ts'),
  use: {
    browserName: 'chromium',
    launchOptions: { executablePath },
    viewport: { width: 1440, height: 1000 },
    trace: 'retain-on-failure',
  },
  projects: [
    { ...appProject(populatedPort, 'chromium'), testIgnore: [firstRunSpec, teamSpec] },
    { ...appProject(firstRunPort, 'first-run'), testMatch: firstRunSpec },
    { name: 'team', testMatch: teamSpec, use: { trace: 'off' } },
  ],
});
