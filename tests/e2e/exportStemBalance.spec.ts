import { readFile } from 'node:fs/promises';

import { type Locator, type Page } from '@playwright/test';
import { unzipSync } from 'fflate';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const RATE = 48_000;
const FRAMES = 96_000;
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const COMPLETION_MS = 240_000;
const TOLERANCE = 2e-6;
type Voice = 'strong' | 'quiet';
type Wav = { samples: Float64Array };

function sourceCode(voice: Voice, frame: number, channel: number): number {
    const start = voice === 'strong' ? 2_048 : 32_000;
    const end = voice === 'strong' ? 24_000 : 64_000;
    if (frame < start || frame >= end) {
        return 0;
    }
    const code = (frame - start) % 4;
    const left = voice === 'strong' ? [24_000, -23_000, 17_000, -19_000] : [4_000, -3_000, 2_000, -3_500];
    const right = voice === 'strong' ? [-21_000, 22_000, -16_000, 18_000] : [-2_500, 3_500, -4_000, 1_500];
    return (channel === 0 ? left : right)[code];
}

function fixture(voice: Voice): Buffer {
    const wav = Buffer.alloc(44 + FRAMES * 4);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(2, 22);
    wav.writeUInt32LE(RATE, 24);
    wav.writeUInt32LE(RATE * 4, 28);
    wav.writeUInt16LE(4, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(FRAMES * 4, 40);
    for (let frame = 0; frame < FRAMES; frame += 1) {
        for (let channel = 0; channel < 2; channel += 1) {
            wav.writeInt16LE(sourceCode(voice, frame, channel), 44 + frame * 4 + channel * 2);
        }
    }
    return wav;
}

function decode(bytes: Uint8Array, bits: 24 | 32): Wav {
    const wav = Buffer.from(bytes);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
    let data: Buffer | undefined;
    let formatSeen = false;
    for (let offset = 12; offset + 8 <= wav.length;) {
        const name = wav.toString('ascii', offset, offset + 4);
        const size = wav.readUInt32LE(offset + 4);
        const start = offset + 8;
        expect(start + size, `${name} chunk end`).toBeLessThanOrEqual(wav.length);
        if (name === 'fmt ') {
            expect(size).toBeGreaterThanOrEqual(16);
            expect(wav.readUInt16LE(start)).toBe(bits === 24 ? 1 : 3);
            expect(wav.readUInt16LE(start + 2)).toBe(2);
            expect(wav.readUInt32LE(start + 4)).toBe(RATE);
            expect(wav.readUInt16LE(start + 12)).toBe(bits / 4);
            expect(wav.readUInt16LE(start + 14)).toBe(bits);
            formatSeen = true;
        }
        if (name === 'data') {
            expect(data).toBeUndefined();
            data = wav.subarray(start, start + size);
        }
        offset = start + size + (size % 2);
    }
    expect(formatSeen).toBe(true);
    if (!data) {
        throw new Error('Exported WAV has no PCM data');
    }
    expect(data.length).toBe((FRAMES * 2 * bits) / 8);
    const samples = new Float64Array(FRAMES * 2);
    for (let index = 0; index < samples.length; index += 1) {
        samples[index] = bits === 24 ? data.readIntLE(index * 3, 3) / 8_388_608 : data.readFloatLE(index * 4);
    }
    return { samples };
}

async function addAudio(page: Page, voice: Voice, count: number): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    await page.getByTestId('command-palette-input').fill('Add Audio Track');
    await page.getByRole('option', { name: 'Add Audio Track', exact: true }).click();
    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(tracks.getByRole('row')).toHaveCount(count);
    const row = tracks.getByRole('row').filter({ hasText: `Audio ${count}` });
    await expect(row).toHaveCount(1);
    await row.click({ button: 'right' });
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /Import Audio/i }).click();
    await (await chooser).setFiles({ name: `${voice}.wav`, mimeType: 'audio/wav', buffer: fixture(voice) });
    const timeline = page.getByLabel('Timeline editor surface');
    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await expect(async () => {
        const rowBox = await row.boundingBox();
        const canvasBox = await timeline.boundingBox();
        if (!rowBox || !canvasBox) {
            throw new Error('Imported track or timeline has no visible bounds');
        }
        await timeline.click({ position: { x: 30, y: rowBox.y + rowBox.height / 2 - canvasBox.y } });
        await expect(inspector.getByRole('heading', { name: voice, exact: true })).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 20_000 });
}

async function setGain(page: Page, slider: Locator, title: 'Track' | 'Master', db: number): Promise<void> {
    await slider.locator('[data-role="fader-cap"]').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Enter Value', exact: true }).click();
    const prompt = page.getByRole('dialog', { name: `Enter ${title} Gain` });
    await prompt.getByRole('textbox', { name: `Enter ${title} Gain` }).fill(`${db} dB`);
    await prompt.getByRole('button', { name: 'Set Gain', exact: true }).click();
    await expect.poll(async () => Number(await slider.getAttribute('aria-valuenow'))).toBeCloseTo(10 ** (db / 20), 5);
}

async function exportAudio(
    page: Page,
    path: string,
    options: { stems: boolean; lowered: boolean }
): Promise<Uint8Array> {
    const { stems, lowered } = options;
    const capture = await installFilePickerCapture(page, path);
    try {
        await page.keyboard.press(`${MOD}+Shift+E`);
        const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
        await expect(dialog).toBeVisible();
        await dialog.getByTestId(stems ? 'export-mode-stems' : 'export-mode-mixdown').click();
        await expect(dialog.getByTestId('export-format-wav')).toHaveAttribute('aria-checked', 'true');
        await expect(dialog.getByRole('checkbox', { name: 'MP3 Lossy crust', exact: true })).toHaveAttribute(
            'aria-checked',
            'false'
        );
        await expect(dialog.getByRole('checkbox', { name: /FLAC/i })).toHaveAttribute('aria-checked', 'false');
        await dialog.getByRole('radio', { name: 'Whole project', exact: true }).check();
        await dialog.getByRole('button', { name: '48.0k', exact: true }).click();
        await dialog.getByRole('button', { name: stems ? '24-bit' : '32-bit', exact: true }).click();
        await dialog.getByRole('button', { name: 'As mixed', exact: true }).click();
        if (stems) {
            await dialog.getByRole('button', { name: 'Off', exact: true }).click();
        }
        await dialog.getByLabel('Auto-detect').setChecked(false);
        await dialog.getByLabel('Tail seconds').fill('0');
        await dialog.getByRole('button', { name: stems ? 'Export stems' : 'Export mixdown', exact: true }).click();
        await expect(dialog.getByText(/Export complete/)).toBeVisible({ timeout: COMPLETION_MS });
        await capture.waitForClose();
        expect(capture.abortCount()).toBe(0);
        expect(capture.closeCount()).toBe(1);
        expect(await capture.pickerFilename).toMatch(stems ? /\.zip$/ : /\.wav$/);
        if (lowered) {
            await dialog.getByRole('button', { name: 'Close', exact: true }).click({ timeout: 10_000 });
        }
        await expect(dialog).toBeHidden({ timeout: 10_000 });
        return await readFile(path);
    } finally {
        await capture.dispose();
    }
}

function assertBalance(archive: Uint8Array, reference: Wav, strongGain: number): void {
    const entries = unzipSync(archive);
    const names = ['Audio 1.wav', 'Audio 2.wav', 'Bus 1.wav'];
    expect(Object.keys(entries).sort()).toEqual([...names].sort());
    const stems = names.map((name) => decode(entries[name], 24));
    const peak = (24_000 / 32_768) * strongGain;
    const commonGain = 1 / Math.max(1, peak);
    const maxErrors = [0, 0, 0];
    let sumError = 0;
    let referenceError = 0;
    let actualStrongPeak = 0;
    for (let frame = 0; frame < FRAMES; frame += 1) {
        for (let channel = 0; channel < 2; channel += 1) {
            const index = frame * 2 + channel;
            const strong = (sourceCode('strong', frame, channel) / 32_768) * strongGain;
            const quiet = sourceCode('quiet', frame, channel) / 32_768;
            const expected = [strong, quiet, quiet];
            let sum = 0;
            for (let stem = 0; stem < stems.length; stem += 1) {
                const sample = stems[stem].samples[index];
                maxErrors[stem] = Math.max(maxErrors[stem], Math.abs(sample - expected[stem] * commonGain));
                sum += sample;
            }
            actualStrongPeak = Math.max(actualStrongPeak, Math.abs(stems[0].samples[index]));
            referenceError = Math.max(referenceError, Math.abs(reference.samples[index] - strong - quiet * 2));
            sumError = Math.max(sumError, Math.abs(sum - reference.samples[index] * commonGain));
        }
    }
    expect(referenceError, 'float mixdown agrees with the independent stereo source and send model').toBeLessThan(
        TOLERANCE
    );
    for (const [index, error] of maxErrors.entries()) {
        expect(error, `${names[index]} follows the same set gain, including signed quiet windows`).toBeLessThan(
            TOLERANCE
        );
    }
    expect(sumError, 'all integer stems recombine to the float mixdown times one common gain').toBeLessThan(TOLERANCE);
    expect(actualStrongPeak).toBeCloseTo(Math.min(1, peak), 5);
}

test('integer stems preserve stereo balance above unity and leave a below-unity set unchanged', async ({
    page,
}, testInfo) => {
    test.setTimeout(1_200_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await addAudio(page, 'strong', 1);
    await addAudio(page, 'quiet', 2);
    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await tracks.getByRole('row').filter({ hasText: 'Audio 2' }).click();
    await page
        .getByRole('complementary', { name: 'Inspector panel' })
        .getByRole('button', { name: 'Create Bus', exact: true })
        .click();
    await expect(tracks.getByText('Bus 1', { exact: true })).toBeVisible();
    const dock = page.getByRole('button', { name: 'Toggle bottom dock' });
    if ((await dock.getAttribute('aria-pressed')) !== 'true') {
        await dock.click();
    }
    await page.getByRole('tablist', { name: 'Bottom dock' }).getByRole('tab', { name: 'Mixer', exact: true }).click();
    const mixer = page.getByRole('region', { name: 'Mixer panel' });
    await expect(mixer).toBeVisible();
    const strong = mixer.getByRole('row', { name: 'Audio 1 channel', exact: true });
    const quiet = mixer.getByRole('row', { name: 'Audio 2 channel', exact: true });
    const bus = mixer.getByRole('row', { name: 'Bus 1 channel', exact: true });
    await setGain(page, strong.getByRole('slider', { name: 'Audio 1 gain', exact: true }), 'Track', 6);
    await setGain(page, quiet.getByRole('slider', { name: 'Audio 2 gain', exact: true }), 'Track', 0);
    await setGain(page, bus.getByRole('slider', { name: 'Bus 1 gain', exact: true }), 'Track', 0);
    await setGain(
        page,
        page.getByTestId('master-gain').getByRole('slider', { name: 'Master gain', exact: true }),
        'Master',
        0
    );
    await page.getByRole('button', { name: 'Track options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Select master track', exact: true }).click();
    const masterTrack = page.getByTestId('inspector-track-gain').getByRole('slider');
    await masterTrack.dblclick();
    await masterTrack.getByRole('textbox').fill('100');
    await masterTrack.getByRole('textbox').press('Enter');
    await expect(masterTrack).toHaveAttribute('aria-valuenow', '100');
    await page.getByRole('button', { name: 'Mixer options', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: 'Sends', exact: true }).click();
    await page.keyboard.press('Escape');
    const send = quiet.getByRole('slider', { name: 'Send to Bus 1', exact: true });
    await send.focus();
    await page.keyboard.press('End');
    await expect(send).toHaveAttribute('aria-valuenow', '100');
    await expect(quiet.getByRole('button', { name: 'Toggle send to Bus 1 pre-fader', exact: true })).toHaveText('POST');
    const hotGain = 10 ** (6 / 20);
    expect((24_000 / 32_768) * hotGain).toBeGreaterThan(1.4);
    const hotReference = decode(
        await exportAudio(page, testInfo.outputPath('hot-reference.wav'), { stems: false, lowered: false }),
        32
    );
    assertBalance(
        await exportAudio(page, testInfo.outputPath('hot-stems.zip'), { stems: true, lowered: true }),
        hotReference,
        hotGain
    );
    await setGain(page, strong.getByRole('slider', { name: 'Audio 1 gain', exact: true }), 'Track', -6);
    const lowGain = 10 ** (-6 / 20);
    expect((24_000 / 32_768) * lowGain).toBeLessThan(0.4);
    const lowReference = decode(
        await exportAudio(page, testInfo.outputPath('low-reference.wav'), { stems: false, lowered: false }),
        32
    );
    assertBalance(
        await exportAudio(page, testInfo.outputPath('low-stems.zip'), { stems: true, lowered: false }),
        lowReference,
        lowGain
    );
});
