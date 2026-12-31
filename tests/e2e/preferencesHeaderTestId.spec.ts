import { type Locator, type Page } from '@playwright/test';

import { test, expect } from './e2eTest';
import { choose_view_entry, launch_new_project, setupWorkspace } from './e2eUtils';

// The smallest window the desktop shell allows: `minWidth` and `minHeight` in `electron/main.ts`.
const SMALLEST_WINDOW = { width: 1024, height: 600 };
const USUAL_WINDOW = { width: 1440, height: 900 };
// The browser build also runs in windows the desktop shell would not allow.
const PHONE_WINDOW = { width: 360, height: 740 };

const PAGES = [
    { nav: 'General', title: 'General' },
    { nav: 'Appearance', title: 'Appearance' },
    { nav: 'Layout', title: 'Layout' },
    { nav: 'Audio', title: 'Audio' },
    { nav: 'MIDI', title: 'MIDI' },
    { nav: 'Performance', title: 'Performance' },
    { nav: 'AI', title: 'AI' },
    { nav: 'Shortcuts', title: 'Keyboard Shortcuts' },
] as const;

/**
 * Scrolls the page from top to end and names every control that is ever painted under the close button. A
 * control counts only as far as the boxes clipping it let it show.
 */
async function controlsUnderCloseButton(dialog: Locator): Promise<string[]> {
    return dialog.evaluate((element) => {
        const close = element.querySelector('[data-slot="dialog-close"]');
        const column = element.firstElementChild?.children[1];
        if (!close || !column) {
            throw new Error('the dialog has no close button or no page column');
        }
        const innerScroller = column.querySelector(':scope > .overflow-y-auto');
        const scroller = column.matches('.overflow-y-auto') ? column : innerScroller;
        if (!scroller) {
            throw new Error('the page column has no scrolling body');
        }
        const closeBox = close.getBoundingClientRect();
        const found = new Set<string>();

        const paintedUnderClose = (control: Element): boolean => {
            let { top, right, bottom, left } = control.getBoundingClientRect();
            for (let parent = control.parentElement; parent && parent !== element; parent = parent.parentElement) {
                if (getComputedStyle(parent).overflowY !== 'visible') {
                    const box = parent.getBoundingClientRect();
                    top = Math.max(top, box.top);
                    right = Math.min(right, box.right);
                    bottom = Math.min(bottom, box.bottom);
                    left = Math.max(left, box.left);
                }
            }
            return (
                Math.min(right, closeBox.right) > Math.max(left, closeBox.left) &&
                Math.min(bottom, closeBox.bottom) > Math.max(top, closeBox.top)
            );
        };

        const end = scroller.scrollHeight - scroller.clientHeight;
        for (let offset = 0; offset < end + 8; offset += 8) {
            scroller.scrollTop = Math.min(offset, end);
            for (const control of column.querySelectorAll('button, a[href], input, select, textarea')) {
                if (paintedUnderClose(control)) {
                    found.add(control.getAttribute('aria-label') ?? control.textContent);
                }
            }
        }
        scroller.scrollTop = end;
        return [...found];
    });
}

async function openPreferences(page: Page): Promise<Locator> {
    await choose_view_entry(page, 'toggle-preferences');
    const dialog = page.getByRole('dialog');
    await dialog.waitFor({ state: 'visible' });
    await dialog.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
    return dialog;
}

test.describe('Preferences page header', () => {
    test('gives each page the width of a 360px window', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await page.setViewportSize(USUAL_WINDOW);
        const dialog = await openPreferences(page);
        await page.setViewportSize(PHONE_WINDOW);

        const sections = dialog.getByRole('combobox', { name: 'Preferences section' });
        const reset = dialog.getByRole('button', { name: 'Reset Defaults' });
        const close = dialog.getByRole('button', { name: 'Close' });
        await expect(sections).toBeVisible();
        await expect(dialog.getByRole('navigation')).toBeHidden();
        await expect(reset).toBeInViewport();

        await sections.selectOption('shortcuts');
        const heading = dialog.getByRole('heading', { level: 2, name: 'Keyboard Shortcuts' });
        await expect(heading).toBeAttached();
        const resetMappings = dialog.getByRole('button', { name: 'Reset to Defaults' });
        await expect(resetMappings).toBeInViewport();
        // The dialog is still easing to its new size after a resize, so each layout fact is polled.
        await expect
            .poll(() =>
                heading.evaluate((element) => {
                    const column = element.parentElement?.parentElement;
                    const owner = element.closest('[role="dialog"]');
                    if (!column || !owner) {
                        return 0;
                    }
                    return column.getBoundingClientRect().width / owner.getBoundingClientRect().width;
                })
            )
            .toBeGreaterThan(0.98);
        await expect
            .poll(async () => {
                const select = await sections.boundingBox();
                const key = await reset.boundingBox();
                const closeBox = await close.boundingBox();
                const mappings = await resetMappings.boundingBox();
                if (!select || !key || !closeBox || !mappings) {
                    return null;
                }
                return {
                    selectClearOfReset: select.x + select.width <= key.x,
                    resetClearOfClose: key.x + key.width <= closeBox.x,
                    mappingsBelowClose: mappings.y >= closeBox.y + closeBox.height,
                };
            })
            .toEqual({ selectClearOfReset: true, resetClearOfClose: true, mappingsBelowClose: true });
    });

    for (const viewport of [USUAL_WINDOW, SMALLEST_WINDOW]) {
        test(`keeps the close button clear of every page at ${viewport.width}x${viewport.height}`, async ({ page }) => {
            test.setTimeout(150_000);
            await setupWorkspace(page);
            await launch_new_project(page);
            // The transport bar lays its controls out again as the window shrinks, so the dialog is opened first.
            await page.setViewportSize(USUAL_WINDOW);
            const dialog = await openPreferences(page);
            await page.setViewportSize(viewport);
            const close = dialog.getByRole('button', { name: 'Close' });
            // Read once, without retrying: a dialog that eases to its new height holds its header above the window.
            const closeTop = await close.evaluate((element) => element.getBoundingClientRect().top);
            expect(closeTop, 'the close button stays in the window as it resizes').toBeGreaterThanOrEqual(0);

            for (const { nav, title } of PAGES) {
                await dialog.getByRole('navigation').getByRole('button', { name: nav, exact: true }).click();
                const heading = dialog.getByRole('heading', { level: 2, name: title, exact: true });
                await expect(heading).toBeVisible();

                expect(await controlsUnderCloseButton(dialog), `${title}: controls under the close button`).toEqual([]);
                await expect(close).toBeVisible();
                await expect(heading).toBeInViewport();
                const closeIsOnTop = await close.evaluate((element) => {
                    const box = element.getBoundingClientRect();
                    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
                    return element.contains(hit);
                });
                expect(closeIsOnTop, `${title}: the close button is what its centre hits`).toBe(true);

                // Both boxes are read in one pass: the dialog is still easing to its new size after a resize.
                const line = await heading.evaluate((element) => {
                    const closeButton = element.closest('[role="dialog"]')?.querySelector('[data-slot="dialog-close"]');
                    if (!closeButton) {
                        throw new Error('the dialog has no close button');
                    }
                    const title = element.getBoundingClientRect();
                    const button = closeButton.getBoundingClientRect();
                    return {
                        offset: Math.abs(button.y + button.height / 2 - (title.y + title.height / 2)),
                        gap: button.x - title.right,
                    };
                });
                expect(line.offset, `${title}: header line`).toBeLessThanOrEqual(1);
                expect(line.gap, `${title}: room between title and close button`).toBeGreaterThan(0);
            }
        });
    }
});
