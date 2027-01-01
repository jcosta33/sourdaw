import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function add_track(page: import('@playwright/test').Page, kind: string): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill(`Add ${kind} Track`);
    await page.getByRole('option', { name: `Add ${kind} Track` }).click();
}

test.describe('Bus track — device add lands on the bus chain', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_track(page, 'Audio');
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await inspector.getByRole('button', { name: 'Create Bus' }).click();
        await expect(
            page
                .getByRole('grid', { name: /Track list/i })
                .getByText('Bus 1', { exact: true })
                .first()
        ).toBeVisible({
            timeout: 5000,
        });
    });

    test('adding Gluten to the bus creates a Bypass Gluten toggle on the bus chain', async ({ page }) => {
        const trackList = page.getByRole('grid', { name: /Track list/i }).first();
        await trackList
            .getByText('Bus 1', { exact: true })
            .first()
            .click({ position: { x: 4, y: 6 } });
        await page.waitForTimeout(300);

        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        const devicesBefore = await inspector.getByRole('button', { name: /^Bypass /i }).count();

        await inspector.getByRole('button', { name: 'Add device' }).click();
        await page.getByRole('menuitem', { name: /^Gluten$/ }).click();
        await page.waitForTimeout(800);

        await expect(inspector.getByRole('button', { name: /^Bypass Gluten$/i })).toBeVisible();
        const devicesAfter = await inspector.getByRole('button', { name: /^Bypass /i }).count();
        expect(devicesAfter).toBe(devicesBefore + 1);
    });
});
