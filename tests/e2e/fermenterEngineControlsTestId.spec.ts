import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, raise_device_window, setupWorkspace } from './e2eUtils';

type Locator = import('@playwright/test').Locator;
type Page = import('@playwright/test').Page;

/** Each engine with its own group, the group's name, and every named group it draws besides Source and Noise. */
const ENGINES = [
    { engine: 'FM', middle: 'Modulation', below: ['Operator 1', 'Operator 2', 'Operator 3', 'Operator 4'] },
    { engine: 'String', middle: 'String', below: [] },
    { engine: 'Granular', middle: 'Grains', below: [] },
    { engine: 'Additive', middle: 'Partials', below: [] },
    { engine: 'Sampler', middle: 'Sample', below: [] },
];

function fermenter(page: Page): Locator {
    return page.getByRole('dialog', { name: 'Fermenter', exact: true });
}

function group(page: Page, name: string): Locator {
    return fermenter(page).getByRole('group', { name, exact: true });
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

async function chooseEngine(page: Page, name: string): Promise<void> {
    const key = fermenter(page)
        .getByRole('group', { name: 'Oscillator engine' })
        .getByRole('button', { name, exact: true });
    await key.click();
    await expect(key).toHaveAttribute('aria-pressed', 'true');
}

/** The printed names, values, list and key labels of these groups that do not fit their boxes. */
async function cutTexts(page: Page, names: string[]): Promise<string[]> {
    const cut: string[] = [];
    for (const name of names) {
        const texts = group(page, name).locator('h3, button, select, [data-slot="device-knob"] > span');
        for (const text of await texts.all()) {
            if (await text.evaluate((element) => element.scrollWidth > element.clientWidth)) {
                cut.push(`${name}: ${await text.innerText()}`);
            }
        }
    }
    return cut;
}

/** The knob columns narrower than 48px: each knob's share of the grid it stands in. */
async function narrowColumns(page: Page, names: string[]): Promise<string[]> {
    const narrow: string[] = [];
    for (const name of names) {
        const knobs = group(page, name).locator('[data-slot="device-knob"]');
        const widths = await knobs.evaluateAll((elements) =>
            elements.map((element) => {
                // A dimmable knob stands in a wrapper of its own inside the grid.
                let cell: Element = element;
                while (cell.parentElement && getComputedStyle(cell.parentElement).display !== 'grid') {
                    cell = cell.parentElement;
                }
                const grid = cell.parentElement;
                if (!grid) {
                    return 0;
                }
                const style = getComputedStyle(grid);
                return Number.parseFloat(style.gridTemplateColumns);
            })
        );
        for (const width of widths) {
            if (width < 48) {
                narrow.push(`${name}: ${width}`);
            }
        }
    }
    return narrow;
}

/** How far the dials of one line differ in height from Source's first. */
async function offBaseline(page: Page, middle: string): Promise<number[]> {
    const top = async (name: string) =>
        (await box(group(page, name).getByRole('slider').first().locator('.rounded-full').first())).top;
    const source = await top('Source');
    // Noise's knob is centred on its 74px key slot, half a pixel lower than the others.
    return [(await top(middle)) - source, (await top('Noise')) - source].filter((apart) => Math.abs(apart) > 1);
}

test.describe("Fermenter engines' own controls", () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await page.setViewportSize({ width: 1440, height: 1000 });
        await setupWorkspace(page);
        await launch_new_project(page);
        await open_browser_instrument({ page, instrument: 'Fermenter' });
    });

    for (const { engine, middle, below } of ENGINES) {
        const names = ['Source', middle, 'Noise', ...below];

        for (const height of [656, 760]) {
            test(`sets ${engine}'s group on one line with Source and Noise at 1200 by ${height}`, async ({ page }) => {
                await openAt(page, 1200, height);
                await chooseEngine(page, engine);
                const origin = await box(fermenter(page));
                const source = await box(group(page, 'Source'));
                const own = await box(group(page, middle));
                const noise = await box(group(page, 'Noise'));

                expect(Math.abs(source.left - origin.left - 16)).toBeLessThanOrEqual(1);
                expect(Math.abs(own.top - source.top)).toBeLessThanOrEqual(1);
                expect(Math.abs(noise.top - source.top)).toBeLessThanOrEqual(1);
                expect(Math.abs(noise.left + noise.width - origin.left - 784)).toBeLessThanOrEqual(1);
                expect(await offBaseline(page, middle)).toEqual([]);
                expect(await cutTexts(page, names)).toEqual([]);
                expect(await narrowColumns(page, names)).toEqual([]);
                if (below.length > 0) {
                    const first = await box(group(page, 'Operator 1'));
                    expect(Math.abs(first.left - source.left)).toBeLessThanOrEqual(1);
                }
            });
        }

        test(`keeps ${engine}'s controls whole and on one left edge in a window 320 wide`, async ({ page }) => {
            await openAt(page, 320, 656);
            await chooseEngine(page, engine);
            const source = await box(group(page, 'Source'));

            for (const name of [middle, 'Noise', ...below.slice(0, 1)]) {
                expect(Math.abs((await box(group(page, name))).left - source.left)).toBeLessThanOrEqual(1);
            }
            expect(await cutTexts(page, names)).toEqual([]);
            expect(await narrowColumns(page, names)).toEqual([]);
            const editor = fermenter(page).getByRole('region', { name: 'Fermenter editor controls' });
            expect(await editor.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
        });
    }

    test('shows all of FM without scrolling at 1200 by 760, with its picture at least 120px', async ({ page }) => {
        await openAt(page, 1200, 760);
        await chooseEngine(page, 'FM');
        const editor = fermenter(page).getByRole('region', { name: 'Fermenter editor controls' });
        const picture = fermenter(page).locator('[data-oscillator-display]');
        const height = (await box(picture)).height;

        // What the picture stands above 120px is what is left over.
        test.info().annotations.push({ type: 'FM picture height at 760', description: `${height}` });
        expect(height).toBeGreaterThanOrEqual(120);
        expect(await editor.evaluate((element) => element.scrollHeight - element.clientHeight)).toBe(0);
    });
});
