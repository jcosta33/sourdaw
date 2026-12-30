import { readFile } from 'node:fs/promises';

import { type Locator, type Page, type TestInfo } from '@playwright/test';

import { analyzePcmWav } from './analyzePcmWav';
import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

async function openMixdown(page: Page): Promise<Locator> {
    const isMac = await page.evaluate(() => navigator.platform.toUpperCase().includes('MAC'));
    await page.keyboard.press(isMac ? 'Meta+Shift+E' : 'Control+Shift+E');
    const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
    await expect(dialog.getByRole('button', { name: 'Export mixdown' })).toBeVisible();
    await dialog.getByRole('button', { name: '44.1k', exact: true }).click();
    await dialog.getByRole('button', { name: '24-bit', exact: true }).click();
    await dialog.getByRole('button', { name: 'Off', exact: true }).click();
    await dialog.getByLabel('Auto-detect').uncheck();
    await dialog.getByLabel('Tail seconds').fill('0');
    return dialog;
}

async function captureMixdown(page: Page, testInfo: TestInfo, name: string): Promise<Buffer> {
    const capture = await installFilePickerCapture(page, testInfo.outputPath(`${name}.wav`), {
        initializeCurrentFrames: true,
    });
    try {
        const dialog = await openMixdown(page);
        await dialog.getByRole('button', { name: 'Export mixdown', exact: true }).click();
        await expect.poll(() => capture.closeCount(), { timeout: 180_000 }).toBe(1);
        await capture.waitForClose();
        capture.assertHealthy();
        expect(await capture.pickerFilename).toMatch(/^Sourdaw_Mixdown_\d+\.wav$/);
        expect(capture.abortCount()).toBe(0);
        expect(capture.pickerCount()).toBe(1);
        expect(capture.writableCount()).toBe(1);
        const bytes = await readFile(capture.path);
        expect(bytes.length).toBe(capture.bytesWritten());
        await expect(dialog.getByRole('button', { name: 'Close' })).toBeVisible();
        await dialog.getByRole('button', { name: 'Close' }).click();
        await testInfo.attach(name, { path: capture.path, contentType: 'audio/wav' });
        await capture.retire();
        return bytes;
    } finally {
        await capture.dispose();
    }
}

function pcmData(bytes: Buffer): Buffer {
    let offset = 12;
    while (offset + 8 <= bytes.length) {
        const size = bytes.readUInt32LE(offset + 4);
        if (bytes.toString('ascii', offset, offset + 4) === 'data') {
            return bytes.subarray(offset + 8, offset + 8 + size);
        }
        offset += 8 + size + (size % 2);
    }
    throw new Error('Export has no PCM data');
}

function differenceRms(active: Buffer, bypassed: Buffer): number {
    const a = pcmData(active);
    const b = pcmData(bypassed);
    expect(a.length).toBe(b.length);
    expect(a.length).toBeGreaterThan(0);
    let energy = 0;
    let count = 0;
    for (let offset = 0; offset + 3 <= a.length; offset += 3) {
        const difference = (a.readIntLE(offset, 3) - b.readIntLE(offset, 3)) / 0x80_0000;
        energy += difference * difference;
        count++;
    }
    return Math.sqrt(energy / count);
}

test('Time Lead mixdown exports bounded PCM distinct from the same bypassed input', async ({ page }, testInfo) => {
    test.setTimeout(420_000);
    await setupWorkspace(page);
    await launch_new_project(page);

    const configured = await page.evaluate(async () => {
        const command = await import('/src/modules/Command/useCases/index.ts');
        const audio = await import('/src/modules/AudioEngine/useCases/index.ts');
        const grinder = await import('/src/modules/Grinder/useCases/index.ts');
        const { trackStore } = await import('/src/modules/Arrangement/stores/index.ts');
        const preset = grinder.GRINDER_PRESETS.find((entry) => entry.id === 'gr-time-lead');
        if (!preset || preset.patch.engineMode !== 'circuit' || !preset.patch.limiterEnabled) {
            throw new Error('The shipped Time Lead circuit and limiter are required');
        }

        const trackId = crypto.randomUUID();
        const deviceId = crypto.randomUUID();
        await command.executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
        await command.executeAppAction({
            type: 'addTrack',
            payload: { id: trackId, name: 'Time Lead export proof', kind: 'audio' },
        });

        const sampleRate = 44_100;
        const source = new AudioBuffer({ numberOfChannels: 2, length: sampleRate * 4, sampleRate });
        for (let channel = 0; channel < source.numberOfChannels; channel++) {
            const samples = source.getChannelData(channel);
            for (let frame = 0; frame < samples.length; frame++) {
                samples[frame] = 0.06 * Math.sin((2 * Math.PI * 220 * frame) / sampleRate);
            }
        }
        const audioBufferId = audio.cacheAudioBuffer({ buffer: source });
        await command.executeAppAction({
            type: 'addClip',
            payload: { trackId, name: 'Synthetic dry input', startBeat: 0, endBeat: 8, type: 'audio', audioBufferId },
        });
        await command.executeAppAction({ type: 'addDevice', payload: { trackId, deviceId, deviceType: 'grinder' } });
        grinder.loadGrinderPatchWithAudio(deviceId, preset.patch);
        const device = trackStore.value?.tracks
            .find((track) => track.id === trackId)
            ?.devices.find((candidate) => candidate.id === deviceId && candidate.type === 'grinder');
        if (!device) {
            throw new Error('The Time Lead Grinder is missing from the project');
        }
        return { deviceId, bypassed: device.bypassed, parameterValues: device.parameterValues };
    });
    expect(configured.bypassed).toBe(false);
    // Circuit is the first engine mode, and boolean parameters are encoded as 0 or 1.
    expect(configured.parameterValues).toMatchObject({
        engineMode: 0,
        gain: 4.2,
        bass: 5.7,
        mid: 8.9,
        master: 7.4,
        outputGain: 1.6,
        limiterEnabled: 1,
    });

    const active = await captureMixdown(page, testInfo, 'time-lead-active');
    const bypassedState = await page.evaluate(async (deviceId) => {
        const command = await import('/src/modules/Command/useCases/index.ts');
        const { trackStore } = await import('/src/modules/Arrangement/stores/index.ts');
        await command.executeAppAction({ type: 'bypassDevice', payload: { deviceId, bypassed: true } });
        return trackStore.value?.tracks.flatMap((track) => track.devices).find((device) => device.id === deviceId)
            ?.bypassed;
    }, configured.deviceId);
    expect(bypassedState).toBe(true);
    const bypassed = await captureMixdown(page, testInfo, 'time-lead-bypassed');
    const activeAnalysis = analyzePcmWav(active);
    const bypassAnalysis = analyzePcmWav(bypassed);
    const contrastRms = differenceRms(active, bypassed);
    await testInfo.attach('time-lead-export-metrics', {
        body: JSON.stringify(
            {
                active: activeAnalysis,
                bypassed: bypassAnalysis,
                activeHeadroomDb: -20 * Math.log10(activeAnalysis.samplePeak),
                bypassedHeadroomDb: -20 * Math.log10(bypassAnalysis.samplePeak),
                contrastRms,
            },
            null,
            2
        ),
        contentType: 'application/json',
    });

    for (const analysis of [activeAnalysis, bypassAnalysis]) {
        expect(analysis.audioFormat).toBe(1);
        expect(analysis.channels).toBe(2);
        expect(analysis.sampleRate).toBe(44_100);
        expect(analysis.bitsPerSample).toBe(24);
        expect(Number.isFinite(analysis.samplePeak)).toBe(true);
        expect(analysis.samplePeak).toBeGreaterThan(0);
        expect(analysis.clippedSampleCount).toBe(0);
    }
    // The shipped circuit's enabled limiter bounds its output at full scale.
    expect(activeAnalysis.samplePeak).toBeLessThan(1);
    expect(Number.isFinite(contrastRms)).toBe(true);
    expect(contrastRms).toBeGreaterThan(0);
});
