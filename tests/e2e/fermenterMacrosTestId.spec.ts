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

async function isCut(locator: Locator): Promise<boolean> {
    return locator.evaluate((element) => element.scrollWidth > element.clientWidth);
}

/** The names of the macros and the values of the fields that do not fit their boxes. */
async function cutTexts(page: Page): Promise<string[]> {
    const cut: string[] = [];
    for (const name of MACRO_NAMES) {
        if (await isCut(rig(page).getByRole('button', { name, exact: true }))) {
            cut.push(name);
        }
    }
    for (const name of FIELD_NAMES) {
        if (await isCut(rig(page).getByRole('textbox', { name, exact: true }))) {
            cut.push(name);
        }
    }
    return cut;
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

        await column.getByRole('button', { name: 'Add target' }).click();
        await column.getByRole('button', { name: /^Remove / }).click();

        await expect(column.getByRole('list', { name: 'Space targets' }).getByRole('listitem')).toHaveCount(1);
    });

    test('shows a macro’s value under its knob without moving anything', async ({ page }) => {
        const column = rig(page);
        const heading = column.getByRole('heading', { name: 'Brightness moves' });
        const before = await heading.boundingBox();

        const tile = column.locator('[data-macro-unit="Motion"]');
        const value = tile.getByText('50%', { exact: true });
        await expect(value).toHaveCSS('opacity', '0');

        await column.getByRole('slider', { name: 'Motion' }).hover();

        await expect(value).toHaveCSS('opacity', '1');
        await expect(tile.getByRole('button', { name: 'Motion', exact: true })).toHaveCSS('opacity', '0');
        expect(await heading.boundingBox()).toEqual(before);
    });

    test('leaves the whole of each knob to the knob and keeps the names apart, above the moves', async ({ page }) => {
        const column = rig(page);
        await expectChosenMacro(page);
        for (const name of MACRO_NAMES) {
            const atFoot = await column.getByRole('slider', { name, exact: true }).evaluate((element) => {
                const box = element.getBoundingClientRect();
                return element.contains(document.elementFromPoint(box.x + box.width / 2, box.bottom - 1));
            });
            expect(atFoot, name).toBe(true);
        }

        const boxes = await Promise.all(
            MACRO_NAMES.map((name) => column.getByRole('button', { name, exact: true }).boundingBox())
        );
        const heading = await column.getByRole('heading', { name: 'Brightness moves' }).boundingBox();
        for (const [index, box] of boxes.entries()) {
            const next = index % 4 === 3 ? undefined : boxes[index + 1];
            if (next) {
                expect((box?.x ?? 0) + (box?.width ?? 0), MACRO_NAMES[index]).toBeLessThanOrEqual(next.x);
            }
            expect((box?.y ?? 0) + (box?.height ?? 0), MACRO_NAMES[index]).toBeLessThanOrEqual(heading?.y ?? 0);
        }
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

        const last = await rows.last().boundingBox();
        for (const name of FIELD_NAMES) {
            const field = column.getByRole('textbox', { name, exact: true });
            expect((await field.boundingBox())?.y ?? 0, name).toBeGreaterThanOrEqual(
                (last?.y ?? 0) + (last?.height ?? 0)
            );
        }
        const clipped = await list.evaluate((element) => {
            const display = element.parentElement;
            return display ? display.scrollHeight - display.clientHeight : -1;
        });
        expect(clipped).toBe(0);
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
            const pad = await column.getByRole('group', { name: 'Motion and Bright pad' }).boundingBox();
            if (!pad) {
                throw new Error('Expected the motion pad');
            }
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
            const pad = await column.getByRole('group', { name: 'Motion and Bright pad' }).boundingBox();
            if (!pad) {
                throw new Error('Expected the motion pad');
            }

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
        for (const count of [2, 3]) {
            await column.getByRole('button', { name: 'Add target' }).click();
            await expect(rows).toHaveCount(count);
        }
        await column.getByRole('button', { name: /^Remove / }).focus();

        await page.keyboard.down('Enter');
        await page.keyboard.down('Enter');
        await page.keyboard.down('Enter');
        await page.keyboard.up('Enter');
        await expect(rows).toHaveCount(2);
        await column.getByRole('button', { name: /^Remove / }).click();

        await expect(rows).toHaveCount(1);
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
        const knobBox = await knob.boundingBox();
        if (!knobBox) {
            throw new Error('Expected the Motion knob');
        }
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

    test('takes a click at the foot of a macro’s tile and over the chosen row’s full height', async ({ page }) => {
        const column = rig(page);
        const name = column.getByRole('button', { name: 'Space', exact: true });
        const tile = await column.locator('[data-macro-unit="Space"]').boundingBox();
        if (!tile) {
            throw new Error('Expected the Space tile');
        }

        await page.mouse.click(tile.x + 3, tile.y + tile.height - 2);

        await expect(name).toHaveAttribute('aria-pressed', 'true');
        for (const select of ['Target 1', 'Curve']) {
            const box = await column.getByRole('combobox', { name: select }).boundingBox();
            expect(Math.round(box?.height ?? 0)).toBe(29);
        }
        await column.getByRole('button', { name: 'Add target' }).click();
        const rows = column.getByRole('list', { name: 'Space targets' }).getByRole('listitem');
        await expect(rows).toHaveCount(2);
        for (const row of await rows.all()) {
            expect(Math.round((await row.boundingBox())?.height ?? 0)).toBe(29);
        }
    });

    test('keeps the fields four across at full width and every name and value whole when narrow', async ({ page }) => {
        const tops = async (): Promise<number[]> => {
            const boxes = await Promise.all(
                FIELD_NAMES.map((name) => rig(page).getByRole('textbox', { name, exact: true }).boundingBox())
            );
            return [...new Set(boxes.map((box) => Math.round(box?.y ?? 0)))];
        };
        expect(await tops()).toHaveLength(1);
        expect(await cutTexts(page)).toEqual([]);

        await setWindowWidth(page, 320);

        await expect.poll(async () => (await tops()).length).toBe(2);
        expect(await cutTexts(page)).toEqual([]);
        const editor = fermenter(page).getByRole('region', { name: 'Fermenter editor controls' });
        expect(await editor.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
    });
});
