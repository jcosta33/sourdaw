import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

async function openBakery(page: import('@playwright/test').Page): Promise<void> {
    const isMac = await page.evaluate(() => navigator.platform.toUpperCase().includes('MAC'));
    await page.keyboard.press(isMac ? 'Meta+Shift+E' : 'Control+Shift+E');
    await expect(page.getByRole('dialog').filter({ hasText: /Export audio/i })).toBeVisible({ timeout: 10_000 });
}

test.describe('Bakery control geometry', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('the dither Off choice activates and remains selected after reopening', async ({ page }) => {
        await openBakery(page);

        const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
        const off = dialog.getByRole('radio', { name: 'Off', exact: true });
        await off.click();
        await expect
            .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('sourdaw:export-settings') ?? '{}').dither))
            .toBe('none');

        await page.keyboard.press('Escape');
        await expect(dialog).not.toBeVisible();
        await openBakery(page);

        const selectedBackground = await dialog
            .getByRole('radio', { name: 'Off', exact: true })
            .evaluate((element) => getComputedStyle(element).backgroundColor);
        const unselectedBackground = await dialog
            .getByRole('radio', { name: 'Repeatable', exact: true })
            .evaluate((element) => getComputedStyle(element).backgroundColor);
        expect(selectedBackground).not.toBe(unselectedBackground);
    });

    test('all Fidelity controls remain reachable by scrolling the dialog', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 420 });
        await openBakery(page);

        const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
        const repeatable = dialog.getByRole('radio', { name: 'Repeatable', exact: true });
        await expect(repeatable).toBeEnabled();

        const dialogBox = await dialog.boundingBox();
        if (!dialogBox) {
            throw new Error('Bakery dialog bounding box not available');
        }

        const readScrollablePositions = async (): Promise<number[]> =>
            dialog.evaluate((dialogElement) => {
                const elements = [dialogElement, ...dialogElement.querySelectorAll('*')];
                return elements
                    .filter((element) => {
                        const { overflowY } = getComputedStyle(element);
                        return (
                            (overflowY === 'auto' || overflowY === 'scroll') &&
                            element.scrollHeight > element.clientHeight
                        );
                    })
                    .map((element) => element.scrollTop);
            });

        const isRepeatableReachable = async (): Promise<boolean> =>
            repeatable.evaluate((element) => {
                if (element.getClientRects().length === 0) {
                    return false;
                }
                const rect = element.getBoundingClientRect();
                let top = 0;
                let left = 0;
                let bottom = document.documentElement.clientHeight;
                let right = document.documentElement.clientWidth;

                const clipOverflows = new Set(['auto', 'scroll', 'hidden', 'clip']);
                let ancestor = element.parentElement;
                while (ancestor !== null) {
                    const style = getComputedStyle(ancestor);
                    const clipsY = clipOverflows.has(style.overflowY);
                    const clipsX = clipOverflows.has(style.overflowX);
                    if (clipsY || clipsX) {
                        const ancestorRect = ancestor.getBoundingClientRect();
                        if (clipsY) {
                            top = Math.max(top, ancestorRect.top);
                            bottom = Math.min(bottom, ancestorRect.bottom);
                        }
                        if (clipsX) {
                            left = Math.max(left, ancestorRect.left);
                            right = Math.min(right, ancestorRect.right);
                        }
                    }
                    ancestor = ancestor.parentElement;
                }

                return rect.top >= top && rect.left >= left && rect.bottom <= bottom && rect.right <= right;
            });

        expect(await isRepeatableReachable()).toBe(false);

        await page.mouse.move(dialogBox.x + dialogBox.width / 2, dialogBox.y + dialogBox.height / 2);
        for (let attempt = 0; attempt < 8; attempt += 1) {
            if (await isRepeatableReachable()) {
                break;
            }
            await page.mouse.wheel(0, 500);
        }

        expect(await isRepeatableReachable()).toBe(true);
        expect((await readScrollablePositions()).some((scrollTop) => scrollTop > 0)).toBe(true);
        await repeatable.click({ timeout: 2_000 });
        await expect
            .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('sourdaw:export-settings') ?? '{}').dither))
            .toBe('seeded');
    });
});
