import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, PREFERENCES_STORAGE_KEY, setupWorkspace } from './e2eUtils';

type Locator = import('@playwright/test').Locator;
type Page = import('@playwright/test').Page;

type Box = { left: number; top: number; right: number; bottom: number; width: number; height: number };

const THEMES = ['dark', 'light'] as const;
const EFFECTS = ['Distortion', 'Compressor', 'Reverb', 'Delay', 'Chorus', 'Phaser', 'EQ', 'Output'] as const;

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

/** Stage words and layer names that are cut off or reach past the tab, and lists that scroll. */
async function cutText(page: Page): Promise<string[]> {
    const texts = flow(page).locator('button > span, li > span:not([aria-hidden]), p, ol');
    await expect(texts.first()).toBeVisible();
    return texts.evaluateAll((elements) =>
        elements.flatMap((element) => {
            const panel = element.closest('[role="tabpanel"]');
            if (!panel) {
                return [`${element.textContent} outside the tab`];
            }
            const outer = panel.getBoundingClientRect();
            const inner = element.getBoundingClientRect();
            const isList = element.tagName === 'OL';
            // A list reaches its line's width to the left of the box that clips it, by design.
            const inside = (isList || inner.left >= outer.left - 0.5) && inner.right <= outer.right + 0.5;
            // A span that is not a box of its own reports no width to overflow.
            const whole = isList || element.clientWidth === 0 || element.scrollWidth <= element.clientWidth;
            return inside && whole ? [] : [element.textContent ?? ''];
        })
    );
}

/** Each stage's line, and whether it shows: a line at a row's start lies outside the box that clips it. */
async function lines(page: Page): Promise<{ stage: string; startsRow: boolean; shows: boolean }[]> {
    return flow(page)
        .getByRole('list', { name: 'Shared effects', exact: true })
        .evaluate((list) => {
            const clip = list.parentElement!.getBoundingClientRect();
            const items = Array.from(list.children);
            return items.map((item, index) => {
                const line = item.querySelector('[data-flow-line]')!.getBoundingClientRect();
                const previous = items[index - 1];
                return {
                    stage: item.querySelector('button')!.getAttribute('aria-label')!,
                    startsRow: !previous || previous.getBoundingClientRect().top !== item.getBoundingClientRect().top,
                    shows: line.right > clip.left && line.width > 0,
                };
            });
        });
}

async function expectNoLineAtARowStart(page: Page): Promise<void> {
    for (const line of await lines(page)) {
        expect(line.shows, line.stage).toBe(!line.startsRow);
    }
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

    test('puts all eight effects in one row under the layer at 1200 by 656', async ({ page }) => {
        await openSignalFlow(page);
        await openAt(page, 1200, 656);
        const origin = await box(fermenter(page));
        const layer = await box(flow(page).getByText('Layer 1', { exact: true }));
        const oscillator = await box(stage(page, 'Oscillator'));
        const distortion = await box(stage(page, 'Distortion'));

        expect(Math.abs(layer.left - origin.left - 16)).toBeLessThanOrEqual(1);
        expect(oscillator.height).toBe(36);
        expect(oscillator.width).toBe(72);
        // 18px under the layer, on its left edge.
        expect(distortion.top - oscillator.bottom).toBe(18);
        expect(distortion.left).toBe(layer.left);
        for (const effect of EFFECTS) {
            const effectBox = await box(stage(page, effect));
            expect(effectBox.top, effect).toBe(distortion.top);
            expect(effectBox.right - origin.left, effect).toBeLessThanOrEqual(784);
        }
        expect(await cutText(page)).toEqual([]);
        await expectNoLineAtARowStart(page);
    });

    test('wraps both rows and cuts nothing at 320 wide', async ({ page }) => {
        await openSignalFlow(page);
        await openAt(page, 320, 656);
        const origin = await box(fermenter(page));
        const layer = await box(flow(page).getByText('Layer 1', { exact: true }));
        const oscillator = await box(stage(page, 'Oscillator'));
        const distortion = await box(stage(page, 'Distortion'));

        // Under the layer's name, and the effects under the layer, on one left edge.
        expect(oscillator.top).toBeGreaterThanOrEqual(layer.bottom);
        expect(oscillator.left).toBe(layer.left);
        expect(distortion.left).toBe(layer.left);
        expect(distortion.top - (await box(stage(page, 'Voice'))).bottom).toBe(18);
        expect((await box(stage(page, 'Output'))).top).toBeGreaterThan(distortion.top);
        for (const effect of EFFECTS) {
            expect((await box(stage(page, effect))).right, effect).toBeLessThanOrEqual(origin.right);
        }
        expect(await cutText(page)).toEqual([]);
        await expectNoLineAtARowStart(page);
        const body = fermenter(page).getByRole('region', { name: 'Fermenter editor controls', exact: true });
        expect(await body.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
    });

    for (const theme of THEMES) {
        test(`shows every stage in the ${theme} theme`, async ({ page }) => {
            await openSignalFlow(page, theme);
            await openAt(page, 1200, 656);

            for (const name of ['Oscillator', 'Warp', 'Filter', 'Voice', ...EFFECTS]) {
                await expect(stage(page, name)).toBeInViewport({ ratio: 1 });
                await expect(stage(page, name)).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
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

    test('keeps the lines, each stage’s edge and the focus outline under forced colours', async ({ page }) => {
        await openSignalFlow(page);
        await page.emulateMedia({ forcedColors: 'active' });
        await openAt(page, 1200, 656);
        const line = flow(page).locator('[data-flow-line]').nth(1);

        const colours = await line.evaluate((element) => [
            getComputedStyle(element).backgroundColor,
            getComputedStyle(element.closest('[role="tabpanel"]')!).color,
        ]);
        expect(colours[0]).toBe(colours[1]);
        for (const name of ['Oscillator', 'Warp', 'Filter', 'Voice', ...EFFECTS]) {
            await expect(stage(page, name)).toHaveCSS('border-top-style', 'solid');
            await expect(stage(page, name)).toHaveCSS('border-top-width', '1px');
        }

        await fermenter(page).getByRole('tab', { name: 'Signal Flow', exact: true }).focus();
        await tabTo(page, 'Oscillator');
        await expect(stage(page, 'Oscillator')).toHaveCSS('outline-style', 'solid');
        await expect(stage(page, 'Oscillator')).toHaveCSS('outline-offset', '-2px');
    });
});
