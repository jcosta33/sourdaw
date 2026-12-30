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
const SIZES = [
    [1200, 656],
    [1200, 760],
    [320, 656],
] as const;
const CORNERS = ['Blank Dough', 'Superloaf', 'Rye Darkness', 'Acid Leaven'];

function fermenter(page: Page): Locator {
    return page.getByRole('dialog', { name: 'Fermenter', exact: true });
}

async function box(locator: Locator): Promise<{ left: number; top: number; width: number; height: number }> {
    return locator.evaluate((element) => {
        const { left, top, width, height } = element.getBoundingClientRect();
        return { left, top, width, height };
    });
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

async function openAt(page: Page, width: number, height: number): Promise<void> {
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

async function open(page: Page, tab: string, theme: (typeof THEMES)[number]): Promise<void> {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await setupWorkspace(page, {
        localStorage: [{ name: PREFERENCES_STORAGE_KEY, value: JSON.stringify({ json: { theme } }) }],
    });
    await launch_new_project(page);
    await open_browser_instrument({ page, instrument: 'Fermenter' });
    await fermenter(page).getByRole('tab', { name: tab, exact: true }).click();
    await expect(page.locator('html')).toHaveCSS('color-scheme', theme);
}

/** Every part that cannot be scrolled whole into the window, sideways. */
async function unreachable(page: Page, parts: Locator): Promise<string[]> {
    const bad: string[] = [];
    const outer = await box(fermenter(page));
    for (const part of await parts.all()) {
        await part.scrollIntoViewIfNeeded();
        const inner = await box(part);
        const cut = await part.evaluate(
            (element) => element.clientWidth > 0 && element.scrollWidth > element.clientWidth
        );
        if (cut || inner.left < outer.left - 0.5 || inner.left + inner.width > outer.left + outer.width + 0.5) {
            bad.push((await part.textContent()) ?? '');
        }
    }
    return bad;
}

/** Where an element's first printed character starts. */
async function textLeft(locator: Locator): Promise<number> {
    return locator.evaluate((element) => {
        const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode();
        if (!text) {
            throw new Error('Expected printed text');
        }
        const range = document.createRange();
        range.selectNodeContents(text);
        return range.getBoundingClientRect().left;
    });
}

for (const theme of THEMES) {
    test.describe(`Fermenter Layers and Scene Morph, ${theme}`, () => {
        test.beforeEach(() => {
            test.setTimeout(120000);
        });

        test('stacks the layer rows on one left edge at every size', async ({ page }) => {
            await open(page, 'Layers', theme);
            const dialog = fermenter(page);
            await dialog.getByRole('button', { name: 'Add layer', exact: true }).click();

            for (const [width, height] of SIZES) {
                await openAt(page, width, height);
                const rows = dialog.locator('[data-layer-row]');
                await expect(rows).toHaveCount(4);
                const boxes = await Promise.all((await rows.all()).map((row) => box(row)));
                const group = await box(dialog.getByRole('group', { name: /^Layer \d$/u }));

                for (const [index, row] of boxes.entries()) {
                    expect(row.height).toBe(32);
                    expect(row.left).toBe(boxes[0]?.left);
                    expect(row.width).toBe(boxes[0]?.width);
                    if (index > 0) {
                        expect(row.top - (boxes[index - 1]?.top ?? 0)).toBe(38);
                    }
                }
                expect(group.left).toBe(boxes[0]?.left);
                const names = [1, 2, 3, 4].map((number) =>
                    dialog.locator(`[data-layer-row="${number}"] > :first-child`)
                );
                const starts = await Promise.all(names.map((name) => textLeft(name)));
                expect(new Set(starts).size).toBe(1);
                expect(
                    await unreachable(
                        page,
                        dialog.locator('[role="tabpanel"] button, [data-slot="device-knob"] > span')
                    )
                ).toEqual([]);
            }
        });

        test('gives the pad the spare height and keeps its four names on it', async ({ page }) => {
            await open(page, 'Scene Morph', theme);
            const dialog = fermenter(page);
            const pad = dialog.getByRole('group', { name: 'Scene morph', exact: true });

            for (const [width, height] of SIZES) {
                await openAt(page, width, height);
                await pad.scrollIntoViewIfNeeded();
                const outer = await box(pad);
                const column = await box(dialog.getByRole('tabpanel', { name: 'Scene Morph' }));

                expect(outer.height).toBeGreaterThanOrEqual(200);
                expect(outer.left).toBe(column.left);
                expect(outer.width).toBe(column.width);
                expect(outer.height).toBeCloseTo(column.height, 0);
                for (const name of CORNERS) {
                    const corner = await box(pad.locator(`[data-scene-corner="${name}"]`));
                    expect(corner.left).toBeGreaterThanOrEqual(outer.left);
                    expect(corner.left + corner.width).toBeLessThanOrEqual(outer.left + outer.width);
                    expect(corner.top).toBeGreaterThanOrEqual(outer.top);
                    expect(corner.top + corner.height).toBeLessThanOrEqual(outer.top + outer.height);
                }
                // The resting pad says it is not applied, clear of every name, and a press reaches the pad through it.
                const words = await box(pad.getByText('Not applied', { exact: true }));
                expect(Math.abs(words.left + words.width / 2 - (outer.left + outer.width / 2))).toBeLessThanOrEqual(1);
                for (const name of CORNERS) {
                    const corner = await box(pad.locator(`[data-scene-corner="${name}"]`));
                    const apart =
                        words.left + words.width <= corner.left ||
                        corner.left + corner.width <= words.left ||
                        words.top + words.height <= corner.top ||
                        corner.top + corner.height <= words.top;
                    expect(apart, `the words over ${name} at ${width} by ${height}`).toBe(true);
                }
                const covered = await pad.getByText('Not applied', { exact: true }).evaluate((element) => {
                    const { left, top, width: across, height: down } = element.getBoundingClientRect();
                    return document.elementFromPoint(left + across / 2, top + down / 2) === element;
                });
                expect(covered).toBe(false);
                expect(await unreachable(page, pad)).toEqual([]);
            }
        });

        test('keeps the chosen row, the pad edge and the dot in forced colours', async ({ page }) => {
            await open(page, 'Layers', theme);
            await page.emulateMedia({ forcedColors: 'active' });
            const dialog = fermenter(page);

            const chosen = dialog.locator('[data-layer-row="1"] > button');
            await expect(chosen).toHaveAttribute('aria-pressed', 'true');
            const foot = await chosen.evaluate((element) => getComputedStyle(element, '::after').height);
            expect(foot).toBe('3px');

            await dialog.getByRole('tab', { name: 'Scene Morph', exact: true }).click();
            const pad = dialog.getByRole('group', { name: 'Scene morph', exact: true });
            await expect(pad).toHaveCSS('outline-style', 'solid');
            await expect(pad.locator('[data-pad-puck]')).toHaveCSS('border-top-width', '2px');
        });
    });
}

test('keeps the keyboard on a layer button as the rows take it away', async ({ page }) => {
    test.setTimeout(120000);
    await open(page, 'Layers', 'dark');
    const dialog = fermenter(page);
    const add = dialog.getByRole('button', { name: 'Add layer', exact: true });
    const remove = dialog.getByRole('button', { name: /^Remove layer \d$/u });

    await add.focus();
    await page.keyboard.press('Enter');
    await expect(add).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(add).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(remove).toBeFocused();
});

for (const theme of THEMES) {
    test(`moves the pad from the keyboard, one tab stop an axis, and shows where it is, ${theme}`, async ({ page }) => {
        test.setTimeout(120000);
        await open(page, 'Scene Morph', theme);
        const pad = fermenter(page).getByRole('group', { name: 'Scene morph', exact: true });
        const x = pad.getByRole('slider', { name: 'Scene morph X', exact: true });
        const y = pad.getByRole('slider', { name: 'Scene morph Y', exact: true });
        await expect(pad.locator('[data-pad-puck]')).toHaveCSS('border-top-width', '2px');

        await x.focus();
        await page.keyboard.press('Shift+Tab');
        await page.keyboard.press('Tab');
        await expect(x).toBeFocused();
        await expect(pad).toHaveCSS('outline-style', 'solid');
        await expect(pad).toHaveCSS('outline-width', '1px');
        await page.keyboard.press('ArrowRight');
        await expect(x).toHaveAttribute('aria-valuetext', 'Left to right 51%');
        await page.keyboard.press('Shift+ArrowLeft');
        await expect(x).toHaveAttribute('aria-valuetext', 'Left to right 50.9%');

        await page.keyboard.press('Tab');
        await expect(y).toBeFocused();
        await page.keyboard.press('End');
        await expect(y).toHaveAttribute('aria-valuetext', 'Bottom to top 100%');
        await expect(pad.locator('[data-pad-puck]')).toHaveCSS('border-top-width', '0px');
        await expect(pad.locator('[data-pad-puck]')).toHaveCSS('box-shadow', 'none');

        await page.emulateMedia({ forcedColors: 'active' });
        await expect(pad).toHaveCSS('outline-style', 'solid');
        // The focused edge is thicker than the resting one, and takes the text colour.
        await expect(pad).toHaveCSS('outline-width', '2px');
        const [edge, text] = await pad.evaluate((element) => {
            const probe = element.appendChild(document.createElement('span'));
            probe.style.color = 'CanvasText';
            const colours = [getComputedStyle(element).outlineColor, getComputedStyle(probe).color];
            probe.remove();
            return colours;
        });
        expect(edge).toBe(text);
    });
}
