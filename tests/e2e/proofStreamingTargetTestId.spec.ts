import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function add_track(page: import('@playwright/test').Page, kind: string): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill(`Add ${kind} Track`);
    await page.getByRole('option', { name: `Add ${kind} Track` }).click();
}

test.describe('Proof streaming-loudness target — selection applies target loudness', () => {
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

    test('selecting a different target updates its loudness', async ({ page }) => {
        const targetGroup = page.getByRole('radiogroup', { name: 'Target', exact: true });
        const streaming = targetGroup.getByRole('radio', { name: /^Streaming/ });
        const club = targetGroup.getByRole('radio', { name: /^Club \/ DJ/ });
        await expect(streaming).toHaveAttribute('aria-checked', 'true');
        await expect(streaming).toContainText('−14');
        await club.scrollIntoViewIfNeeded();
        const ownsHitTarget = await club.evaluate((element) => {
            const rect = element.getBoundingClientRect();
            const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
            return hit !== null && element.contains(hit);
        });
        expect(ownsHitTarget).toBe(true);
        await club.click();
        await expect(club).toHaveAttribute('aria-checked', 'true');
        await expect(streaming).toHaveAttribute('aria-checked', 'false');
        await expect(club).toContainText('−6');
    });
});
