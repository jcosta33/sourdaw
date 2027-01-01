import { type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { launch_new_project, open_undo_history, setupWorkspace } from './e2eUtils';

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

/** The Undo history lists one step for each edit the Undo and Redo keys step through. */
async function expectUndoCount(page: Page, count: number): Promise<void> {
    await expect(page.getByTestId('transport-undo')).toBeEnabled();
    await open_undo_history(page);
    const close = page.getByRole('button', { name: 'Close undo history', exact: true });
    await expect(close).toBeVisible();
    await expect(page.locator('[data-step-target]')).toHaveCount(count);
    await close.click();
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
    await expectUndoCount(page, 2);
    await openBacteria(page);
    const mix = page.getByRole('slider', { name: 'Mix', exact: true });
    await expect(mix).toHaveAttribute('aria-valuenow', '1');
    await mix.focus();
    await page.keyboard.press('Home');
    await expect(mix).toHaveAttribute('aria-valuenow', '0');
    await expectUndoCount(page, 3);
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
