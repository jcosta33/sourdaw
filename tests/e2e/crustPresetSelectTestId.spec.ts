import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function add_track(page: import('@playwright/test').Page, kind: string): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill(`Add ${kind} Track`);
    await page.getByRole('option', { name: `Add ${kind} Track` }).click();
}

// Crust preset selector: the Presets key's list loads a factory preset patch.
// Selecting a different preset changes the patch name, observable as the name
// in the window row's preset slot.
test.describe('Crust preset selection — patch name changes', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_track(page, 'MIDI');

        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await inspector.getByRole('button', { name: 'Add device' }).click();
        await page.getByRole('menuitem', { name: /^Crust$/ }).click();
        await page.waitForTimeout(800);
        await expect(inspector.getByRole('button', { name: /^Bypass Crust$/i })).toBeVisible();
        await inspector.getByText('Crust', { exact: false }).first().click();
        await page.waitForTimeout(800);
    });

    test('keeps the Presets key in the window row, beside close', async ({ page }) => {
        const dialog = page.getByRole('dialog', { name: 'Crust' });
        const presets = await dialog.getByRole('button', { name: 'Presets', exact: true }).boundingBox();
        const close = await dialog.getByRole('button', { name: 'Close Crust', exact: true }).boundingBox();
        if (!presets || !close) {
            throw new Error('Expected the Presets key and the close button to be drawn');
        }

        const apart = Math.abs(presets.y + presets.height / 2 - (close.y + close.height / 2));
        expect(apart).toBeLessThan(close.height / 2);
    });

    test('selecting a different preset changes the patch name readout', async ({ page }) => {
        const dialog = page.getByRole('dialog', { name: 'Crust', exact: true });
        const preset = dialog.getByRole('group', { name: 'Preset', exact: true });
        await expect(preset).toBeVisible({ timeout: 5000 });
        const nameBefore = (await preset.innerText()).trim();

        const presetsKey = page.getByRole('button', { name: 'Presets', exact: true });
        await presetsKey.press('Enter');
        const list = page.getByRole('dialog', { name: 'Crust presets', exact: true });
        await expect(list).toBeVisible({ timeout: 5000 });
        const rows = list.getByRole('group', { name: 'Factory presets', exact: true });
        await expect(rows.getByRole('button')).toHaveCount(8);

        // A preset other than the one the window already names.
        const chosenName = (await rows.getByRole('button', { pressed: false }).first().innerText()).trim();
        expect(chosenName).not.toBe(nameBefore);
        const choice = rows.getByRole('button', { name: chosenName, exact: true });
        await choice.press('Enter');

        // The slot's name changed to the chosen preset: a real preset swap.
        await expect(preset).toHaveText(chosenName);
        await expect(choice).toHaveAttribute('aria-pressed', 'true');

        await page.keyboard.press('Escape');
        await expect(list).toBeHidden();
        await expect(presetsKey).toBeFocused();
        await expect(dialog).toBeVisible();
    });
});
