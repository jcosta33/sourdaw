import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, PREFERENCES_STORAGE_KEY, setupWorkspace } from './e2eUtils';

type Locator = import('@playwright/test').Locator;
type Page = import('@playwright/test').Page;
type Box = { left: number; top: number; width: number; height: number };
type Theme = 'dark' | 'light';

const THEMES: readonly Theme[] = ['dark', 'light'];

/** Where the parts stand in a window of 1200 by 656, from the window's top left corner. */
const DISPLAY: Box = { left: 16, top: 132, width: 768, height: 263 };
const SOURCE_TOP = 409;
const WARP_TOP = 540;

function fermenter(page: Page): Locator {
    return page.getByRole('dialog', { name: 'Fermenter', exact: true });
}

function picture(page: Page): Locator {
    return fermenter(page).getByRole('img', { name: /^Oscillator shape/u });
}

function waveKeys(page: Page): Locator {
    return fermenter(page).getByRole('group', { name: 'Oscillator waveform', exact: true });
}

async function box(locator: Locator): Promise<Box> {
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

async function openFermenter(page: Page, theme: Theme = 'dark'): Promise<void> {
    await page.setViewportSize({ width: 1440, height: 900 });
    await setupWorkspace(page, {
        localStorage: [{ name: PREFERENCES_STORAGE_KEY, value: JSON.stringify({ json: { theme } }) }],
    });
    await launch_new_project(page);
    await open_browser_instrument({ page, instrument: 'Fermenter' });
}

/** A box counted from the window's corner, so that the window's place on the screen does not matter. */
async function inWindow(page: Page, locator: Locator): Promise<Box> {
    const frame = await box(fermenter(page));
    const part = await box(locator);
    return { ...part, left: part.left - frame.left, top: part.top - frame.top };
}

function expectWithinOnePixel(actual: Box, expected: Partial<Box>): void {
    for (const side of ['left', 'top', 'width', 'height'] as const) {
        const wanted = expected[side];
        if (wanted !== undefined) {
            expect(Math.abs(actual[side] - wanted), `${side} ${actual[side]}, wanted ${wanted}`).toBeLessThanOrEqual(1);
        }
    }
}

function overlap(one: Box, other: Box): boolean {
    return (
        one.left < other.left + other.width &&
        other.left < one.left + one.width &&
        one.top < other.top + other.height &&
        other.top < one.top + one.height
    );
}

/** The colour a CSS value paints, as red, green and blue. */
async function paintOf(page: Page, value: string): Promise<number[]> {
    return page.evaluate((css) => {
        const probe = document.createElement('div');
        probe.style.color = css;
        document.body.append(probe);
        const context = document.createElement('canvas').getContext('2d');
        if (!context) {
            throw new Error('Expected a canvas to read the colour with');
        }
        context.fillStyle = getComputedStyle(probe).color;
        probe.remove();
        context.fillRect(0, 0, 1, 1);
        return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)];
    }, value);
}

/**
 * Walks up each column of the picture's middle half: the ground at the bottom, then the strongest pixel of the
 * first line met, which is the front one. A line's edge pixels are blends of its colour and the ground, so the
 * line's colour is taken from the column where the line covers a pixel most fully.
 */
async function frontLineAndGround(page: Page): Promise<{ ground: number[]; line: number[] }> {
    return picture(page).evaluate((element) => {
        if (!(element instanceof HTMLCanvasElement)) {
            throw new TypeError('Expected the picture to be a canvas');
        }
        const context = element.getContext('2d');
        if (!context) {
            throw new Error('Expected a canvas to read');
        }
        const { width, height } = element;
        const pixels = context.getImageData(0, 0, width, height).data;
        const pixel = (column: number, row: number): number[] => {
            const start = (row * width + column) * 4;
            return [...pixels.slice(start, start + 3)];
        };
        const ground = pixel(Math.floor(width / 2), height - 1);
        const distance = (colour: number[]): number =>
            colour.reduce((sum, channel, index) => sum + Math.abs(channel - (ground[index] ?? 0)), 0);
        const reach = Math.ceil(4 * window.devicePixelRatio);

        let line = ground;
        for (let column = Math.floor(width / 4); column < Math.floor((width * 3) / 4); column += 1) {
            let row = height - 1;
            while (row > 0 && distance(pixel(column, row)) < 8) {
                row -= 1;
            }

            for (let above = row; above > Math.max(0, row - reach); above -= 1) {
                if (distance(pixel(column, above)) > distance(line)) {
                    line = pixel(column, above);
                }
            }
        }
        return { ground, line };
    });
}

function expectColour(actual: readonly number[], expected: readonly number[]): void {
    for (const [index, channel] of expected.entries()) {
        expect(Math.abs((actual[index] ?? -100) - channel), `${actual.join()} for ${expected.join()}`).toBeLessThan(10);
    }
}

test.describe('Fermenter oscillator picture', () => {
    test.beforeEach(() => {
        test.setTimeout(120000);
    });

    test('stands where it should in a window of 1200 by 656', async ({ page }) => {
        await openFermenter(page);
        await openAt(page, 1200, 656);
        const dialog = fermenter(page);
        const well = picture(page).locator('..');

        const display = await inWindow(page, well);
        expectWithinOnePixel(display, DISPLAY);
        expectWithinOnePixel(await inWindow(page, dialog.getByRole('group', { name: 'Source', exact: true })), {
            top: SOURCE_TOP,
        });
        expectWithinOnePixel(
            await inWindow(page, dialog.getByRole('heading', { name: 'Warp', exact: true }).locator('..')),
            { top: WARP_TOP }
        );
        const keys = await inWindow(page, waveKeys(page).locator('..'));
        expectWithinOnePixel(
            { ...keys, left: keys.left + keys.width, top: keys.top + keys.height },
            { left: display.left + display.width - 10, top: display.top + display.height - 10 }
        );
        for (const key of await waveKeys(page).getByRole('button').all()) {
            const size = await box(key);
            expect(size.width).toBe(38);
            expect(size.height).toBeGreaterThanOrEqual(24);
        }
        expectWithinOnePixel(await inWindow(page, well.getByText('Layer 1', { exact: true })), {
            left: display.left + 12,
            top: display.top + 9,
        });
    });

    test('keeps the labels and keys apart in a window 320 wide', async ({ page }) => {
        await openFermenter(page);
        // The right label prints only for two or more unison voices.
        await fermenter(page).getByRole('slider', { name: 'Voices', exact: true }).press('ArrowUp');
        await openAt(page, 320, 656);
        const well = picture(page).locator('..');
        await well.scrollIntoViewIfNeeded();
        const display = await box(well);
        const keys = await box(waveKeys(page));
        const labels = [
            await box(well.getByText('Layer 1', { exact: true })),
            await box(well.getByText('Wavetable', { exact: true })),
            await box(well.getByText(/voices,/u)),
        ];

        expect(display.height).toBeGreaterThanOrEqual(150);
        expect(keys.left).toBeGreaterThanOrEqual(display.left);
        expect(keys.left + keys.width).toBeLessThanOrEqual(display.left + display.width);
        for (const [index, label] of labels.entries()) {
            expect(overlap(label, keys)).toBe(false);
            for (const other of labels.slice(index + 1)) {
                expect(overlap(label, other)).toBe(false);
            }
        }
    });

    test('never stands lower than 150px in a low window, which scrolls', async ({ page }) => {
        await openFermenter(page);
        // One column wide: beside the macro rig the picture takes up whatever height the rig has over the tab.
        await openAt(page, 800, 320);

        expect((await box(picture(page).locator('..'))).height).toBe(150);
    });

    for (const theme of THEMES) {
        test(`paints the front line and the ground from the ${theme} theme`, async ({ page }) => {
            await openFermenter(page, theme);
            await openAt(page, 1200, 656);
            await expect(page.locator('html')).toHaveCSS('color-scheme', theme);

            await expect(async () => {
                const painted = await frontLineAndGround(page);
                expectColour(painted.ground, await paintOf(page, 'var(--color-screen)'));
                expectColour(painted.line, await paintOf(page, 'var(--color-device-fermenter)'));
            }).toPass();
        });
    }

    test('paints in system colours under forced colours', async ({ page }) => {
        await openFermenter(page);
        await openAt(page, 1200, 656);

        await page.emulateMedia({ forcedColors: 'active' });

        await expect(async () => {
            const painted = await frontLineAndGround(page);
            expectColour(painted.ground, await paintOf(page, 'Canvas'));
            expectColour(painted.line, await paintOf(page, 'CanvasText'));
        }).toPass();
    });
});

test.describe('Fermenter oscillator picture at pixel ratio 2', () => {
    test.use({ deviceScaleFactor: 2 });

    test('draws two pixels for each of its own', async ({ page }) => {
        test.setTimeout(120000);
        await openFermenter(page);
        await openAt(page, 1200, 656);

        await expect
            .poll(async () =>
                picture(page).evaluate((element) => {
                    if (!(element instanceof HTMLCanvasElement)) {
                        throw new TypeError('Expected the picture to be a canvas');
                    }
                    return [element.width / element.clientWidth, element.height / element.clientHeight];
                })
            )
            .toEqual([2, 2]);
    });
});
