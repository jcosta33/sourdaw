import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function add_track(page: import('@playwright/test').Page, kind: string): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill(`Add ${kind} Track`);
    await page.getByRole('option', { name: `Add ${kind} Track` }).click();
}

// The Presets list filters by name or category, case-insensitively, and counts
// what is left. "Tube" matches only "Tube Crunch".
test.describe('Bacteria preset search — narrows list, clear restores', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_track(page, 'MIDI');

        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await inspector.getByRole('button', { name: 'Add device' }).click();
        await page.getByRole('menuitem', { name: /^Bacteria$/ }).click();
        await expect(inspector.getByRole('button', { name: /^Bypass Bacteria/i })).toBeVisible();
        await inspector.getByText('Bacteria', { exact: false }).first().click();
        await page.getByRole('button', { name: 'Presets', exact: true }).click();
        await expect(page.getByRole('dialog', { name: 'Bacteria presets' })).toBeVisible();
    });

    test('filling a narrow query drops the shown count; clearing restores it', async ({ page }) => {
        const list = page.getByRole('dialog', { name: 'Bacteria presets' });
        const search = list.getByRole('searchbox', { name: 'Search Bacteria presets' });
        const shown = list.getByText(/^\d+ presets?$/);

        // Baseline: every factory preset is listed.
        await expect(shown).toHaveText('15 presets');

        // Narrow: "Tube" matches only the "Tube Crunch" preset.
        await search.fill('Tube');
        await expect(shown).toHaveText('1 preset');
        await expect(list.getByRole('button', { name: 'Tube Crunch', exact: true })).toBeVisible();

        // Clear: the full list is restored.
        await search.fill('');
        await expect(shown).toHaveText('15 presets');
        await expect(list.getByRole('button', { name: 'Tube Crunch', exact: true })).toBeVisible();
    });
});
