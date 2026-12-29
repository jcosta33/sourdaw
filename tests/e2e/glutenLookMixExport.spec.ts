import { readFile } from 'node:fs/promises';
import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
const SAMPLE_RATE = 48_000;

async function exportWav(page: Page, path: string): Promise<Float32Array[]> {
    const capture = await installFilePickerCapture(page, path);
    try {
        const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
        await page.keyboard.press(`${modifier}+Shift+E`);
        const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByTestId('export-format-wav')).toHaveAttribute('aria-checked', 'true');
        await expect(dialog.getByRole('radio', { name: 'Whole project' })).toBeChecked();
        await dialog.getByRole('button', { name: '48.0k', exact: true }).click();
        await dialog.getByRole('button', { name: '32-bit', exact: true }).click();
        await dialog.getByRole('button', { name: 'As mixed', exact: true }).click();
        await dialog.getByLabel('Auto-detect').setChecked(false);
        await dialog.getByLabel('Tail seconds').fill('0');
        await dialog.getByRole('button', { name: 'Export mixdown' }).click();
        const complete = dialog.getByText(/Export complete/);
        const failed = dialog.getByText(/Export failed/);
        await expect
            .poll(async () => (await complete.isVisible()) || (await failed.isVisible()), { timeout: 300_000 })
            .toBe(true);
        await expect(failed).toBeHidden();
        await expect(complete).toBeVisible();
        await capture.waitForClose();
        await dialog.getByRole('button', { name: 'Close' }).first().click();
        await expect(dialog).toBeHidden();
    } finally {
        await capture.dispose();
    }

    const bytes = await readFile(path);
    expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
    expect(bytes.toString('ascii', 8, 12)).toBe('WAVE');
    let offset = 12;
    let format = 0;
    let channels = 0;
    let rate = 0;
    let bits = 0;
    while (offset + 8 <= bytes.length) {
        const name = bytes.toString('ascii', offset, offset + 4);
        const size = bytes.readUInt32LE(offset + 4);
        const start = offset + 8;
        if (name === 'fmt ') {
            format = bytes.readUInt16LE(start);
            channels = bytes.readUInt16LE(start + 2);
            rate = bytes.readUInt32LE(start + 4);
            bits = bytes.readUInt16LE(start + 14);
        }
        if (name === 'data') {
            expect({ format, channels, rate, bits }).toEqual({ format: 3, channels: 2, rate: SAMPLE_RATE, bits: 32 });
            expect(size).toBeGreaterThan(0);
            expect(size % 8).toBe(0);
            expect(start + size).toBeLessThanOrEqual(bytes.length);
            const samples = [new Float32Array(size / 8), new Float32Array(size / 8)];
            for (let frame = 0; frame < size / 8; frame++) {
                samples[0]![frame] = bytes.readFloatLE(start + frame * 8);
                samples[1]![frame] = bytes.readFloatLE(start + frame * 8 + 4);
            }
            return samples;
        }
        offset = start + size + (size % 2);
    }
    throw new Error('Exported WAV has no PCM data');
}

test('Gluten dry, parallel and wet WAVs retain the compensated timeline at 10 ms lookahead', async ({
    page,
}, testInfo) => {
    test.setTimeout(1_200_000);
    await setupWorkspace(page);
    await launch_new_project(page);

    const { deviceId, trackId } = await page.evaluate(
        async ({ entry, rate }) => {
            const { arrangement, audio, command, crdt }: typeof import('./persistedHydrationEntry') =
                await import(entry);
            const trackId = crypto.randomUUID();
            const deviceId = crypto.randomUUID();
            await command.executeAppAction({
                type: 'addTrack',
                payload: { id: trackId, name: 'Gluten probe', kind: 'audio' },
            });
            const probe = new AudioBuffer({ numberOfChannels: 2, length: rate, sampleRate: rate });
            for (let channel = 0; channel < 2; channel++) {
                const samples = probe.getChannelData(channel);
                for (let frame = rate / 4; frame < (rate * 3) / 4; frame++) {
                    const t = (frame - rate / 4) / rate;
                    const envelope = Math.min(1, t * 100, (0.5 - t) * 100);
                    samples[frame] =
                        0.3 *
                        (t < 0.25 ? 1 : 0.08) *
                        (channel === 0 ? 1 : 0.7) *
                        envelope *
                        (Math.sin(2 * Math.PI * (channel === 0 ? 431 : 617) * t) +
                            0.3 * Math.sin(2 * Math.PI * 997 * t));
                }
            }
            const audioBufferId = audio.cacheAudioBuffer({ buffer: probe });
            await command.executeAppAction({
                type: 'addClip',
                payload: { trackId, name: 'Stereo probe', startBeat: 0, endBeat: 2, type: 'audio', audioBufferId },
            });
            await command.executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
            if (!arrangement.trackStore.value?.tracks.some((track) => track.id === trackId)) {
                throw new Error('Probe track was not committed');
            }
            await command.executeAppAction({ type: 'addDevice', payload: { trackId, deviceId, deviceType: 'gluten' } });
            for (const [paramId, value] of Object.entries({
                topology: 0,
                vcaType: 0,
                autoMakeup: 0,
                autoRelease: 0,
                threshold: -30,
                ratio: 4,
                attack: 1,
                release: 25,
                knee: 0,
                makeup: 0,
                lookahead: 0,
                mix: 0,
            })) {
                await command.executeAppAction({
                    type: 'setDeviceParameter',
                    payload: { deviceId, paramId, value, automationRecordingPolicy: 'suppressed' },
                });
            }
            await command.executeAppAction({ type: 'bypassDevice', payload: { deviceId, bypassed: true } });
            crdt.settlePendingProjectWritesAndCaptureRevision();
            return { deviceId, trackId };
        },
        { entry: ENTRY, rate: SAMPLE_RATE }
    );

    async function setMix(mix: number) {
        await page.evaluate(
            async ({ entry, deviceId, mix }) => {
                const { command, crdt }: typeof import('./persistedHydrationEntry') = await import(entry);
                await command.executeAppAction({
                    type: 'setDeviceParameter',
                    payload: { deviceId, paramId: 'mix', value: mix, automationRecordingPolicy: 'suppressed' },
                });
                crdt.settlePendingProjectWritesAndCaptureRevision();
            },
            { entry: ENTRY, deviceId, mix }
        );
    }

    const baseline = await exportWav(page, testInfo.outputPath('bypassed.wav'));
    await page.evaluate(
        async ({ entry, deviceId }) => {
            const { command, crdt }: typeof import('./persistedHydrationEntry') = await import(entry);
            await command.executeAppAction({ type: 'bypassDevice', payload: { deviceId, bypassed: false } });
            crdt.settlePendingProjectWritesAndCaptureRevision();
        },
        { entry: ENTRY, deviceId }
    );
    await page.getByTestId('transport-play').click();
    try {
        async function expectLatency(expectedMs: number) {
            await expect
                .poll(
                    () =>
                        page.evaluate(
                            async ({ entry, trackId }) => {
                                const { audio }: typeof import('./persistedHydrationEntry') = await import(entry);
                                return audio.getLatencyReport().tracks.find((track) => track.trackId === trackId)
                                    ?.deviceLatencyMs;
                            },
                            { entry: ENTRY, trackId }
                        ),
                    { timeout: 30_000 }
                )
                .toBeCloseTo(expectedMs, 1);
        }

        await expectLatency(0);
        await page.evaluate(
            async ({ entry, deviceId }) => {
                const { command, crdt }: typeof import('./persistedHydrationEntry') = await import(entry);
                await command.executeAppAction({
                    type: 'setDeviceParameter',
                    payload: { deviceId, paramId: 'lookahead', value: 10, automationRecordingPolicy: 'suppressed' },
                });
                crdt.settlePendingProjectWritesAndCaptureRevision();
            },
            { entry: ENTRY, deviceId }
        );
        await expectLatency(10);
    } finally {
        await page.getByTestId('transport-play').click();
    }

    const dry = await exportWav(page, testInfo.outputPath('dry.wav'));
    await setMix(0.5);
    const mixed = await exportWav(page, testInfo.outputPath('mixed.wav'));
    await setMix(1);
    const wet = await exportWav(page, testInfo.outputPath('wet.wav'));

    expect(dry[0]!.length).toBe(baseline[0]!.length);
    expect(dry[0]!.length).toBe(wet[0]!.length);
    expect(mixed[0]!.length).toBe(wet[0]!.length);
    const energies: number[] = [];
    for (let channel = 0; channel < 2; channel++) {
        let dryEnergy = 0;
        let wetEnergy = 0;
        let mixedError = 0;
        let highDryEnergy = 0;
        let highWetEnergy = 0;
        let lowDryEnergy = 0;
        let lowWetEnergy = 0;
        let highCross = 0;
        let lowCross = 0;
        let timelineError = 0;
        for (let frame = 0; frame < dry[channel]!.length; frame++) {
            const d = dry[channel]![frame]!;
            const w = wet[channel]![frame]!;
            const m = mixed[channel]![frame]!;
            dryEnergy += d * d;
            wetEnergy += w * w;
            mixedError += (m - (d + w) * 0.5) ** 2;
            const time = frame / SAMPLE_RATE;
            if (time > 0.38 && time < 0.45) {
                highCross += d * w;
                highDryEnergy += d * d;
                highWetEnergy += w * w;
            }
            if (time > 0.65 && time < 0.70) {
                lowCross += d * w;
                lowDryEnergy += d * d;
                lowWetEnergy += w * w;
            }
            timelineError += (d - baseline[channel]![frame]!) ** 2;
        }
        expect(dryEnergy).toBeGreaterThan(1);
        expect(wetEnergy).toBeGreaterThan(0.1);
        expect(Math.sqrt(timelineError / dryEnergy)).toBeLessThan(0.04);
        expect(highDryEnergy).toBeGreaterThan(0.1);
        expect(lowDryEnergy).toBeGreaterThan(0.001);
        expect(Math.sqrt(highWetEnergy / highDryEnergy)).toBeLessThan(0.7);
        expect(Math.sqrt(lowWetEnergy / lowDryEnergy)).toBeGreaterThan(0.85);
        expect(highCross / Math.sqrt(highDryEnergy * highWetEnergy)).toBeGreaterThan(0.98);
        expect(lowCross / Math.sqrt(lowDryEnergy * lowWetEnergy)).toBeGreaterThan(0.98);
        expect(Math.sqrt(mixedError / wetEnergy)).toBeLessThan(0.02);
        energies.push(dryEnergy);
    }
    expect(Math.abs(energies[0]! - energies[1]!)).toBeGreaterThan(0.1);
});
