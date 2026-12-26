import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, PREFERENCES_STORAGE_KEY, setupWorkspace } from './e2eUtils';

type Locator = import('@playwright/test').Locator;
type Page = import('@playwright/test').Page;

type Box = { left: number; top: number; right: number; bottom: number; width: number; height: number };

const THEMES = ['dark', 'light'] as const;
const LAYER_STAGES = ['Oscillator', 'Warp', 'Filter', 'Voice'] as const;
const EFFECTS = ['Distortion', 'Compressor', 'Reverb', 'Delay', 'Chorus', 'Phaser', 'EQ', 'Output'] as const;
const STAGES = [...LAYER_STAGES, ...EFFECTS] as const;

function fermenter(page: Page): Locator {
    return page.getByRole('dialog', { name: 'Fermenter', exact: true });
}

function flow(page: Page): Locator {
    return fermenter(page).getByRole('group', { name: 'Signal flow', exact: true });
}

function stage(page: Page, name: string): Locator {
    return flow(page).getByRole('button', { name: new RegExp(`^${name},`, 'u') });
}

async function box(locator: Locator): Promise<Box> {
    return locator.evaluate((element) => {
        const { left, top, right, bottom, width, height } = element.getBoundingClientRect();
        return { left, top, right, bottom, width, height };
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

async function openSignalFlow(page: Page, theme: (typeof THEMES)[number] = 'dark'): Promise<void> {
    await page.setViewportSize({ width: 1440, height: 900 });
    await setupWorkspace(page, {
        localStorage: [{ name: PREFERENCES_STORAGE_KEY, value: JSON.stringify({ json: { theme } }) }],
    });
    await launch_new_project(page);
    await open_browser_instrument({ page, instrument: 'Fermenter' });
    await fermenter(page).getByRole('tab', { name: 'Signal Flow', exact: true }).click();
    await expect(page.locator('html')).toHaveCSS('color-scheme', theme);
}

/** Stage words, names, states and settings, and layer names, that are cut off or reach past the tab. */
async function cutText(page: Page): Promise<string[]> {
    const texts = flow(page).locator(
        'button > span, button > span > span, li > div > span, li > span:not([aria-hidden]), p'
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

/** How many colours stand, more than faintly, on a canvas. */
async function drawnColours(canvas: Locator): Promise<number> {
    return canvas.evaluate((element: HTMLCanvasElement) => {
        const { data } = element.getContext('2d')!.getImageData(0, 0, element.width, element.height);
        const colours = new Set<string>();
        for (let pixel = 0; pixel < data.length; pixel += 4) {
            if (data[pixel + 3]! > 127) {
                colours.add(`${data[pixel]},${data[pixel + 1]},${data[pixel + 2]}`);
            }
        }
        return colours.size;
    });
}

/** Presses Tab until the named stage has the focus. */
async function tabTo(page: Page, name: string): Promise<void> {
    for (let press = 0; press < 40; press++) {
        await page.keyboard.press('Tab');
        if (await stage(page, name).evaluate((element) => element === document.activeElement)) {
            return;
        }
    }
    throw new Error(`Tab never reached the ${name} stage`);
}

test.describe('Fermenter Signal Flow tab', () => {
    test.beforeEach(() => {
        test.setTimeout(120000);
    });

    test('lays the stages out in four columns and three equal rows at 1200 by 656', async ({ page }) => {
        await openSignalFlow(page);
        await openAt(page, 1200, 656);
        const oscillator = await box(stage(page, 'Oscillator'));
        const distortion = await box(stage(page, 'Distortion'));
        const chorus = await box(stage(page, 'Chorus'));

        expect(distortion.left).toBe(oscillator.left);
        expect(chorus.left).toBe(oscillator.left);
        expect(Math.abs(distortion.height - oscillator.height)).toBeLessThanOrEqual(1);
        expect(Math.abs(chorus.height - oscillator.height)).toBeLessThanOrEqual(1);
        expect(Math.abs(distortion.top - oscillator.bottom - 18)).toBeLessThanOrEqual(1);
        for (const [index, name] of STAGES.entries()) {
            const first = await box(stage(page, STAGES[index - (index % 4)]!));
            expect((await box(stage(page, name))).top, name).toBe(first.top);
            await expect(stage(page, name)).toBeInViewport({ ratio: 1 });
        }
        await expect(flow(page).locator('[data-flow-way]').first()).toBeVisible();
        expect(await cutText(page)).toEqual([]);
    });

    for (const layers of [1, 4]) {
        test(`cuts no words at any width with ${layers} layers`, async ({ page }) => {
            await openSignalFlow(page);
            await openAt(page, 1200, 656);
            await fermenter(page).getByRole('tab', { name: 'Layers', exact: true }).click();
            for (let count = 1; count < layers; count++) {
                await fermenter(page).getByRole('button', { name: 'Add layer', exact: true }).click();
            }
            await fermenter(page).getByRole('tab', { name: 'Signal Flow', exact: true }).click();

            for (const width of [1200, 656, 480, 320]) {
                await openAt(page, width, 656);
                expect(await cutText(page), `${width} wide`).toEqual([]);
            }
        });
    }

    test('takes two columns at 320 wide, with no way drawn and nothing cut', async ({ page }) => {
        await openSignalFlow(page);
        await openAt(page, 320, 656);
        const origin = await box(fermenter(page));
        const oscillator = await box(stage(page, 'Oscillator'));

        expect((await box(stage(page, 'Warp'))).top).toBe(oscillator.top);
        expect((await box(stage(page, 'Filter'))).left).toBe(oscillator.left);
        for (const name of STAGES) {
            expect((await box(stage(page, name))).right, name).toBeLessThanOrEqual(origin.right);
        }
        for (const line of await flow(page).locator('[data-flow-way]').all()) {
            await expect(line).toBeHidden();
        }
        expect(await cutText(page)).toEqual([]);
        const body = fermenter(page).getByRole('region', { name: 'Fermenter editor controls', exact: true });
        expect(await body.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
    });

    test('brings every stage into view by scrolling at 320 by 160', async ({ page }) => {
        await openSignalFlow(page);
        await openAt(page, 320, 160);

        for (const name of STAGES) {
            await stage(page, name).scrollIntoViewIfNeeded();
            await expect(stage(page, name)).toBeInViewport({ ratio: 1 });
            expect((await box(stage(page, name))).height, name).toBeGreaterThanOrEqual(40);
        }
    });

    for (const theme of THEMES) {
        test(`draws the pictures on the screen in the ${theme} theme`, async ({ page }) => {
            await openSignalFlow(page, theme);
            await openAt(page, 1200, 656);

            await expect(flow(page)).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
            for (const name of ['Oscillator', 'Filter', 'Delay', 'EQ']) {
                const canvas = stage(page, name).locator('canvas');
                await expect(canvas).toBeVisible();
                await expect.poll(() => drawnColours(canvas), { message: name }).toBeGreaterThan(0);
            }
        });
    }

    for (const width of [1200, 320]) {
        test(`goes by keyboard to an effect and back at ${width} wide`, async ({ page }) => {
            await openSignalFlow(page);
            await openAt(page, width, 656);
            const flowTab = fermenter(page).getByRole('tab', { name: 'Signal Flow', exact: true });

            await flowTab.focus();
            await tabTo(page, 'Reverb');
            await page.keyboard.press('Enter');

            const key = fermenter(page)
                .getByRole('group', { name: 'Effect chain', exact: true })
                .getByRole('button', { name: /^Reverb,/u });
            await expect(key).toBeFocused();
            await expect(key).toHaveAttribute('aria-pressed', 'true');
            await expect(key).toBeInViewport({ ratio: 1 });

            await fermenter(page).getByRole('tab', { name: 'Effects', exact: true }).focus();
            // Past Layers. The tabs open by hand, so arrows move the focus and Enter opens.
            await page.keyboard.press('ArrowRight');
            await page.keyboard.press('ArrowRight');
            await page.keyboard.press('Enter');

            await expect(flowTab).toBeFocused();
            await expect(flow(page)).toBeVisible();
        });
    }

    test('keeps the way, each stage’s edge and the focus outline under forced colours', async ({ page }) => {
        await openSignalFlow(page);
        await page.emulateMedia({ forcedColors: 'active' });
        await openAt(page, 1200, 656);
        const line = flow(page).locator('[data-flow-way]').first();

        const colours = await line.evaluate((element) => [
            getComputedStyle(element).backgroundColor,
            getComputedStyle(element.closest('[role="tabpanel"]')!).color,
        ]);
        expect(colours[0]).toBe(colours[1]);
        for (const name of STAGES) {
            await expect(stage(page, name)).toHaveCSS('border-top-style', 'solid');
            await expect(stage(page, name)).toHaveCSS('border-top-width', '1px');
        }

        await fermenter(page).getByRole('tab', { name: 'Signal Flow', exact: true }).focus();
        await tabTo(page, 'Oscillator');
        await expect(stage(page, 'Oscillator')).toHaveCSS('outline-style', 'solid');
        await expect(stage(page, 'Oscillator')).toHaveCSS('outline-offset', '-2px');
    });
});
