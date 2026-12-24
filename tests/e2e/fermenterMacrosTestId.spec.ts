import { expect, test } from './e2eTest';
import { launch_from_template, launch_new_project, open_browser_instrument, setupWorkspace } from './e2eUtils';

type Locator = import('@playwright/test').Locator;
type Page = import('@playwright/test').Page;

const FIELD_NAMES = ['Center', 'Depth', 'Min', 'Max'];
const MACRO_NAMES = ['Brightness', 'Motion', 'Width', 'Dirt', 'Space', 'Punch', 'Texture', 'Character'];

function fermenter(page: Page): Locator {
    return page.getByRole('dialog', { name: 'Fermenter', exact: true });
}

function rig(page: Page): Locator {
    return fermenter(page).getByRole('complementary', { name: 'Macro rig', exact: true });
}

type Box = NonNullable<Awaited<ReturnType<Locator['boundingBox']>>>;

/** A box that has to be there. */
async function boxOf(locator: Locator): Promise<Box> {
    const box = await locator.boundingBox();
    if (!box) {
        throw new Error(`No box for ${String(locator)}`);
    }
    return box;
}

/** The box once two reads in a row agree, so that nothing is measured while the window is still settling. */
async function settledBox(locator: Locator): Promise<Box> {
    let last = await boxOf(locator);
    await expect
        .poll(async () => {
            const next = await boxOf(locator);
            const same = JSON.stringify(next) === JSON.stringify(last);
            last = next;
            return same;
        })
        .toBe(true);
    return last;
}

/** Drags the width handle until the window is as wide as asked. */
async function setWindowWidth(page: Page, width: number): Promise<void> {
    const dialog = fermenter(page);
    const handle = dialog.getByLabel('Resize Fermenter width', { exact: true });
    const windowBox = await settledBox(dialog);
    const handleBox = await settledBox(handle);
    const x = handleBox.x + handleBox.width / 2;
    const y = handleBox.y + handleBox.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + width - windowBox.width, y, { steps: 4 });
    await page.mouse.up();
    await expect.poll(async () => Math.round((await dialog.boundingBox())?.width ?? 0)).toBe(width);
}

async function isCut(locator: Locator): Promise<boolean> {
    return locator.evaluate((element) => element.scrollWidth > element.clientWidth);
}

/** The names and amounts in the rows that do not fit, a select's by the width of its chosen option. */
async function cutRowTexts(list: Locator): Promise<string[]> {
    return list.evaluate((element) => {
        const context = document.createElement('canvas').getContext('2d');
        if (!context) {
            throw new Error('Expected a canvas to measure text with');
        }
        const cut: string[] = [];
        for (const select of element.querySelectorAll('select')) {
            const style = getComputedStyle(select);
            const text = select.selectedOptions[0]?.text ?? '';
            context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
            const room = select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
            if (context.measureText(text).width > room) {
                cut.push(text);
            }
        }
        for (const span of element.querySelectorAll('li > div > span, li > div > span > span.truncate')) {
            if (!span.querySelector('select') && span.scrollWidth > span.clientWidth) {
                cut.push(span.textContent ?? '');
            }
        }
        return cut;
    });
}

/**
 * The macro names that reach past their tiles, and the row texts and field values that do not fit their boxes.
 */
async function cutTexts(page: Page): Promise<string[]> {
    const cut: string[] = [];
    for (const name of MACRO_NAMES) {
        const tile = await boxOf(rig(page).locator(`[data-macro-unit="${name}"]`));
        // A name does not wrap or clip, so one too long for its tile is wider than the tile.
        const text = await boxOf(rig(page).getByRole('button', { name, exact: true }));
        if (text.x < tile.x || text.x + text.width > tile.x + tile.width) {
            cut.push(name);
        }
    }
    cut.push(...(await cutRowTexts(rig(page).getByRole('list', { name: 'Brightness targets' }))));
    for (const name of FIELD_NAMES) {
        if (await isCut(rig(page).getByRole('textbox', { name, exact: true }))) {
            cut.push(name);
        }
    }
    return cut;
}

/** How many macro tiles stand on each line. */
async function tilesPerLine(page: Page): Promise<number[]> {
    const lines = new Map<number, number>();
    for (const name of MACRO_NAMES) {
        const tile = await boxOf(rig(page).locator(`[data-macro-unit="${name}"]`));
        const top = Math.round(tile.y);
        lines.set(top, (lines.get(top) ?? 0) + 1);
    }
    return [...lines.values()];
}

/** The column is there, with one macro chosen and its moves under it. */
async function expectChosenMacro(page: Page): Promise<void> {
    const column = rig(page);
    await expect(column.getByRole('button', { name: 'Brightness', exact: true })).toHaveAttribute(
        'aria-pressed',
        'true'
    );
    await expect(column.getByRole('heading', { name: 'Brightness moves' })).toBeVisible();
    await expect(column.getByRole('list', { name: 'Brightness targets' })).toBeVisible();
}

test.describe('Fermenter opened over other work', () => {
    test('shows the chosen macro when opened in a template project', async ({ page }) => {
        test.setTimeout(60000);
        await setupWorkspace(page);
        await launch_from_template({ page, template_name: /EDM/i });

        await open_browser_instrument({ page, instrument: 'Fermenter' });

        await expectChosenMacro(page);
    });

    test('closes and gives way to Toaster', async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await open_browser_instrument({ page, instrument: 'Fermenter' });
        await expectChosenMacro(page);
        const close = page.getByRole('button', { name: 'Close Fermenter' });

        await close.focus();
        await page.keyboard.press('Enter');
        await expect(close).toHaveCount(0);
        await open_browser_instrument({ page, instrument: 'Toaster' });

        await expect(page.getByRole('textbox', { name: 'Search Toaster kits' })).toBeVisible();
    });
});

test.describe('Fermenter macros and their moves', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await page.setViewportSize({ width: 1440, height: 900 });
        await setupWorkspace(page);
        await launch_new_project(page);
        await open_browser_instrument({ page, instrument: 'Fermenter' });
    });

    test('shows the chosen macro’s moves and adds and removes a target', async ({ page }) => {
        const column = rig(page);
        await column.getByRole('button', { name: 'Space', exact: true }).click();
        await expect(column.getByRole('heading', { name: 'Space moves' })).toBeVisible();

        const rows = column.getByRole('list', { name: 'Space targets' }).getByRole('listitem');

        await column.getByRole('button', { name: 'Add target' }).click();
        await expect(rows).toHaveCount(2);
        await column.getByRole('button', { name: /^Remove / }).click();

        await expect(rows).toHaveCount(1);
    });

    test('shows a macro’s value under its knob without moving anything', async ({ page }) => {
        const column = rig(page);
        const heading = column.getByRole('heading', { name: 'Brightness moves' });
        const before = await settledBox(heading);

        const tile = column.locator('[data-macro-unit="Motion"]');
        const value = tile.getByText('50%', { exact: true });
        await expect(value).toHaveCSS('opacity', '0');

        await column.getByRole('slider', { name: 'Motion' }).hover();

        await expect(value).toHaveCSS('opacity', '1');
        await expect(tile.getByRole('button', { name: 'Motion', exact: true })).toHaveCSS('opacity', '0');
        expect(await settledBox(heading)).toEqual(before);
    });

    test('shows a knob’s value in place of its name when Tab reaches the knob', async ({ page }) => {
        const column = rig(page);
        const tile = column.locator('[data-macro-unit="Motion"]');
        const value = tile.getByText('50%', { exact: true });
        await column.getByRole('button', { name: 'Brightness', exact: true }).focus();
        await expect(value).toHaveCSS('opacity', '0');

        await page.keyboard.press('Tab');

        await expect(column.getByRole('slider', { name: 'Motion' })).toBeFocused();
        await expect(value).toHaveCSS('opacity', '1');
        await expect(tile.getByRole('button', { name: 'Motion', exact: true })).toHaveCSS('opacity', '0');
    });

    test('leaves each knob’s middle and four sides to the knob and keeps the names apart, above the moves', async ({
        page,
    }) => {
        const column = rig(page);
        await expectChosenMacro(page);
        for (const name of MACRO_NAMES) {
            const knob = column.getByRole('slider', { name, exact: true });
            await expect
                .poll(
                    () =>
                        knob.evaluate((element) => {
                            const { x, y, width, height, right, bottom } = element.getBoundingClientRect();
                            const middle = [x + width / 2, y + height / 2] as const;
                            const points = {
                                middle,
                                top: [middle[0], y + 1],
                                foot: [middle[0], bottom - 1],
                                left: [x + 1, middle[1]],
                                right: [right - 1, middle[1]],
                            } as const;
                            return Object.entries(points)
                                .filter(([, [px, py]]) => !element.contains(document.elementFromPoint(px, py)))
                                .map(([point]) => point);
                        }),
                    { message: name }
                )
                .toEqual([]);
        }

        await expect(async () => {
            const boxes = await Promise.all(
                MACRO_NAMES.map((name) => boxOf(column.getByRole('button', { name, exact: true })))
            );
            const heading = await boxOf(column.getByRole('heading', { name: 'Brightness moves' }));
            for (const [index, box] of boxes.entries()) {
                const next = index % 4 === 3 ? undefined : boxes[index + 1];
                if (next) {
                    expect(box.x + box.width, MACRO_NAMES[index]).toBeLessThanOrEqual(next.x);
                }
                expect(box.y + box.height, MACRO_NAMES[index]).toBeLessThanOrEqual(heading.y);
            }
        }).toPass({ timeout: 5000 });
    });

    test('keeps a key that is off in the tab order, where Enter and Space write nothing', async ({ page }) => {
        const column = rig(page);
        await column.getByRole('button', { name: 'Space', exact: true }).click();
        const rows = column.getByRole('list', { name: 'Space targets' }).getByRole('listitem');
        const add = column.getByRole('button', { name: 'Add target' });
        await column.getByRole('button', { name: /^Remove / }).click();
        await expect(column.getByText('No targets yet.')).toBeVisible();

        await add.focus();
        await page.keyboard.press('Shift+Tab');
        const remove = column.getByRole('button', { name: 'Remove target' });
        await expect(remove).toBeFocused();
        await page.keyboard.press('Enter');
        await page.keyboard.press('Space');
        await page.keyboard.press('Tab');
        await expect(add).toBeFocused();
        for (const count of [1, 2, 3]) {
            await page.keyboard.press('Enter');
            await expect(rows).toHaveCount(count);
        }

        await expect(add).toHaveAttribute('aria-disabled', 'true');
        await expect(add).toBeFocused();
        await page.keyboard.press('Enter');
        await page.keyboard.press('Space');
        await column.getByRole('button', { name: /^Remove / }).click();
        await expect(rows).toHaveCount(2);
    });

    // Only a saved project can hold more than three targets, so the browser sees three.
    test('lets the display grow with its rows, with the fields below them and nothing clipped', async ({ page }) => {
        const column = rig(page);
        const list = column.getByRole('list', { name: 'Brightness targets' });
        const rows = list.getByRole('listitem');
        await expect(rows).toHaveCount(1);

        for (const count of [2, 3]) {
            await column.getByRole('button', { name: 'Add target' }).click();
            await expect(rows).toHaveCount(count);
        }

        await expect(async () => {
            const last = await boxOf(rows.last());
            for (const name of FIELD_NAMES) {
                const field = await boxOf(column.getByRole('textbox', { name, exact: true }));
                expect(field.y, name).toBeGreaterThanOrEqual(last.y + last.height);
            }
            const clipped = await list.evaluate((element) => {
                const display = element.parentElement;
                return display ? display.scrollHeight - display.clientHeight : -1;
            });
            expect(clipped).toBe(0);
        }).toPass({ timeout: 5000 });
    });

    test('removes one target for one press of a held Delete', async ({ page }) => {
        const column = rig(page);
        const rows = column.getByRole('list', { name: 'Brightness targets' }).getByRole('listitem');
        for (const count of [2, 3]) {
            await column.getByRole('button', { name: 'Add target' }).click();
            await expect(rows).toHaveCount(count);
        }
        await rows.first().getByRole('button').focus();

        // A second `down` without an `up` is a repeat.
        await page.keyboard.down('Delete');
        await page.keyboard.down('Delete');
        await page.keyboard.down('Delete');
        await page.keyboard.up('Delete');
        await expect(rows).toHaveCount(2);
        await page.keyboard.press('Shift+Delete');
        await page.keyboard.press('Delete');

        await expect(rows).toHaveCount(1);
    });

    for (const ending of ['release', 'Escape'] as const) {
        test(`shows Brightness and Motion’s values while the pad is dragged, until ${ending}`, async ({ page }) => {
            const column = rig(page);
            await expectChosenMacro(page);
            const pad = await settledBox(column.getByRole('group', { name: 'Motion and Bright pad' }));
            const names = ['Brightness', 'Motion'].map((name) => column.getByRole('button', { name, exact: true }));
            const values = ['Brightness', 'Motion'].map((name) =>
                column.locator(`[data-macro-unit="${name}"]`).getByText(/^\d+%$/)
            );

            await page.mouse.move(pad.x + pad.width / 2, pad.y + pad.height / 2);
            await page.mouse.down();
            await page.mouse.move(pad.x + pad.width * 0.75, pad.y + pad.height * 0.25, { steps: 4 });
            for (const index of [0, 1]) {
                await expect(values[index]!).toHaveCSS('opacity', '1');
                await expect(names[index]!).toHaveCSS('opacity', '0');
            }

            if (ending === 'Escape') {
                await page.keyboard.press('Escape');
            }
            await page.mouse.up();

            for (const index of [0, 1]) {
                await expect(names[index]!).toHaveCSS('opacity', '1');
                await expect(values[index]!).toHaveCSS('opacity', '0');
            }
            await expect(fermenter(page)).toBeVisible();
        });
    }

    // Decides whether a cancelled `pointerdown` keeps the focus: only a real press moves it.
    for (const ending of ['release', 'Escape'] as const) {
        test(`keeps typed text in its field through a pad drag ended by ${ending}`, async ({ page }) => {
            const column = rig(page);
            await expectChosenMacro(page);
            const depth = column.getByRole('textbox', { name: 'Depth', exact: true });
            const brightness = column.getByRole('slider', { name: 'Brightness' });
            const before = await brightness.getAttribute('aria-valuetext');
            await depth.click();
            await page.keyboard.press('ControlOrMeta+a');
            await page.keyboard.type('+1000 Hz');
            const pad = await settledBox(column.getByRole('group', { name: 'Motion and Bright pad' }));

            await page.mouse.move(pad.x + pad.width / 2, pad.y + pad.height / 2);
            await page.mouse.down();
            await page.mouse.move(pad.x + pad.width * 0.85, pad.y + pad.height * 0.2, { steps: 6 });
            await expect(depth).toBeFocused();
            await expect(depth).toHaveValue('+1000 Hz');
            await expect(brightness).not.toHaveAttribute('aria-valuetext', before ?? '');
            const dragged = await brightness.getAttribute('aria-valuetext');
            if (ending === 'Escape') {
                await page.keyboard.press('Escape');
            }
            await page.mouse.up();

            await expect(depth).toBeFocused();
            await expect(depth).toHaveValue('+1000 Hz');
            await page.keyboard.press('Tab');
            // The row's name is read from the saved target, so it shows that the text was written.
            await expect(column.getByRole('button', { name: /, \+1 kHz, / })).toBeVisible();
            await expect(brightness).toHaveAttribute('aria-valuetext', (ending === 'Escape' ? before : dragged) ?? '');
        });
    }

    test('presses the trash key once for a held Enter', async ({ page }) => {
        const column = rig(page);
        const rows = column.getByRole('list', { name: 'Brightness targets' }).getByRole('listitem');
        await expect(rows).toHaveCount(1);
        await column.getByRole('button', { name: /^Remove / }).focus();

        // With the last target gone focus moves to "Add target", where the repeats of the same press land.
        await page.keyboard.down('Enter');
        await page.keyboard.down('Enter');
        await page.keyboard.down('Enter');
        await page.keyboard.up('Enter');

        await expect(column.getByRole('button', { name: 'Add target' })).toBeFocused();
        await expect(rows).toHaveCount(0);
    });

    test('marks the chosen macro and row without its colours', async ({ page }) => {
        const column = rig(page);
        await expectChosenMacro(page);
        const footBar = (locator: Locator) =>
            locator.evaluate((element) => getComputedStyle(element, '::after').content);

        await page.emulateMedia({ forcedColors: 'active' });

        await expect.poll(() => footBar(column.locator('[data-macro-unit="Brightness"]'))).not.toBe('none');
        expect(await footBar(column.locator('[data-macro-unit="Motion"]'))).toBe('none');
        const rows = column.getByRole('list', { name: 'Brightness targets' }).getByRole('listitem');
        await expect.poll(() => footBar(rows.first())).not.toBe('none');
    });

    test('brings a macro’s name back once a dragged knob is let go and left', async ({ page }) => {
        const column = rig(page);
        const knob = column.getByRole('slider', { name: 'Motion' });
        const name = column.getByRole('button', { name: 'Motion', exact: true });
        const knobBox = await settledBox(knob);
        const x = knobBox.x + knobBox.width / 2;
        const y = knobBox.y + knobBox.height / 2;

        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x, y - 20, { steps: 4 });
        await expect(name).toHaveCSS('opacity', '0');
        await page.mouse.up();
        await column.getByRole('heading', { name: 'Brightness moves' }).hover();

        await expect(name).toHaveCSS('opacity', '1');
    });

    test('takes a click at a tile’s foot and a row’s top and foot, each select its own', async ({ page }) => {
        const column = rig(page);
        const name = column.getByRole('button', { name: 'Space', exact: true });
        const tile = await settledBox(column.locator('[data-macro-unit="Space"]'));

        await page.mouse.click(tile.x + 3, tile.y + tile.height - 2);

        await expect(name).toHaveAttribute('aria-pressed', 'true');
        await column.getByRole('button', { name: 'Add target' }).click();
        const rows = column.getByRole('list', { name: 'Space targets' }).getByRole('listitem');
        await expect(rows).toHaveCount(2);
        // Each row's own button is its first; in the chosen row the two selects lie over it.
        const rowButtons = [0, 1].map((index) => rows.nth(index).getByRole('button').first());

        for (const [index, edge] of [
            [0, 'top'],
            [1, 'foot'],
            [0, 'foot'],
            [1, 'top'],
        ] as const) {
            const box = await settledBox(rows.nth(index));
            expect(Math.round(box.height)).toBe(29);
            await page.mouse.click(box.x + 40, edge === 'top' ? box.y + 1.5 : box.y + box.height - 1.5);
            await expect(rowButtons[index]!, `row ${index + 1}, ${edge}`).toHaveAttribute('aria-pressed', 'true');
        }

        // The last click above left the second row chosen.
        const chosenRow = await settledBox(rows.nth(1));
        for (const label of ['Target 1', 'Curve']) {
            const select = column.getByRole('combobox', { name: label });
            const box = await settledBox(select);
            expect(Math.round(box.height), label).toBe(29);
            for (const y of [chosenRow.y + 1.5, chosenRow.y + chosenRow.height - 1.5]) {
                await page.mouse.click(box.x + box.width / 2, y);
                await expect(select, label).toBeFocused();
                // Leaving the select closes what it opened.
                await select.blur();
            }
        }
    });

    test('keeps the fields four across at full width and every name and value whole when narrow', async ({ page }) => {
        const tops = async (): Promise<number[]> => {
            const boxes = await Promise.all(
                FIELD_NAMES.map((name) => boxOf(rig(page).getByRole('textbox', { name, exact: true })))
            );
            return [...new Set(boxes.map((box) => Math.round(box.y)))];
        };
        const expectWhole = (fieldLines: number): Promise<void> =>
            expect(async () => {
                expect(await tops()).toHaveLength(fieldLines);
                expect(await tilesPerLine(page)).toEqual([4, 4]);
                expect(await cutTexts(page)).toEqual([]);
            }).toPass({ timeout: 5000 });
        // A second row, so that one name stands in text and one in a select.
        const rows = rig(page).getByRole('list', { name: 'Brightness targets' }).getByRole('listitem');
        await rig(page).getByRole('button', { name: 'Add target' }).click();
        await expect(rows).toHaveCount(2);
        await rows
            .first()
            .getByRole('button')
            .first()
            .click({ position: { x: 40, y: 14 } });
        await expectWhole(1);

        await setWindowWidth(page, 320);

        await expectWhole(2);
        const editor = fermenter(page).getByRole('region', { name: 'Fermenter editor controls' });
        expect(await editor.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
    });
});
