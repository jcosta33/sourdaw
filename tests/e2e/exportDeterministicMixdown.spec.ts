import { readFile } from 'node:fs/promises';
import { env } from 'node:process';

import { type Locator, type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const EXPORT_COMPLETION_TIMEOUT_MS = 300_000;
const HYDRATION_ENTRY = isBuiltE2eShardRun(env)
    ? '/e2e/persisted-hydration.js'
    : '/tests/e2e/persistedHydrationEntry.ts';
type HydrationEntry = typeof import('./persistedHydrationEntry');

type BitDepth = 16 | 24 | 32;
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
    amplitude: number,
    wav = buildToneWav(frequency, amplitude)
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
        buffer: wav,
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

async function configureExport(
    dialog: Locator,
    options: { bitDepth: BitDepth; dither: Dither; sampleRate?: 44_100 | 48_000 }
): Promise<void> {
    await expect(dialog.getByTestId('export-format-wav')).toHaveAttribute('aria-checked', 'true');
    await expect(dialog.getByRole('checkbox', { name: 'MP3 Lossy crust', exact: true })).toHaveAttribute(
        'aria-checked',
        'false'
    );
    await expect(dialog.getByRole('checkbox', { name: /FLAC/i })).toHaveAttribute('aria-checked', 'false');
    await expect(dialog.getByRole('radio', { name: 'Whole project' })).toBeChecked();
    await dialog.getByRole('button', { name: options.sampleRate === 48_000 ? '48.0k' : '44.1k', exact: true }).click();
    await dialog.getByRole('button', { name: `${options.bitDepth}-bit`, exact: true }).click();
    await dialog.getByRole('button', { name: 'As mixed', exact: true }).click();
    if (options.bitDepth !== 32) {
        await dialog.getByRole('button', { name: options.dither, exact: true }).click();
    }
    await dialog.getByLabel('Auto-detect').setChecked(false);
    await dialog.getByLabel('Tail seconds').fill('0');
    await expect(dialog.getByLabel('Tail seconds')).toHaveValue('0');
}

async function exportMixdown(
    page: Page,
    path: string,
    options: { bitDepth: BitDepth; dither: Dither; sampleRate?: 44_100 | 48_000 }
): Promise<void> {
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

    test('PCM16 stereo import exports every sample exactly at unity', async ({ page }, testInfo) => {
        test.setTimeout(600_000);
        const frames = 96_000;
        const dataLength = frames * 4;
        const source = Buffer.alloc(44 + dataLength);
        source.write('RIFF', 0);
        source.writeUInt32LE(36 + dataLength, 4);
        source.write('WAVEfmt ', 8);
        source.writeUInt32LE(16, 16);
        source.writeUInt16LE(1, 20);
        source.writeUInt16LE(2, 22);
        source.writeUInt32LE(48_000, 24);
        source.writeUInt32LE(48_000 * 4, 28);
        source.writeUInt16LE(4, 32);
        source.writeUInt16LE(16, 34);
        source.write('data', 36);
        source.writeUInt32LE(dataLength, 40);
        // Silence keeps the clip's normal anti-click fades outside the coded ramp.
        for (let code = 0; code < 65_536; code += 1) {
            const frame = code + 1_024;
            source.writeInt16LE(code - 32_768, 44 + frame * 4);
            source.writeInt16LE(32_767 - code, 46 + frame * 4);
        }

        await importToneOnNewTrack(page, 1, 'all-codes', 0, 0, source);
        const imported = await page.evaluate(async (entry) => {
            const { arrangement, audio }: HydrationEntry = await import(entry);
            const clips = arrangement.trackStore.value?.tracks.flatMap((track) => track.clips) ?? [];
            const id = clips[0]?.audioBufferId;
            const buffer = id ? audio.getCachedAudioBuffer({ bufferId: id }) : undefined;
            if (!buffer) {
                throw new Error('Imported audio buffer is missing');
            }
            return {
                channels: buffer.numberOfChannels,
                rate: buffer.sampleRate,
                length: buffer.length,
                samples: [0, 1_024, 53_792, 66_559, 95_999].map((frame) => [
                    buffer.getChannelData(0)[frame],
                    buffer.getChannelData(1)[frame],
                ]),
            };
        }, HYDRATION_ENTRY);
        expect(imported).toEqual({
            channels: 2,
            rate: 48_000,
            length: frames,
            samples: [0, 1_024, 53_792, 66_559, 95_999].map((frame) => [
                source.readInt16LE(44 + frame * 4) / 32_768,
                source.readInt16LE(46 + frame * 4) / 32_768,
            ]),
        });
        const dock = page.getByRole('button', { name: 'Toggle bottom dock' });
        if ((await dock.getAttribute('aria-pressed')) !== 'true') {
            await dock.click();
        }
        const mixerTab = page
            .getByRole('tablist', { name: 'Bottom dock' })
            .getByRole('tab', { name: 'Mixer', exact: true });
        await mixerTab.click({ timeout: 15_000 });
        const mixer = page.getByRole('region', { name: 'Mixer panel' });
        await expect(mixer).toBeVisible({ timeout: 15_000 });
        const trackGain = mixer
            .getByRole('row', { name: 'Audio 1 channel' })
            .getByRole('slider', { name: 'Audio 1 gain' });
        const masterGain = page.getByTestId('master-gain').getByRole('slider', { name: 'Master gain' });
        for (const [slider, title] of [
            [trackGain, 'Track'],
            [masterGain, 'Master'],
        ] as const) {
            await slider.locator('[data-role="fader-cap"]').click({ button: 'right', timeout: 15_000 });
            await page.getByRole('menuitem', { name: 'Enter Value' }).click();
            const prompt = page.getByRole('dialog', { name: `Enter ${title} Gain` });
            await prompt.getByRole('textbox', { name: `Enter ${title} Gain` }).fill('0 dB');
            await prompt.getByRole('button', { name: 'Set Gain' }).click();
            await expect(slider).toHaveAttribute('aria-valuenow', '1');
        }
        await page.getByRole('button', { name: 'Track options', exact: true }).click();
        await page.getByRole('menuitem', { name: 'Select master track' }).click();
        const inspectorGain = page.getByTestId('inspector-track-gain').getByRole('slider');
        await inspectorGain.dblclick();
        await inspectorGain.getByRole('textbox').fill('100');
        await inspectorGain.getByRole('textbox').press('Enter');
        await expect(inspectorGain).toHaveAttribute('aria-valuenow', '100');
        const outputPath = testInfo.outputPath('pcm16-roundtrip.wav');
        await exportMixdown(page, outputPath, { bitDepth: 16, dither: 'Off', sampleRate: 48_000 });
        const output = await readFile(outputPath);
        const wav = parseWav(output);
        expect(wav).toMatchObject({ audioFormat: 1, bitDepth: 16, channels: 2, sampleRate: 48_000, dataLength });
        const actual = pcmData(output, wav);
        const expected = source.subarray(44);
        const firstMismatch = expected.findIndex((value, index) => actual[index] !== value);
        expect(
            firstMismatch,
            `first mismatched byte ${firstMismatch}; expected ${expected[firstMismatch]}, actual ${actual[firstMismatch]}`
        ).toBe(-1);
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
