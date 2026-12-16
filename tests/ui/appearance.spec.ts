import { expect, type Locator, type Page } from '@playwright/test';
import { russianStorage, test } from './russian.js';
import { createProject, createTask, expectCurrentProject, navigateWorkspace, openBoard, openCard, selectProject } from './tracker.js';

const defaults = { theme: 'system', style: 'standard', density: 'comfortable', accent: 'vermilion' } as const;
const customized = { theme: 'dark', style: 'minimal', density: 'compact', accent: 'blue' } as const;

async function expectAppearance(page: Page, settings: Partial<Record<keyof typeof defaults, string>>) {
  const root = page.locator('html');
  for (const [setting, value] of Object.entries(settings)) {
    await expect(root).toHaveAttribute(`data-${setting}`, value);
  }
}

async function openAppearance(page: Page) {
  const ready = page.getByRole('link', { name: 'Настройки', exact: true })
    .or(page.getByRole('button', { name: 'Открыть навигацию' }));
  await expect(ready).toBeVisible();
  await navigateWorkspace(page, 'Настройки');
  const appearance = page.getByRole('region', { name: 'Внешний вид', exact: true });
  await expect(appearance).toBeVisible();
  return appearance;
}

function choice(appearance: Locator, group: 'Тема' | 'Стиль' | 'Цвет акцента', name: string) {
  return appearance.getByRole('group', { name: group, exact: true }).getByRole('radio', { name, exact: true });
}

function density(appearance: Locator) {
  return appearance.getByRole('combobox', { name: 'Плотность интерфейса', exact: true });
}

async function customize(appearance: Locator) {
  await choice(appearance, 'Тема', 'Тёмная').check();
  await choice(appearance, 'Стиль', 'Минимальный').check();
  await density(appearance).selectOption({ label: 'Компактная' });
  await choice(appearance, 'Цвет акцента', 'Синий').check();
}

async function expectNoHorizontalOverflow(page: Page) {
  const widths = await page.evaluate(async () => {
    await document.fonts.ready;
    return {
      viewport: document.documentElement.clientWidth,
      document: document.documentElement.scrollWidth,
      body: document.body.scrollWidth,
    };
  });
  expect(Math.max(widths.document, widths.body), JSON.stringify(widths)).toBeLessThanOrEqual(widths.viewport);
}

async function expectReadableAtNarrowWidth(text: Locator) {
  await expect(text).toBeVisible();
  await text.scrollIntoViewIfNeeded();
  const dimensions = await text.evaluate(element => {
    const { left, right } = element.getBoundingClientRect();
    const { clientWidth, clientHeight, scrollWidth, scrollHeight } = element;
    return {
      left, right, clientWidth, clientHeight, scrollWidth, scrollHeight,
      viewport: document.documentElement.clientWidth,
      fontSize: Number.parseFloat(getComputedStyle(element).fontSize),
    };
  });
  expect(dimensions.left).toBeGreaterThanOrEqual(0);
  expect(dimensions.right).toBeLessThanOrEqual(dimensions.viewport);
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.clientWidth);
  expect(dimensions.scrollHeight).toBeLessThanOrEqual(dimensions.clientHeight);
  expect(dimensions.fontSize).toBeGreaterThanOrEqual(14);
}

test('system appearance follows live OS changes and explicit themes override the OS', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  const appearance = await openAppearance(page);
  const palette = () => page.getByRole('main').evaluate(element => {
    const { backgroundColor, color } = getComputedStyle(element);
    return { backgroundColor, color };
  });

  await expectAppearance(page, defaults);
  await expect(choice(appearance, 'Тема', 'Системная')).toBeChecked();
  const lightPalette = await palette();
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(palette).not.toEqual(lightPalette);
  const darkPalette = await palette();
  expect(darkPalette.backgroundColor).not.toBe(lightPalette.backgroundColor);
  expect(darkPalette.color).not.toBe(lightPalette.color);
  await expectAppearance(page, { theme: 'system' });
  await page.emulateMedia({ colorScheme: 'light' });
  await expect.poll(palette).toEqual(lightPalette);

  await choice(appearance, 'Тема', 'Тёмная').check();
  await expectAppearance(page, { theme: 'dark' });
  await expect.poll(palette).toEqual(darkPalette);
  await page.emulateMedia({ colorScheme: 'dark' });
  await choice(appearance, 'Тема', 'Светлая').check();
  await expectAppearance(page, { theme: 'light' });
  await expect.poll(palette).toEqual(lightPalette);
});

test('all four appearance choices survive reload and project switching within one browser profile', async ({
  page, browser, request, baseURL,
}) => {
  const firstProject = await createProject(request, baseURL!, 'Оформление');
  const secondProject = await createProject(request, baseURL!, 'Другое пространство');
  await openBoard(page, firstProject);
  const appearance = await openAppearance(page);
  await customize(appearance);
  await expectAppearance(page, customized);

  await page.reload();
  await expect(appearance).toBeVisible();
  await expectAppearance(page, customized);
  await expect(choice(appearance, 'Тема', 'Тёмная')).toBeChecked();
  await expect(choice(appearance, 'Стиль', 'Минимальный')).toBeChecked();
  await expect(density(appearance)).toHaveValue('compact');
  await expect(choice(appearance, 'Цвет акцента', 'Синий')).toBeChecked();
  await selectProject(page, secondProject.name);
  await page.getByRole('link', { name: 'Доска', exact: true }).click();
  const board = page.getByRole('region', { name: 'Канбан-доска' });
  await expect(board.getByRole('heading', { name: secondProject.name })).toBeVisible();
  await expectAppearance(page, customized);

  const freshContext = await browser.newContext({ baseURL, storageState: russianStorage(baseURL!) });
  try {
    const freshPage = await freshContext.newPage();
    await openBoard(freshPage, secondProject);
    await expectAppearance(freshPage, defaults);
  } finally {
    await freshContext.close();
  }
});

test('reset restores the appearance defaults and keeps the selected project', async ({ page, request, baseURL }) => {
  const project = await createProject(request, baseURL!, 'Сброс оформления');
  await openBoard(page, project);
  const appearance = await openAppearance(page);
  await customize(appearance);
  await expectAppearance(page, customized);
  await expectCurrentProject(page, project.name);

  await appearance.getByRole('button', { name: 'Сбросить оформление', exact: true }).click();
  await expect(appearance.getByRole('status')).toHaveText('Оформление сброшено.');
  await expectAppearance(page, defaults);
  await expectCurrentProject(page, project.name);
  await page.reload();
  await expectAppearance(page, defaults);
  await expect(choice(appearance, 'Тема', 'Системная')).toBeChecked();
  await expect(choice(appearance, 'Стиль', 'Стандартный')).toBeChecked();
  await expect(density(appearance)).toHaveValue('comfortable');
  await expect(choice(appearance, 'Цвет акцента', 'Киноварь')).toBeChecked();
});

test('minimal changes board styling, compact reduces spacing, and accents have distinct colors', async ({
  page, request, baseURL,
}) => {
  const project = await createProject(request, baseURL!, 'Стиль доски');
  const title = 'Проверить оформление карточки';
  await createTask(request, baseURL!, project, title);
  await page.emulateMedia({ colorScheme: 'light' });
  await openBoard(page, project);

  const board = page.getByRole('region', { name: 'Канбан-доска' });
  const task = page.getByRole('button', { name: title, exact: true });
  const card = board.getByRole('listitem').filter({ has: task });
  const surface = () => card.evaluate(element => {
    const { backgroundColor, borderTop, borderRadius, boxShadow } = getComputedStyle(element);
    return { backgroundColor, borderTop, borderRadius, boxShadow };
  });
  const padding = () => card.evaluate(element => {
    const { paddingTop, paddingBottom } = getComputedStyle(element);
    return Number.parseFloat(paddingTop) + Number.parseFloat(paddingBottom);
  });
  const accent = () => page.locator('html').evaluate(element => getComputedStyle(element).getPropertyValue('--accent').trim());
  const showBoard = () => page.getByRole('link', { name: 'Доска', exact: true }).click();

  await expect(task).toBeVisible();
  const standardSurface = await surface();
  const comfortablePadding = await padding();
  const vermilionColor = await accent();
  expect(vermilionColor).not.toBe('');

  const appearance = await openAppearance(page);
  await choice(appearance, 'Стиль', 'Минимальный').check();
  await expectAppearance(page, { style: 'minimal', density: 'comfortable' });
  await showBoard();
  await expect(task).toBeVisible();
  await expect.poll(surface).not.toEqual(standardSurface);

  await openAppearance(page);
  await choice(appearance, 'Стиль', 'Стандартный').check();
  await expectAppearance(page, { style: 'standard' });
  await showBoard();
  await expect.poll(surface).toEqual(standardSurface);

  await openAppearance(page);
  await density(appearance).selectOption({ label: 'Компактная' });
  await choice(appearance, 'Цвет акцента', 'Синий').check();
  await expectAppearance(page, { style: 'standard', density: 'compact', accent: 'blue' });
  const blueColor = await accent();
  expect(blueColor).not.toBe('');
  expect(blueColor).not.toBe(vermilionColor);
  await choice(appearance, 'Цвет акцента', 'Бирюзовый').check();
  await expectAppearance(page, { density: 'compact', accent: 'teal' });
  const tealColor = await accent();
  expect(tealColor).not.toBe('');
  expect(tealColor).not.toBe(vermilionColor);
  expect(tealColor).not.toBe(blueColor);
  await choice(appearance, 'Цвет акцента', 'Киноварь').check();
  await expectAppearance(page, { density: 'compact', accent: 'vermilion' });
  await expect.poll(accent).toBe(vermilionColor);
  await showBoard();
  await expect(task).toBeVisible();
  await expect.poll(padding).toBeLessThan(comfortablePadding);
});

test('dark compact minimal appearance keeps settings, board and task card readable at 375px', async ({
  page, request, baseURL,
}) => {
  const project = await createProject(request, baseURL!, 'Узкий экран');
  const title = 'Проверить перенос длинного заголовка задачи на узком экране';
  await createTask(request, baseURL!, project, title);
  await page.setViewportSize({ width: 375, height: 812 });
  await openBoard(page, project);
  const appearance = await openAppearance(page);
  await customize(appearance);
  await expectAppearance(page, customized);
  await expectReadableAtNarrowWidth(appearance.getByRole('heading', { name: 'Внешний вид', exact: true }));
  const densityControl = density(appearance);
  await densityControl.scrollIntoViewIfNeeded();
  await expect(densityControl).toBeInViewport();
  await expect(densityControl).toHaveValue('compact');
  await expectNoHorizontalOverflow(page);

  await navigateWorkspace(page, 'Доска');
  const board = page.getByRole('region', { name: 'Канбан-доска' });
  await expectReadableAtNarrowWidth(board.getByRole('button', { name: title, exact: true }));
  await expectNoHorizontalOverflow(page);

  const dialog = await openCard(page, title);
  await expectReadableAtNarrowWidth(dialog.getByRole('heading', { name: title, exact: true }));
  await expectNoHorizontalOverflow(page);
  await dialog.getByRole('button', { name: 'Закрыть карточку' }).click();
  await expect(dialog).toBeHidden();

  await openAppearance(page);
  await densityControl.selectOption('comfortable');
  await choice(appearance, 'Цвет акцента', 'Бирюзовый').check();
  await expectAppearance(page, { ...customized, density: 'comfortable', accent: 'teal' });
  await navigateWorkspace(page, 'Доска');
  const display = board.getByRole('button', { name: 'Вид', exact: true });
  await expect(display).toBeInViewport({ ratio: 1 });
  await display.click();
  const toggle = page.getByRole('menuitemcheckbox', { name: 'Показывать исполнителей' });
  await toggle.click();
  await display.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');
  await board.getByRole('button', { name: 'Фильтр', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'Исполнитель', exact: true })).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test('secondary pages and project dialogs fit 375px in both themes', async ({ page, request, baseURL }) => {
  const project = await createProject(request, baseURL!, 'Длинное название проекта для проверки мобильной вёрстки');
  await page.setViewportSize({ width: 375, height: 812 });
  await openBoard(page, project);

  for (const theme of ['Тёмная', 'Светлая'] as const) {
    const appearance = await openAppearance(page);
    const radio = choice(appearance, 'Тема', theme);
    await radio.press('Space');
    await expect(radio).toBeChecked();
    for (const destination of ['Настройки', 'Входящие', 'Проекты', 'Помощь и скиллы']) {
      if (destination !== 'Настройки') await navigateWorkspace(page, destination);
      const main = page.getByRole('main');
      await expect(main.getByRole('heading', { name: destination, exact: true })).toBeVisible();
      const { scroll, width } = await main.evaluate(element => ({ scroll: element.scrollWidth, width: element.clientWidth }));
      expect(scroll).toBeLessThanOrEqual(width);
      await expectNoHorizontalOverflow(page);
      if (destination === 'Проекты') {
        const create = main.getByRole('button', { name: 'Новый проект' });
        await create.press('Enter');
        const dialog = page.getByRole('dialog', { name: 'Новый проект' });
        await expect(dialog.getByRole('textbox', { name: 'Название проекта' })).toBeFocused();
        await expectReadableAtNarrowWidth(dialog.getByRole('heading', { name: 'Новый проект' }));
        await page.keyboard.press('Escape');
        await expect(create).toBeFocused();
      }
    }
  }
});

test('the compact sidebar keeps static Russian labels readable at 1024px', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.goto('/');
  await customize(await openAppearance(page));
  for (const label of [
    page.getByText('Личное пространство', { exact: true }),
    page.getByRole('link', { name: 'Помощь и скиллы', exact: true }).locator('span'),
  ]) {
    await expect(label).toBeVisible();
    const fits = await label.evaluate(async element => {
      await document.fonts.ready;
      const text = document.createRange();
      text.selectNodeContents(element);
      const { left, right } = element.getBoundingClientRect();
      return Array.from(text.getClientRects()).every(rectangle => rectangle.left >= left && rectangle.right <= right);
    });
    expect(fits).toBe(true);
  }
});
