import { test, expect } from './e2eTest';
import { choose_view_entry, close_view_menu, launch_new_project, open_view_menu, setupWorkspace } from './e2eUtils';

test.describe('Virtual keyboard & panel toggles — test-id targeted', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('virtual keyboard toggle opens and closes via test ID', async ({ page }) => {
        const vkToggle = page.getByTestId('toggle-virtual-keyboard');
        await open_view_menu(page);
        await expect(vkToggle).toBeVisible();
        await expect(vkToggle).toHaveAttribute('aria-checked', 'false');

        // Open.
        await vkToggle.click();
        await open_view_menu(page);
        await expect(vkToggle).toHaveAttribute('aria-checked', 'true');
        await close_view_menu(page);

        // Virtual keyboard should be visible.
        const keyboard = page.getByRole('region', { name: 'Virtual Piano Keyboard' });
        await expect(keyboard).toBeVisible({ timeout: 5000 });

        // Close.
        await choose_view_entry(page, 'toggle-virtual-keyboard');
        await open_view_menu(page);
        await expect(vkToggle).toHaveAttribute('aria-checked', 'false');
        await expect(keyboard).not.toBeVisible();
    });

    test('Escape closes the virtual keyboard without it holding focus', async ({ page }) => {
        await choose_view_entry(page, 'toggle-virtual-keyboard');
        const keyboard = page.getByRole('region', { name: 'Virtual Piano Keyboard' });
        await expect(keyboard).toBeVisible();

        // The panel captures the computer keyboard globally, so it is not a focus target.
        expect(await keyboard.getAttribute('tabindex')).toBeNull();

        await page.keyboard.press('Escape');
        await expect(keyboard).not.toBeVisible();
        await open_view_menu(page);
        await expect(page.getByTestId('toggle-virtual-keyboard')).toHaveAttribute('aria-checked', 'false');
    });

    test('virtual keyboard close button works', async ({ page }) => {
        await choose_view_entry(page, 'toggle-virtual-keyboard');
        await page.waitForTimeout(500);

        const keyboard = page.getByRole('region', { name: 'Virtual Piano Keyboard' });
        await expect(keyboard).toBeVisible();

        // Click the close button inside the keyboard.
        await page.getByRole('button', { name: 'Close virtual keyboard' }).click();
        await expect(keyboard).not.toBeVisible();

        // The View menu should reflect closed state.
        await open_view_menu(page);
        await expect(page.getByTestId('toggle-virtual-keyboard')).toHaveAttribute('aria-checked', 'false');
    });

    test('inspector toggle opens and closes via aria-label', async ({ page }) => {
        const inspector = page.getByRole('button', { name: 'Toggle inspector' });
        await expect(inspector).toBeVisible();

        const before = await inspector.getAttribute('aria-pressed');
        await inspector.click();
        await page.waitForTimeout(300);
        await expect(inspector).not.toHaveAttribute('aria-pressed', before ?? '');
    });

    test('bottom dock toggle round-trips via aria-label', async ({ page }) => {
        const dock = page.getByRole('button', { name: 'Toggle bottom dock' });
        await expect(dock).toBeVisible();

        const before = await dock.getAttribute('aria-pressed');
        await dock.click();
        await page.waitForTimeout(300);
        await expect(dock).not.toHaveAttribute('aria-pressed', before ?? '');
    });
});
