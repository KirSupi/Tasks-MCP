import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export async function connectMcp(url: string, headers: Record<string, string>) {
  const client = new Client({ name: 'tasks-mcp-sdk-example', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers },
  });
  try {
    await client.connect(transport);
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}

export class ToolError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export async function callTool<T>(client: Client, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await client.callTool({ name, arguments: args });
  const payload = result.structuredContent as
    | { data: T }
    | { error: { code: string; message: string } }
    | undefined;
  if (result.isError && payload && 'error' in payload) {
    throw new ToolError(payload.error.code, payload.error.message);
  }
  if (result.isError || !payload || !('data' in payload)) {
    throw new Error(`Unexpected MCP response from ${name}`);
  }
  return payload.data;
}

export async function checkConnection(client: Client, agentId: string, projectId: string) {
  const identity = await callTool<{ id: string; role: string }>(client, 'identity_get');
  const projects = await callTool<{ items: { id: string; name: string }[] }>(client, 'projects_list');
  if (identity.role !== 'agent' || identity.id !== agentId) {
    throw new Error('MCP returned a different account');
  }
  if (!projects.items.some(project => project.id === projectId)) {
    throw new Error('The agent cannot access the project in the profile');
  }
  return { identity, projects };
}

async function main() {
  const { TRACKER_AGENT_ID: agentId, TRACKER_PROJECT_ID: projectId, TRACKER_AGENT_KEY: key } = process.env;
  if (!agentId || !projectId) {
    throw new Error('Set TRACKER_AGENT_ID and TRACKER_PROJECT_ID from the bootstrap profile');
  }
  const client = await connectMcp(process.env.TRACKER_MCP_URL ?? 'http://127.0.0.1:8765/mcp',
    key ? { Authorization: `Bearer ${key}` } : { 'X-Agent-Id': agentId });
  try {
    const [operation, input] = process.argv.slice(2);
    const args = input === '-' ? readFileSync(0, 'utf8') : input;
    const result = operation
      ? await callTool(client, operation, args ? JSON.parse(args) : {})
      : await checkConnection(client, agentId, projectId);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    const secret = process.env.TRACKER_AGENT_KEY;
    const message = error instanceof Error ? error.message : String(error);
    console.error(secret ? message.replaceAll(secret, '[redacted]') : message);
    process.exitCode = 1;
  });
}
