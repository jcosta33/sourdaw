import { test, expect } from './e2eTest';
import { choose_view_entry, launch_new_project, setupWorkspace } from './e2eUtils';

test.describe('Generate panel — test-id targeted', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('opening generate panel shows Patterns and AI tabs', async ({ page }) => {
        await choose_view_entry(page, 'toggle-generate');

        await expect(page.getByRole('button', { name: 'Patterns', exact: true })).toBeVisible({ timeout: 5000 });
        await expect(page.getByRole('button', { name: 'AI', exact: true })).toBeVisible({ timeout: 5000 });
    });

    test('Patterns tab is active by default', async ({ page }) => {
        await choose_view_entry(page, 'toggle-generate');

        const patterns = page.getByRole('button', { name: 'Patterns', exact: true });
        const ai = page.getByRole('button', { name: 'AI', exact: true });

        // Patterns is pressed, AI is not.
        await expect(patterns).toHaveAttribute('aria-pressed', 'true');
        await expect(ai).toHaveAttribute('aria-pressed', 'false');
    });

    test('switching to AI tab changes the pressed button', async ({ page }) => {
        await choose_view_entry(page, 'toggle-generate');

        const ai = page.getByRole('button', { name: 'AI', exact: true });
        await expect(ai).toHaveAttribute('aria-pressed', 'false');

        await ai.click();

        await expect(ai).toHaveAttribute('aria-pressed', 'true');
        await expect(page.getByText('Describe the Music')).toBeVisible();
    });

    test('switching back to Patterns tab restores active state', async ({ page }) => {
        await choose_view_entry(page, 'toggle-generate');

        const patterns = page.getByRole('button', { name: 'Patterns', exact: true });
        const ai = page.getByRole('button', { name: 'AI', exact: true });

        await ai.click();
        await expect(ai).toHaveAttribute('aria-pressed', 'true');

        await patterns.click();

        await expect(patterns).toHaveAttribute('aria-pressed', 'true');
        await expect(page.getByLabel('Search MIDI patterns')).toBeVisible();
    });

    test('generate panel shows content below tabs', async ({ page }) => {
        await choose_view_entry(page, 'toggle-generate');

        await expect(page.getByLabel('Search MIDI patterns')).toBeVisible({ timeout: 5000 });
    });
});
