import { type Locator, type Page } from '@playwright/test';

import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

type MainRail = {
    /** The horizontal tab strip that actually scrolls (parent of the tab buttons). */
    scroller: Locator;
    scrollLeftButton: Locator;
    scrollRightButton: Locator;
};

async function ensureBrowserOpen(page: Page): Promise<void> {
    const search = page.getByTestId('browser-search');
    if (!(await search.isVisible().catch(() => false))) {
        await page.getByTestId('toggle-browser').click();
    }
    // The browser panel must be open; if it is not, the harness contract is
    // broken and the test must fail rather than silently skip.
    await expect(search).toBeVisible({ timeout: 10_000 });
}

/**
 * Locate the browser sidebar's main rail (Instruments | Effects | Library)
 * plus its two scroll buttons.
 *
 * The rail renders tab buttons as direct children of the scrolling flex div,
 * and both scroll buttons live in the same relative wrapper one level above
 * that scroller, so the tab button's parent chain pins the trio without
 * relying on CSS classes or a global aria-label match (the Library sub-rail
 * mounts a second DawTabStrip with its own scroll buttons).
 */
async function getMainRail(page: Page): Promise<MainRail> {
    const browser = page.getByRole('complementary', { name: 'Browser panel' });
    const instrumentsTab = browser.getByRole('tab', { name: 'Instruments', exact: true });
    await expect(instrumentsTab).toBeVisible({ timeout: 10_000 });

    const scroller = instrumentsTab.locator('..');
    const railWrapper = scroller.locator('..');
    return {
        scroller,
        scrollLeftButton: railWrapper.getByRole('button', { name: 'Scroll tabs left' }),
        scrollRightButton: railWrapper.getByRole('button', { name: 'Scroll tabs right' }),
    };
}

/**
 * Narrows the browser sidebar below what its resize handle allows. Three arrow
 * presses of 10px take the 222px default to the handle's 200px floor, then a
 * 600px window makes the shell take 22px more from the sidebar to keep the
 * arrangement usable. The library sub-tabs share the sidebar width and never
 * shrink below their labels, so they only overflow at such a narrow width.
 */
async function squeezeBrowserSidebar(page: Page): Promise<void> {
    const handle = page.getByRole('separator', { name: 'Resize sidebar' });
    await handle.focus();
    for (let step = 0; step < 3; step += 1) {
        await page.keyboard.press('ArrowLeft');
    }
    await expect(handle).toHaveAttribute('aria-valuenow', '200');

    await page.setViewportSize({ width: 600, height: 720 });
    await expect(handle).toHaveAttribute('aria-valuenow', '178');
}

/**
 * Gating note: the scroll buttons are always mounted but inert (opacity-0,
 * pointer-events-none, tabIndex -1) unless the tab strip overflows its
 * container. The sidebar starts at 222px and is resizable down to 200px; a
 * narrow window squeezes it further. The three main tabs fit at the default
 * width. The library sub-tabs overflow in the squeezed sidebar, and the
 * overflow assertion there is the honest gate: if they ever fit, it fails and
 * says so instead of pretending the buttons were exercised.
 */
test.describe('DawTabStrip scroll buttons — browser sidebar', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await ensureBrowserOpen(page);
    });

    test('the three main tabs fit the default sidebar with both scroll buttons inert', async ({ page }) => {
        const { scroller, scrollLeftButton, scrollRightButton } = await getMainRail(page);

        await expect(scroller.getByRole('tab')).toHaveText(['Instruments', 'Effects', 'Library']);
        await expect
            .poll(() => scroller.evaluate((element) => element.scrollWidth - element.clientWidth))
            .toBeLessThanOrEqual(1);
        await expect(scrollLeftButton).toHaveAttribute('tabindex', '-1');
        await expect(scrollRightButton).toHaveAttribute('tabindex', '-1');
    });

    test('library sub-rail scroll buttons are gated and scroll the strip back and forth', async ({ page }) => {
        const { scroller: mainScroller } = await getMainRail(page);
        await mainScroller.getByRole('tab', { name: 'Library', exact: true }).click();
        await squeezeBrowserSidebar(page);

        // The sub-rail mounts inside the library view; find it via its own tab button.
        const browser = page.getByRole('complementary', { name: 'Browser panel' });
        const foldersTab = browser.getByRole('tab', { name: 'Folders', exact: true });
        await expect(foldersTab).toBeVisible({ timeout: 10_000 });

        const subScroller = foldersTab.locator('..');
        const subWrapper = subScroller.locator('..');
        const subScrollLeft = subWrapper.getByRole('button', { name: 'Scroll tabs left' });
        const subScrollRight = subWrapper.getByRole('button', { name: 'Scroll tabs right' });

        // In the squeezed sidebar the three sub-tabs no longer fit their strip.
        const overflow = await subScroller.evaluate((element) => element.scrollWidth - element.clientWidth);
        expect(overflow).toBeGreaterThan(1);

        // At scroll position 0 the left button is inert and the right one is active.
        await expect(subScrollLeft).toHaveAttribute('tabindex', '-1');
        await expect(subScrollRight).toHaveAttribute('tabindex', '0');

        // Scrolling right is a real state change on the strip: scrollLeft leaves 0.
        await subScrollRight.click();
        await expect
            .poll(() => subScroller.evaluate((element) => element.scrollLeft), { timeout: 10_000 })
            .toBeGreaterThan(0);

        // Having scrolled, the left button becomes active.
        await expect(subScrollLeft).toHaveAttribute('tabindex', '0');

        // Scrolling back left returns the strip to its origin and re-gates the left button.
        await subScrollLeft.click();
        await expect
            .poll(() => subScroller.evaluate((element) => element.scrollLeft), { timeout: 10_000 })
            .toBeLessThanOrEqual(1);
        await expect(subScrollLeft).toHaveAttribute('tabindex', '-1');
    });
});
