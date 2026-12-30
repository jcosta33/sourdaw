import { readFile } from 'node:fs/promises';

import { type Page } from '@playwright/test';

import { readWav, writeWav } from '../../scripts/listening/readWav';

import { expect, test } from './e2eTest';
import { launch_new_project, open_timeline_clips, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const SOURCE_RATE = 48_000;
const PILOT_HZ = 1_000;
const STOPBAND_HZ = 23_000;
const FOLDED_HZ = 21_100;

function sourceWav(): Buffer {
    const samples = new Float32Array(SOURCE_RATE);
    for (let frame = 0; frame < samples.length; frame += 1) {
        const phase = (2 * Math.PI * frame) / SOURCE_RATE;
        samples[frame] = 0.16 * Math.sin(PILOT_HZ * phase) + 0.12 * Math.sin(STOPBAND_HZ * phase);
    }
    return Buffer.from(writeWav({ sampleRate: SOURCE_RATE, channels: [samples], format: 'pcm16' }));
}

async function importSource(page: Page): Promise<void> {
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modifier}+k`);
    const palette = page.getByTestId('command-palette-input');
    await palette.fill('Add Audio Track');
    const addAudioTrack = page.getByRole('option').and(page.locator('#command-palette-option-add-audio-track'));
    await expect(addAudioTrack).toBeVisible();
    await addAudioTrack.click();

    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(tracks.getByRole('row')).toHaveCount(1);
    await tracks.getByRole('row').first().click({ button: 'right' });
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /Import Audio/i }).click();
    const fileChooser = await chooser;
    await fileChooser.setFiles({ name: 'band-limit.wav', mimeType: 'audio/wav', buffer: sourceWav() });

    await open_timeline_clips(page);
    const clips = page.getByRole('listbox', { name: 'Timeline clips' });
    await expect(clips.getByRole('option')).toHaveCount(1);
    await expect(
        clips.getByRole('option', {
            name: 'band-limit, Audio 1, audio clip, start beat 0, end beat 2',
            exact: true,
        })
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(clips).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Playback options' })).toHaveCount(0);
}

async function exportWav(page: Page, path: string, sampleRate: 48_000 | 44_100): Promise<Float32Array> {
    const capture = await installFilePickerCapture(page, path);
    try {
        await page.getByTestId('project-name').click();
        await page.getByRole('menuitem', { name: /^Export Audio/ }).click();
        const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByTestId('export-format-wav')).toHaveAttribute('aria-checked', 'true');
        await expect(dialog.getByRole('checkbox', { name: 'MP3 Lossy crust', exact: true })).toHaveAttribute(
            'aria-checked',
            'false'
        );
        await expect(dialog.getByRole('checkbox', { name: /FLAC/i })).toHaveAttribute('aria-checked', 'false');
        await expect(dialog.getByRole('checkbox', { name: /Ogg Vorbis/i })).toHaveAttribute('aria-checked', 'false');
        await expect(dialog.getByRole('checkbox', { name: /Opus/i })).toHaveAttribute('aria-checked', 'false');
        await dialog.getByRole('radio', { name: 'Whole project', exact: true }).check();
        await dialog.getByLabel('Output channels', { exact: true }).selectOption('1');
        await dialog.getByRole('button', { name: sampleRate === 48_000 ? '48.0k' : '44.1k', exact: true }).click();
        await dialog.getByRole('button', { name: '32-bit', exact: true }).click();
        await dialog.getByRole('button', { name: 'As mixed', exact: true }).click();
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

    const bytes = await readFile(path);
    expect(bytes.toString('ascii', 12, 16), 'leading WAV format chunk').toBe('fmt ');
    expect(bytes.readUInt16LE(20), 'WAV IEEE float format').toBe(3);
    expect(bytes.readUInt16LE(34), 'WAV bits per sample').toBe(32);
    const wav = readWav(bytes);
    expect(wav.sampleRate).toBe(sampleRate);
    expect(wav.channels).toHaveLength(1);
    expect(wav.length).toBe(sampleRate);
    return wav.channels[0];
}

function amplitude(samples: Float32Array, sampleRate: number, frequency: number): number {
    // The central 0.8 seconds has whole cycles at every measured bin and excludes clip-edge fades.
    const start = sampleRate / 10;
    const end = (sampleRate * 9) / 10;
    let sine = 0;
    let cosine = 0;
    for (let frame = start; frame < end; frame += 1) {
        const phase = (2 * Math.PI * frequency * frame) / sampleRate;
        sine += samples[frame] * Math.sin(phase);
        cosine += samples[frame] * Math.cos(phase);
    }
    return (2 * Math.hypot(sine, cosine)) / (end - start);
}

test('app WAV downsampling preserves the pilot and rejects the source tone above destination Nyquist', async ({
    page,
}, testInfo) => {
    test.setTimeout(720_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await importSource(page);

    const original = await exportWav(page, testInfo.outputPath('band-limit-48000.wav'), 48_000);
    const downsampled = await exportWav(page, testInfo.outputPath('band-limit-44100.wav'), 44_100);
    const originalPilot = amplitude(original, 48_000, PILOT_HZ);
    const downsampledPilot = amplitude(downsampled, 44_100, PILOT_HZ);
    const originalStopband = amplitude(original, 48_000, STOPBAND_HZ);
    const folded = amplitude(downsampled, 44_100, FOLDED_HZ);
    const pilotDifferenceDb = 20 * Math.log10(downsampledPilot / originalPilot);
    const foldedRelativeDb = 20 * Math.log10(folded / originalStopband);
    await testInfo.attach('exported-wav-band-limit-bins', {
        contentType: 'application/json',
        body: JSON.stringify({
            windowSeconds: [0.1, 0.9],
            original48000: { pilot1000Hz: originalPilot, stopband23000Hz: originalStopband },
            downsampled44100: { pilot1000Hz: downsampledPilot, folded21100Hz: folded },
            pilotDifferenceDb,
            foldedRelativeDb,
        }),
    });

    expect(originalPilot, '48 kHz export: 1 kHz pilot amplitude').toBeGreaterThan(0.04);
    expect(downsampledPilot, '44.1 kHz export: 1 kHz pilot amplitude').toBeGreaterThan(0.04);
    expect(originalStopband, '48 kHz export: 23 kHz positive control amplitude').toBeGreaterThan(0.04);
    expect(Math.abs(pilotDifferenceDb), '1 kHz passband difference between exported rates, dB').toBeLessThanOrEqual(
        0.2
    );
    expect(foldedRelativeDb, '44.1 kHz export: 21.1 kHz fold relative to 48 kHz export: 23 kHz, dB').toBeLessThan(-90);
});
