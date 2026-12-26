import { expect, test } from './e2eTest';
import {
    launch_new_project,
    open_browser_instrument,
    PREFERENCES_STORAGE_KEY,
    raise_device_window,
    setupWorkspace,
} from './e2eUtils';

type Locator = import('@playwright/test').Locator;
type Page = import('@playwright/test').Page;

const THEMES = ['dark', 'light'] as const;
const LONG_NAME = `<b>Rye</b> \u05E9\u05DC\u05D5\u05DD ${'sourdough'.repeat(20)}`;

function fermenter(page: Page): Locator {
    return page.getByRole('dialog', { name: 'Fermenter', exact: true });
}

function bench(page: Page): Locator {
    return fermenter(page).getByRole('complementary', { name: 'Preset bench', exact: true });
}

function results(page: Page): Locator {
    return bench(page).getByRole('region', { name: 'Preset results', exact: true });
}

function presetsKey(page: Page): Locator {
    return fermenter(page).getByRole('button', { name: 'Presets', exact: true });
}

async function box(locator: Locator) {
    return locator.evaluate((element) => {
        const { left, right, top, bottom, width, height } = element.getBoundingClientRect();
        return { left, right, top, bottom, width, height };
    });
}

/** Where an element's first printed letter starts. */
async function textStart(locator: Locator): Promise<number> {
    return locator.evaluate((element) => {
        const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode();
        if (!text) {
            throw new Error('Expected some text');
        }
        const range = document.createRange();
        range.selectNodeContents(text);
        return range.getBoundingClientRect().left;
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

async function sizeWindow(page: Page, width: number, height: number): Promise<void> {
    await raise_device_window(page, 'Fermenter');
    await dragHandle(page, 'height', height - (await box(fermenter(page))).height);
    await dragHandle(page, 'width', width - (await box(fermenter(page))).width);
    await expect
        .poll(async () => {
            const size = await box(fermenter(page));
            return [size.width, size.height];
        })
        .toEqual([width, height]);
    await page.evaluate(async () => {
        await document.fonts.ready;
    });
}

async function openFermenter(page: Page, theme: (typeof THEMES)[number] = 'dark'): Promise<void> {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await setupWorkspace(page, {
        localStorage: [{ name: PREFERENCES_STORAGE_KEY, value: JSON.stringify({ json: { theme } }) }],
    });
    await launch_new_project(page);
    await open_browser_instrument({ page, instrument: 'Fermenter' });
    await expect(page.locator('html')).toHaveCSS('color-scheme', theme);
}

async function openList(page: Page): Promise<void> {
    await presetsKey(page).click();
    await expect(bench(page)).toBeFocused();
}

/** The distinct left edges of the result rows: one for each column. */
async function columnCount(page: Page): Promise<number> {
    return results(page)
        .getByRole('button')
        .evaluateAll((rows) => new Set(rows.map((row) => Math.round(row.getBoundingClientRect().left))).size);
}

/** Presses Tab until the control has focus. */
async function tabTo(page: Page, control: Locator): Promise<void> {
    for (let step = 0; step < 100; step += 1) {
        await page.keyboard.press('Tab');
        if (await control.evaluate((element) => element === document.activeElement)) {
            return;
        }
    }
    throw new Error('Tab never reached the control');
}

test.describe('Fermenter preset list', () => {
    test.beforeEach(() => {
        test.setTimeout(120000);
    });

    for (const height of [656, 760]) {
        test(`fills a 1200 by ${height} window on one left edge`, async ({ page }) => {
            await openFermenter(page);
            await sizeWindow(page, 1200, height);
            await openList(page);
            const slots = bench(page).locator('[data-slot="key-slot"]');
            const search = bench(page).getByRole('textbox', { name: 'Search presets', exact: true });
            const close = bench(page).getByRole('button', { name: 'Close presets', exact: true });
            const category = slots.nth(0).getByRole('button', { name: 'All', exact: true });
            const tag = slots.nth(1).getByRole('button').first();
            const row = results(page).getByRole('button').first();
            const groove = bench(page).locator('div[aria-hidden="true"].h-0\\.5');

            const outer = await box(bench(page));
            for (const part of [search, category, tag, row, groove, results(page)]) {
                within((await box(part)).left, outer.left);
            }
            within(await textStart(category), outer.left + 8);
            within(await textStart(row), await textStart(category));

            within((await box(search)).height, 28);
            within((await box(close)).width, 28);
            within((await box(close)).height, 28);
            within((await box(close)).top, (await box(search)).top);
            within((await box(close)).right, outer.right);
            within((await box(category)).top - (await box(search)).bottom, 10);
            within((await box(tag)).top - (await box(category)).bottom, 6);
            within((await box(groove)).top - (await box(tag)).bottom, 14);
            within((await box(results(page))).top - (await box(groove)).bottom, 14);
            within((await box(row)).height, 28);

            const body = await box(
                fermenter(page).getByRole('complementary', { name: 'Macro rig', exact: true }).locator('..')
            );
            within((await box(results(page))).bottom, body.bottom - 16);
            expect((await box(results(page))).height).toBeGreaterThanOrEqual(160);
            expect(await columnCount(page)).toBe(3);

            const [first, second] = await Promise.all([0, 1].map((n) => box(results(page).getByRole('button').nth(n))));
            within(second!.top, first!.top);
            expect(second!.left).toBeGreaterThan(first!.right);
        });
    }

    for (const width of [1200, 320]) {
        test(`starts a category heading on the names' left edge at ${width} wide`, async ({ page }) => {
            await openFermenter(page);
            await sizeWindow(page, width, 656);
            await openList(page);
            const heading = results(page).getByRole('heading', { level: 3 }).first();
            const row = results(page).getByRole('button').first();

            within(await textStart(heading), await textStart(row));
        });
    }

    test('keeps everything reachable and nothing wider than the list at 320 wide', async ({ page }) => {
        await openFermenter(page);
        await fermenter(page).getByRole('button', { name: 'Open save preset dialog', exact: true }).click();
        const field = fermenter(page).getByRole('textbox', { name: 'Preset name', exact: true });
        await field.fill(LONG_NAME);
        await field.press('Enter');
        await sizeWindow(page, 320, 656);
        await openList(page);

        expect(await columnCount(page)).toBe(1);
        expect((await box(results(page))).height).toBeGreaterThanOrEqual(160);
        await bench(page).getByRole('button', { name: 'My Patches', exact: true }).click();
        const row = results(page).getByRole('button', { name: LONG_NAME, exact: true });
        await expect(row).toBeVisible();
        expect((await box(row)).height).toBeGreaterThan(28);
        const printed = row.locator('span').first();
        // 5px of padding, less what a box edge between two device pixels rounds off.
        expect((await box(printed)).top - (await box(row)).top).toBeGreaterThanOrEqual(4.5);
        expect((await box(row)).bottom - (await box(printed)).bottom).toBeGreaterThanOrEqual(4.5);
        for (const region of [
            bench(page),
            results(page),
            fermenter(page).getByRole('region', { name: 'Fermenter editor controls', exact: true }),
        ]) {
            expect(await region.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(
                0
            );
        }
        const close = bench(page).getByRole('button', { name: 'Close presets', exact: true });
        await close.scrollIntoViewIfNeeded();
        await expect(close).toBeInViewport({ ratio: 1 });
    });

    for (const theme of THEMES) {
        test(`fills the chosen category and the loaded preset in the ${theme} theme`, async ({ page }) => {
            await openFermenter(page, theme);
            await openList(page);
            const row = results(page).getByRole('button', { name: 'Rye Reese', exact: true });
            await row.click();
            await expect(row).toHaveAttribute('aria-current', 'true');
            await page.mouse.move(0, 0);

            const clear = 'rgba(0, 0, 0, 0)';
            await expect(row).not.toHaveCSS('background-color', clear);
            await expect(bench(page).getByRole('button', { name: 'All', exact: true })).not.toHaveCSS(
                'background-color',
                clear
            );
            await expect(bench(page).getByRole('button', { name: 'Bass', exact: true })).toHaveCSS(
                'background-color',
                clear
            );
            await expect(results(page).getByRole('button', { name: 'Blank Dough', exact: true })).toHaveCSS(
                'background-color',
                clear
            );
        });
    }

    test('marks the chosen category and the loaded preset under forced colours', async ({ page }) => {
        await openFermenter(page);
        await openList(page);
        const row = results(page).getByRole('button', { name: 'Rye Reese', exact: true });
        await row.click();
        await page.emulateMedia({ forcedColors: 'active' });
        await page.mouse.move(0, 0);
        const foot = (control: Locator) =>
            control.evaluate((element) => {
                const style = getComputedStyle(element, '::after');
                return style.content === 'none' ? 'none' : style.height;
            });

        await expect.poll(() => foot(row)).toBe('3px');
        expect(await foot(bench(page).getByRole('button', { name: 'All', exact: true }))).toBe('3px');
        expect(await foot(bench(page).getByRole('button', { name: 'Bass', exact: true }))).toBe('none');
        expect(await foot(results(page).getByRole('button', { name: 'Blank Dough', exact: true }))).toBe('none');
    });

    test('opens, searches, loads and closes from the keyboard', async ({ page }) => {
        await openFermenter(page);
        await presetsKey(page).focus();
        await page.keyboard.press('Enter');
        await expect(bench(page)).toBeFocused();

        await page.keyboard.press('Tab');
        const search = bench(page).getByRole('textbox', { name: 'Search presets', exact: true });
        await expect(search).toBeFocused();
        await page.keyboard.type('reese');
        await expect(bench(page).getByText('1 preset', { exact: true })).toBeVisible();
        const close = bench(page).getByRole('button', { name: 'Close presets', exact: true });
        await page.keyboard.press('Tab');
        await expect(close).toBeFocused();

        const row = results(page).getByRole('button', { name: 'Rye Reese', exact: true });
        await tabTo(page, row);
        await expect(row).toHaveCSS('outline-width', '1px');
        await page.keyboard.press('Enter');
        await expect(row).toHaveAttribute('aria-current', 'true');
        await expect(
            fermenter(page).getByRole('group', { name: 'Current patch', exact: true }).locator('[title]').first()
        ).toHaveAttribute('title', 'Rye Reese');

        for (let step = 0; step < 100; step += 1) {
            await page.keyboard.press('Shift+Tab');
            if (await close.evaluate((element) => element === document.activeElement)) {
                break;
            }
        }
        await expect(close).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(bench(page)).toBeHidden();
        await expect(presetsKey(page)).toBeFocused();

        await page.keyboard.press('Enter');
        await expect(search).toHaveValue('reese');
        await page.keyboard.press('Escape');
        await expect(bench(page)).toBeHidden();
        await expect(presetsKey(page)).toBeFocused();
    });
});
