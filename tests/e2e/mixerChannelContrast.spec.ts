import { expect, test } from './e2eTest';
import { launch_new_project, PREFERENCES_STORAGE_KEY, setupWorkspace } from './e2eUtils';

import type { Locator } from '@playwright/test';

const HIDE_GLYPH_PAINT = `
    [role="row"] > span,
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
 * Which pixels the glyph is painted on, with those directly beside them: where a capture with it differs
 * from one without it.
 */
function groundUnderGlyph(painted: number[], hidden: number[], width: number): number[] {
    const beside = new Set<number>();
    for (let pixel = 0; pixel < hidden.length / 4; pixel += 1) {
        const difference = [0, 1, 2].reduce(
            (sum, channel) => sum + Math.abs(painted[pixel * 4 + channel] - hidden[pixel * 4 + channel]),
            0
        );
        if (difference <= 24) {
            continue;
        }
        for (const row of [-width, 0, width]) {
            for (const column of [-1, 0, 1]) {
                beside.add(pixel + row + column);
            }
        }
    }
    return Array.from(beside).filter((pixel) => pixel >= 0 && pixel < hidden.length / 4);
}

/**
 * The lowest contrast of the label's colour against what is painted under it: under its whole box, or only
 * under and beside its glyph, for a key that draws its lamp in the same box. A glyph that cannot be told
 * from its ground counts as 1.
 */
async function minimumTextContrast(label: Locator, over: 'box' | 'glyph' = 'box'): Promise<number> {
    const fillColor = await label.evaluate((element) => getComputedStyle(element).webkitTextFillColor);
    // Nothing but the glyph may change between the two captures.
    const painted = await label.screenshot({ animations: 'disabled', style: HIDE_TOOLTIP });
    // Remove just the glyph so the capture retains the painted surface underneath it.
    const screenshot = await label.screenshot({ animations: 'disabled', style: HIDE_TOOLTIP + HIDE_GLYPH_PAINT });
    const { pixels, foreground, width } = await readScreenshot(label, screenshot, fillColor);
    let ground = Array.from({ length: pixels.length / 4 }, (_, pixel) => pixel);
    if (over === 'glyph') {
        ground = groundUnderGlyph((await readScreenshot(label, painted)).pixels, pixels, width);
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
            { channel: audio, name: audioName, kind: audio.getByText('audio', { exact: true }), track: 'Audio 1' },
            { channel: midi, name: midiName, kind: midi.getByText('midi', { exact: true }), track: 'MIDI 1' },
        ];

        await audioName.click();
        for (const selected of [audio, midi]) {
            if (selected === midi) {
                await audio.press('ArrowRight');
                await expect(midi).toBeFocused();
                await page.keyboard.press('Enter');
            }

            for (const { channel, name, kind, track } of labels) {
                const state = channel === selected ? 'selected' : 'unselected';
                await expect(channel).toHaveAttribute('aria-selected', String(channel === selected));
                expect
                    .soft(await minimumTextContrast(name), `${theme} ${state} ${track} name contrast`)
                    .toBeGreaterThanOrEqual(4.5);
                expect
                    .soft(await minimumTextContrast(kind), `${theme} ${state} ${track} kind contrast`)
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
