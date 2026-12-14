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
        const preset = page.getByRole('combobox', { name: 'Preset', exact: true });
        const ceiling = page.getByRole('slider', { name: 'Master limiter ceiling', exact: true });
        await preset.selectOption({ label: 'Club / DJ' });
        await expect(preset).toHaveValue('club');
        await expect(ceiling).toHaveAttribute('aria-valuenow', '-0.5');
        await preset.selectOption({ label: 'Streaming Master' });
        await expect(preset).toHaveValue('streaming');
        await expect(ceiling).toHaveAttribute('aria-valuenow', '-1');
    });
});
