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

/** Every key of every choice group on the Oscillator tab that the new row and section own. */
async function clippedKeys(dialog: Locator): Promise<string[]> {
    const clipped: string[] = [];
    for (const name of ['Layer', 'Oscillator engine', 'Warp mode', 'Audio-rate target']) {
        const keys = await dialog.getByRole('group', { name, exact: true }).getByRole('button').all();
        for (const key of keys) {
            const fits = await key.evaluate((element) => element.scrollWidth <= element.clientWidth);
            if (!fits) {
                clipped.push(`${name}: ${await key.innerText()}`);
            }
        }
    }
    return clipped;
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
        await expect(dialog.getByRole('slider', { name: 'PW', exact: true })).toBeVisible();
        await engines.getByRole('button', { name: 'FM', exact: true }).click();
        await expect(
            dialog.getByText('Stored patch waveform setting · model available for Wavetable and Analog')
        ).toBeVisible();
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
        for (const key of ['Enter', 'Space']) {
            await page.keyboard.press(key);
            await expect(unused).toHaveAttribute('aria-pressed', 'false');
        }

        const amount = dialog.getByRole('slider', { name: 'Warp amount', exact: true });
        await expect(amount).toHaveAccessibleDescription('No effect while Warp is off.');
        await dialog.getByRole('group', { name: 'Warp mode' }).getByRole('button', { name: 'Fold' }).focus();
        await page.keyboard.press('Tab');
        await page.keyboard.press('Shift+Tab');
        await page.keyboard.press('Tab');
        await expect(tooltip).toHaveCount(0);
        await amount.focus();
        await expect(tooltip).toHaveText('No effect while Warp is off.');
        await page.keyboard.press('Escape');
        await expect(tooltip).toHaveCount(0);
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
    });

    test('tells an unused layer from a used one under forced colours', async ({ page }) => {
        await page.emulateMedia({ forcedColors: 'active' });
        const layers = fermenter(page).getByRole('group', { name: 'Layer', exact: true });
        const digitColour = (number: string): Promise<string> =>
            layers
                .getByRole('button', { name: `Layer ${number}`, exact: true })
                // An unused key draws its digit in a span of its own.
                .evaluate((key) => getComputedStyle(key.querySelector('span') ?? key).color);

        // The light theme colours the digit by a rule of its own, which must not outrank the forced one.
        for (const theme of ['dark', 'light']) {
            await page.evaluate((light) => {
                document.documentElement.classList.toggle('light', light);
                document.documentElement.classList.toggle('dark', !light);
            }, theme === 'light');

            expect(await digitColour('2'), theme).not.toBe(await digitColour('1'));
            expect(await digitColour('3'), theme).toBe(await digitColour('2'));
        }
    });

    test('keeps every key and name whole in the narrowest window', async ({ page }) => {
        const dialog = fermenter(page);
        await setWindowWidth(page, 320);
        const editor = dialog.getByRole('region', { name: 'Fermenter editor controls' });

        expect(await clippedKeys(dialog)).toEqual([]);
        expect(await editor.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
        const layers = await box(dialog.getByRole('group', { name: 'Layer', exact: true }));
        const engines = await box(dialog.getByRole('group', { name: 'Oscillator engine', exact: true }));
        expect(engines.top).toBeGreaterThanOrEqual(layers.top + layers.height);
        const rate = await box(dialog.getByRole('slider', { name: 'Audio-rate modulation rate' }));
        const depth = await box(dialog.getByRole('slider', { name: 'Audio-rate modulation depth' }));
        expect(Math.abs(rate.top - depth.top)).toBeLessThanOrEqual(1);
    });
});
