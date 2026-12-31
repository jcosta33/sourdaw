import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function add_track(page: import('@playwright/test').Page, kind: string): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill(`Add ${kind} Track`);
    await page.getByRole('option', { name: `Add ${kind} Track` }).click();
}

// The High cut, Low cut, Damping and Gravity knobs are live on the default plate
// algorithm; only fdn, spring and reverse disable any of them.
test.describe('ProofChamber tail knobs — keyboard response', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_track(page, 'MIDI');

        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await inspector.getByRole('button', { name: 'Add device' }).click();
        await page.getByRole('menuitem', { name: /^Dutch Oven$/ }).click();
        await expect(inspector.getByRole('button', { name: /^Bypass Dutch Oven$/i })).toBeVisible();

        await inspector.getByText('Dutch Oven', { exact: false }).first().click();
        await expect(page.getByRole('slider', { name: 'Size' })).toBeVisible({ timeout: 15_000 });
    });

    test('High cut knob responds to keyboard', async ({ page }) => {
        const highCut = page.getByRole('slider', { name: 'High cut' }).first();
        await expect(highCut).toBeVisible({ timeout: 5000 });
        await highCut.focus();
        const before = Number(await highCut.getAttribute('aria-valuenow'));
        await page.keyboard.press('ArrowUp');
        await expect.poll(async () => Number(await highCut.getAttribute('aria-valuenow'))).toBeGreaterThan(before);
    });

    test('Low cut knob responds to keyboard', async ({ page }) => {
        const lowCut = page.getByRole('slider', { name: 'Low cut' }).first();
        await expect(lowCut).toBeVisible({ timeout: 5000 });
        await lowCut.focus();
        const before = Number(await lowCut.getAttribute('aria-valuenow'));
        await page.keyboard.press('ArrowUp');
        await expect.poll(async () => Number(await lowCut.getAttribute('aria-valuenow'))).toBeGreaterThan(before);
    });

    test('Damping knob responds to keyboard', async ({ page }) => {
        const damping = page.getByRole('slider', { name: 'Damping' }).first();
        await expect(damping).toBeVisible({ timeout: 5000 });
        await damping.focus();
        const before = Number(await damping.getAttribute('aria-valuenow'));
        await page.keyboard.press('ArrowUp');
        await expect.poll(async () => Number(await damping.getAttribute('aria-valuenow'))).toBeGreaterThan(before);
    });

    test('Gravity knob responds to keyboard', async ({ page }) => {
        const gravity = page.getByRole('slider', { name: 'Gravity' }).first();
        await expect(gravity).toBeVisible({ timeout: 5000 });
        await gravity.focus();
        await page.keyboard.press('Home');
        await expect(gravity).toHaveAttribute('aria-valuenow', '-1');
        const before = Number(await gravity.getAttribute('aria-valuenow'));
        await page.keyboard.press('ArrowUp');
        await expect.poll(async () => Number(await gravity.getAttribute('aria-valuenow'))).toBeGreaterThan(before);
    });
});
