import { readFile } from 'node:fs/promises';
import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';
import { readWav, writeWav } from '../../scripts/listening/readWav';

import { expect, test } from './e2eTest';
import { launch_new_project, open_timeline_clips, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const SOURCE_RATE = 96_000;
const PILOT_HZ = 1_000;
const RIGHT_PILOT_HZ = 3_000;
const STOPBAND_HZ = 23_000;
const FOLDED_HZ = 21_100;
const SOURCE_NAME = 'mixed-rate-stereo';
const HYDRATION_ENTRY = isBuiltE2eShardRun(env)
    ? '/e2e/persisted-hydration.js'
    : '/tests/e2e/persistedHydrationEntry.ts';

function sourceWav(): Buffer {
    const left = new Float32Array(SOURCE_RATE);
    const right = new Float32Array(SOURCE_RATE);
    for (let frame = 0; frame < SOURCE_RATE; frame += 1) {
        const phase = (2 * Math.PI * frame) / SOURCE_RATE;
        left[frame] =
            0.16 * Math.sin(PILOT_HZ * phase) +
            0.12 * Math.sin(30_000 * phase) +
            0.12 * Math.sin(STOPBAND_HZ * phase);
        right[frame] = 0.11 * Math.sin(RIGHT_PILOT_HZ * phase);
    }
    return Buffer.from(writeWav({ sampleRate: SOURCE_RATE, channels: [left, right], format: 'float32' }));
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
    await fileChooser.setFiles({ name: `${SOURCE_NAME}.wav`, mimeType: 'audio/wav', buffer: sourceWav() });

    await open_timeline_clips(page);
    const clips = page.getByRole('listbox', { name: 'Timeline clips' });
    await expect(clips.getByRole('option')).toHaveCount(1);
    await expect(
        clips.getByRole('option', {
            name: `${SOURCE_NAME}, Audio 1, audio clip, start beat 0, end beat 2`,
            exact: true,
        })
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(clips).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Playback options' })).toHaveCount(0);
}

async function exportWav(page: Page, path: string, sampleRate: 48_000 | 44_100): Promise<ReturnType<typeof readWav>> {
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
        await dialog.getByLabel('Output channels', { exact: true }).selectOption('2');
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
        expect(capture.pickerCount()).toBe(1);
        expect(capture.writableCount()).toBe(1);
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
    expect(wav.channels).toHaveLength(2);
    expect(wav.length).toBe(sampleRate);
    return wav;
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

async function readImportedPcm(page: Page) {
    return page.evaluate(
        async ({ entryPath, name }) => {
            const { arrangement, audio }: typeof import('./persistedHydrationEntry') = await import(entryPath);
            const clips = arrangement.trackStore.value?.tracks.flatMap((track) => track.clips) ?? [];
            const matching = clips.filter((clip) => clip.name === name && clip.type === 'audio');
            if (matching.length !== 1 || clips.length !== 1) {
                throw new Error(`Expected one imported audio clip, found ${matching.length} of ${clips.length}`);
            }
            const clip = matching[0];
            if (!clip.audioBufferId) {
                throw new Error('Imported clip has no buffer identity');
            }
            const buffer = audio.getCachedAudioBuffer({ bufferId: clip.audioBufferId });
            if (!buffer) {
                throw new Error(`Imported clip ${clip.id} has no resident PCM`);
            }
            return {
                clipId: clip.id,
                bufferId: clip.audioBufferId,
                sampleRate: buffer.sampleRate,
                length: buffer.length,
                channels: Array.from({ length: buffer.numberOfChannels }, (_, channel) =>
                    Array.from(buffer.getChannelData(channel))
                ),
            };
        },
        { entryPath: HYDRATION_ENTRY, name: SOURCE_NAME }
    );
}

function stereoBins(wav: ReturnType<typeof readWav>) {
    return wav.channels.map((channel) => ({
        leftPilot: amplitude(channel, wav.sampleRate, PILOT_HZ),
        rightPilot: amplitude(channel, wav.sampleRate, RIGHT_PILOT_HZ),
        ingressFold: amplitude(channel, wav.sampleRate, 18_000),
        deliverySource: amplitude(channel, wav.sampleRate, STOPBAND_HZ),
        deliveryFold: amplitude(channel, wav.sampleRate, FOLDED_HZ),
    }));
}

function relativeDb(value: number, reference: number): number {
    return 20 * Math.log10(value / reference);
}

function expectStereoIdentity(bins: ReturnType<typeof stereoBins>, label: string): void {
    expect(bins, `${label}: stereo channels`).toHaveLength(2);
    expect(bins[0].leftPilot, `${label}: left pilot`).toBeGreaterThan(0.04);
    expect(bins[1].rightPilot, `${label}: right pilot`).toBeGreaterThan(0.025);
    expect(relativeDb(bins[0].rightPilot, bins[1].rightPilot), `${label}: right to left crosstalk, dB`).toBeLessThan(-90);
    expect(relativeDb(bins[1].leftPilot, bins[0].leftPilot), `${label}: left to right crosstalk, dB`).toBeLessThan(-90);
}

test('mixed-rate stereo import rejects ingress alias and delivered WAV rejects the destination fold', async ({
    page,
}, testInfo) => {
    test.setTimeout(720_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await importSource(page);

    const imported = await readImportedPcm(page);
    const importedBins = stereoBins({
        ...imported,
        channels: imported.channels.map((channel) => Float32Array.from(channel)),
    });
    await testInfo.attach('imported-working-pcm-bins', {
        contentType: 'application/json',
        body: JSON.stringify({
            clipId: imported.clipId,
            bufferId: imported.bufferId,
            sampleRate: imported.sampleRate,
            frames: imported.length,
            windowSeconds: [0.1, 0.9],
            bins: importedBins,
        }),
    });
    expect(imported.sampleRate, 'imported working PCM rate').toBe(48_000);
    expect(imported.length, 'imported working PCM frames').toBe(48_000);
    expectStereoIdentity(importedBins, 'imported working PCM');
    expect(Math.abs(relativeDb(importedBins[0].leftPilot, 0.16)), 'import left pilot error, dB').toBeLessThanOrEqual(0.1);
    expect(Math.abs(relativeDb(importedBins[1].rightPilot, 0.11)), 'import right pilot error, dB').toBeLessThanOrEqual(0.1);
    expect(
        relativeDb(importedBins[0].ingressFold, 0.12),
        'import 18 kHz fold relative to input 30 kHz, dB'
    ).toBeLessThan(-90);

    const control = await exportWav(page, testInfo.outputPath('mixed-rate-48000.wav'), 48_000);
    const delivered = await exportWav(page, testInfo.outputPath('mixed-rate-44100.wav'), 44_100);
    const controlBins = stereoBins(control);
    const deliveredBins = stereoBins(delivered);
    await testInfo.attach('delivered-wav-bins', {
        contentType: 'application/json',
        body: JSON.stringify({
            windowSeconds: [0.1, 0.9],
            control48000: controlBins,
            delivered44100: deliveredBins,
            deliveryFoldRelativeDb: relativeDb(deliveredBins[0].deliveryFold, controlBins[0].deliverySource),
        }),
    });
    expectStereoIdentity(controlBins, '48 kHz control WAV');
    expectStereoIdentity(deliveredBins, '44.1 kHz delivered WAV');
    expect(controlBins[0].deliverySource, 'actual 48 kHz export 23 kHz positive control').toBeGreaterThan(0.005);
    for (const channel of [0, 1] as const) {
        const pilot = channel === 0 ? 'leftPilot' : 'rightPilot';
        expect(
            Math.abs(relativeDb(deliveredBins[channel][pilot], controlBins[channel][pilot])),
            `channel ${channel} delivered pilot difference, dB`
        ).toBeLessThanOrEqual(0.2);
    }
    expect(
        relativeDb(deliveredBins[0].deliveryFold, controlBins[0].deliverySource),
        '44.1 kHz export 21.1 kHz fold relative to actual 48 kHz 23 kHz control, dB'
    ).toBeLessThan(-90);
});
