import { expect, test } from '@playwright/test';

test.describe('Hospital Listening Brief', () => {
  test('switches real counties and exports a deterministic text brief', async ({ page }) => {
    await page.goto('/listening-brief?county=06037');

    await expect(page.getByRole('heading', { name: 'Hospital Listening Brief' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Los Angeles County', exact: true })).toBeVisible();

    await page.locator('#county-select').selectOption('17031');
    await expect(page).toHaveURL(/\/listening-brief\?county=17031$/);
    await expect(page.getByRole('heading', { name: 'Cook County', exact: true })).toBeVisible();
    await expect(page.getByText('19.6%', { exact: true })).toBeVisible();
    await expect(page.getByText('249', { exact: true }).first()).toBeVisible();

    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export .txt' }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('censuschat-17031-listening-brief.txt');
    expect(await download.createReadStream()).not.toBeNull();
  });

  test('keeps a narrow mobile viewport usable and shows missingness explicitly', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/listening-brief?county=12103');

    await expect(page.getByRole('heading', { name: 'Pinellas County', exact: true })).toBeVisible();
    await expect(page.getByText('Not published', { exact: true })).toHaveCount(4);
    const overflows = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
    expect(overflows).toBe(false);
  });

  test('rejects an unsupported county query instead of silently showing the default', async ({ page }) => {
    await page.goto('/listening-brief?county=99999');

    await expect(page.getByRole('alert').filter({ hasText: 'County not available' })).toBeVisible();
    await expect(page.getByText('Los Angeles County', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Print' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Export .txt' })).toHaveCount(0);

    await page.goto('/listening-brief');
    await expect(page.getByRole('heading', { name: 'Los Angeles County', exact: true })).toBeVisible();
  });
});
