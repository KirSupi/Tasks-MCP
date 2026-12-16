import { expect } from '@playwright/test';
import { test } from './russian.js';
import { navigateWorkspace } from './tracker.js';

const skills = [
  { heading: 'Start a session', example: 'identity_get({})' },
  { heading: 'Work on a task', example: 'tasks_list({' },
  { heading: 'Respond to feedback and set reminders', example: 'comment_add({' },
] as const;

for (const { heading, example } of skills) {
  test(`Help renders "${heading}" in English at mobile width`, async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/');
    await navigateWorkspace(page, 'Помощь и скиллы');
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru');

    const skillsRegion = page.getByRole('region', { name: 'Встроенные скиллы', exact: true });
    const skill = skillsRegion.getByRole('button', { name: new RegExp(`^${heading}`) });
    await expect(skill).toContainText('Use when');
    await expect(skill).not.toContainText(/\p{Script=Cyrillic}/u);
    await skill.click();

    const article = skillsRegion.getByRole('article');
    await expect(article.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    await expect(article.getByRole('list').first().getByRole('listitem').first()).toBeVisible();
    await expect(article.locator('pre > code').filter({ hasText: example }).first()).toBeVisible();
    await expect(article).not.toContainText(/(?:^|\n)(?:name|description|version):|\p{Script=Cyrillic}/u);

    const widths = await article.evaluate(async element => {
      await document.fonts.ready;
      return {
        article: element.scrollWidth,
        container: element.clientWidth,
        document: document.documentElement.scrollWidth,
        body: document.body.scrollWidth,
        viewport: document.documentElement.clientWidth,
      };
    });
    expect(widths.article).toBeLessThanOrEqual(widths.container);
    expect(Math.max(widths.document, widths.body), JSON.stringify(widths)).toBeLessThanOrEqual(widths.viewport);
  });
}
