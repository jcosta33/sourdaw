import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

async function openMixer(page: import('@playwright/test').Page): Promise<void> {
    const dock = page.getByTestId('toggle-bottom-dock');
    const isOpen = await dock.getAttribute('aria-pressed');
    if (isOpen === 'false') {
        await dock.click();
        await page.waitForTimeout(500);
    }
}

test.describe('Mixer snapshots & AI health — test-id targeted', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);

        // Add a track so the mixer has content.
        const emptyStateMidiButton = page.locator('button').filter({ hasText: 'MIDI' }).filter({ hasText: 'Keys' });
        await emptyStateMidiButton.waitFor({ state: 'visible' });
        await emptyStateMidiButton.click();
        const trackList = page.getByRole('grid', { name: /Track list/i }).first();
        await trackList.getByRole('row').filter({ hasText: /MIDI/i }).first().waitFor({ state: 'visible' });
        await openMixer(page);
    });

    const openOptions = async (page: import('@playwright/test').Page): Promise<void> => {
        await page.getByRole('button', { name: 'Mixer options' }).click();
    };

    test('mixer save snapshot entry is present via test ID', async ({ page }) => {
        await openOptions(page);
        const save = page.getByTestId('mixer-save-snapshot');
        await expect(save).toBeVisible({ timeout: 10_000 });
    });

    test('mixer AI health entry is present via test ID', async ({ page }) => {
        await openOptions(page);
        const health = page.getByTestId('mixer-ai-health');
        await expect(health).toBeVisible({ timeout: 10_000 });
    });

    test('mixer recall snapshot entry is present via test ID', async ({ page }) => {
        await openOptions(page);
        const recall = page.getByTestId('mixer-recall-snapshot');
        await expect(recall).toBeVisible({ timeout: 10_000 });
    });

    test('saving a snapshot creates a snapshot entry', async ({ page }) => {
        await openOptions(page);
        await page.getByTestId('mixer-save-snapshot').click();

        await openOptions(page);
        await page.getByTestId('mixer-recall-snapshot').click();

        await expect(page.getByRole('menuitem', { name: 'Snapshot 1', exact: true })).toBeVisible();
    });

    test('the save, health and recall entries sit in the menu together', async ({ page }) => {
        await openOptions(page);
        await expect(page.getByTestId('mixer-save-snapshot')).toBeVisible({ timeout: 10_000 });
        await expect(page.getByTestId('mixer-ai-health')).toBeVisible({ timeout: 10_000 });
        await expect(page.getByTestId('mixer-recall-snapshot')).toBeVisible({ timeout: 10_000 });
    });
});
