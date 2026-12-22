import { readFile } from 'node:fs/promises';

import { type Locator, type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const EXPORT_COMPLETION_TIMEOUT_MS = 300_000;

type BitDepth = 24 | 32;
type Dither = 'Repeatable' | 'Off';

type ParsedWav = {
    audioFormat: number;
    bitDepth: number;
    channels: number;
    sampleRate: number;
    dataOffset: number;
    dataLength: number;
};

function parseWav(bytes: Buffer): ParsedWav {
    if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') {
        throw new Error('not a RIFF/WAVE file');
    }
    let audioFormat = 0;
    let bitDepth = 0;
    let channels = 0;
    let sampleRate = 0;
    let offset = 12;
    while (offset + 8 <= bytes.length) {
        const id = bytes.toString('ascii', offset, offset + 4);
        const size = bytes.readUInt32LE(offset + 4);
        const chunkOffset = offset + 8;
        if (id === 'fmt ') {
            audioFormat = bytes.readUInt16LE(chunkOffset);
            channels = bytes.readUInt16LE(chunkOffset + 2);
            sampleRate = bytes.readUInt32LE(chunkOffset + 4);
            bitDepth = bytes.readUInt16LE(chunkOffset + 14);
        }
        if (id === 'data') {
            return { audioFormat, bitDepth, channels, sampleRate, dataOffset: chunkOffset, dataLength: size };
        }
        offset = chunkOffset + size + (size % 2);
    }
    throw new Error('WAV has no data chunk');
}

function pcmData(bytes: Buffer, wav: ParsedWav): Buffer {
    return bytes.subarray(wav.dataOffset, wav.dataOffset + wav.dataLength);
}

const TONE_SECONDS = 2;
// Whole project ends at the last clip. An imported clip spans whole beats, and the tone is exactly
// four beats at a new project's 120 BPM, so the export is as long as the tone at 44.1 kHz.
const EXPECTED_EXPORT_FRAMES = TONE_SECONDS * 44_100;

async function expectRepeatablePcm(
    aPath: string,
    bPath: string,
    expectedBitDepth: BitDepth,
    expectedFrames: number = EXPECTED_EXPORT_FRAMES
): Promise<void> {
    const [a, b] = await Promise.all([readFile(aPath), readFile(bPath)]);
    const pa = parseWav(a);
    const pb = parseWav(b);

    // 24-bit WAV is integer PCM (format tag 1); 32-bit is IEEE float (tag 3).
    const expectedAudioFormat = expectedBitDepth === 32 ? 3 : 1;
    for (const [label, wav] of [
        ['A', pa],
        ['B', pb],
    ] as const) {
        expect(wav.audioFormat, `${label} audioFormat`).toBe(expectedAudioFormat);
        expect(wav.bitDepth, `${label} bitDepth`).toBe(expectedBitDepth);
        expect(wav.channels, `${label} channels`).toBe(2);
        expect(wav.sampleRate, `${label} sampleRate`).toBe(44_100);
        expect(wav.dataLength, `${label} dataLength`).toBeGreaterThan(0);
        const bytesPerFrame = wav.channels * (wav.bitDepth / 8);
        expect(wav.dataLength % bytesPerFrame, `${label} whole frames`).toBe(0);
        expect(wav.dataLength / bytesPerFrame, `${label} frame count`).toBe(expectedFrames);
    }
    expect(pa.dataLength).toBe(pb.dataLength);
    expect(a.length).toBe(pa.dataOffset + pa.dataLength);
    expect(b.length).toBe(pb.dataOffset + pb.dataLength);

    const dataA = pcmData(a, pa);
    const dataB = pcmData(b, pb);
    const nonzeroBytes = dataA.reduce((count, byte) => count + (byte === 0 ? 0 : 1), 0);
    expect(nonzeroBytes, 'exported PCM must carry signal').toBeGreaterThan(0);
    expect(dataA.equals(dataB), 'repeatable export PCM must be byte-identical').toBe(true);
    expect(a.equals(b), 'repeatable export files must be byte-identical').toBe(true);
}

function buildToneWav(frequency: number, amplitude: number): Buffer {
    const sampleRate = 44_100;
    const samples = Math.floor(sampleRate * TONE_SECONDS);
    const dataSize = samples * 2;
    const buffer = Buffer.alloc(44 + dataSize);
    buffer.write('RIFF', 0);
    buffer.writeUInt32LE(36 + dataSize, 4);
    buffer.write('WAVE', 8);
    buffer.write('fmt ', 12);
    buffer.writeUInt32LE(16, 16);
    buffer.writeUInt16LE(1, 20);
    buffer.writeUInt16LE(1, 22);
    buffer.writeUInt32LE(sampleRate, 24);
    buffer.writeUInt32LE(sampleRate * 2, 28);
    buffer.writeUInt16LE(2, 32);
    buffer.writeUInt16LE(16, 34);
    buffer.write('data', 36);
    buffer.writeUInt32LE(dataSize, 40);
    for (let index = 0; index < samples; index += 1) {
        const value =
            Math.sin((2 * Math.PI * frequency * index) / sampleRate) * amplitude +
            Math.sin((2 * Math.PI * frequency * 1.37 * index) / sampleRate) * amplitude * 0.21;
        buffer.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(value))), 44 + index * 2);
    }
    return buffer;
}

/** Add an audio track and import one generated 44.1 kHz mono WAV clip onto it. */
async function importToneOnNewTrack(
    page: Page,
    expectedTrackCount: number,
    label: string,
    frequency: number,
    amplitude: number
): Promise<void> {
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modifier}+k`);
    const paletteInput = page.getByTestId('command-palette-input');
    await paletteInput.fill('Add Audio Track');
    await page.getByRole('option', { name: 'Add Audio Track' }).waitFor({ state: 'visible' });
    await paletteInput.press('Enter');

    const trackList = page.getByRole('grid', { name: /Track list/i }).first();
    await expect.poll(() => trackList.getByRole('row').count()).toBe(expectedTrackCount);
    await trackList.getByRole('row').last().click({ button: 'right' });
    await page.getByRole('menu').waitFor({ state: 'visible' });
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /Import Audio/i }).click();
    const fileChooser = await chooser;
    await fileChooser.setFiles({
        name: `${label}.wav`,
        mimeType: 'audio/wav',
        buffer: buildToneWav(frequency, amplitude),
    });

    const timeline = page.getByLabel('Timeline editor surface');
    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await expect(async () => {
        await timeline.click({ position: { x: 30, y: 20 } });
        await expect(inspector.getByText(/Clip Gain|Trim Start/i).first()).toBeVisible({ timeout: 1000 });
    }).toPass({ timeout: 15_000 });
}

async function openExportDialog(page: Page): Promise<Locator> {
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modifier}+Shift+E`);
    const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
    await expect(dialog).toBeVisible();
    return dialog;
}

async function configureExport(dialog: Locator, options: { bitDepth: BitDepth; dither: Dither }): Promise<void> {
    await expect(dialog.getByTestId('export-format-wav')).toHaveAttribute('aria-checked', 'true');
    await expect(dialog.getByRole('checkbox', { name: 'MP3 Lossy crust', exact: true })).toHaveAttribute(
        'aria-checked',
        'false'
    );
    await expect(dialog.getByRole('checkbox', { name: /FLAC/i })).toHaveAttribute('aria-checked', 'false');
    await expect(dialog.getByRole('radio', { name: 'Whole project' })).toBeChecked();
    await dialog.getByRole('button', { name: '44.1k', exact: true }).click();
    await dialog.getByRole('button', { name: `${options.bitDepth}-bit`, exact: true }).click();
    await dialog.getByRole('button', { name: 'As mixed', exact: true }).click();
    if (options.bitDepth === 24) {
        await dialog.getByRole('button', { name: options.dither, exact: true }).click();
    }
    await dialog.getByLabel('Auto-detect').setChecked(false);
    await dialog.getByLabel('Tail seconds').fill('0');
    await expect(dialog.getByLabel('Tail seconds')).toHaveValue('0');
}

async function exportMixdown(page: Page, path: string, options: { bitDepth: BitDepth; dither: Dither }): Promise<void> {
    const capture = await installFilePickerCapture(page, path);
    try {
        const dialog = await openExportDialog(page);
        await configureExport(dialog, options);
        await dialog.getByRole('button', { name: 'Export mixdown' }).click();

        const completion = dialog.getByText(/Export complete/);
        const refusal = dialog.getByText(/Export failed/);
        await expect
            .poll(async () => (await completion.isVisible()) || (await refusal.isVisible()), {
                timeout: EXPORT_COMPLETION_TIMEOUT_MS,
            })
            .toBe(true);
        await expect(refusal).toBeHidden();
        await expect(completion).toBeVisible();
        await capture.waitForClose();
        await dialog.getByRole('button', { name: 'Close' }).first().click();
        await expect(dialog).toBeHidden();
    } finally {
        await capture.dispose();
    }
}

test.describe('repeatable offline mixdown PCM', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('four distinct tracks export twice to byte-identical 24-bit and 32-bit float WAVs', async ({
        page,
    }, testInfo) => {
        test.setTimeout(1_200_000);
        await importToneOnNewTrack(page, 1, 'kick', 110, 12000);
        await importToneOnNewTrack(page, 2, 'perc', 257, 9000);
        await importToneOnNewTrack(page, 3, 'bass', 73, 14000);
        await importToneOnNewTrack(page, 4, 'chords', 392, 7000);

        await exportMixdown(page, testInfo.outputPath('four-distinct-24-a.wav'), {
            bitDepth: 24,
            dither: 'Repeatable',
        });
        await exportMixdown(page, testInfo.outputPath('four-distinct-24-b.wav'), {
            bitDepth: 24,
            dither: 'Repeatable',
        });
        await expectRepeatablePcm(
            testInfo.outputPath('four-distinct-24-a.wav'),
            testInfo.outputPath('four-distinct-24-b.wav'),
            24
        );

        await exportMixdown(page, testInfo.outputPath('four-distinct-32-a.wav'), {
            bitDepth: 32,
            dither: 'Off',
        });
        await exportMixdown(page, testInfo.outputPath('four-distinct-32-b.wav'), {
            bitDepth: 32,
            dither: 'Off',
        });
        await expectRepeatablePcm(
            testInfo.outputPath('four-distinct-32-a.wav'),
            testInfo.outputPath('four-distinct-32-b.wav'),
            32
        );
    });

    test('a single-track mixdown stays repeatable and carries audible signal', async ({ page }, testInfo) => {
        test.setTimeout(600_000);
        await importToneOnNewTrack(page, 1, 'alone', 440, 12000);

        await exportMixdown(page, testInfo.outputPath('single-track-24-a.wav'), {
            bitDepth: 24,
            dither: 'Repeatable',
        });
        await exportMixdown(page, testInfo.outputPath('single-track-24-b.wav'), {
            bitDepth: 24,
            dither: 'Repeatable',
        });
        await expectRepeatablePcm(
            testInfo.outputPath('single-track-24-a.wav'),
            testInfo.outputPath('single-track-24-b.wav'),
            24
        );
    });
});
