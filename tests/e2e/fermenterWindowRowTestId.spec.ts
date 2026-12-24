import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, setupWorkspace } from './e2eUtils';

type Locator = import('@playwright/test').Locator;
type Page = import('@playwright/test').Page;

function fermenter(page: Page): Locator {
    return page.getByRole('dialog', { name: 'Fermenter', exact: true });
}

/** Drags the width handle until the window is as wide as asked. */
async function setWindowWidth(page: Page, width: number): Promise<void> {
    const dialog = fermenter(page);
    const handle = dialog.getByLabel('Resize Fermenter width', { exact: true });
    const windowBox = await dialog.boundingBox();
    const handleBox = await handle.boundingBox();
    if (!windowBox || !handleBox) {
        throw new Error('Expected the Fermenter window and its width handle');
    }
    const x = handleBox.x + handleBox.width / 2;
    const y = handleBox.y + handleBox.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + width - windowBox.width, y, { steps: 4 });
    await page.mouse.up();
    await expect.poll(async () => Math.round((await dialog.boundingBox())?.width ?? 0)).toBe(width);
}

async function box(locator: Locator): Promise<{ left: number; right: number; top: number; bottom: number }> {
    return locator.evaluate((element) => {
        const { left, right, top, bottom } = element.getBoundingClientRect();
        return { left, right, top, bottom };
    });
}

async function patchIconKeys(dialog: Locator) {
    return Promise.all(
        ['Open save preset dialog', 'Reset patch to default', 'Randomize patch'].map((name) =>
            box(dialog.getByRole('button', { name, exact: true }))
        )
    );
}

test.describe('Fermenter window row', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await page.setViewportSize({ width: 1440, height: 900 });
        await setupWorkspace(page);
        await launch_new_project(page);
        await open_browser_instrument({ page, instrument: 'Fermenter' });
    });

    test('puts the patch controls in the window row and the tabs under it', async ({ page }) => {
        const dialog = fermenter(page);
        const preset = dialog.getByTestId('floating-device-panel-preset-scroller');
        const actions = dialog.getByTestId('floating-device-panel-actions-scroller');
        const tabs = dialog.getByTestId('floating-device-panel-tabs');
        const controls = [
            preset.getByRole('button', { name: 'Previous preset', exact: true }),
            preset.getByRole('button', { name: 'Next preset', exact: true }),
            preset.getByRole('button', { name: 'Presets', exact: true }),
            preset.getByRole('button', { name: 'Open save preset dialog', exact: true }),
            preset.getByRole('button', { name: 'Reset patch to default', exact: true }),
            preset.getByRole('button', { name: 'Randomize patch', exact: true }),
            actions.getByRole('button', { name: 'Show patch A', exact: true }),
            actions.getByRole('button', { name: 'Show patch B', exact: true }),
            dialog.getByRole('button', { name: 'Close Fermenter', exact: true }),
        ];
        let previousRight = 0;
        for (const control of controls) {
            await expect(control).toBeInViewport({ ratio: 1 });
            const bounds = await box(control);
            expect(bounds.left).toBeGreaterThanOrEqual(previousRight);
            previousRight = bounds.right;
        }
        await expect(dialog.locator('.fermenter-faceplate').getByRole('button', { name: 'Presets' })).toHaveCount(0);
        await expect(tabs.getByRole('tablist', { name: 'Fermenter sections' })).toBeVisible();
        await expect(tabs.getByRole('meter', { name: 'Right output level' })).toBeVisible();
    });

    test('cancels the name field on Escape and keeps the window open', async ({ page }) => {
        const dialog = fermenter(page);
        const saveKey = dialog.getByRole('button', { name: 'Open save preset dialog', exact: true });
        const field = dialog.getByRole('textbox', { name: 'Preset name', exact: true });
        // The preset name is the slot's own child, so its parent is the slot.
        const slotBox = await box(dialog.getByTitle('Init', { exact: true }).locator('..'));

        await saveKey.click();
        await expect(field).toBeFocused();
        const fieldBox = await box(field);
        expect([fieldBox.left, fieldBox.right, fieldBox.top, fieldBox.bottom]).toEqual([
            slotBox.left,
            slotBox.right,
            slotBox.top,
            slotBox.bottom,
        ]);
        await page.keyboard.press('Escape');

        await expect(field).toHaveCount(0);
        await expect(dialog).toBeVisible();
        await expect(saveKey).toBeFocused();
    });

    test('saves on Enter and leaves the name field closed with focus on the save key', async ({ page }) => {
        const dialog = fermenter(page);
        const saveKey = dialog.getByRole('button', { name: 'Open save preset dialog', exact: true });
        const field = dialog.getByRole('textbox', { name: 'Preset name', exact: true });

        await saveKey.click();
        await field.fill('Morning rye');
        await field.press('Enter');

        await expect(saveKey).toBeFocused();
        await expect(field).toHaveCount(0);

        await dialog.getByRole('button', { name: 'Presets', exact: true }).click();
        await dialog.getByRole('button', { name: 'My Patches' }).click();
        await expect(dialog.getByRole('button', { name: 'Morning rye', exact: true })).toBeVisible();
    });

    test('leaves the name field alone on an Escape that only cancels a text composition', async ({ page }) => {
        const dialog = fermenter(page);
        await dialog.getByRole('button', { name: 'Open save preset dialog', exact: true }).click();
        const field = dialog.getByRole('textbox', { name: 'Preset name', exact: true });
        await expect(field).toBeFocused();

        const inputMethod = await page.context().newCDPSession(page);
        await inputMethod.send('Input.imeSetComposition', { text: 'ね', selectionStart: 1, selectionEnd: 1 });
        await page.keyboard.press('Escape');

        await expect(field).toBeFocused();
        await expect(dialog).toBeVisible();
    });

    test('gives focus back to the Presets key from the list', async ({ page }) => {
        const dialog = fermenter(page);
        const presetsKey = dialog.getByRole('button', { name: 'Presets', exact: true });

        await presetsKey.click();
        await dialog.getByRole('textbox', { name: 'Search presets', exact: true }).press('Escape');
        await expect(presetsKey).toBeFocused();
        await expect(dialog).toBeVisible();

        await presetsKey.click();
        await dialog.getByRole('button', { name: 'Close presets', exact: true }).click();
        await expect(presetsKey).toBeFocused();
    });

    test('opens the list at the host floor without scrolling the title row', async ({ page }) => {
        const dialog = fermenter(page);
        await dialog.getByLabel('Resize Fermenter width', { exact: true }).press('Home');
        await dialog.getByLabel('Resize Fermenter height', { exact: true }).press('Home');
        await expect
            .poll(async () => {
                const bounds = await box(dialog);
                return [Math.round(bounds.right - bounds.left), Math.round(bounds.bottom - bounds.top)];
            })
            .toEqual([320, 160]);
        const name = dialog.getByTitle('Init', { exact: true });
        const presetsKey = dialog.getByRole('button', { name: 'Presets', exact: true });
        const close = dialog.getByRole('button', { name: 'Close Fermenter', exact: true });
        const titleRow = async (): Promise<unknown[]> => [await box(name), await box(presetsKey), await box(close)];
        const before = await titleRow();

        await presetsKey.click();
        await expect(dialog.getByRole('complementary', { name: 'Preset bench', exact: true })).toBeVisible();

        expect(await titleRow()).toEqual(before);
        await expect(name).toBeInViewport({ ratio: 1 });
        const body = dialog.getByTestId('floating-device-panel-body');
        expect(await body.evaluate((element) => [element.scrollTop, element.scrollLeft])).toEqual([0, 0]);
    });

    test('moves focus to the chosen tab in the tab row from the Signal Flow diagram', async ({ page }) => {
        const dialog = fermenter(page);
        await dialog.getByRole('tab', { name: 'Signal Flow', exact: true }).click();

        await dialog.getByRole('img', { name: /signal flow diagram/u }).click({ position: { x: 55, y: 24 } });

        await expect(dialog.getByRole('tab', { name: 'Oscillator', exact: true })).toBeFocused();
    });

    test('spells out Modified in a wide window and marks the preset slot in a narrow one', async ({ page }) => {
        const dialog = fermenter(page);
        const level = dialog.getByRole('slider', { name: 'Level', exact: true });
        const randomize = dialog.getByRole('button', { name: 'Randomize patch', exact: true });
        const randomizeBox = await box(randomize);

        await level.press('ArrowUp');

        const modified = dialog.getByText('Modified', { exact: true });
        await expect(modified).toBeInViewport({ ratio: 1 });
        expect(await box(randomize)).toEqual(randomizeBox);
        expect((await box(modified)).left).toBeGreaterThan(randomizeBox.right);

        await setWindowWidth(page, 660);
        const name = dialog.getByTitle('Init', { exact: true });
        await expect(name).toBeInViewport({ ratio: 1 });
        await expect(modified).toHaveClass(/sr-only/u);
        // Seen as "* Init", announced as "Init" and then "Modified".
        expect(await name.evaluate((element) => getComputedStyle(element, '::before').content)).toBe('"* " / ""');
        const spoken = await dialog.getByRole('group', { name: 'Current patch', exact: true }).ariaSnapshot();
        expect(spoken).toContain('text: Init');
        expect(spoken).toContain('Modified');
        expect(spoken).not.toContain('*');
    });

    for (const { width, gap } of [
        { width: 642, gap: 4 },
        { width: 660, gap: 4 },
        { width: 665, gap: 4 },
        { width: 700, gap: 10 },
        { width: 900, gap: 10 },
    ]) {
        test(`keeps the title row on one line with ${gap}px between its keys in a ${width}px window`, async ({
            page,
        }) => {
            const dialog = fermenter(page);
            await setWindowWidth(page, width);
            const presets = await box(dialog.getByRole('button', { name: 'Presets', exact: true }));
            const [save, reset, randomize] = await patchIconKeys(dialog);

            // The row's 43px lie between the window's border and the tab row.
            const rowTop = (await box(dialog)).top + 1;
            expect((await box(dialog.getByTestId('floating-device-panel-tabs'))).top - rowTop).toBe(43);
            expect([reset.top, randomize.top]).toEqual([save.top, save.top]);
            expect(Math.round(save.left - presets.right)).toBe(gap);
            expect(Math.round(reset.left - save.right)).toBe(gap);
            expect(Math.round(randomize.left - reset.right)).toBe(gap);
        });
    }

    test('keeps the whole focus ring of each category and tag key in view in a 320x160 window', async ({ page }) => {
        const dialog = fermenter(page);
        await dialog.getByLabel('Resize Fermenter width', { exact: true }).press('Home');
        await dialog.getByLabel('Resize Fermenter height', { exact: true }).press('Home');
        // A ring still growing into place would read as a smaller one.
        await page.addStyleTag({ content: '* { transition: none !important; }' });
        await dialog.getByRole('button', { name: 'Presets', exact: true }).click();
        const bench = dialog.getByRole('complementary', { name: 'Preset bench', exact: true });
        await expect(bench).toBeFocused();
        const keys = await bench.locator('button[aria-pressed]').count();
        expect(keys).toBeGreaterThan(5);

        // What clips the focused key's ring at its top or bottom, or null when focus is on something else.
        const clippedKey = () =>
            bench.evaluate((list) => {
                const key = document.activeElement;
                if (!(key instanceof HTMLButtonElement) || !key.hasAttribute('aria-pressed') || !list.contains(key)) {
                    return null;
                }
                const style = getComputedStyle(key);
                const spreads = style.boxShadow
                    .split(/,(?![^(]*\))/u)
                    .filter((layer) => !layer.includes('inset'))
                    .map((layer) => Number.parseFloat(layer.match(/-?[\d.]+px/gu)?.[3] ?? '0'));
                const outline =
                    style.outlineStyle === 'none'
                        ? 0
                        : Number.parseFloat(style.outlineWidth) + Number.parseFloat(style.outlineOffset);
                const reach = Math.max(0, outline, ...spreads);
                const box = key.getBoundingClientRect();
                const cut: string[] = [];
                for (let parent = key.parentElement; parent; parent = parent.parentElement) {
                    if (getComputedStyle(parent).overflowY === 'visible') {
                        continue;
                    }
                    const top = parent.getBoundingClientRect().top + parent.clientTop;
                    const clipper = parent.getAttribute('aria-label') ?? parent.dataset.testid ?? parent.className;
                    const above = top - (box.top - reach);
                    const below = box.bottom + reach - (top + parent.clientHeight);
                    if (above > 0.25) {
                        cut.push(`top by ${above} in ${clipper} (scrolled ${parent.scrollTop})`);
                    }
                    if (below > 0.25) {
                        cut.push(`bottom by ${below} in ${clipper} (scrolled ${parent.scrollTop})`);
                    }
                }
                return { name: key.textContent, reach, cut };
            });

        for (const press of ['Tab', 'Shift+Tab']) {
            const seen = new Set<string>();
            const cut: string[] = [];
            for (let step = 0; step < keys + 20 && seen.size < keys; step += 1) {
                await page.keyboard.press(press);
                const key = await clippedKey();
                if (key) {
                    expect(key.reach, key.name).toBeGreaterThan(0);
                    seen.add(key.name);
                    cut.push(...key.cut.map((side) => `${key.name} at the ${side}`));
                }
            }
            expect(seen.size, `${press} reaches every key`).toBe(keys);
            expect(cut, `${press} cuts no ring`).toEqual([]);
            // Past the last key, so that the way back meets every key from outside.
            await page.keyboard.press('Tab');
        }
    });

    for (const { width, wrapped } of [
        { width: 480, wrapped: false },
        { width: 320, wrapped: true },
    ]) {
        const place = wrapped ? 'together under' : 'on the line of';
        test(`keeps save, reset and randomize ${place} the Presets key in a ${width}px window`, async ({ page }) => {
            await setWindowWidth(page, width);
            const presets = await box(fermenter(page).getByRole('button', { name: 'Presets', exact: true }));

            const [save, reset, randomize] = await patchIconKeys(fermenter(page));

            expect([reset.top, randomize.top]).toEqual([save.top, save.top]);
            if (wrapped) {
                expect(save.top).toBeGreaterThanOrEqual(presets.bottom);
            } else {
                expect(save.top).toBe(presets.top);
            }
        });
    }

    test('gives each narrow tab label 5px in its pressed shape and keeps Effects clear of the scroll key', async ({
        page,
    }) => {
        const dialog = fermenter(page);
        await setWindowWidth(page, 320);

        for (const name of ['Oscillator', 'Filter', 'Envelopes', 'Modulation', 'Effects']) {
            const sides = await dialog
                .getByRole('tab', { name, exact: true })
                .locator('[data-slot="tab-shape"]')
                .evaluate((shape) => {
                    const label = document.createRange();
                    label.selectNodeContents(shape);
                    const text = label.getBoundingClientRect();
                    const outline = shape.getBoundingClientRect();
                    return [Math.round(text.left - outline.left), Math.round(outline.right - text.right)];
                });
            expect(sides, name).toEqual([5, 5]);
        }
        const effects = await box(dialog.getByRole('tab', { name: 'Effects', exact: true }));
        const key = await box(dialog.getByRole('button', { name: 'Scroll tabs right' }));
        expect(effects.right).toBeLessThanOrEqual(key.left);
    });

    for (const width of [383, 384, 385, 639, 640, 641, 895, 896, 897]) {
        test(`cuts and overlaps nothing in a ${width}px window`, async ({ page }) => {
            const dialog = fermenter(page);
            await setWindowWidth(page, width);
            const windowBox = await box(dialog);
            const editor = dialog.getByRole('region', { name: 'Fermenter editor controls', exact: true });

            for (const region of [dialog, editor, dialog.getByTestId('floating-device-panel-body')]) {
                expect(
                    await region.evaluate((element) => element.scrollWidth - element.clientWidth)
                ).toBeLessThanOrEqual(0);
            }
            const meter = dialog.getByRole('meter', { name: 'Right output level' });
            await expect(meter).toHaveCount(1);
            const inRow = dialog
                .getByTestId('floating-device-panel-tabs')
                .getByRole('meter', { name: 'Right output level' });
            await expect(inRow).toHaveCount(width < 640 ? 0 : 1);
            expect(Math.round(windowBox.right - (await box(meter)).right)).toBe(width < 384 ? 8 : 16);

            const named = [
                'Previous preset',
                'Next preset',
                'Presets',
                'Open save preset dialog',
                'Reset patch to default',
                'Randomize patch',
                'Show patch A',
                'Show patch B',
                'Close Fermenter',
            ];
            const boxes = [];
            for (const name of named) {
                const control = dialog.getByRole('button', { name, exact: true });
                await expect(control).toBeInViewport({ ratio: 1 });
                boxes.push({ name, ...(await box(control)) });
            }
            for (const [index, first] of boxes.entries()) {
                for (const second of boxes.slice(index + 1)) {
                    const apart =
                        first.right <= second.left ||
                        second.right <= first.left ||
                        first.bottom <= second.top ||
                        second.bottom <= first.top;
                    expect(apart, `${first.name} and ${second.name}`).toBe(true);
                }
            }
        });
    }
});
