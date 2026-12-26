import { expect, test } from './e2eTest';
import { close_view_menu, launch_new_project, open_view_menu, setupWorkspace } from './e2eUtils';

test.describe('View menu in compact transport', () => {
    test.beforeEach(async ({ page }) => {
        await page.setViewportSize({ width: 1024, height: 900 });
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('Escape returns focus to the View key and leaves the next popover free', async ({ page }) => {
        const viewKey = page.getByRole('button', { name: 'View', exact: true });
        const moreDialog = page.getByRole('dialog', { name: 'More transport controls' });

        await open_view_menu(page);
        await close_view_menu(page);
        await expect(viewKey).toBeFocused();

        await page.getByRole('button', { name: 'More transport controls' }).click();
        await expect(moreDialog).toBeVisible();
    });

    test('choosing an entry from the keyboard returns focus to the View key', async ({ page }) => {
        const viewKey = page.getByRole('button', { name: 'View', exact: true });
        const trackList = page.getByTestId('toggle-track-list');

        await viewKey.focus();
        await page.keyboard.press('Enter');
        await expect(trackList).toBeFocused();
        await page.keyboard.press('Enter');

        await expect(page.getByRole('menu', { name: 'View', exact: true })).toHaveCount(0);
        await expect(viewKey).toBeFocused();
        await open_view_menu(page);
        await expect(trackList).toHaveAttribute('aria-checked', 'false');
    });
});
