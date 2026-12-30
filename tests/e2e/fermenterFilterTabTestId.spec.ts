import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, PREFERENCES_STORAGE_KEY, setupWorkspace } from './e2eUtils';

type Locator = import('@playwright/test').Locator;
type Page = import('@playwright/test').Page;

const NO_TYPES = 'Only SVF and SEM have filter types.';
const HEIGHT = 656;
const GROUPS = ['Filter', 'Movement', 'Type'];
const THEMES = ['dark', 'light'] as const;

function fermenter(page: Page): Locator {
    return page.getByRole('dialog', { name: 'Fermenter', exact: true });
}

function group(page: Page, name: string): Locator {
    return fermenter(page).getByRole('group', { name, exact: true });
}

function picture(page: Page): Locator {
    return fermenter(page).locator('[data-filter-display]');
}

async function box(locator: Locator): Promise<{ left: number; top: number; width: number; height: number }> {
    return locator.evaluate((element) => {
        const { left, top, width, height } = element.getBoundingClientRect();
        return { left, top, width, height };
    });
}

function within(actual: number, expected: number): void {
    expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1);
}

/** Drags a resize handle by whole pixels, which the window follows one for one. */
async function dragHandle(page: Page, axis: 'width' | 'height', delta: number): Promise<void> {
    if (delta === 0) {
        return;
    }
    const handle = fermenter(page).getByLabel(`Resize Fermenter ${axis}`, { exact: true });
    const handleBox = await box(handle);
    const x = Math.round(handleBox.left + handleBox.width / 2);
    const y = Math.round(handleBox.top + handleBox.height / 2);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(axis === 'width' ? x + delta : x, axis === 'height' ? y + delta : y, { steps: 4 });
    await page.mouse.up();
}

async function openAt(page: Page, width: number): Promise<void> {
    await dragHandle(page, 'height', HEIGHT - (await box(fermenter(page))).height);
    await dragHandle(page, 'width', width - (await box(fermenter(page))).width);
    await expect
        .poll(async () => {
            const size = await box(fermenter(page));
            return [size.width, size.height];
        })
        .toEqual([width, HEIGHT]);
    await page.evaluate(async () => {
        await document.fonts.ready;
    });
}

async function openFilterTab(page: Page, theme: (typeof THEMES)[number] = 'dark'): Promise<void> {
    await page.setViewportSize({ width: 1440, height: 900 });
    await setupWorkspace(page, {
        localStorage: [{ name: PREFERENCES_STORAGE_KEY, value: JSON.stringify({ json: { theme } }) }],
    });
    await launch_new_project(page);
    await open_browser_instrument({ page, instrument: 'Fermenter' });
    await fermenter(page).getByRole('tab', { name: 'Filter', exact: true }).click();
    await expect(page.locator('html')).toHaveCSS('color-scheme', theme);
}

/** The group names, keys, knob names, values and picture labels that are cut off. */
async function cutText(page: Page): Promise<string[]> {
    const texts = fermenter(page).locator(
        '[role="tabpanel"] h3, [role="tabpanel"] button, [data-slot="device-knob"] > span, [data-filter-display] span'
    );
    await expect(texts.first()).toBeVisible();
    return texts.evaluateAll((elements) =>
        elements.flatMap((element) => {
            const panel = element.closest('[role="tabpanel"]');
            if (!panel) {
                return [`${element.textContent} outside the tab`];
            }
            const outer = panel.getBoundingClientRect();
            const inner = element.getBoundingClientRect();
            const inside = inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5;
            // A span that is not a box of its own reports no width to overflow.
            const whole = element.clientWidth === 0 || element.scrollWidth <= element.clientWidth;
            return inside && whole ? [] : [element.textContent ?? ''];
        })
    );
}

/** The width the canvas is shown at, beside the width inside its screen's edges. */
async function canvasAndScreenWidths(page: Page): Promise<{ canvas: number; screen: number }> {
    return picture(page).evaluate((screen) => {
        const canvas = screen.querySelector('canvas');
        if (!canvas) {
            throw new Error('Expected the filter canvas');
        }
        return { canvas: canvas.getBoundingClientRect().width, screen: screen.clientWidth };
    });
}

/** Whether the canvas holds more than one colour, so that something is drawn on it. */
async function drawnColours(page: Page): Promise<number> {
    return picture(page)
        .locator('canvas')
        .evaluate((canvas) => {
            if (!(canvas instanceof HTMLCanvasElement)) {
                throw new TypeError('Expected the filter canvas');
            }
            const context = canvas.getContext('2d');
            if (!context || canvas.width === 0) {
                return 0;
            }
            const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
            const seen = new Set<string>();
            for (let index = 0; index < data.length; index += 4) {
                seen.add(data.slice(index, index + 4).join());
            }
            return seen.size;
        });
}

test.describe('Fermenter Filter tab', () => {
    test.beforeEach(() => {
        test.setTimeout(120000);
    });

    test('lays its parts out on one left edge at 1200 by 656', async ({ page }) => {
        await openFilterTab(page);
        await openAt(page, 1200);
        const origin = await box(fermenter(page));
        const model = await box(group(page, 'Filter model'));
        const screen = await box(picture(page));
        const filter = await box(group(page, 'Filter'));
        const movement = await box(group(page, 'Movement'));
        const type = await box(group(page, 'Type'));

        for (const part of [model, screen, filter]) {
            within(part.left - origin.left, 16);
        }
        within(model.left + model.width - origin.left, 784);
        within(screen.left + screen.width - origin.left, 784);
        within(type.left + type.width - origin.left, 784);
        within(type.width, 158);
        within(model.height, 28);
        within(screen.top - (model.top + model.height), 10);
        within(filter.top - (screen.top + screen.height), 14);
        within(movement.top, filter.top);
        within(type.top, filter.top);
        expect(screen.height).toBeGreaterThanOrEqual(150);
        const knob = fermenter(page).getByRole('slider', { name: 'Cutoff', exact: true });
        within((await box(knob)).width, 38);
        const widths = await canvasAndScreenWidths(page);
        within(widths.canvas, widths.screen);
        expect(await cutText(page)).toEqual([]);
    });

    test('wraps by whole group and cuts nothing at 320 wide', async ({ page }) => {
        await openFilterTab(page);
        await openAt(page, 320);
        const [filter, movement, type] = await Promise.all(GROUPS.map((name) => box(group(page, name))));

        expect(movement!.top).toBeGreaterThanOrEqual(filter!.top + filter!.height);
        expect(type!.top).toBeGreaterThanOrEqual(movement!.top + movement!.height);
        const widths = await canvasAndScreenWidths(page);
        within(widths.canvas, widths.screen);
        expect(await cutText(page)).toEqual([]);
    });

    for (const theme of THEMES) {
        test(`draws the picture in the ${theme} theme, and dims the types where the model has none`, async ({
            page,
        }) => {
            await openFilterTab(page, theme);
            await openAt(page, 1200);
            await expect.poll(() => drawnColours(page)).toBeGreaterThan(2);
            const low = group(page, 'Filter type').getByRole('button', { name: 'Low Pass', exact: true });
            await expect(low).not.toHaveAttribute('aria-describedby');

            await group(page, 'Filter model').getByRole('button', { name: 'Moog (Warm)' }).click();
            await expect(low).toHaveAccessibleDescription(NO_TYPES);
            await low.focus();
            await expect(page.getByRole('tooltip')).toHaveText(NO_TYPES);
            const notch = group(page, 'Filter type').getByRole('button', { name: 'Notch', exact: true });
            await notch.click();
            await expect(notch).toHaveAttribute('aria-pressed', 'true');
            await expect(fermenter(page).getByRole('img', { name: /^Filter response, Moog,/u })).toBeVisible();
        });
    }

    test('keeps chosen keys, the grooves and the picture under forced colours', async ({ page }) => {
        await openFilterTab(page);
        await page.emulateMedia({ forcedColors: 'active' });
        await openAt(page, 1200);
        const foot = (name: string, key: string) =>
            group(page, name)
                .getByRole('button', { name: key, exact: true })
                .evaluate((element) => {
                    const style = getComputedStyle(element, '::after');
                    return style.content === 'none' ? 'none' : style.height;
                });
        await page.mouse.move(0, 0);

        await expect.poll(() => foot('Filter model', 'SVF (Clean)')).toBe('3px');
        expect(await foot('Filter model', 'Moog (Warm)')).toBe('none');
        expect(await foot('Filter type', 'Low Pass')).toBe('3px');
        await expect(picture(page)).toHaveCSS('outline-style', 'solid');
        await expect.poll(() => drawnColours(page)).toBeGreaterThan(1);
        const grooves = fermenter(page).locator('[role="tabpanel"] div[aria-hidden="true"].h-0\\.5');
        await expect(grooves).toHaveCount(2);
    });
});
