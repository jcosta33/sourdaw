import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

async function openFermenter(page: import('@playwright/test').Page): Promise<void> {
    const search = page.getByTestId('browser-search');
    if (!(await search.isVisible().catch(() => false))) {
        await page.getByTestId('toggle-browser').click();
    }
    await expect(search).toBeVisible();
    await search.fill('fermenter');
    // The Fermenter card must be reachable; if it is not, the panel-open
    // contract is broken and the test must fail rather than silently skip.
    const card = page.getByRole('button', { name: /^Fermenter/i }).first();
    await expect(card).toBeVisible({ timeout: 10_000 });
    await card.click();
    await expect(page.getByRole('button', { name: /Close Fermenter/i }).first()).toBeVisible({ timeout: 15_000 });
}

test.describe('Fermenter section tabs at the 320px floor', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('a keyboard-focused section tab is scrolled fully into view, clear of the right scroll arrow', async ({
        page,
    }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await openFermenter(page);

        const dialog = page.getByRole('dialog', { name: 'Fermenter', exact: true });
        await dialog.getByLabel('Resize Fermenter width', { exact: true }).press('Home');
        await dialog.getByLabel('Resize Fermenter height', { exact: true }).press('Home');
        await expect
            .poll(() =>
                dialog.evaluate((element) => {
                    const { width, height } = element.getBoundingClientRect();
                    return [Math.round(width), Math.round(height)];
                })
            )
            .toEqual([320, 160]);

        const tablist = dialog.getByRole('tablist', { name: 'Fermenter sections' });
        const oscillator = tablist.getByRole('tab', { name: 'Oscillator', exact: true });
        const effects = tablist.getByRole('tab', { name: 'Effects', exact: true });
        // The tab strip's wrapper holds the scroll arrows beside the scrolling tablist.
        const rightArrow = tablist.locator('..').getByRole('button', { name: 'Scroll tabs right', exact: true });

        // Effects is the fifth section, so four arrow presses reach it from Oscillator. At scroll 0 it
        // ends under the right arrow, inside the scrollport, so only the scroll padding makes the browser
        // scroll it clear.
        await oscillator.focus();
        for (let step = 0; step < 4; step += 1) {
            await page.keyboard.press('ArrowRight');
        }
        await expect(effects).toBeFocused();
        await expect(rightArrow).toHaveAttribute('tabindex', '0');

        // Focus scrolling settles asynchronously, so poll the geometry until the tab stops moving.
        await expect
            .poll(async () => {
                const tabBox = await effects.boundingBox();
                const arrowBox = await rightArrow.boundingBox();
                const stripBox = await tablist.boundingBox();
                if (!tabBox || !arrowBox || !stripBox) {
                    return null;
                }
                return {
                    inView: tabBox.x >= stripBox.x && tabBox.x + tabBox.width <= stripBox.x + stripBox.width,
                    clearOfArrow: tabBox.x + tabBox.width <= arrowBox.x,
                };
            })
            .toEqual({ inView: true, clearOfArrow: true });
    });
});
