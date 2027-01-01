import { expect, test } from './e2eTest';
import {
    LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS,
    launch_new_project,
    PREFERENCES_STORAGE_KEY,
    setupWorkspace,
} from './e2eUtils';

import type { Locator } from '@playwright/test';

const HIDE_GLYPH_PAINT = `
    .mixer-strip-name > span,
    [data-testid^="channel-mute-"] > span {
        -webkit-text-fill-color: transparent !important;
    }
`;

const HIDE_TOOLTIP = '[data-slot="tooltip-content"] { visibility: hidden !important; }';

async function readScreenshot(locator: Locator, png: Buffer, fillColor?: string) {
    return locator.page().evaluate(
        async ({ png, fillColor }) => {
            const bytes = Uint8Array.from(atob(png), (character) => character.charCodeAt(0));
            const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
            const canvas = document.createElement('canvas');
            canvas.width = image.width;
            canvas.height = image.height;
            const context = canvas.getContext('2d', { willReadFrequently: true });
            if (!context) {
                throw new Error('Could not read the painted strip pixels');
            }

            if (fillColor) {
                context.fillStyle = fillColor;
                context.fillRect(0, 0, 1, 1);
            }
            const foreground = Array.from(context.getImageData(0, 0, 1, 1).data);
            context.drawImage(image, 0, 0);
            image.close();
            const pixels = Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data);
            return { width: canvas.width, pixels, foreground };
        },
        { png: png.toString('base64'), fillColor }
    );
}

function luminance(red: number, green: number, blue: number): number {
    const linear = (channel: number): number => {
        const srgb = channel / 255;
        return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
}

function contrast(first: number, second: number): number {
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

/**
 * Which pixels the glyph is painted on: where a capture with it differs from one without it. Whatever else
 * is painted beside a small glyph is not text ground.
 */
function groundUnderGlyph(painted: number[], hidden: number[]): number[] {
    const ground: number[] = [];
    for (let pixel = 0; pixel < hidden.length / 4; pixel += 1) {
        const difference = [0, 1, 2].reduce(
            (sum, channel) => sum + Math.abs(painted[pixel * 4 + channel] - hidden[pixel * 4 + channel]),
            0
        );
        if (difference > 24) {
            ground.push(pixel);
        }
    }
    return ground;
}

/**
 * The lowest contrast of the label's colour against what is painted under it: under its whole box, or only
 * under its glyph, for a key that paints more than its ground in the same box. A glyph that cannot be told
 * from its ground counts as 1.
 */
async function minimumTextContrast(label: Locator, over: 'box' | 'glyph' = 'box'): Promise<number> {
    const fillColor = await label.evaluate((element) => getComputedStyle(element).webkitTextFillColor);
    // Nothing but the glyph may change between the two captures.
    const painted = await label.screenshot({ animations: 'disabled', style: HIDE_TOOLTIP });
    // Remove just the glyph so the capture retains the painted surface underneath it.
    const screenshot = await label.screenshot({ animations: 'disabled', style: HIDE_TOOLTIP + HIDE_GLYPH_PAINT });
    const { pixels, foreground } = await readScreenshot(label, screenshot, fillColor);
    let ground = Array.from({ length: pixels.length / 4 }, (_, pixel) => pixel);
    if (over === 'glyph') {
        ground = groundUnderGlyph((await readScreenshot(label, painted)).pixels, pixels);
        if (ground.length === 0) {
            return 1;
        }
    }
    const [red, green, blue, alpha] = foreground;
    const opacity = alpha / 255;
    const composite = (ink: number, backdrop: number): number => ink * opacity + backdrop * (1 - opacity);

    let minimum = Infinity;
    for (const i of ground.map((pixel) => pixel * 4)) {
        const backdrop = luminance(pixels[i], pixels[i + 1], pixels[i + 2]);
        const ink = luminance(
            composite(red, pixels[i]),
            composite(green, pixels[i + 1]),
            composite(blue, pixels[i + 2])
        );
        minimum = Math.min(minimum, contrast(ink, backdrop));
    }
    return minimum;
}

async function keyboardFocusContrast(mute: Locator): Promise<number> {
    const page = mute.page();
    await expect(mute).toBeFocused();
    await mute.scrollIntoViewIfNeeded();
    const box = await mute.boundingBox();
    if (!box) {
        throw new Error('Could not locate the Mute button on screen');
    }

    // Compare the same exterior pixels without focus and with keyboard focus.
    // The center of the bottom edge avoids rounded corners and neighboring controls.
    const screenshot = {
        clip: {
            x: Math.ceil(box.x + box.width / 4),
            y: Math.ceil(box.y + box.height),
            width: Math.floor(box.width / 2),
            height: 4,
        },
        // A tooltip can open on keyboard focus. Exclude its paint from the comparison.
        style: HIDE_TOOLTIP,
        // The focus line fades in: capture it at full strength.
        animations: 'disabled' as const,
    };
    await page.keyboard.press('Tab');
    await expect(mute).not.toBeFocused();
    const unfocused = await readScreenshot(mute, await page.screenshot(screenshot));
    await page.keyboard.press('Shift+Tab');
    await expect(mute).toBeFocused();
    const keyboard = await readScreenshot(mute, await page.screenshot(screenshot));

    let bestRow = 1;
    let currentRow = Infinity;
    for (let i = 0; i < keyboard.pixels.length; i += 4) {
        const before = luminance(unfocused.pixels[i], unfocused.pixels[i + 1], unfocused.pixels[i + 2]);
        const after = luminance(keyboard.pixels[i], keyboard.pixels[i + 1], keyboard.pixels[i + 2]);
        currentRow = Math.min(currentRow, contrast(before, after));
        if ((i / 4 + 1) % keyboard.width === 0) {
            bestRow = Math.max(bestRow, currentRow);
            currentRow = Infinity;
        }
    }
    return bestRow;
}

for (const theme of ['light', 'dark']) {
    test(`Expanded Mixer labels and Mute keyboard focus remain readable in ${theme} theme`, async ({ page }) => {
        await setupWorkspace(page, {
            localStorage: [{ name: PREFERENCES_STORAGE_KEY, value: JSON.stringify({ json: { theme } }) }],
        });
        await launch_new_project(page);
        await expect(page.locator('html')).toHaveCSS('color-scheme', theme);
        const addAudio = page.getByRole('button').filter({ hasText: 'Audio' }).filter({ hasText: 'Record' });
        await addAudio.click();
        await expect(addAudio).toBeHidden();

        const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
        await page.keyboard.press(`${modifier}+k`);
        await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add MIDI Track');
        await page.getByRole('option', { name: 'Add MIDI Track' }).click();

        await page.getByRole('button', { name: 'Mixer: toggle bottom dock', exact: true }).click();
        const mixer = page.getByRole('region', { name: 'Mixer panel' });
        const audio = mixer.getByRole('row', { name: 'Audio 1 channel', exact: true });
        const midi = mixer.getByRole('row', { name: 'MIDI 1 channel', exact: true });
        const audioName = audio.getByText('Audio 1', { exact: true });
        const midiName = midi.getByText('MIDI 1', { exact: true });
        const labels = [
            { channel: audio, name: audioName, track: 'Audio 1' },
            { channel: midi, name: midiName, track: 'MIDI 1' },
        ];

        await audioName.click();
        for (const selected of [audio, midi]) {
            if (selected === midi) {
                await audio.press('ArrowRight');
                await expect(midi).toBeFocused();
                await page.keyboard.press('Enter');
            }

            for (const { channel, name, track } of labels) {
                const state = channel === selected ? 'selected' : 'unselected';
                await expect(channel).toHaveAttribute('aria-selected', String(channel === selected));
                expect
                    .soft(await minimumTextContrast(name), `${theme} ${state} ${track} name contrast`)
                    .toBeGreaterThanOrEqual(4.5);
            }
        }

        for (const { channel, track } of labels) {
            const mute = channel.getByRole('button', { name: /^(Mute|Unmute)$/ });
            const peer = channel === audio ? midi : audio;
            const peerMute = peer.getByRole('button', { name: 'Mute', exact: true });
            await expect(mute).toHaveAccessibleName('Mute');
            await mute.click();
            await expect(mute).toHaveAccessibleName('Unmute');
            await expect(peerMute).toBeVisible();
            expect
                .soft(
                    await minimumTextContrast(mute.getByText('M', { exact: true }), 'glyph'),
                    `${theme} ${track} active Mute label contrast`
                )
                .toBeGreaterThanOrEqual(4.5);
            expect
                .soft(await keyboardFocusContrast(mute), `${theme} ${track} active Mute keyboard focus contrast`)
                .toBeGreaterThanOrEqual(3);

            await page.keyboard.press('Space');
            await expect(mute).toHaveAccessibleName('Mute');
            await expect(mute).toBeFocused();
            expect
                .soft(await keyboardFocusContrast(mute), `${theme} ${track} inactive Mute keyboard focus contrast`)
                .toBeGreaterThanOrEqual(3);
            await expect(peerMute).toBeVisible();
            await expect(midi).toHaveAttribute('aria-selected', 'true');
            await expect(audio).toHaveAttribute('aria-selected', 'false');
        }
    });
}

for (const theme of ['light', 'dark']) {
    for (const forcedColors of ['none', 'active'] as const) {
        test(`selected Audio and VCA strip keyboard focus is painted in ${theme}, forced colours ${forcedColors}`, async ({
            page,
        }, testInfo) => {
            test.setTimeout(120_000);
            await page.setViewportSize({ width: 1440, height: 900 });
            await page.emulateMedia({ forcedColors });
            await page.addInitScript(
                ({ preferencesKey, theme }) => {
                    window.localStorage.setItem(preferencesKey, JSON.stringify({ json: { theme, uiScale: 1 } }));
                    window.localStorage.setItem('wd:onboarding-completed', '1');
                    window.localStorage.setItem('sourdaw-alpha-notice-dismissed', '{"json":true}');
                    window.localStorage.setItem('wd:first-load-hint-shown', '1');
                },
                { preferencesKey: PREFERENCES_STORAGE_KEY, theme }
            );
            await page.goto('/');
            const app = page.frameLocator('iframe[title="Sourdaw"]');
            const launch = app.getByLabel('Sourdaw — start a project');
            await expect(launch).toBeVisible({ timeout: LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS });
            await app.locator('#launch-new-project').click();
            await expect(launch).toHaveCount(0, { timeout: 30_000 });
            await expect(app.locator('html')).toHaveClass(new RegExp(`(?:^|\\s)${theme}(?:\\s|$)`));
            expect(await app.locator('html').evaluate(() => matchMedia('(forced-colors: active)').matches)).toBe(
                forcedColors === 'active'
            );

            const addAudio = app.getByRole('button').filter({ hasText: 'Audio' }).filter({ hasText: 'Record' });
            await addAudio.click();
            await expect(addAudio).toBeHidden();
            await app.getByTestId('toggle-bottom-dock').click();
            const mixer = app.getByRole('region', { name: 'Mixer panel', exact: true });
            await expect(mixer).toBeVisible();
            await app.getByRole('button', { name: 'Mixer options' }).click();
            await app.getByTestId('mixer-add-vca').click();

            const strips = [
                mixer.getByRole('row', { name: 'Audio 1 channel', exact: true }),
                mixer.getByRole('row', { name: /VCA channel$/ }),
            ];
            for (const [index, strip] of strips.entries()) {
                await expect(strip).toBeVisible();
                const peer = strips[index === 0 ? 1 : 0];
                await peer.click({ position: { x: 5, y: 5 } });
                await expect(peer).toHaveAttribute('aria-selected', 'true');
                await expect(strip).toHaveAttribute('aria-selected', 'false');
                await expect.poll(() => strip.evaluate((element) => element.matches(':focus-visible'))).toBe(false);
                await page.mouse.move(0, 0);

                const box = await strip.boundingBox();
                if (!box) {
                    throw new Error('Selected strip has no rendered geometry');
                }
                const clip = {
                    x: Math.round(box.x),
                    y: Math.ceil(box.y + box.height * 0.3),
                    width: 6,
                    height: Math.floor(box.height * 0.4),
                };
                const screenshot = { clip, animations: 'disabled' as const, style: HIDE_TOOLTIP };
                const unselected = await page.screenshot(screenshot);
                await strip.click({ position: { x: 5, y: 5 } });
                await expect(strip).toHaveAttribute('aria-selected', 'true');
                await expect.poll(() => strip.evaluate((element) => element.matches(':focus-visible'))).toBe(false);
                await page.mouse.move(0, 0);
                expect(await strip.boundingBox()).toEqual(box);
                const selected = await page.screenshot(screenshot);
                const selectedStrip = await strip.screenshot({ animations: 'disabled', style: HIDE_TOOLTIP });

                await page.keyboard.press('Tab');
                await expect(strip).not.toBeFocused();
                await page.keyboard.press('Shift+Tab');
                await expect(strip).toBeFocused();
                await expect.poll(() => strip.evaluate((element) => element.matches(':focus-visible'))).toBe(true);
                await expect(strip).toHaveAttribute('aria-selected', 'true');

                const focused = await page.screenshot(screenshot);
                const focusedStrip = await strip.screenshot({ animations: 'disabled', style: HIDE_TOOLTIP });
                expect(await strip.boundingBox()).toEqual(box);
                const baseline = await readScreenshot(strip, unselected);
                const before = await readScreenshot(strip, selected);
                const after = await readScreenshot(strip, focused);
                const focusColumns = forcedColors === 'active' ? [2, 3] : [0];
                const selectionColumns = forcedColors === 'active' ? [0, 1] : [4, 5];
                let contrastingRows = 0;
                let selectedPaintRows = 0;
                let unchangedSelectionPixels = 0;
                let minimumContrast = Infinity;
                for (let y = 0; y < clip.height; y += 1) {
                    let selectionDifference = 0;
                    for (const x of selectionColumns) {
                        const offset = (y * after.width + x) * 4;
                        for (const channel of [0, 1, 2]) {
                            selectionDifference += Math.abs(
                                before.pixels[offset + channel] - baseline.pixels[offset + channel]
                            );
                        }
                        const unchanged = [0, 1, 2, 3].every(
                            (channel) => before.pixels[offset + channel] === after.pixels[offset + channel]
                        );
                        if (unchanged) {
                            unchangedSelectionPixels += 1;
                        }
                    }
                    if (selectionDifference > 24) {
                        selectedPaintRows += 1;
                    }
                    let rowContrast = 1;
                    for (const x of focusColumns) {
                        const offset = (y * after.width + x) * 4;
                        const background = luminance(
                            before.pixels[offset],
                            before.pixels[offset + 1],
                            before.pixels[offset + 2]
                        );
                        const ink = luminance(after.pixels[offset], after.pixels[offset + 1], after.pixels[offset + 2]);
                        rowContrast = Math.max(rowContrast, contrast(background, ink));
                    }
                    if (rowContrast >= 3) {
                        contrastingRows += 1;
                        minimumContrast = Math.min(minimumContrast, rowContrast);
                    }
                }

                const coverage = contrastingRows / clip.height;
                const name = index === 0 ? 'audio' : 'vca';
                await testInfo.attach(`${name}-selected`, { body: selectedStrip, contentType: 'image/png' });
                await testInfo.attach(`${name}-selected-keyboard`, { body: focusedStrip, contentType: 'image/png' });
                await testInfo.attach(`${name}-focus-measurement`, {
                    body: JSON.stringify({
                        clip,
                        focusColumns,
                        selectionColumns,
                        selectedPaintRows,
                        contrastingRows,
                        coverage,
                        minimumContrast,
                        unchangedSelectionPixels,
                    }),
                    contentType: 'application/json',
                });
                expect(coverage, `${name} painted focus edge coverage`).toBeGreaterThanOrEqual(
                    forcedColors === 'active' ? 0.3 : 0.8
                );
                expect(minimumContrast, `${name} painted focus edge contrast`).toBeGreaterThanOrEqual(3);
                expect(
                    selectedPaintRows / clip.height,
                    `${name} selection paint differs from unselected`
                ).toBeGreaterThanOrEqual(0.8);
                expect(unchangedSelectionPixels, `${name} selection paint retained`).toBe(
                    clip.height * selectionColumns.length
                );
                if (forcedColors === 'active') {
                    expect(coverage, `${name} dashed focus gaps remain visible`).toBeLessThan(0.9);
                }
            }
        });
    }
}
