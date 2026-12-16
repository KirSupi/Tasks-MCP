import { test as base } from '@playwright/test';

export function russianStorage(baseURL: string) {
  return {
    cookies: [],
    origins: [{ origin: new URL(baseURL).origin, localStorage: [{ name: 'tasks-mcp.language', value: 'ru' }] }],
  };
}

export const test = base.extend({
  storageState: async ({ baseURL }, use) => {
    await use(russianStorage(baseURL!));
  },
});
