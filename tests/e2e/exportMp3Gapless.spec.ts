import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const RATE = 48000;
const FRAMES = 24000;
const MARKER_LENGTH = 1536;
const MARKERS = [
    { start: 96, frequency: 650, sweep: 1100 },
    { start: 22272, frequency: 1450, sweep: 850 },
];

function markerSample(frame: number, marker: (typeof MARKERS)[number], channel: number): number {
    const time = frame / RATE;
    const duration = MARKER_LENGTH / RATE;
    const taper = Math.sin((Math.PI * frame) / MARKER_LENGTH) ** 2;
    const phase =
        2 * Math.PI * ((marker.frequency + channel * 130) * time + (marker.sweep * time * time) / (2 * duration));
    return Math.round(10000 * taper * Math.sin(phase));
}

function sourceWav(): Buffer {
    const bytes = Buffer.alloc(44 + FRAMES * 4);
    bytes.write('RIFF');
    bytes.writeUInt32LE(bytes.length - 8, 4);
    bytes.write('WAVEfmt ', 8);
    bytes.writeUInt32LE(16, 16);
    bytes.writeUInt16LE(1, 20);
    bytes.writeUInt16LE(2, 22);
    bytes.writeUInt32LE(RATE, 24);
    bytes.writeUInt32LE(RATE * 4, 28);
    bytes.writeUInt16LE(4, 32);
    bytes.writeUInt16LE(16, 34);
    bytes.write('data', 36);
    bytes.writeUInt32LE(FRAMES * 4, 40);
    for (const marker of MARKERS) {
        for (let frame = 0; frame < MARKER_LENGTH; frame++) {
            for (let channel = 0; channel < 2; channel++) {
                const sample = markerSample(frame, marker, channel);
                bytes.writeInt16LE(sample, 44 + ((marker.start + frame) * 2 + channel) * 2);
            }
        }
    }
    return bytes;
}

async function importSource(page: Page): Promise<void> {
    await setupWorkspace(page);
    await launch_new_project(page);
    const addTrack = page.locator('button').filter({ hasText: 'MIDI' }).filter({ hasText: 'Keys' });
    await expect(addTrack).toBeVisible();
    await addTrack.click();
    const row = page
        .getByRole('grid', { name: /Track list/i })
        .first()
        .getByRole('row')
        .first();
    await expect(row).toBeVisible();
    await row.click({ button: 'right' });
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /Import Audio/i }).click();
    await (await chooser).setFiles({ name: 'edge-markers.wav', mimeType: 'audio/wav', buffer: sourceWav() });
    await row.click({ position: { x: 8, y: 8 } });
    const dock = page.getByTestId('toggle-bottom-dock');
    if ((await dock.getAttribute('aria-pressed')) !== 'true') {
        await dock.click();
    }
    await page.getByRole('tab', { name: 'Editor', exact: true }).click();
    await expect(page.getByTestId('selected-track-clip-count')).toHaveText(/1 clip/i);
}

function expectMp3Structure(bytes: Buffer): void {
    // One Info frame precedes 22 audio frames. Removing 576 delay and 768 padding leaves 24,000 samples.
    expect(bytes.length).toBe(23 * 576);
    expect(bytes.toString('ascii', 36, 40)).toBe('Info');
    expect(bytes.readUInt32BE(40)).toBe(15);
    expect(bytes.readUInt32BE(44)).toBe(22);
    expect(bytes.readUInt32BE(48)).toBe(bytes.length);
    expect(bytes.toString('ascii', 156, 160)).toBe('LAME');
    const delay = (bytes[177] << 4) | (bytes[178] >> 4);
    const padding = ((bytes[178] & 15) << 8) | bytes[179];
    expect(delay).toBe(576);
    expect(padding).toBe(768);
    expect(22 * 1152 - delay - padding).toBe(FRAMES);

    let offset = 0;
    let frames = 0;
    while (offset < bytes.length) {
        expect(bytes[offset]).toBe(0xff);
        expect(bytes[offset + 1] & 0xfe).toBe(0xfa);
        expect(bytes[offset + 2] >> 4).toBe(11);
        expect((bytes[offset + 2] >> 2) & 3).toBe(1);
        const paddingByte = (bytes[offset + 2] >> 1) & 1;
        expect(paddingByte).toBe(0);
        offset += 576 + paddingByte;
        frames++;
    }
    expect(offset).toBe(bytes.length);
    expect(frames).toBe(23);
}

type ShippedDecoder = {
    initSync: (input: { module: Uint8Array }) => unknown;
    decode_audio_bytes: (bytes: Uint8Array) => {
        channels: number;
        sample_rate: number;
        total_frames: number;
        take_samples: () => Float32Array;
    };
};

async function decode(bytes: Buffer): Promise<Float32Array> {
    const url = pathToFileURL(resolve('public/wasm/daw-wasm-decoder/daw_wasm_decoder.js'));
    const decoder: ShippedDecoder = await import(url.href);
    decoder.initSync({ module: await readFile(new URL('daw_wasm_decoder_bg.wasm', url)) });
    const decoded = decoder.decode_audio_bytes(bytes);
    expect(decoded.channels).toBe(2);
    expect(decoded.sample_rate).toBe(RATE);
    expect(decoded.total_frames).toBe(FRAMES);
    const samples = decoded.take_samples();
    expect(samples.length).toBe(FRAMES * 2);
    return samples;
}

function expectMarker(samples: Float32Array, marker: (typeof MARKERS)[number], channel: number): void {
    const reference = Float64Array.from({ length: MARKER_LENGTH }, (_, frame) => markerSample(frame, marker, channel));
    const correlations: { shift: number; correlation: number }[] = [];
    for (let shift = -48; shift <= 48; shift++) {
        let dot = 0;
        let referenceEnergy = 0;
        let outputEnergy = 0;
        for (let frame = 0; frame < MARKER_LENGTH; frame++) {
            const output = samples[(marker.start + frame + shift) * 2 + channel];
            dot += reference[frame] * output;
            referenceEnergy += reference[frame] ** 2;
            outputEnergy += output ** 2;
        }
        correlations.push({ shift, correlation: dot / Math.sqrt(referenceEnergy * outputEnergy) });
    }
    correlations.sort((a, b) => b.correlation - a.correlation);
    const best = correlations[0];
    expect(best.correlation, 'positive correlation with the distinct tapered marker').toBeGreaterThan(0.65);
    expect(best.shift, 'codec-aligned marker position in PCM frames').toBe(0);
}

test('app MP3 save preserves exact decoded length and both edge markers', async ({ page }, info) => {
    test.setTimeout(180000);
    await importSource(page);
    const capture = await installFilePickerCapture(page, info.outputPath('gapless.mp3'));
    try {
        await page.getByTestId('project-name').click();
        await page.getByRole('menuitem', { name: /^Export Audio/ }).click();
        const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
        await expect(dialog).toBeVisible();
        await dialog.getByLabel('Auto-detect').setChecked(false);
        await dialog.getByLabel('Tail seconds').fill('0');
        await dialog.getByRole('button', { name: '48.0k', exact: true }).click();
        await dialog.getByRole('button', { name: 'As mixed', exact: true }).click();
        await dialog.getByLabel('Output channels').selectOption('2');
        await dialog.getByRole('button', { name: 'Off', exact: true }).click();
        await dialog.getByTestId('export-format-mp3').click();
        await dialog.getByTestId('export-format-wav').click();
        await dialog.getByRole('button', { name: '192k', exact: true }).click();
        await expect(dialog.getByTestId('export-format-mp3')).toHaveAttribute('aria-checked', 'true');
        await expect(dialog.getByTestId('export-format-wav')).toHaveAttribute('aria-checked', 'false');
        await dialog.getByRole('button', { name: 'Export mixdown', exact: true }).click();
        await expect(dialog.getByText(/Export complete/)).toBeVisible({ timeout: 120000 });
        await capture.waitForClose();
        expect(await capture.pickerFilename).toMatch(/\.mp3$/i);
        expect(capture.closeCount()).toBe(1);
        expect(capture.abortCount()).toBe(0);
        capture.assertHealthy();
        const bytes = await readFile(capture.path);
        expectMp3Structure(bytes);
        const samples = await decode(bytes);
        for (const marker of MARKERS) {
            for (let channel = 0; channel < 2; channel++) {
                expectMarker(samples, marker, channel);
            }
        }
        await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    } finally {
        await capture.dispose();
    }
});
