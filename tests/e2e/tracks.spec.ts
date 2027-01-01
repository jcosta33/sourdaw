import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

test.describe('Track Management', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('Can create, rename, duplicate, and delete a track', async ({ page }) => {
        // 1. Create a track
        const emptyStateMidiButton = page.locator('button').filter({ hasText: 'MIDI' }).filter({ hasText: 'Keys' });
        await emptyStateMidiButton.waitFor({ state: 'visible' });
        await emptyStateMidiButton.click();

        const trackList = page.getByRole('grid', { name: /Track list/i }).first();
        // Wait for the first row to be visible and ensure it contains MIDI originally
        const firstTrackRow = trackList.getByRole('row').first();
        await expect(firstTrackRow).toBeVisible();
        await expect(firstTrackRow).toContainText(/MIDI/i);

        // 2. Rename track
        await firstTrackRow.click({ button: 'right' });
        const renameItem = page.getByRole('menuitem', { name: /Rename/i });
        await expect(renameItem).toBeVisible();
        await renameItem.click();

        const renameInput = page.getByRole('menu').getByRole('textbox');
        await expect(renameInput).toBeVisible();
        await renameInput.fill('Synth Lead');
        await renameInput.press('Enter');

        // Wait for rename to apply
        await expect(renameInput).not.toBeVisible();
        await expect(firstTrackRow).toContainText('Synth Lead');

        // Verify there is exactly 1 track named Synth Lead
        const synthLeadTrackNames = trackList.locator('[data-track-name]').filter({ hasText: 'Synth Lead' });
        await expect(synthLeadTrackNames).toHaveCount(1);

        // Wait for rename menu to be fully dismissed
        await expect(page.getByRole('menu')).toHaveCount(0);

        // 3. Duplicate track
        await synthLeadTrackNames.first().click({ button: 'right' });
        const duplicateItem = page.getByRole('menuitem', { name: /Duplicate Track/i });
        await expect(duplicateItem).toBeVisible();
        await duplicateItem.click();

        await expect(synthLeadTrackNames).toHaveCount(2);

        // Find the duplicate row by checking the parent row of the second name
        const duplicatedTrackName = synthLeadTrackNames.nth(1);
        await expect(duplicatedTrackName).toBeVisible();

        // 4. Delete track
        await duplicatedTrackName.click({ button: 'right' });
        const deleteItem = page.getByRole('menuitem', { name: /Delete Track/i });
        await expect(deleteItem).toBeVisible();
        await deleteItem.click();

        // Handle confirmation dialog
        const dialog = page.getByRole('dialog', { name: /Delete/i });
        await expect(dialog).toBeVisible();
        const confirmButton = dialog.getByRole('button', { name: 'Delete' });
        await confirmButton.click();

        // Verify track is deleted
        await expect(synthLeadTrackNames).toHaveCount(1);
    });

    test('returns focus to the arrangement after deleting the last track with the keyboard', async ({ page }) => {
        const emptyStateMidiButton = page.locator('button').filter({ hasText: 'MIDI' }).filter({ hasText: 'Keys' });
        await emptyStateMidiButton.waitFor({ state: 'visible' });
        await emptyStateMidiButton.click();

        const grid = page.getByRole('grid', { name: /Track list/i }).first();
        const row = grid.getByRole('row').first();
        await expect(row).toBeVisible();

        await row.focus();
        await row.press('Delete');

        const dialog = page.getByRole('dialog', { name: /Delete/i });
        await expect(dialog).toBeVisible();
        await dialog.getByRole('button', { name: 'Delete' }).click();

        await expect(grid).toHaveCount(0);
        await expect(page.locator('main#main-content')).toBeFocused();
    });
});
