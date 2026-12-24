import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, setupWorkspace } from './e2eUtils';

type Locator = import('@playwright/test').Locator;
type Page = import('@playwright/test').Page;

const UNUSED_REASON = 'Layer 2 is not in use. Add it on the Layers tab.';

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

async function box(locator: Locator): Promise<{ left: number; top: number; width: number; height: number }> {
    return locator.evaluate((element) => {
        const { left, top, width, height } = element.getBoundingClientRect();
        return { left, top, width, height };
    });
}

/** The choice groups the row and the warp section own, and how many keys each has. */
const KEY_GROUPS = [
    ['Layer', 4],
    ['Oscillator engine', 7],
    ['Warp mode', 7],
    ['Audio-rate target', 4],
] as const;

/** The keys that are cut off or under 24px high. A missing group or key fails before anything is measured. */
async function badKeys(dialog: Locator): Promise<string[]> {
    const bad: string[] = [];
    for (const [name, count] of KEY_GROUPS) {
        const keys = dialog.getByRole('group', { name, exact: true }).getByRole('button');
        await expect(keys).toHaveCount(count);
        for (const key of await keys.all()) {
            const fault = await key.evaluate((element) => {
                if (element.scrollWidth > element.clientWidth) {
                    return 'cut off';
                }
                return Math.round(element.getBoundingClientRect().height) < 24 ? 'under 24px' : null;
            });
            if (fault) {
                bad.push(`${name}: ${await key.innerText()} ${fault}`);
            }
        }
    }
    return bad;
}

/** The section headings, knob names and knob values that are cut off or spill out of their column. */
async function clippedText(dialog: Locator): Promise<string[]> {
    const clipped: string[] = [];
    for (const name of ['Warp', 'Audio-rate modulation']) {
        const heading = dialog.getByRole('heading', { name, exact: true });
        await expect(heading).toBeVisible();
        if (await heading.evaluate((element) => element.scrollWidth > element.clientWidth)) {
            clipped.push(name);
        }
    }
    for (const name of ['Warp amount', 'Audio-rate modulation rate', 'Audio-rate modulation depth']) {
        const knob = dialog
            .locator('[data-slot="device-knob"]')
            .filter({ has: dialog.page().getByRole('slider', { name, exact: true }) });
        const texts = knob.locator(':scope > span');
        await expect(texts).toHaveCount(2);
        for (const text of await texts.all()) {
            const fits = await text.evaluate((element) => {
                // The knob, then its reason's area, then the column the section gives it.
                const column = element.parentElement?.parentElement?.parentElement;
                if (!column) {
                    return false;
                }
                const outer = column.getBoundingClientRect();
                const inner = element.getBoundingClientRect();
                const inColumn = inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5;
                return inColumn && element.scrollWidth <= element.clientWidth;
            });
            if (!fits) {
                clipped.push(`${name}: ${await text.innerText()}`);
            }
        }
    }
    return clipped;
}

/** The layer row stands above the waveform keys, and the warp section below them. */
async function expectRowAboveAndSectionBelow(dialog: Locator): Promise<void> {
    const layers = await box(dialog.getByRole('group', { name: 'Layer', exact: true }));
    const waveforms = await box(dialog.getByRole('group', { name: 'Oscillator waveform', exact: true }));
    const warp = await box(dialog.getByRole('group', { name: 'Warp mode', exact: true }));

    expect(layers.top + layers.height).toBeLessThanOrEqual(waveforms.top);
    expect(warp.top).toBeGreaterThanOrEqual(waveforms.top + waveforms.height);
}

test.describe('Fermenter engine row and warp section', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await page.setViewportSize({ width: 1440, height: 900 });
        await setupWorkspace(page);
        await launch_new_project(page);
        await open_browser_instrument({ page, instrument: 'Fermenter' });
    });

    test('keeps the chosen layer and engine in step with the Layers tab', async ({ page }) => {
        const dialog = fermenter(page);
        const layers = dialog.getByRole('group', { name: 'Layer', exact: true });
        const engines = dialog.getByRole('group', { name: 'Oscillator engine', exact: true });
        await expect(layers.getByRole('button', { name: 'Layer 1' })).toHaveAttribute('aria-pressed', 'true');
        await dialog.getByRole('tab', { name: 'Layers', exact: true }).click();
        await dialog.getByRole('button', { name: 'Increase layer count' }).click();
        await dialog.getByRole('tab', { name: 'Oscillator', exact: true }).click();

        await layers.getByRole('button', { name: 'Layer 2' }).click();

        await expect(layers.getByRole('button', { name: 'Layer 2' })).toHaveAttribute('aria-pressed', 'true');
        await expect(dialog.getByText('Patch settings may differ from individual layers')).toBeVisible();
        await engines.getByRole('button', { name: 'Analog', exact: true }).click();
        await expect(engines.getByRole('button', { name: 'Analog', exact: true })).toHaveAttribute(
            'aria-pressed',
            'true'
        );
        const waveforms = dialog.getByRole('group', { name: 'Oscillator waveform' });
        await waveforms.getByRole('button', { name: 'Square', exact: true }).click();
        await expect(dialog.getByRole('img', { name: 'square oscillator waveform' })).toBeVisible();
        const width = dialog.getByRole('slider', { name: 'Pulse width', exact: true });
        await expect(width).toBeVisible();
        await expect(width).not.toHaveAttribute('aria-describedby');
        await engines.getByRole('button', { name: 'FM', exact: true }).click();
        await expect(
            dialog.getByText('Stored patch waveform setting · model available for Wavetable and Analog')
        ).toBeVisible();
        await expect(width).toBeVisible();
        await expect(width).toHaveAccessibleDescription("Only the Analog engine's square wave uses Width.");

        await dialog.getByRole('tab', { name: 'Layers', exact: true }).click();

        const chosen = dialog.getByRole('button', { name: /^Layer 2/ });
        await expect(chosen).toHaveAttribute('aria-pressed', 'true');
        await expect(chosen).toContainText('Patch engine: FM');
        await expect(dialog.getByRole('button', { name: /^Layer 1/ })).toHaveAttribute('aria-pressed', 'false');
    });

    test('gives an inert control its reason to the pointer and the keyboard', async ({ page }) => {
        const dialog = fermenter(page);
        const unused = dialog.getByRole('button', { name: 'Layer 2', exact: true });
        const tooltip = page.getByRole('tooltip');

        await unused.hover();
        await expect(tooltip).toHaveText(UNUSED_REASON);
        // Playwright waits for an `aria-disabled` control to be enabled, and this one never will be.
        await unused.click({ force: true });
        await expect(unused).toHaveAttribute('aria-pressed', 'false');
        await page.mouse.move(0, 0);

        await dialog.getByRole('button', { name: 'Layer 1', exact: true }).focus();
        await page.keyboard.press('Tab');
        await expect(unused).toBeFocused();
        await expect(tooltip).toHaveText(UNUSED_REASON);
        await page.keyboard.press('Enter');
        await page.keyboard.press('Space');

        // A later write that does land shows that the presses above have had their turn and wrote nothing.
        const sync = dialog.getByRole('group', { name: 'Warp mode' }).getByRole('button', { name: 'Sync' });
        await sync.click();
        await expect(sync).toHaveAttribute('aria-pressed', 'true');
        await expect(unused).toHaveAttribute('aria-pressed', 'false');
        await expect(dialog.getByRole('button', { name: 'Layer 1', exact: true })).toHaveAttribute(
            'aria-pressed',
            'true'
        );
    });

    test('gives Amount, Rate and Depth their reasons by hover and by Tab', async ({ page }) => {
        const dialog = fermenter(page);
        const tooltip = page.getByRole('tooltip');
        // With a target chosen and both knobs at zero, each of the three has a reason of its own.
        const targets = dialog.getByRole('group', { name: 'Audio-rate target' });
        await targets.getByRole('button', { name: 'Amp (AM)' }).click();
        const amount = dialog.getByRole('slider', { name: 'Warp amount', exact: true });
        const rate = dialog.getByRole('slider', { name: 'Audio-rate modulation rate', exact: true });
        const depth = dialog.getByRole('slider', { name: 'Audio-rate modulation depth', exact: true });
        const reasons = [
            [amount, 'No effect while Warp is off.'],
            [rate, 'No effect while Depth is 0%.'],
            [depth, 'No effect while Rate is 0 Hz.'],
        ] as const;

        // A reason closes on the moves a pointer makes after it leaves, so it is moved away in steps, to a heading
        // that has no tooltip of its own.
        const heading = await box(dialog.getByRole('heading', { name: 'Warp', exact: true }));
        for (const [knob, reason] of reasons) {
            await expect(knob).toHaveAccessibleDescription(reason);
            await knob.hover();
            await expect(tooltip).toHaveText(reason);
            await page.mouse.move(heading.left + heading.width / 2, heading.top + heading.height / 2, { steps: 10 });
            await expect(tooltip).toHaveCount(0);
        }

        // Amount stands just before the first warp key, and Rate and Depth just after the last target key.
        await dialog.getByRole('group', { name: 'Warp mode' }).getByRole('button', { name: 'Off' }).focus();
        await page.keyboard.press('Shift+Tab');
        await expect(amount).toBeFocused();
        await expect(tooltip).toHaveText('No effect while Warp is off.');
        await page.keyboard.press('Escape');
        await expect(tooltip).toHaveCount(0);

        await targets.getByRole('button', { name: 'Filter' }).focus();
        for (const [knob, reason] of reasons.slice(1)) {
            await page.keyboard.press('Tab');
            await expect(knob).toBeFocused();
            await expect(tooltip).toHaveText(reason);
            await page.keyboard.press('Escape');
            await expect(tooltip).toHaveCount(0);
        }
        await expect(dialog).toBeVisible();
    });

    test('lays the row and the warp section out to their sizes in a wide window', async ({ page }) => {
        const dialog = fermenter(page);
        await setWindowWidth(page, 1200);
        const origin = await box(dialog);
        const layers = await box(dialog.getByRole('group', { name: 'Layer', exact: true }));
        const engines = await box(dialog.getByRole('group', { name: 'Oscillator engine', exact: true }));
        const warp = await box(dialog.getByRole('group', { name: 'Warp mode' }));
        const target = await box(dialog.getByRole('group', { name: 'Audio-rate target' }));

        expect(Math.abs(layers.left - origin.left - 16)).toBeLessThanOrEqual(1);
        expect(Math.abs(layers.width - 118)).toBeLessThanOrEqual(1);
        expect(Math.abs(layers.height - 28)).toBeLessThanOrEqual(1);
        expect(Math.abs(engines.left - origin.left - 144)).toBeLessThanOrEqual(1);
        expect(Math.abs(engines.left + engines.width - origin.left - 784)).toBeLessThanOrEqual(1);
        expect(Math.abs(warp.left - origin.left - 106)).toBeLessThanOrEqual(1);
        expect(Math.abs(warp.left + warp.width - origin.left - 480)).toBeLessThanOrEqual(1);
        expect(Math.abs(target.left - origin.left - 518)).toBeLessThanOrEqual(1);
        expect(Math.abs(target.width - 134)).toBeLessThanOrEqual(1);
        // Four to a row: Squeeze ends the first and Bend starts the second.
        const off = await box(
            dialog.getByRole('group', { name: 'Warp mode' }).getByRole('button', { name: 'Off', exact: true })
        );
        const squeeze = await box(dialog.getByRole('button', { name: 'Squeeze', exact: true }));
        const bend = await box(dialog.getByRole('button', { name: 'Bend', exact: true }));
        expect(Math.abs(squeeze.top - off.top)).toBeLessThanOrEqual(1);
        expect(bend.top).toBeGreaterThan(off.top);
        expect(await badKeys(dialog)).toEqual([]);
        await expectRowAboveAndSectionBelow(dialog);
    });

    test('tells an unused layer from a used one under forced colours', async ({ page }) => {
        await page.emulateMedia({ forcedColors: 'active' });
        const layers = fermenter(page).getByRole('group', { name: 'Layer', exact: true });
        const digitColour = (number: string): Promise<string> =>
            layers
                .getByRole('button', { name: `Layer ${number}`, exact: true })
                // An unused key draws its digit in a span of its own.
                .evaluate((key) => getComputedStyle(key.querySelector('span') ?? key).color);

        // How far the unused digit stands out from the first painted ground behind it, as a contrast ratio.
        const unusedContrast = (): Promise<number> =>
            layers.getByRole('button', { name: 'Layer 2', exact: true }).evaluate((key) => {
                const channels = (colour: string): number[] => (colour.match(/[\d.]+/g) ?? []).map(Number);
                const luminance = (colour: string): number => {
                    const [red = 0, green = 0, blue = 0] = channels(colour).map((value) => {
                        const share = value / 255;
                        return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
                    });
                    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
                };
                const painted = (element: Element): string => {
                    const colour = getComputedStyle(element).backgroundColor;
                    const alpha = channels(colour)[3] ?? 1;
                    if (alpha > 0) {
                        return colour;
                    }
                    return element.parentElement ? painted(element.parentElement) : 'rgb(255, 255, 255)';
                };
                const digit = key.querySelector('span') ?? key;
                const [low = 0, high = 0] = [luminance(getComputedStyle(digit).color), luminance(painted(key))].sort(
                    (left, right) => left - right
                );
                return (high + 0.05) / (low + 0.05);
            });

        // The light theme colours the digit by a rule of its own, which must not outrank the forced one.
        for (const theme of ['dark', 'light']) {
            await page.evaluate((light) => {
                document.documentElement.classList.toggle('light', light);
                document.documentElement.classList.toggle('dark', !light);
            }, theme === 'light');

            expect(await digitColour('2'), theme).not.toBe(await digitColour('1'));
            expect(await digitColour('3'), theme).toBe(await digitColour('2'));
            expect(await unusedContrast(), theme).toBeGreaterThanOrEqual(3);
        }
    });

    test('gives an unused layer key no look of being pressable under the pointer', async ({ page }) => {
        const layers = fermenter(page).getByRole('group', { name: 'Layer', exact: true });
        const key = (number: number): Locator => layers.getByRole('button', { name: `Layer ${number}`, exact: true });
        // The key's own fill and cursor, once its colour has stopped moving.
        const look = async (number: number): Promise<{ fill: string; cursor: string }> => {
            await key(number).evaluate(async (element) => {
                await Promise.all(element.getAnimations().map((animation) => animation.finished));
            });
            return key(number).evaluate((element) => {
                const { backgroundColor, cursor } = getComputedStyle(element);
                return { fill: backgroundColor, cursor };
            });
        };
        const away = async (): Promise<void> => {
            const heading = await box(fermenter(page).getByRole('heading', { name: 'Warp', exact: true }));
            await page.mouse.move(heading.left + heading.width / 2, heading.top + heading.height / 2, { steps: 10 });
        };

        for (const theme of ['dark', 'light']) {
            await page.evaluate((light) => {
                document.documentElement.classList.toggle('light', light);
                document.documentElement.classList.toggle('dark', !light);
            }, theme === 'light');
            await away();
            const rest = await look(2);
            const chosen = await look(1);

            await key(2).hover();
            expect(await look(2), theme).toEqual({ fill: rest.fill, cursor: 'default' });
            await page.mouse.down();
            expect(await look(2), theme).toEqual({ fill: rest.fill, cursor: 'default' });
            await page.mouse.up();

            // The chosen fill holds under the pointer. A chosen key that is not in use comes only from a stored
            // project, so the component spec covers that one.
            await key(1).hover();
            expect((await look(1)).fill, theme).toBe(chosen.fill);
            expect(chosen.fill, theme).not.toBe(rest.fill);
        }
    });

    test('keeps every key and name whole in the narrowest window', async ({ page }) => {
        const dialog = fermenter(page);
        await setWindowWidth(page, 320);
        const editor = dialog.getByRole('region', { name: 'Fermenter editor controls' });

        expect(await badKeys(dialog)).toEqual([]);
        expect(await clippedText(dialog)).toEqual([]);
        await expectRowAboveAndSectionBelow(dialog);
        expect(await editor.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
        const layers = await box(dialog.getByRole('group', { name: 'Layer', exact: true }));
        const engines = await box(dialog.getByRole('group', { name: 'Oscillator engine', exact: true }));
        expect(engines.top).toBeGreaterThanOrEqual(layers.top + layers.height);
        const rate = await box(dialog.getByRole('slider', { name: 'Audio-rate modulation rate' }));
        const depth = await box(dialog.getByRole('slider', { name: 'Audio-rate modulation depth' }));
        expect(Math.abs(rate.top - depth.top)).toBeLessThanOrEqual(1);
    });
});

test('keeps the reason of a dimmed knob that Tab scrolls into view in a low window', async ({ browser, baseURL }) => {
    test.setTimeout(120000);
    const context = await browser.newContext({ baseURL, viewport: { width: 700, height: 500 } });
    try {
        const page = await context.newPage();
        await setupWorkspace(page);
        await launch_new_project(page);
        await open_browser_instrument({ page, instrument: 'Fermenter' });
        expect(await page.evaluate(() => [window.innerWidth, window.innerHeight])).toEqual([700, 500]);
        const dialog = fermenter(page);
        const editor = dialog.getByRole('region', { name: 'Fermenter editor controls' });
        const brown = dialog.getByRole('button', { name: 'Brown', exact: true });
        const amount = dialog.getByRole('slider', { name: 'Warp amount', exact: true });
        const tooltip = page.getByRole('tooltip');
        const reason = 'No effect while Warp is off.';
        const scrolled = (): Promise<number> => editor.evaluate((element) => element.scrollTop);
        // With Brown at the foot of the panel, the knob after it is out of view until focus scrolls to it.
        const tabFromBrown = async (): Promise<void> => {
            await brown.evaluate((element) => element.scrollIntoView({ block: 'end' }));
            await brown.focus();
            const before = await scrolled();
            await page.keyboard.press('Tab');
            await expect(amount).toBeFocused();
            expect(await scrolled()).toBeGreaterThan(before);
            await expect(tooltip).toHaveText(reason);
        };

        await tabFromBrown();
        const held = await scrolled();
        await editor.hover();
        await page.mouse.wheel(0, -100);
        await expect.poll(scrolled).toBeLessThan(held);
        await expect(tooltip).toHaveCount(0);

        await brown.focus();
        await tabFromBrown();
        await page.keyboard.press('Escape');
        await expect(tooltip).toHaveCount(0);
        await expect(dialog).toBeVisible();
    } finally {
        await context.close();
    }
});
