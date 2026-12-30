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

function fermenter(page: Page): Locator {
    return page.getByRole('dialog', { name: 'Fermenter', exact: true });
}

function picture(page: Page): Locator {
    return fermenter(page).locator('[data-spectrum-display]');
}

function waveform(page: Page): Locator {
    return fermenter(page).locator('[data-waveform-display]');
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

async function openSpectrumTab(page: Page, theme: (typeof THEMES)[number] = 'dark'): Promise<void> {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await setupWorkspace(page, {
        localStorage: [{ name: PREFERENCES_STORAGE_KEY, value: JSON.stringify({ json: { theme } }) }],
    });
    await launch_new_project(page);
    await open_browser_instrument({ page, instrument: 'Fermenter' });
    await fermenter(page).getByRole('tab', { name: 'Spectrum', exact: true }).click();
    await expect(page.locator('html')).toHaveCSS('color-scheme', theme);
}

/** The group names and picture labels that are cut off. */
async function cutText(page: Page): Promise<string[]> {
    const texts = fermenter(page).locator(
        '[role="tabpanel"] h3, [data-spectrum-display] span, [data-waveform-display] span'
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
            return inside ? [] : [element.textContent ?? ''];
        })
    );
}

/** Whether the canvas holds more than one colour, so that something is drawn on it. */
async function drawnColours(page: Page): Promise<number> {
    return picture(page)
        .locator('canvas')
        .evaluate((canvas) => {
            if (!(canvas instanceof HTMLCanvasElement)) {
                throw new TypeError('Expected the spectrum canvas');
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

test.describe('Fermenter Spectrum tab', () => {
    test.beforeEach(() => {
        test.setTimeout(120000);
    });

    test('gives the spectrum the spare height on one left edge at 1200 wide', async ({ page }) => {
        await openSpectrumTab(page);
        await openAt(page, 1200, 656);
        const low = await box(picture(page));
        const origin = await box(fermenter(page));
        const names = fermenter(page).locator('[role="tabpanel"] h3');

        await expect(names).toHaveText(['Spectrum', 'Waveform']);
        const wave = await box(waveform(page));
        for (const part of [await box(names.first()), low, await box(names.last()), wave]) {
            within(part.left - origin.left, 16);
        }
        within(low.left + low.width - origin.left, 784);
        within((await box(names.last())).top - (low.top + low.height), 14);
        expect(low.height).toBeGreaterThanOrEqual(200);
        expect(wave.height).toBeGreaterThanOrEqual(96);
        expect(await cutText(page)).toEqual([]);

        // The spare height goes two to one.
        await openAt(page, 1200, 760);
        within((await box(picture(page))).height - low.height, (104 * 2) / 3);
        within((await box(waveform(page))).height - wave.height, 104 / 3);
    });

    test('keeps 200px and cuts nothing at 320 wide', async ({ page }) => {
        await openSpectrumTab(page);
        await openAt(page, 320, 656);

        expect((await box(picture(page))).height).toBeGreaterThanOrEqual(200);
        expect(await cutText(page)).toEqual([]);
    });

    for (const theme of THEMES) {
        test(`draws empty axes for a silent instrument in the ${theme} theme`, async ({ page }) => {
            await openSpectrumTab(page, theme);
            await openAt(page, 1200, 656);

            await expect(fermenter(page).getByRole('img', { name: 'Spectrum, no sound', exact: true })).toBeVisible();
            await expect.poll(() => drawnColours(page)).toBeGreaterThan(1);
            await expect(picture(page).getByText('1 kHz', { exact: true })).toBeVisible();
            await expect(picture(page).getByText('100 Hz', { exact: true })).toBeVisible();
            await expect(
                fermenter(page).getByRole('img', { name: 'Output waveform, no sound', exact: true })
            ).toBeVisible();
        });
    }

    test('shows the sound of a held note', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await setupWorkspace(page);
        await launch_new_project(page);
        await page.getByTestId('toggle-virtual-keyboard').click();
        await open_browser_instrument({ page, instrument: 'Fermenter' });
        await fermenter(page).getByRole('tab', { name: 'Spectrum', exact: true }).click();

        await page.keyboard.down('a');
        await expect(fermenter(page).getByRole('img', { name: 'Spectrum analyzer', exact: true })).toBeVisible();
        await expect(fermenter(page).getByRole('img', { name: 'Output waveform', exact: true })).toBeVisible();
        await page.keyboard.up('a');
    });

    test('keeps the picture and its edge under forced colours', async ({ page }) => {
        await openSpectrumTab(page);
        await page.emulateMedia({ forcedColors: 'active' });
        await openAt(page, 1200, 656);

        await expect(picture(page)).toHaveCSS('outline-style', 'solid');
        await expect.poll(() => drawnColours(page)).toBeGreaterThan(1);
    });
});
