import { type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { launch_new_project, open_undo_history, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function addMidiTrack(page: Page): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    const input = page.getByPlaceholder('Type a command...', { exact: true });
    await expect(input).toBeVisible();
    await input.fill('Add MIDI Track');
    await page.getByRole('option', { name: 'Add MIDI Track' }).click();
    const trackList = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(trackList).toBeVisible();
    await expect.poll(() => trackList.getByRole('row').count()).toBeGreaterThan(0);
}

test.describe('Status bar', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('undo history opens empty from the Undo key and its Close dismisses it', async ({ page }) => {
        const close = page.getByRole('button', { name: 'Close undo history', exact: true });

        await expect(close).toHaveCount(0);

        await open_undo_history(page);
        await expect(close).toBeVisible();
        await expect(page.getByText('No history yet', { exact: true })).toBeVisible();

        await close.click();
        await expect(close).toHaveCount(0);
        await expect(page.getByText('No history yet', { exact: true })).toHaveCount(0);
    });

    test('adding a MIDI track names it on the Undo key and lists it in undo history', async ({ page }) => {
        const lastAction = 'Add midi track "MIDI 1"';

        await addMidiTrack(page);
        await page.getByTestId('transport-undo').hover();
        await expect(page.getByRole('tooltip')).toContainText(`Last: ${lastAction}`);

        await open_undo_history(page);
        await expect(page.getByRole('button', { name: 'Close undo history', exact: true })).toBeVisible();
        await expect(page.getByText('No history yet', { exact: true })).toHaveCount(0);
        await expect(page.getByText(lastAction, { exact: true })).toBeVisible();
    });

    test('collaboration panel opens from the status bar and the toggle dismisses it', async ({ page }) => {
        const toggle = page.getByRole('button', { name: 'Just you here. Toggle collaboration panel', exact: true });
        const panel = page.getByRole('dialog', { name: 'Collaborate', exact: true });

        await expect(panel).toHaveCount(0);
        await toggle.click();
        await expect(panel).toBeVisible();

        await toggle.click();
        await expect(panel).toHaveCount(0);
    });
});
