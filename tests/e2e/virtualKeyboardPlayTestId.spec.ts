import { test, expect } from './e2eTest';
import { choose_view_entry, close_view_menu, launch_new_project, open_view_menu, setupWorkspace } from './e2eUtils';

test.describe('Virtual keyboard interaction', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('virtual keyboard opens via test ID', async ({ page }) => {
        const vk = page.getByTestId('toggle-virtual-keyboard');
        await choose_view_entry(page, 'toggle-virtual-keyboard');
        await open_view_menu(page);
        await expect(vk).toHaveAttribute('aria-checked', 'true');
        await close_view_menu(page);

        const keyboard = page.getByRole('region', { name: 'Virtual Piano Keyboard' });
        await expect(keyboard).toBeVisible({ timeout: 5000 });
    });

    test('open virtual keyboard swallows app shortcuts from unmodified keys', async ({ page }) => {
        await choose_view_entry(page, 'toggle-virtual-keyboard');
        const keyboard = page.getByRole('region', { name: 'Virtual Piano Keyboard' });
        await expect(keyboard).toBeVisible();

        // Shift+Slash opens the shortcut cheat sheet when the keyboard is closed.
        await page.keyboard.press('Shift+Slash');
        await expect(page.getByRole('dialog', { name: /Keyboard shortcuts/i })).toHaveCount(0);

        await page.keyboard.press('Escape');
        await expect(keyboard).not.toBeVisible();
        await page.keyboard.press('Shift+Slash');
        await expect(page.getByRole('dialog', { name: /Keyboard shortcuts/i })).toBeVisible();
    });

    test('virtual keyboard close button works', async ({ page }) => {
        await choose_view_entry(page, 'toggle-virtual-keyboard');
        await page.waitForTimeout(500);

        const closeBtn = page.getByRole('button', { name: 'Close virtual keyboard' });
        await closeBtn.click();
        await page.waitForTimeout(300);

        const keyboard = page.getByRole('region', { name: 'Virtual Piano Keyboard' });
        await expect(keyboard).not.toBeVisible();
    });

    test('VK toggle can be opened and closed repeatedly', async ({ page }) => {
        const vk = page.getByTestId('toggle-virtual-keyboard');

        for (let i = 0; i < 3; i += 1) {
            await choose_view_entry(page, 'toggle-virtual-keyboard');
            await open_view_menu(page);
            await expect(vk).toHaveAttribute('aria-checked', 'true');
            await page.waitForTimeout(200);
            await choose_view_entry(page, 'toggle-virtual-keyboard');
            await open_view_menu(page);
            await expect(vk).toHaveAttribute('aria-checked', 'false');
            await close_view_menu(page);
            await page.waitForTimeout(200);
        }
    });

    test('VK coexists with transport and track list', async ({ page }) => {
        await choose_view_entry(page, 'toggle-virtual-keyboard');
        await page.waitForTimeout(500);

        await expect(page.getByTestId('transport-play')).toBeVisible();
        await expect(page.getByTestId('transport-stop')).toBeVisible();
    });
});
