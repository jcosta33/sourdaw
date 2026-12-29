import { test, expect } from './e2eTest';
import { choose_view_entry, close_view_menu, launch_new_project, open_view_menu, setupWorkspace } from './e2eUtils';

test.describe('Panel toggles round-trip — test-id targeted', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('track list toggle round-trips aria-checked', async ({ page }) => {
        const toggle = page.getByTestId('toggle-track-list');
        await open_view_menu(page);
        await expect(toggle).toBeVisible({ timeout: 10_000 });

        const before = await toggle.getAttribute('aria-checked');
        await toggle.click();
        await open_view_menu(page);
        await expect(toggle).not.toHaveAttribute('aria-checked', before ?? '');

        // Toggle back.
        await choose_view_entry(page, 'toggle-track-list');
        await open_view_menu(page);
        await expect(toggle).toHaveAttribute('aria-checked', before ?? '');
    });

    test('inspector toggle round-trips aria-pressed', async ({ page }) => {
        const toggle = page.getByTestId('toggle-inspector');
        await expect(toggle).toBeVisible({ timeout: 10_000 });

        const before = await toggle.getAttribute('aria-pressed');
        await toggle.click();
        await page.waitForTimeout(300);
        await expect(toggle).not.toHaveAttribute('aria-pressed', before ?? '');

        await toggle.click();
        await page.waitForTimeout(300);
        await expect(toggle).toHaveAttribute('aria-pressed', before ?? '');
    });

    test('bottom dock toggle round-trips aria-pressed', async ({ page }) => {
        const toggle = page.getByTestId('toggle-bottom-dock');
        await expect(toggle).toBeVisible({ timeout: 10_000 });

        const before = await toggle.getAttribute('aria-pressed');
        await toggle.click();
        await page.waitForTimeout(300);
        await expect(toggle).not.toHaveAttribute('aria-pressed', before ?? '');

        await toggle.click();
        await page.waitForTimeout(300);
        await expect(toggle).toHaveAttribute('aria-pressed', before ?? '');
    });

    test('dual view toggle round-trips aria-checked', async ({ page }) => {
        const toggle = page.getByTestId('toggle-dual-view');
        await open_view_menu(page);
        await expect(toggle).toBeVisible({ timeout: 10_000 });

        const before = await toggle.getAttribute('aria-checked');
        await toggle.click();
        await open_view_menu(page);
        await expect(toggle).not.toHaveAttribute('aria-checked', before ?? '');

        await choose_view_entry(page, 'toggle-dual-view');
        await open_view_menu(page);
        await expect(toggle).toHaveAttribute('aria-checked', before ?? '');
    });

    test('multiple panels can be open simultaneously', async ({ page }) => {
        const trackList = page.getByTestId('toggle-track-list');
        const inspector = page.getByTestId('toggle-inspector');
        const dock = page.getByTestId('toggle-bottom-dock');

        // Open all three.
        await open_view_menu(page);
        const tlBefore = await trackList.getAttribute('aria-checked');
        if (tlBefore === 'false') {
            await trackList.click();
        } else {
            await close_view_menu(page);
        }
        const insBefore = await inspector.getAttribute('aria-pressed');
        if (insBefore === 'false') {
            await inspector.click();
        }
        const dockBefore = await dock.getAttribute('aria-pressed');
        if (dockBefore === 'false') {
            await dock.click();
        }
        await page.waitForTimeout(500);

        // All should be pressed=true.
        await expect(inspector).toHaveAttribute('aria-pressed', 'true');
        await expect(dock).toHaveAttribute('aria-pressed', 'true');
        await open_view_menu(page);
        await expect(trackList).toHaveAttribute('aria-checked', 'true');
    });
});
