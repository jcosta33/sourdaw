import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const SAMPLE_RATE = 48_000;
const SOURCE_FRAMES = 192_000;
const SOURCE_HZ = 440;
// crates/daw-dsp/testdata/time_stretch/manifest.json
const SOURCE_SHA256 = '2f0f3fc39f5b0988f8b7cb1f4d78f2c35896609c7a426e2ab73baa3623c3ed55';
const RELATIVE_TOLERANCE = 0.001;
const PCM24_SCALE = 0x80_0000;
const MODIFIER = process.platform === 'darwin' ? 'Meta' : 'Control';

async function canonicalToneWav(): Promise<Buffer> {
    const source = await readFile(
        new URL('../../crates/daw-dsp/testdata/time_stretch/canonical/mono_440hz.f32le', import.meta.url)
    );
    expect(source.length).toBe(SOURCE_FRAMES * 4);
    expect(createHash('sha256').update(source).digest('hex')).toBe(SOURCE_SHA256);

    const header = Buffer.alloc(58);
    header.write('RIFF', 0);
    header.writeUInt32LE(header.length + source.length - 8, 4);
    header.write('WAVEfmt ', 8);
    header.writeUInt32LE(18, 16);
    header.writeUInt16LE(3, 20); // IEEE float, preserving the fixture's samples byte for byte.
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(SAMPLE_RATE, 24);
    header.writeUInt32LE(SAMPLE_RATE * 4, 28);
    header.writeUInt16LE(4, 32);
    header.writeUInt16LE(32, 34);
    header.write('fact', 38);
    header.writeUInt32LE(4, 42);
    header.writeUInt32LE(SOURCE_FRAMES, 46);
    header.write('data', 50);
    header.writeUInt32LE(source.length, 54);
    return Buffer.concat([header, source]);
}

async function importTone(page: Page, wav: Buffer): Promise<void> {
    await page.keyboard.press(`${MODIFIER}+K`);
    const palette = page.getByTestId('command-palette-input');
    await palette.fill('Add Audio Track');
    await page
        .getByRole('option')
        .filter({ has: page.getByText('Add Audio Track', { exact: true }) })
        .click();

    const track = page
        .getByRole('grid', { name: 'Track list', exact: true })
        .locator('[role="row"][draggable="true"]')
        .filter({ has: page.getByText('Audio 1', { exact: true }) });
    await track.click({ button: 'right', position: { x: 8, y: 8 } });
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /Import Audio/i }).click();
    await (await chooser).setFiles({ name: 'canonical-440hz.wav', mimeType: 'audio/wav', buffer: wav });
}

async function setRepitch(page: Page, rate: number): Promise<void> {
    await expect
        .poll(
            () =>
                page.evaluate(async () => {
                    const { trackStore } = await import('/src/modules/Arrangement/stores/index.ts');
                    return trackStore.value?.tracks.find((track) => track.name === 'Audio 1')?.clips.length;
                }),
            { message: 'The file chooser must commit one audio clip', timeout: 15_000 }
        )
        .toBe(1);

    const admission = await page.evaluate(async (ratio) => {
        const [{ trackStore, getWarpState }, { audioBufferCache }, { executeUserAppAction }] = await Promise.all([
            import('/src/modules/Arrangement/stores/index.ts'),
            import('/src/modules/AudioEngine/stores/index.ts'),
            import('/src/modules/Command/useCases/index.ts'),
        ]);
        const findClip = () => trackStore.value?.tracks.find((track) => track.name === 'Audio 1')?.clips[0];
        const clip = findClip();
        const buffer = clip?.audioBufferId && audioBufferCache.get(clip.audioBufferId);
        if (!clip || !buffer) {
            throw new Error('The imported clip must own a decoded audio buffer');
        }
        const samples = new Float32Array(buffer.getChannelData(0));
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', samples));
        await executeUserAppAction({ type: 'setClipStretchMode', payload: { clipId: clip.id, mode: 'repitch' } });
        await executeUserAppAction({ type: 'setClipStretchRatio', payload: { clipId: clip.id, ratio } });
        const projected = findClip();
        const warp = getWarpState(clip.id);
        return {
            id: projected?.id,
            importedId: clip.id,
            sampleRate: buffer.sampleRate,
            frames: buffer.length,
            channels: buffer.numberOfChannels,
            sha256: Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(''),
            mode: projected?.stretchMode,
            // Setting a fresh clip to unity is a no-op because its absent ratio already means 1.
            rate: projected?.stretchRatio ?? 1,
            startBeat: projected?.startBeat,
            markers: warp.markers.length,
        };
    }, rate);

    expect(admission).toEqual({
        id: admission.importedId,
        importedId: expect.any(String),
        sampleRate: SAMPLE_RATE,
        frames: SOURCE_FRAMES,
        channels: 1,
        sha256: SOURCE_SHA256,
        mode: 'repitch',
        rate,
        startBeat: 0,
        markers: 0,
    });
}

async function exportMixdown(page: Page, path: string): Promise<Buffer> {
    const capture = await installFilePickerCapture(page, path);
    try {
        await page.keyboard.press(`${MODIFIER}+Shift+E`);
        const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByTestId('export-format-wav')).toHaveAttribute('aria-checked', 'true');
        await dialog.getByRole('button', { name: '48.0k', exact: true }).click();
        await dialog.getByRole('button', { name: '24-bit', exact: true }).click();
        await dialog.getByRole('button', { name: 'As mixed', exact: true }).click();
        await dialog.getByRole('button', { name: 'Off', exact: true }).click();
        await expect(dialog.getByRole('radio', { name: 'Whole project' })).toBeChecked();
        await dialog.getByLabel('Auto-detect').uncheck();
        await dialog.getByLabel('Tail seconds').fill('1');

        await dialog.getByRole('button', { name: 'Export mixdown', exact: true }).click();
        await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeVisible({ timeout: 60_000 });
        await capture.waitForClose();
        expect(await capture.pickerFilename).toMatch(/^Sourdaw_Mixdown_\d+\.wav$/);
        const bytes = await readFile(path);
        expect(bytes.length).toBe(capture.bytesWritten());
        return bytes;
    } finally {
        await capture.dispose();
    }
}

function decodeStereoPcm24(bytes: Buffer): Float32Array[] {
    expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
    expect(bytes.readUInt32LE(4) + 8).toBe(bytes.length);
    expect(bytes.toString('ascii', 8, 12)).toBe('WAVE');
    let format: number[] | undefined;
    let data: Buffer | undefined;
    for (let chunk = 12; chunk + 8 <= bytes.length;) {
        const size = bytes.readUInt32LE(chunk + 4);
        const offset = chunk + 8;
        const end = offset + size;
        expect(end).toBeLessThanOrEqual(bytes.length);
        const tag = bytes.toString('ascii', chunk, chunk + 4);
        if (tag === 'fmt ') {
            expect(size).toBeGreaterThanOrEqual(16);
            format = [
                bytes.readUInt16LE(offset),
                bytes.readUInt16LE(offset + 2),
                bytes.readUInt32LE(offset + 4),
                bytes.readUInt16LE(offset + 14),
            ];
        }
        if (tag === 'data') {
            data = bytes.subarray(offset, end);
        }
        chunk = end + (size % 2);
    }
    expect(format).toEqual([1, 2, SAMPLE_RATE, 24]);
    if (!data || data.length === 0 || data.length % 6 !== 0) {
        throw new Error('The mixdown must contain complete stereo PCM frames');
    }
    const channels = [new Float32Array(data.length / 6), new Float32Array(data.length / 6)];
    for (const [channel, samples] of channels.entries()) {
        for (let frame = 0; frame < samples.length; frame += 1) {
            samples[frame] = data.readIntLE(frame * 6 + channel * 3, 3) / PCM24_SCALE;
        }
    }
    return channels;
}

function measureTone(samples: Float32Array): { rms: number; frequencyHz: number } {
    let firstCrossing = 0;
    let lastCrossing = 0;
    let crossings = 0;
    let power = 0;
    for (const [frame, sample] of samples.entries()) {
        power += sample * sample;
        const previous = samples[frame - 1];
        if (previous <= 0 && sample > 0) {
            // Interpolation across the sign change removes whole-sample rounding from the cycle period.
            const crossing = frame - sample / (sample - previous);
            if (crossings === 0) {
                firstCrossing = crossing;
            }
            lastCrossing = crossing;
            crossings += 1;
        }
    }
    return {
        rms: Math.sqrt(power / samples.length),
        frequencyHz: (SAMPLE_RATE * (crossings - 1)) / (lastCrossing - firstCrossing),
    };
}

function measureRepitch(samples: Float32Array, rate: number, channel: number) {
    const expectedFrames = SOURCE_FRAMES / rate;
    const expectedHz = SOURCE_HZ * rate;
    const frameTolerance = expectedFrames * RELATIVE_TOLERANCE;
    const label = `${rate}×, channel ${channel + 1}`;
    expect(samples.length, `${label}: WAV frames including requested tail`).toBeGreaterThanOrEqual(
        expectedFrames + SAMPLE_RATE * 0.75
    );

    // Two PCM24 steps clear quantization near zero while still reading inside the source's cosine fade.
    const active = (sample: number): boolean => Math.abs(sample) > 2 / PCM24_SCALE;
    const firstActive = samples.findIndex(active);
    const lastActive = samples.findLastIndex(active);
    expect(firstActive, `${label}: first audible frame`).toBeGreaterThanOrEqual(0);
    expect(firstActive, `${label}: source starts at frame zero`).toBeLessThanOrEqual(frameTolerance);
    expect(
        Math.abs(lastActive + 1 - expectedFrames),
        `${label}: PCM ends at frame ${lastActive + 1}, expected ${expectedFrames}`
    ).toBeLessThanOrEqual(frameTolerance);

    const activeFrames = lastActive - firstActive + 1;
    expect(
        Math.abs(activeFrames - expectedFrames),
        `${label}: ${activeFrames} audible frames, expected ${expectedFrames}`
    ).toBeLessThanOrEqual(frameTolerance);

    // Check contiguous quarters of the steady tone, including the body adjacent to the source fade-out.
    const settleFrames = SAMPLE_RATE / 10;
    const steadyFrames = expectedFrames - 2 * settleFrames;
    const windows = [];
    for (let index = 0; index < 4; index += 1) {
        const start = settleFrames + Math.floor((index * steadyFrames) / 4);
        const end = settleFrames + Math.floor(((index + 1) * steadyFrames) / 4);
        const tone = measureTone(samples.subarray(start, end));
        expect(tone.rms, `${label}: tone energy in frames [${start}, ${end})`).toBeGreaterThan(0.05);
        expect(
            Math.abs(tone.frequencyHz / expectedHz - 1),
            `${label}: ${tone.frequencyHz} Hz in frames [${start}, ${end}), expected ${expectedHz} Hz`
        ).toBeLessThanOrEqual(RELATIVE_TOLERANCE);
        windows.push(tone);
    }
    return { wavFrames: samples.length, firstActive, lastActive, windows };
}

for (const rate of [0.5, 1, 2]) {
    test(`renders canonical marker-free repitch at ${rate}× in Chromium Bakery`, async ({ page }, info) => {
        test.setTimeout(120_000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await importTone(page, await canonicalToneWav());
        await setRepitch(page, rate);
        const bytes = await exportMixdown(page, info.outputPath('repitch.wav'));
        const channels = decodeStereoPcm24(bytes).map((samples, channel) => measureRepitch(samples, rate, channel));
        await info.attach('repitch-pcm-measurements', {
            body: JSON.stringify({ rate, sampleRate: SAMPLE_RATE, sourceSha256: SOURCE_SHA256, channels }, null, 2),
            contentType: 'application/json',
        });
    });
}
