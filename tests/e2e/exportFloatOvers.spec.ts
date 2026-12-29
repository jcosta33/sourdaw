import { readFile } from 'node:fs/promises';

import { type Locator, type Page } from '@playwright/test';

import { readWav, writeWav } from '../../scripts/listening/readWav';

import { expect, test } from './e2eTest';
import { launch_new_project, open_timeline_clips, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const SAMPLE_RATE = 48_000;
const FRAME_COUNT = 24_000;
const HOT_GAIN = 10 ** (4 / 20);
const PCM24_STEP = 1 / 8_388_608;
const LOWERED_HINT = 'To keep the original level, export a 32-bit WAV with loudness set to As mixed.';

type BitDepth = 24 | 32;

function sourceChannels(): Float32Array[] {
    const left = new Float32Array(FRAME_COUNT);
    const right = new Float32Array(FRAME_COUNT);
    // Silent edges leave the coded levels outside the clip's anti-click fades.
    for (const [start, end, leftLevel, rightLevel] of [
        [2_048, 6_000, 0.875, 0.25],
        [6_000, 11_000, -0.75, -0.375],
        [11_000, 16_000, 0.5, 0.125],
        [16_000, 21_952, -0.625, -0.1875],
    ] as const) {
        left.fill(leftLevel, start, end);
        right.fill(rightLevel, start, end);
    }
    return [left, right];
}

async function importSource(page: Page, channels: Float32Array[]): Promise<void> {
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modifier}+k`);
    const palette = page.getByTestId('command-palette-input');
    await palette.fill('Add Audio Track');
    await expect(page.getByRole('option', { name: 'Add Audio Track', exact: true })).toBeVisible();
    await palette.press('Enter');

    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(tracks.getByRole('row')).toHaveCount(1);
    await tracks.getByRole('row').first().click({ button: 'right' });
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /Import Audio/i }).click();
    const fileChooser = await chooser;
    await fileChooser.setFiles({
        name: 'float-overs.wav',
        mimeType: 'audio/wav',
        buffer: Buffer.from(writeWav({ sampleRate: SAMPLE_RATE, channels, format: 'pcm16' })),
    });

    await open_timeline_clips(page);
    const clips = page.getByRole('listbox', { name: 'Timeline clips' });
    await expect(clips.getByRole('option')).toHaveCount(1);
    await expect(
        clips.getByRole('option', {
            name: 'float-overs, Audio 1, audio clip, start beat 0, end beat 1',
            exact: true,
        })
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(clips).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Playback options' })).toHaveCount(0);
}

async function setFader(page: Page, slider: Locator, title: 'Track' | 'Master', decibels: number): Promise<void> {
    await slider.locator('[data-role="fader-cap"]').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Enter Value', exact: true }).click();
    const prompt = page.getByRole('dialog', { name: `Enter ${title} Gain`, exact: true });
    await prompt.getByRole('textbox', { name: `Enter ${title} Gain`, exact: true }).fill(`${decibels} dB`);
    await prompt.getByRole('button', { name: 'Set Gain', exact: true }).click();
    await expect(prompt).toBeHidden();
    await expect
        .poll(async () => Number(await slider.getAttribute('aria-valuenow')))
        .toBeCloseTo(10 ** (decibels / 20), 6);
}

async function prepareMixer(page: Page): Promise<Locator> {
    const dock = page.getByRole('button', { name: 'Toggle bottom dock', exact: true });
    if ((await dock.getAttribute('aria-pressed')) !== 'true') {
        await dock.click();
    }
    await page.getByRole('tablist', { name: 'Bottom dock' }).getByRole('tab', { name: 'Mixer', exact: true }).click();
    const mixer = page.getByRole('region', { name: 'Mixer panel' });
    await expect(mixer).toBeVisible();
    const trackGain = mixer.getByRole('row', { name: 'Audio 1 channel', exact: true }).getByRole('slider', {
        name: 'Audio 1 gain',
        exact: true,
    });
    await setFader(page, trackGain, 'Track', 0);
    const masterGain = page.getByTestId('master-gain').getByRole('slider', { name: 'Master gain', exact: true });
    await setFader(page, masterGain, 'Master', 0);
    await page.getByRole('button', { name: 'Track options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Select master track', exact: true }).click();
    const masterTrim = page.getByTestId('inspector-track-gain').getByRole('slider');
    await masterTrim.dblclick();
    await masterTrim.getByRole('textbox').fill('100');
    await masterTrim.getByRole('textbox').press('Enter');
    await expect(masterTrim).toHaveAttribute('aria-valuenow', '100');
    return trackGain;
}

async function exportWav(page: Page, path: string, bitDepth: BitDepth, lowered: boolean): Promise<void> {
    const capture = await installFilePickerCapture(page, path);
    try {
        await page.getByRole('button', { name: 'Project menu', exact: true }).click();
        await page.getByRole('menuitem', { name: /^Export Audio/ }).click();
        const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByTestId('export-format-wav')).toHaveAttribute('aria-checked', 'true');
        await expect(dialog.getByRole('checkbox', { name: 'MP3 Lossy crust', exact: true })).toHaveAttribute(
            'aria-checked',
            'false'
        );
        await expect(dialog.getByRole('checkbox', { name: /FLAC/i })).toHaveAttribute('aria-checked', 'false');
        await dialog.getByRole('radio', { name: 'Whole project', exact: true }).check();
        await dialog.getByRole('button', { name: '48.0k', exact: true }).click();
        await dialog.getByRole('button', { name: `${bitDepth}-bit`, exact: true }).click();
        await dialog.getByRole('button', { name: 'As mixed', exact: true }).click();
        if (bitDepth === 24) {
            const ditherOff = dialog.getByRole('button', { name: 'Off', exact: true });
            await ditherOff.click();
            await expect(ditherOff).toHaveAttribute('aria-pressed', 'true');
        }
        await dialog.getByLabel('Auto-detect', { exact: true }).setChecked(false);
        await dialog.getByLabel('Tail seconds', { exact: true }).fill('0');
        await expect(dialog.getByLabel('Tail seconds', { exact: true })).toHaveValue('0');
        await dialog.getByRole('button', { name: 'Export mixdown', exact: true }).click();

        const complete = dialog.getByText(/Export complete/);
        const failed = dialog.getByText(/Export failed/);
        await expect
            .poll(async () => (await complete.isVisible()) || (await failed.isVisible()), { timeout: 300_000 })
            .toBe(true);
        await expect(failed).toBeHidden();
        await expect(complete).toBeVisible();
        const summary = dialog.getByTestId('export-lowered-summary');
        if (lowered) {
            await expect(summary).toHaveText("This export was turned down by 2.8 dB so its peaks don't clip.");
            await expect(dialog.getByText(LOWERED_HINT, { exact: true })).toBeVisible();
        } else {
            await expect(summary).toHaveText('');
            await expect(dialog.getByText(LOWERED_HINT, { exact: true })).toHaveCount(0);
        }
        await capture.waitForClose();
        capture.assertHealthy();
        expect(capture.closeCount()).toBe(1);
        expect(capture.abortCount()).toBe(0);
        expect(capture.bytesWritten()).toBeGreaterThan(0);
        await dialog.getByRole('button', { name: 'Close', exact: true }).first().click();
        await expect(dialog).toBeHidden();
    } finally {
        await capture.dispose();
    }
}

async function decodedExport(path: string, bitDepth: BitDepth): Promise<Float32Array[]> {
    const bytes = await readFile(path);
    expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
    expect(bytes.toString('ascii', 8, 12)).toBe('WAVE');
    expect(bytes.readUInt32LE(4) + 8).toBe(bytes.length);
    let foundFormat = false;
    let foundData = false;
    let offset = 12;
    while (offset + 8 <= bytes.length) {
        const id = bytes.toString('ascii', offset, offset + 4);
        const size = bytes.readUInt32LE(offset + 4);
        const body = offset + 8;
        expect(body + size).toBeLessThanOrEqual(bytes.length);
        if (id === 'fmt ') {
            expect(size).toBeGreaterThanOrEqual(16);
            expect(bytes.readUInt16LE(body)).toBe(bitDepth === 32 ? 3 : 1);
            expect(bytes.readUInt16LE(body + 2)).toBe(2);
            expect(bytes.readUInt32LE(body + 4)).toBe(SAMPLE_RATE);
            expect(bytes.readUInt16LE(body + 12)).toBe(2 * (bitDepth / 8));
            expect(bytes.readUInt16LE(body + 14)).toBe(bitDepth);
            foundFormat = true;
        }
        if (id === 'data') {
            expect(size).toBe(FRAME_COUNT * 2 * (bitDepth / 8));
            foundData = true;
        }
        offset = body + size + (size % 2);
    }
    expect(offset).toBe(bytes.length);
    expect(foundFormat).toBe(true);
    expect(foundData).toBe(true);
    const wav = readWav(bytes);
    expect(wav.sampleRate).toBe(SAMPLE_RATE);
    expect(wav.length).toBe(FRAME_COUNT);
    expect(wav.channels).toHaveLength(2);
    return wav.channels;
}

function expectSamples(actual: Float32Array[], source: Float32Array[], gain: number, tolerance: number): void {
    expect(actual).toHaveLength(2);
    for (const [channel, samples] of actual.entries()) {
        expect(samples).toHaveLength(FRAME_COUNT);
        const expected = source[channel];
        let maxError = 0;
        for (let frame = 0; frame < FRAME_COUNT; frame += 1) {
            maxError = Math.max(maxError, Math.abs(samples[frame] - expected[frame] * gain));
        }
        expect(maxError, `channel ${channel} maximum sample error`).toBeLessThanOrEqual(tolerance);
    }
}

test('app export preserves signed float overs and lowers the complete integer mix only when hot', async ({
    page,
}, testInfo) => {
    test.setTimeout(1_200_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    const source = sourceChannels();
    await importSource(page, source);
    const trackGain = await prepareMixer(page);

    for (const [label, decibels, gain] of [
        ['unity', 0, 1],
        ['hot', 4, HOT_GAIN],
    ] as const) {
        await setFader(page, trackGain, 'Track', decibels);
        const floatPath = testInfo.outputPath(`${label}-float.wav`);
        const integerPath = testInfo.outputPath(`${label}-integer.wav`);
        await exportWav(page, floatPath, 32, false);
        const float = await decodedExport(floatPath, 32);
        expectSamples(float, source, gain, 0.000002);
        const [left, right] = float;
        const peak = float.reduce(
            (largest, samples) => samples.reduce((value, sample) => Math.max(value, Math.abs(sample)), largest),
            0
        );
        if (label === 'hot') {
            expect(left[3_000]).toBeGreaterThan(1);
            expect(left[7_000]).toBeLessThan(-1);
            expect(right.every((sample) => Math.abs(sample) < 1)).toBe(true);
        } else {
            expect(peak).toBeLessThan(1);
        }
        await exportWav(page, integerPath, 24, label === 'hot');
        const integer = await decodedExport(integerPath, 24);
        const attenuation = label === 'hot' ? 1 / peak : 1;
        expectSamples(integer, float, attenuation, PCM24_STEP * 2);
        if (label === 'unity') {
            expectSamples(integer, source, 1, 0);
        }
    }
});

function endpointChannels(): Float32Array[] {
    const left = new Float32Array(FRAME_COUNT);
    const right = new Float32Array(FRAME_COUNT);
    for (const [start, end, leftLevel, rightLevel] of [
        [2_048, 6_000, 1, 0.25],
        [6_000, 11_000, -1, -0.375],
        [11_000, 16_000, 0.5, 0.125],
        [16_000, 21_952, -0.625, -0.1875],
    ] as const) {
        left.fill(leftLevel, start, end);
        right.fill(rightLevel, start, end);
    }
    return [left, right];
}

async function importEndpoints(page: Page): Promise<void> {
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modifier}+k`);
    const palette = page.getByTestId('command-palette-input');
    await palette.fill('Add Audio Track');
    await expect(page.getByRole('option', { name: 'Add Audio Track', exact: true })).toBeVisible();
    await palette.press('Enter');
    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(tracks.getByRole('row')).toHaveCount(1);
    await tracks.getByRole('row').first().click({ button: 'right' });
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /Import Audio/i }).click();
    const fileChooser = await chooser;
    const fact = new Uint8Array(4);
    new DataView(fact.buffer).setUint32(0, FRAME_COUNT, true);
    const bytes = writeWav({
        sampleRate: SAMPLE_RATE,
        channels: endpointChannels(),
        format: 'float32',
        extraChunks: [{ id: 'fact', data: fact }],
    });
    await fileChooser.setFiles({ name: 'endpoints.wav', mimeType: 'audio/wav', buffer: Buffer.from(bytes) });
    await open_timeline_clips(page);
    const clips = page.getByRole('listbox', { name: 'Timeline clips' });
    await expect(clips.getByRole('option')).toHaveCount(1);
    await expect(clips.getByRole('option', {
        name: 'endpoints, Audio 1, audio clip, start beat 0, end beat 1', exact: true,
    })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(clips).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Playback options' })).toHaveCount(0);
}

async function exportEndpoints16(page: Page, path: string): Promise<void> {
    const capture = await installFilePickerCapture(page, path);
    try {
        await page.getByRole('button', { name: 'Project menu', exact: true }).click();
        await page.getByRole('menuitem', { name: /^Export Audio/ }).click();
        const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByTestId('export-format-wav')).toHaveAttribute('aria-checked', 'true');
        await dialog.getByRole('radio', { name: 'Whole project', exact: true }).check();
        await dialog.getByRole('button', { name: '48.0k', exact: true }).click();
        await dialog.getByRole('button', { name: '16-bit', exact: true }).click();
        await dialog.getByRole('button', { name: 'As mixed', exact: true }).click();
        const off = dialog.getByRole('button', { name: 'Off', exact: true });
        await off.click();
        await expect(off).toHaveAttribute('aria-pressed', 'true');
        await dialog.getByLabel('Auto-detect', { exact: true }).setChecked(false);
        await dialog.getByLabel('Tail seconds', { exact: true }).fill('0');
        await expect(dialog.getByLabel('Tail seconds', { exact: true })).toHaveValue('0');
        await dialog.getByRole('button', { name: 'Export mixdown', exact: true }).click();
        const complete = dialog.getByText(/Export complete/);
        const failed = dialog.getByText(/Export failed/);
        await expect.poll(async () => (await complete.isVisible()) || (await failed.isVisible()), {
            timeout: 300_000,
        }).toBe(true);
        await expect(failed).toBeHidden();
        await expect(complete).toBeVisible();
        await expect(dialog.getByTestId('export-lowered-summary')).toHaveText('');
        await capture.waitForClose();
        capture.assertHealthy();
        expect(capture.closeCount()).toBe(1);
        expect(capture.abortCount()).toBe(0);
        expect(capture.bytesWritten()).toBeGreaterThan(0);
        await dialog.getByRole('button', { name: 'Close', exact: true }).first().click();
        await expect(dialog).toBeHidden();
    } finally {
        await capture.dispose();
    }
}

function endpointData(bytes: Buffer, bitDepth: 16 | 24 | 32): number {
    expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
    expect(bytes.toString('ascii', 8, 12)).toBe('WAVE');
    expect(bytes.readUInt32LE(4) + 8).toBe(bytes.length);
    let offset = 12;
    let dataOffset = -1;
    let formatCount = 0;
    const facts: number[] = [];
    while (offset + 8 <= bytes.length) {
        const tag = bytes.toString('ascii', offset, offset + 4);
        const size = bytes.readUInt32LE(offset + 4);
        const body = offset + 8;
        expect(body + size).toBeLessThanOrEqual(bytes.length);
        if (tag === 'fmt ') {
            formatCount += 1;
            expect(size).toBeGreaterThanOrEqual(16);
            expect(bytes.readUInt16LE(body)).toBe(bitDepth === 32 ? 3 : 1);
            expect(bytes.readUInt16LE(body + 2)).toBe(2);
            expect(bytes.readUInt32LE(body + 4)).toBe(SAMPLE_RATE);
            expect(bytes.readUInt16LE(body + 12)).toBe(2 * (bitDepth / 8));
            expect(bytes.readUInt16LE(body + 14)).toBe(bitDepth);
        }
        if (tag === 'fact') {
            facts.push(size);
            if (bitDepth === 32) {
                expect(size).toBe(4);
                expect(bytes.readUInt32LE(body)).toBe(FRAME_COUNT);
            }
        }
        if (tag === 'data') {
            expect(dataOffset).toBe(-1);
            expect(size).toBe(FRAME_COUNT * 2 * (bitDepth / 8));
            dataOffset = body;
        }
        offset = body + size + (size % 2);
    }
    expect(offset).toBe(bytes.length);
    expect(formatCount).toBe(1);
    expect(dataOffset).toBeGreaterThan(0);
    if (bitDepth === 32) {
        expect(facts).toEqual([4]);
    }
    const wav = readWav(bytes);
    expect(wav.sampleRate).toBe(SAMPLE_RATE);
    expect(wav.length).toBe(FRAME_COUNT);
    expect(wav.channels).toHaveLength(2);
    return dataOffset;
}

test('app export preserves signed WAV endpoints and counts float sample frames', async ({ page }, testInfo) => {
    test.setTimeout(1_200_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await importEndpoints(page);
    await prepareMixer(page);
    for (const bitDepth of [16, 24, 32] as const) {
        const path = testInfo.outputPath(`endpoints-${bitDepth}.wav`);
        if (bitDepth === 16) {
            await exportEndpoints16(page, path);
        } else {
            await exportWav(page, path, bitDepth, false);
        }
        const bytes = await readFile(path);
        const dataOffset = endpointData(bytes, bitDepth);
        const samples = [
            [1_000, 0, 0], [1_000, 1, 0], [3_000, 0, 1], [3_000, 1, 0.25],
            [7_000, 0, -1], [7_000, 1, -0.375], [13_000, 0, 0.5], [13_000, 1, 0.125],
            [18_000, 0, -0.625], [18_000, 1, -0.1875], [23_000, 0, 0], [23_000, 1, 0],
        ] as const;
        for (const [frame, channel, value] of samples) {
            const offset = dataOffset + (frame * 2 + channel) * (bitDepth / 8);
            if (bitDepth === 32) {
                expect(bytes.readFloatLE(offset)).toBe(value);
            } else {
                const scale = bitDepth === 16 ? 32768 : 8388608;
                const expected = Math.min(scale - 1, value * scale);
                expect(bytes.readIntLE(offset, bitDepth / 8)).toBe(expected);
            }
        }
    }
});
