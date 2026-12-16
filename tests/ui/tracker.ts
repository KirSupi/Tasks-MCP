import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export type Project = { id: string; name: string };
export type Agent = { id: string; name: string };
export type Task = { id: string; number: number; status: string; title: string; version: number };
export type Terms = {
  revision: number;
  criteria: { id: string; text: string }[];
  out_of_scope: string;
  locked_by_admin: boolean;
};

type OperationResult<T> = { data: T } | { error: { code: string; message: string } };

export async function operation<T>(
  request: APIRequestContext, baseURL: string, name: string, data: object = {},
): Promise<T> {
  const response = await request.post(`/api/v1/operations/${name}`, {
    data,
    headers: { Origin: baseURL },
  });
  const body = await response.json() as OperationResult<T>;
  if (!response.ok() || !('data' in body)) {
    throw new Error(`${name} returned HTTP ${response.status()}: ${JSON.stringify(body)}`);
  }
  return body.data;
}

export async function createProject(request: APIRequestContext, baseURL: string, purpose: string) {
  return operation<Project>(request, baseURL, 'project_create', {
    request_id: randomUUID(), name: `${purpose} ${randomUUID().slice(0, 8)}`,
  });
}

export async function createAgent(request: APIRequestContext, baseURL: string, project: Project) {
  const agent = await operation<Agent>(request, baseURL, 'agent_create', {
    request_id: randomUUID(), name: `Агент ${project.name}`,
  });
  await operation(request, baseURL, 'agent_access_set', { agent_id: agent.id, project_ids: [project.id] });
  return agent;
}

export async function createTask(
  request: APIRequestContext, baseURL: string, project: Project, title: string, fields: object = {},
) {
  return operation<Task>(request, baseURL, 'task_create', {
    project_id: project.id, request_id: randomUUID(), title, ...fields,
  });
}

type AgentTools = {
  call<T>(name: string, args: Record<string, unknown>): Promise<T>;
  expectError(name: string, args: Record<string, unknown>, code: string): Promise<void>;
};

export async function asAgent(baseURL: string, agent: Agent, use: (tools: AgentTools) => Promise<void>, credential?: string) {
  const client = new Client({ name: 'tasks-mcp-ui', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', baseURL), {
    requestInit: { headers: credential ? { Authorization: `Bearer ${credential}` } : { 'X-Agent-Id': agent.id } },
  });
  try {
    await client.connect(transport);
    await use({
      async call<T>(name: string, args: Record<string, unknown>) {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError, `${name}: ${JSON.stringify(result.structuredContent)}`).not.toBe(true);
        const body = result.structuredContent as OperationResult<T>;
        expect(body).toHaveProperty('data');
        return (body as { data: T }).data;
      },
      async expectError(name, args, code) {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError, name).toBe(true);
        expect(result.structuredContent).toMatchObject({ error: { code } });
      },
    });
  } finally {
    await client.close();
  }
}

export async function openBoard(page: Page, project: Project) {
  await page.goto('/');
  await selectProject(page, project.name);
  await expect(page.getByRole('region', { name: 'Канбан-доска' }).getByRole('heading', { name: project.name })).toBeVisible();
}

export async function openNavigation(page: Page) {
  const toggle = page.getByRole('button', { name: 'Открыть навигацию' });
  await expect(toggle.or(page.getByRole('button', { name: 'Текущий проект', exact: true }))).toBeVisible();
  if (await toggle.isVisible()) {
    if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  }
}

export async function navigateWorkspace(page: Page, label: string) {
  await openNavigation(page);
  await page.getByRole('link', { name: label, exact: true }).click();
}

export async function selectProject(page: Page, name: string) {
  await openNavigation(page);
  await page.getByRole('button', { name: 'Текущий проект', exact: true }).click();
  await page.getByRole('menuitemradio', { name, exact: true }).click();
  const close = page.getByRole('button', { name: 'Закрыть навигацию' });
  if (await close.isVisible()) await close.click();
}

export async function expectCurrentProject(page: Page, name: string) {
  await openNavigation(page);
  await page.getByRole('button', { name: 'Текущий проект', exact: true }).click();
  const item = page.getByRole('menuitemradio', { name, exact: true });
  await expect(item).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');
  const close = page.getByRole('button', { name: 'Закрыть навигацию' });
  if (await close.isVisible()) await close.click();
}

export async function openCard(page: Page, title: string) {
  await page.getByRole('button', { name: title, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: title });
  await expect(dialog).toBeVisible();
  return dialog;
}
