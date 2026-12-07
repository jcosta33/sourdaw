import type { Locator } from '@playwright/test';

import { expect, test } from './e2eTest';
import { launch_new_project, PREFERENCES_STORAGE_KEY, setupWorkspace } from './e2eUtils';

async function minimumTextContrast(label: Locator): Promise<number> {
    const fillColor = await label.evaluate((element) => getComputedStyle(element).webkitTextFillColor);
    // Remove glyph paint for the capture so the pixels contain the real surface,
    // gradients and overlays under the text while its layout stays in place.
    const background = await label.screenshot({
        style: '[role="row"] > span { -webkit-text-fill-color: transparent !important; }',
    });

    return label.evaluate(
        async (_element, { background, fillColor }) => {
            const png = Uint8Array.from(atob(background), (character) => character.charCodeAt(0));
            const image = await createImageBitmap(new Blob([png], { type: 'image/png' }));
            const canvas = document.createElement('canvas');
            canvas.width = image.width;
            canvas.height = image.height;
            const context = canvas.getContext('2d', { willReadFrequently: true });
            if (!context) {
                throw new Error('Could not read the painted strip background');
            }

            const linear = (channel: number): number => {
                const srgb = channel / 255;
                return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
            };
            const luminance = (red: number, green: number, blue: number): number =>
                0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);

            context.fillStyle = fillColor;
            context.fillRect(0, 0, 1, 1);
            const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
            const opacity = alpha / 255;
            const composite = (foreground: number, backdrop: number): number =>
                foreground * opacity + backdrop * (1 - opacity);

            context.drawImage(image, 0, 0);
            image.close();
            const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
            let minimum = Infinity;
            for (let i = 0; i < pixels.length; i += 4) {
                const backdrop = luminance(pixels[i], pixels[i + 1], pixels[i + 2]);
                const foreground = luminance(
                    composite(red, pixels[i]),
                    composite(green, pixels[i + 1]),
                    composite(blue, pixels[i + 2])
                );
                minimum = Math.min(
                    minimum,
                    (Math.max(foreground, backdrop) + 0.05) / (Math.min(foreground, backdrop) + 0.05)
                );
            }
            return minimum;
        },
        { background: background.toString('base64'), fillColor }
    );
}

for (const theme of ['light', 'dark']) {
    test(`Mixer channel names and kinds remain readable in ${theme} theme`, async ({ page }) => {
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

        await page.getByRole('button', { name: 'Toggle bottom dock', exact: true }).click();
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
    });
}
