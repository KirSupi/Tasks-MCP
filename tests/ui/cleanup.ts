import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export default function cleanup() {
  const runId = process.env.TASKS_MCP_UI_RUN;
  if (!runId || !/^[a-f0-9-]{36}$/.test(runId)) return;
  for (const testProject of ['chromium', 'first-run']) {
    const database = join(tmpdir(), `tasks-mcp-ui-${runId}-${testProject}.sqlite`);
    for (const suffix of ['', '-shm', '-wal', '-journal']) {
      rmSync(`${database}${suffix}`, { force: true });
    }
  }
}
