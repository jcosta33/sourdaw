import { type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function openBacteria(page: Page): Promise<void> {
    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await inspector.getByText('Bacteria', { exact: true }).first().click();
    await expect(page.getByRole('button', { name: 'Close Bacteria' })).toBeVisible();
}

async function closeBacteria(page: Page): Promise<void> {
    const close = page.getByRole('button', { name: 'Close Bacteria' });
    await close.focus();
    await page.keyboard.press('Enter');
    await expect(close).toHaveCount(0);
}

test('Bacteria Mix keyboard edit has its own undo and redo', async ({ page }) => {
    test.setTimeout(120000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await page.keyboard.press(`${MOD}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add Audio Track');
    await page.getByRole('option').filter({ hasText: 'Add Audio Track' }).click();
    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await inspector.getByRole('button', { name: 'Add device' }).click();
    await page.getByRole('menuitem', { name: 'Bacteria', exact: true }).click();
    const device = inspector.getByRole('button', { name: /^Bypass Bacteria/i });
    await expect(device).toBeVisible();
    const history = page.getByRole('button', { name: 'Toggle undo history panel', exact: true });
    await expect(history).toHaveText('2 undos');
    await openBacteria(page);
    const mix = page.getByRole('slider', { name: 'Mix', exact: true });
    await expect(mix).toHaveAttribute('aria-valuenow', '1');
    await mix.focus();
    await page.keyboard.press('Home');
    await expect(mix).toHaveAttribute('aria-valuenow', '0');
    await expect(history).toHaveText('3 undos');
    await closeBacteria(page);
    await page.getByTestId('transport-undo').click();
    await expect(device).toBeVisible();
    await openBacteria(page);
    await expect(mix).toHaveAttribute('aria-valuenow', '1');
    await closeBacteria(page);
    await page.getByTestId('transport-redo').click();
    await openBacteria(page);
    await expect(mix).toHaveAttribute('aria-valuenow', '0');
    await closeBacteria(page);
    await page.getByTestId('transport-undo').click();
    await openBacteria(page);
    await expect(mix).toHaveAttribute('aria-valuenow', '1');
    await closeBacteria(page);
    await page.getByTestId('transport-undo').click();
    await expect(device).toHaveCount(0);
});
