import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function add_track(page: import('@playwright/test').Page, kind: string): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill(`Add ${kind} Track`);
    await page.getByRole('option', { name: `Add ${kind} Track` }).click();
}

test.describe('Proof preset selection — applies the mastering patch', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_track(page, 'MIDI');

        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await inspector.getByRole('button', { name: 'Add device' }).click();
        await page.getByRole('menuitem', { name: /^Proof$/ }).click();
        await expect(inspector.getByRole('button', { name: /^Bypass Proof$/i })).toBeVisible();
        await inspector.getByText('Proof', { exact: false }).first().click();
        await expect(page.getByRole('slider', { name: 'Master limiter ceiling' })).toBeVisible({
            timeout: 15_000,
        });
    });

    test('selecting a preset updates the selected preset and its ceiling', async ({ page }) => {
        const preset = page.getByRole('group', { name: 'Preset', exact: true });
        const presetsMenuButton = page.getByRole('button', { name: 'Presets', exact: true });
        const ceiling = page.getByRole('slider', { name: 'Master limiter ceiling', exact: true });
        await presetsMenuButton.click();
        const menu = page.getByRole('dialog', { name: 'Proof presets', exact: true });
        await menu.getByRole('button', { name: 'Club / DJ', exact: true }).click();
        await expect(preset).toHaveText('Club / DJ');
        await expect(ceiling).toHaveAttribute('aria-valuenow', '-0.5');
        await menu.getByRole('button', { name: 'Streaming Master', exact: true }).click();
        await expect(preset).toHaveText('Streaming Master');
        await expect(ceiling).toHaveAttribute('aria-valuenow', '-1');
    });
});
