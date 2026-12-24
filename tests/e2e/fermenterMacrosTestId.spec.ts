import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, setupWorkspace } from './e2eUtils';

type Locator = import('@playwright/test').Locator;
type Page = import('@playwright/test').Page;

const FIELD_NAMES = ['Center', 'Depth', 'Min', 'Max'];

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
    for (const name of ['Brightness', 'Motion', 'Width', 'Dirt', 'Bloom', 'Space', 'Character', 'Punch']) {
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

        await column.getByRole('slider', { name: 'Motion' }).hover();

        await expect(column.getByText('50%').first()).toBeAttached();
        expect(await heading.boundingBox()).toEqual(before);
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

        expect(await cutTexts(page)).toEqual([]);
        const editor = fermenter(page).getByRole('region', { name: 'Fermenter editor controls' });
        expect(await editor.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
    });
});
