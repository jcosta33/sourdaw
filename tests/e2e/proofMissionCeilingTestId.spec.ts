import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function add_track(page: import('@playwright/test').Page, kind: string): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill(`Add ${kind} Track`);
    await page.getByRole('option', { name: `Add ${kind} Track` }).click();
}

test.describe('Proof master limiter ceiling — keyboard response', () => {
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

    test('ArrowUp increments aria-valuenow', async ({ page }) => {
        const ceiling = page.getByRole('slider', { name: 'Master limiter ceiling' }).first();
        await ceiling.focus();

        const before = Number(await ceiling.getAttribute('aria-valuenow'));
        await page.keyboard.press('ArrowUp');

        await expect.poll(async () => Number(await ceiling.getAttribute('aria-valuenow'))).toBeGreaterThan(before);
    });
});
