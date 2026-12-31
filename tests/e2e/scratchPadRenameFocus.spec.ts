import { expect, test } from './e2eTest';
import { launch_new_project, PREFERENCES_STORAGE_KEY, setupWorkspace } from './e2eUtils';

import type { Locator } from '@playwright/test';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const HIDE_FOCUSED_INPUT = 'input:focus { opacity: 0 !important; }';

async function readPixels(input: Locator, screenshot: Buffer) {
    return input.evaluate(async (_element, png) => {
        const bytes = Uint8Array.from(atob(png), (character) => character.charCodeAt(0));
        const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context) {
            throw new Error('Could not read focus pixels');
        }
        context.drawImage(image, 0, 0);
        image.close();
        return {
            width: canvas.width,
            height: canvas.height,
            pixels: Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data),
        };
    }, screenshot.toString('base64'));
}

function luminance(pixels: number[], offset: number): number {
    const linear = (channel: number): number => {
        const srgb = channel / 255;
        return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * linear(pixels[offset]) + 0.7152 * linear(pixels[offset + 1]) + 0.0722 * linear(pixels[offset + 2]);
}

for (const theme of ['light', 'dark']) {
    for (const forcedColors of ['none', 'active'] as const) {
        test(`Scratch Pad rename paints keyboard focus in ${theme}, forced colours ${forcedColors}`, async ({
            page,
        }, testInfo) => {
            test.setTimeout(120_000);
            await page.setViewportSize({ width: 1440, height: 900 });
            await page.emulateMedia({ forcedColors });
            await setupWorkspace(page, {
                localStorage: [
                    { name: PREFERENCES_STORAGE_KEY, value: JSON.stringify({ json: { theme, uiScale: 1 } }) },
                ],
            });
            await launch_new_project(page);
            await expect(page.locator('html')).toHaveClass(new RegExp(`(?:^|\\s)${theme}(?:\\s|$)`));
            expect(await page.locator('html').evaluate(() => matchMedia('(forced-colors: active)').matches)).toBe(
                forcedColors === 'active'
            );

            await page.keyboard.press(`${MOD}+k`);
            await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add MIDI Track');
            await page.getByRole('option', { name: 'Add MIDI Track' }).click();

            await page.getByLabel('Beat ruler').click({ button: 'right', position: { x: 50, y: 10 } });
            await page.getByRole('button', { name: /^Add Section at Beat \d+$/ }).click();
            await page.keyboard.press(`${MOD}+k`);
            await page.getByPlaceholder('Type a command...', { exact: true }).fill('Toggle Scratch Pad');
            await page.getByRole('option', { name: 'Toggle Scratch Pad' }).click();
            await page.getByRole('button', { name: 'Capture', exact: true }).click();
            const pad = page.getByText('Scratch Pad', { exact: true }).locator('../../..');
            await expect(pad).toBeVisible();
            const section = pad.getByText(/\d+ beats/).locator('..');
            await expect(section).toContainText(/\d+ beats/);
            await section.dblclick();
            const input = section.getByRole('textbox');
            await expect(input).toBeFocused();
            await input.press('ArrowLeft');
            expect(await input.evaluate((element) => element.matches(':focus-visible'))).toBe(true);

            await input.scrollIntoViewIfNeeded();
            const box = await input.boundingBox();
            if (!box) {
                throw new Error('Rename input has no visible geometry');
            }

            const painted = await page.screenshot({ animations: 'disabled', caret: 'hide', clip: box });
            const clone = page.locator('[data-scratch-pad-focus-baseline]');
            let unfocused: Buffer;
            try {
                await input.evaluate((element) => {
                    const parent = element.parentElement;
                    const copy = element.cloneNode(false);
                    if (!(element instanceof HTMLInputElement) || !(copy instanceof HTMLInputElement) || !parent) {
                        throw new Error('Rename input cannot be cloned');
                    }
                    const rect = element.getBoundingClientRect();
                    const parentRect = parent.getBoundingClientRect();
                    copy.value = element.value;
                    copy.inert = true;
                    copy.tabIndex = -1;
                    copy.setAttribute('aria-hidden', 'true');
                    copy.setAttribute('data-scratch-pad-focus-baseline', '');
                    Object.assign(copy.style, {
                        position: 'absolute',
                        left: `${rect.left - parentRect.left - parent.clientLeft + parent.scrollLeft}px`,
                        top: `${rect.top - parentRect.top - parent.clientTop + parent.scrollTop}px`,
                        width: `${rect.width}px`,
                        height: `${rect.height}px`,
                        boxSizing: 'border-box',
                        margin: '0',
                        pointerEvents: 'none',
                    });
                    parent.appendChild(copy);
                });
                expect(await clone.boundingBox()).toEqual(box);
                await expect(clone).not.toBeFocused();
                expect(await clone.evaluate((element) => element.matches(':focus-visible'))).toBe(false);
                await expect(input).toBeFocused();
                unfocused = await page.screenshot({
                    animations: 'disabled',
                    caret: 'hide',
                    clip: box,
                    style: HIDE_FOCUSED_INPUT,
                });
                await expect(input).toBeFocused();
            } finally {
                await clone.evaluateAll((elements) => {
                    for (const element of elements) {
                        element.remove();
                    }
                });
            }
            await expect(input).toBeFocused();
            const actual = await readPixels(input, painted);
            const baseline = await readPixels(input, unfocused);
            let coveredColumns = 0;
            for (let x = 0; x < actual.width; x += 1) {
                let visible = false;
                for (let y = actual.height - 2; y < actual.height; y += 1) {
                    const offset = (y * actual.width + x) * 4;
                    const first = luminance(actual.pixels, offset);
                    const second = luminance(baseline.pixels, offset);
                    if ((Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05) >= 3) {
                        visible = true;
                    }
                }
                if (visible) {
                    coveredColumns += 1;
                }
            }
            await testInfo.attach('focused-input', { body: painted, contentType: 'image/png' });
            await testInfo.attach('unfocused-input', { body: unfocused, contentType: 'image/png' });
            await testInfo.attach('focus-measurement', {
                body: JSON.stringify({ width: actual.width, height: actual.height, coveredColumns }),
                contentType: 'application/json',
            });
            expect(coveredColumns).toBeGreaterThanOrEqual(actual.width * 0.4);

            await expect(input).toBeFocused();
            await input.fill('Renamed section');
            await input.press('Enter');
            await expect(page.getByText('Renamed section', { exact: true })).toBeVisible();
            await page.getByText('Renamed section', { exact: true }).dblclick();
            const reopened = section.getByRole('textbox');
            await reopened.fill('Discarded section');
            await reopened.press('Escape');
            await expect(page.getByText('Renamed section', { exact: true })).toBeVisible();
            await expect(page.getByText('Discarded section', { exact: true })).toHaveCount(0);
        });
    }
}
