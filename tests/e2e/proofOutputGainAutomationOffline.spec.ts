import { readFile } from 'node:fs/promises';

import { type Page } from '@playwright/test';

import { readWav } from '../../scripts/listening/readWav';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

test('public Web Audio mixdown binds a Master Proof Output Gain lane to the exported PCM', async ({
    page,
}, testInfo) => {
    test.setTimeout(240_000);
    await setupWorkspace(page);
    await launch_new_project(page);

    const measured = await page.evaluate(
        async (urls) => {
            const command: typeof import('../../src/modules/Command/useCases') = await import(urls.command);
            const audio: typeof import('../../src/modules/AudioEngine/useCases') = await import(urls.audio);
            const automation: typeof import('../../src/modules/Automation/useCases') = await import(urls.automation);
            const { automationStore }: typeof import('../../src/modules/Automation/stores') = await import(
                urls.automationStores
            );
            const { trackStore }: typeof import('../../src/modules/Arrangement/stores') = await import(urls.tracks);
            const {
                NativeDspDeviceStrategy,
            }: typeof import('../../src/modules/AudioEngine/repositories/deviceStrategy/NativeDspDeviceStrategy') =
                await import(urls.strategy);
            if (!crossOriginIsolated || typeof OfflineAudioContext !== 'function') {
                throw new Error('The public Proof automation render requires real isolated Web Audio');
            }

            // Record the binding the scheduler resolves for the real render.
            const observedBindings: Array<{ parameterId: string; kind: string }> = [];
            const originalResolve = NativeDspDeviceStrategy.prototype.resolveOfflineAutomation;
            NativeDspDeviceStrategy.prototype.resolveOfflineAutomation = function (parameterId: string) {
                const binding = originalResolve.call(this, parameterId);
                if (binding) {
                    observedBindings.push({ parameterId, kind: binding.kind });
                }
                return binding;
            };

            try {
                const sampleRate = 48_000;
                const bpm = 120;
                const startBeat = 1;
                const durationBeats = 3;
                const beatsPerSecond = bpm / 60;
                const frameAtBeat = (beat: number): number =>
                    Math.round(((beat - startBeat) / beatsPerSecond) * sampleRate);
                const master = trackStore.value?.tracks.find((track) => track.kind === 'master');
                if (!master) {
                    throw new Error('The new project has no Master track');
                }

                const trackId = crypto.randomUUID();
                const deviceId = crypto.randomUUID();
                await command.executeAppAction({ type: 'setTempo', payload: { bpm } });
                await command.executeAppAction({
                    type: 'addTrack',
                    payload: { id: trackId, name: 'Proof output gain export', kind: 'audio' },
                });

                const source = new AudioBuffer({ numberOfChannels: 2, length: sampleRate * 3, sampleRate });
                for (let channel = 0; channel < source.numberOfChannels; channel++) {
                    const samples = source.getChannelData(channel);
                    for (let frame = 0; frame < samples.length; frame++) {
                        samples[frame] = 0.01 * Math.sin((2 * Math.PI * 220 * frame) / sampleRate);
                    }
                }
                const audioBufferId = audio.cacheAudioBuffer({ buffer: source });
                await command.executeAppAction({
                    type: 'addClip',
                    payload: {
                        trackId,
                        name: 'Deterministic tone',
                        startBeat: 0,
                        endBeat: 6,
                        type: 'audio',
                        audioBufferId,
                    },
                });
                await command.executeAppAction({
                    type: 'addDevice',
                    payload: { trackId: master.id, deviceId, deviceType: 'proof' },
                });
                await command.executeAppAction({
                    type: 'setAutomationMode',
                    payload: { trackId: master.id, mode: 'read' },
                });

                async function render(): Promise<Float32Array[]> {
                    const warnings: string[] = [];
                    const buffer = await audio.renderOffline({
                        startBeat,
                        durationBeats,
                        sampleRate,
                        tailSeconds: 0,
                        onWarning: (message: string) => warnings.push(message),
                    });
                    if (warnings.length > 0 || buffer.numberOfChannels !== 2 || buffer.sampleRate !== sampleRate) {
                        throw new Error(`The real Proof automation render was degraded: ${warnings.join('; ')}`);
                    }
                    return Array.from({ length: buffer.numberOfChannels }, (_, channel) =>
                        buffer.getChannelData(channel).slice()
                    );
                }

                function maxDifferenceInRange(
                    a: Float32Array[],
                    b: Float32Array[],
                    startFrame: number,
                    endFrame: number
                ): number {
                    let difference = 0;
                    for (let channel = 0; channel < a.length; channel++) {
                        const left = a[channel];
                        const right = b[channel];
                        for (let frame = startFrame; frame < endFrame; frame++) {
                            difference = Math.max(difference, Math.abs(left[frame] - right[frame]));
                        }
                    }
                    return difference;
                }

                function rmsOf(channels: Float32Array[], startFrame: number, endFrame: number): number {
                    let energy = 0;
                    let count = 0;
                    for (const channel of channels) {
                        for (let frame = startFrame; frame < endFrame; frame++) {
                            const value = channel[frame];
                            energy += value * value;
                            count++;
                        }
                    }
                    return Math.sqrt(energy / count);
                }

                async function setOutputGain(value: number): Promise<void> {
                    await command.executeAppAction({
                        type: 'setDeviceParameter',
                        payload: { deviceId, paramId: 'output_gain', value, automationRecordingPolicy: 'suppressed' },
                    });
                }

                const baseline = await render();

                const laneId = `proof-output-gain-automation-${crypto.randomUUID()}`;
                await command.executeAppAction({
                    type: 'addAutomationLane',
                    payload: {
                        trackId: master.id,
                        parameterId: `${deviceId}:output_gain`,
                        parameterName: 'Output Gain',
                        laneId,
                    },
                });
                const lane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
                if (!lane) {
                    throw new Error('The Proof Output Gain lane was not created');
                }
                await automation.insertAutomationLanePoints(lane, {
                    kind: 'point',
                    point: { beat: 0, value: 0, curve: 'step', tension: 0 },
                });
                automation.replaceAutomationLanePoints({
                    laneId,
                    points: [
                        { beat: 0, value: 0, curve: 'step', tension: 0 },
                        { beat: 3, value: -24, curve: 'step', tension: 0 },
                    ],
                });
                await command.executeAppAction({
                    type: 'setAutomationLaneEnabled',
                    payload: { laneId, enabled: true },
                });
                const laneRender = await render();

                await command.executeAppAction({
                    type: 'setAutomationLaneEnabled',
                    payload: { laneId, enabled: false },
                });
                const disabledRender = await render();

                // Positive control: with the lane disabled the static knob still
                // scales the same render by -24 dB.
                await setOutputGain(-24);
                const staticMinus24Render = await render();

                // With the lane read again, its 0 dB opening overrides the static
                // -24 dB knob and its later -24 dB step matches the static render.
                await command.executeAppAction({
                    type: 'setAutomationLaneEnabled',
                    payload: { laneId, enabled: true },
                });
                const laneOverridesStaticRender = await render();

                const earlyStart = frameAtBeat(1.25);
                const earlyEnd = frameAtBeat(2.75);
                const lateStart = frameAtBeat(3.5);
                const lateEnd = frameAtBeat(3.9);
                const baselineEarlyRms = rmsOf(baseline, earlyStart, earlyEnd);
                const baselineLateRms = rmsOf(baseline, lateStart, lateEnd);
                const laneEarlyRms = rmsOf(laneRender, earlyStart, earlyEnd);
                const laneLateRms = rmsOf(laneRender, lateStart, lateEnd);
                const staticLateRms = rmsOf(staticMinus24Render, lateStart, lateEnd);
                const overridesStaticEarlyRms = rmsOf(laneOverridesStaticRender, earlyStart, earlyEnd);
                const overridesStaticLateRms = rmsOf(laneOverridesStaticRender, lateStart, lateEnd);
                const disabledPeakDifference = maxDifferenceInRange(baseline, disabledRender, 0, baseline[0].length);
                const laneEarlyPeakDifference = maxDifferenceInRange(baseline, laneRender, earlyStart, earlyEnd);
                const lateDifferencePeak = maxDifferenceInRange(baseline, laneRender, lateStart, lateEnd);

                function decibels(value: number): number {
                    return 20 * Math.log10(value);
                }

                return {
                    bindingObserved: observedBindings.some(
                        (binding) => binding.parameterId === 'output_gain' && binding.kind === 'segments'
                    ),
                    observedBindingKinds: [
                        ...new Set(observedBindings.map((binding) => `${binding.parameterId}:${binding.kind}`)),
                    ],
                    frames: baseline[0]?.length,
                    channels: baseline.length,
                    finite:
                        baseline.every((channel) => channel.every(Number.isFinite)) &&
                        laneRender.every((channel) => channel.every(Number.isFinite)) &&
                        disabledRender.every((channel) => channel.every(Number.isFinite)) &&
                        staticMinus24Render.every((channel) => channel.every(Number.isFinite)) &&
                        laneOverridesStaticRender.every((channel) => channel.every(Number.isFinite)),
                    baselineEarlyRms,
                    baselineLateRms,
                    laneEarlyRms,
                    laneLateRms,
                    staticLateRms,
                    overridesStaticEarlyRms,
                    overridesStaticLateRms,
                    dropDb: decibels(laneLateRms / laneEarlyRms),
                    staticDropDb: decibels(rmsOf(staticMinus24Render, earlyStart, earlyEnd) / baselineEarlyRms),
                    staticLateLevelDifferenceDb: Math.abs(decibels(laneLateRms / staticLateRms)),
                    overridesStaticEarlyPeakDifference: maxDifferenceInRange(
                        baseline,
                        laneOverridesStaticRender,
                        earlyStart,
                        earlyEnd
                    ),
                    disabledPeakDifference,
                    laneEarlyPeakDifference,
                    lateDifferencePeak,
                };
            } finally {
                NativeDspDeviceStrategy.prototype.resolveOfflineAutomation = originalResolve;
            }
        },
        {
            command: '/src/modules/Command/useCases/index.ts',
            audio: '/src/modules/AudioEngine/useCases/index.ts',
            automation: '/src/modules/Automation/useCases/index.ts',
            automationStores: '/src/modules/Automation/stores/index.ts',
            tracks: '/src/modules/Arrangement/stores/index.ts',
            strategy: '/src/modules/AudioEngine/repositories/deviceStrategy/NativeDspDeviceStrategy.ts',
        }
    );

    await testInfo.attach('proof-output-gain-automation-metrics', {
        body: JSON.stringify(measured, null, 2),
        contentType: 'application/json',
    });
    expect(measured.bindingObserved).toBe(true);
    expect(measured.frames).toBe(72_000);
    expect(measured.channels).toBe(2);
    expect(measured.finite).toBe(true);
    expect(measured.disabledPeakDifference).toBeLessThanOrEqual(1e-6);
    expect(measured.laneEarlyPeakDifference).toBeLessThanOrEqual(1e-6);
    expect(measured.lateDifferencePeak).toBeGreaterThan(0);
    expect(measured.dropDb).toBeLessThan(-23.5);
    expect(measured.dropDb).toBeGreaterThan(-24.5);
    expect(measured.staticDropDb).toBeLessThan(-23.5);
    expect(measured.staticDropDb).toBeGreaterThan(-24.5);
    expect(measured.staticLateLevelDifferenceDb).toBeLessThan(0.25);
    expect(measured.overridesStaticEarlyPeakDifference).toBeLessThanOrEqual(1e-6);
    expect(measured.overridesStaticLateRms).toBeCloseTo(measured.staticLateRms, 2);
});

async function exportContinuousGainWav(page: Page, path: string) {
    const capture = await installFilePickerCapture(page, path);
    try {
        await page.getByTestId('project-name').click();
        await page.getByRole('menuitem', { name: /^Export Audio/ }).click();
        const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByTestId('export-format-wav')).toHaveAttribute('aria-checked', 'true');
        await expect(dialog.getByRole('radio', { name: 'Whole project' })).toBeChecked();
        await dialog.getByLabel('Output channels').selectOption('2');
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
        capture.assertHealthy();
        expect(capture.pickerCount()).toBe(1);
        expect(capture.writableCount()).toBe(1);
        expect(capture.closeCount()).toBe(1);
        expect(capture.abortCount()).toBe(0);
        expect(capture.bytesWritten()).toBeGreaterThan(0);
        await dialog.getByRole('button', { name: 'Close' }).first().click();
        await expect(dialog).toBeHidden();
    } finally {
        await capture.dispose();
    }
    return readWav(await readFile(path));
}

test('whole-project WAV follows continuous track gain automation on both stereo channels', async ({
    page,
}, testInfo) => {
    test.setTimeout(720_000);
    await setupWorkspace(page);
    await launch_new_project(page);

    const trackId = await page.evaluate(async () => {
        const commandUrl = '/src/modules/Command/useCases/index.ts';
        const audioUrl = '/src/modules/AudioEngine/useCases/index.ts';
        const trackUrl = '/src/modules/Arrangement/stores/index.ts';
        const command: typeof import('../../src/modules/Command/useCases') = await import(commandUrl);
        const audio: typeof import('../../src/modules/AudioEngine/useCases') = await import(audioUrl);
        const { trackStore }: typeof import('../../src/modules/Arrangement/stores') = await import(trackUrl);
        const trackId = crypto.randomUUID();
        await command.executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
        await command.executeAppAction({
            type: 'addTrack',
            payload: { id: trackId, name: 'Gain probe', kind: 'audio' },
        });
        const source = new AudioBuffer({ numberOfChannels: 2, length: 96_000, sampleRate: 48_000 });
        source.getChannelData(0).fill(0.25);
        source.getChannelData(1).fill(-0.125);
        const audioBufferId = audio.cacheAudioBuffer({ buffer: source });
        await command.executeAppAction({
            type: 'addClip',
            payload: { trackId, name: 'Stereo plateau', startBeat: 0, endBeat: 4, type: 'audio', audioBufferId },
        });
        const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
        if (!track) {
            throw new Error('Gain probe track was not committed');
        }
        await command.executeAppAction({
            type: 'setTrackGain',
            payload: { trackId, gain: 1, expectedGain: track.gain },
        });
        const master = trackStore.value?.tracks.find((candidate) => candidate.kind === 'master');
        if (!master) {
            throw new Error('The new project has no Master track');
        }
        await command.executeAppAction({
            type: 'setTrackGain',
            payload: { trackId: master.id, gain: 1, expectedGain: master.gain },
        });
        const committedMaster = trackStore.value?.tracks.find((candidate) => candidate.id === master.id);
        if (committedMaster?.gain !== 1) {
            throw new Error('Master track unity gain was not committed');
        }
        await command.executeAppAction({ type: 'setMasterGain', payload: { gain: 1 } });
        return trackId;
    });

    const reference = await exportContinuousGainWav(page, testInfo.outputPath('gain-reference.wav'));
    await page.evaluate(async (trackId) => {
        const commandUrl = '/src/modules/Command/useCases/index.ts';
        const automationUrl = '/src/modules/Automation/useCases/index.ts';
        const storeUrl = '/src/modules/Automation/stores/index.ts';
        const command: typeof import('../../src/modules/Command/useCases') = await import(commandUrl);
        const automation: typeof import('../../src/modules/Automation/useCases') = await import(automationUrl);
        const { automationStore }: typeof import('../../src/modules/Automation/stores') = await import(storeUrl);
        const laneId = crypto.randomUUID();
        await command.executeAppAction({ type: 'setAutomationMode', payload: { trackId, mode: 'read' } });
        await command.executeAppAction({
            type: 'addAutomationLane',
            payload: { trackId, parameterId: 'gain', parameterName: 'Volume', laneId },
        });
        const lane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
        if (!lane) {
            throw new Error('Gain automation lane was not created');
        }
        await automation.insertAutomationLanePoints(lane, {
            kind: 'point',
            point: { beat: 1, value: 0.75, curve: 'linear', tension: 0 },
        });
        await automation.insertAutomationLanePoints(lane, {
            kind: 'point',
            point: { beat: 3, value: 0.25, curve: 'linear', tension: 0 },
        });
        await command.executeAppAction({ type: 'setAutomationLaneEnabled', payload: { laneId, enabled: true } });
        const stored = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
        if (
            !stored ||
            stored.points.length !== 2 ||
            stored.points[0].beat !== 1 ||
            stored.points[0].value !== 0.75 ||
            stored.points[0].curve !== 'linear' ||
            stored.points[1].beat !== 3 ||
            stored.points[1].value !== 0.25
        ) {
            throw new Error('Gain automation points were not committed');
        }
    }, trackId);

    const automated = await exportContinuousGainWav(page, testInfo.outputPath('gain-automated.wav'));
    for (const wav of [reference, automated]) {
        expect(wav.sampleRate).toBe(48_000);
        expect(wav.length).toBe(96_000);
        expect(wav.channels).toHaveLength(2);
        expect(wav.channels.every((channel) => channel.every(Number.isFinite))).toBe(true);
    }

    const probes = [
        { frame: 12_000, gain: 0.75 },
        { frame: 24_000, gain: 0.75 },
        { frame: 36_000, gain: 0.625 },
        { frame: 48_000, gain: 0.5 },
        { frame: 60_000, gain: 0.375 },
        { frame: 72_000, gain: 0.25 },
        { frame: 84_000, gain: 0.25 },
    ];
    for (const [channel, amplitude] of [0.25, -0.125].entries()) {
        for (const { frame, gain } of probes) {
            // Float PCM and a short window tolerate sample rounding at ramp boundaries.
            for (let offset = -8; offset <= 8; offset++) {
                const sampleFrame = frame + offset;
                const dry = reference.channels[channel][sampleFrame];
                const wet = automated.channels[channel][sampleFrame];
                const referenceError = Math.abs(dry - amplitude);
                const gainError = Math.abs(wet / dry - gain);
                expect(referenceError, `reference channel ${channel}, frame ${sampleFrame}`).toBeLessThan(1e-4);
                expect(gainError, `gain channel ${channel}, frame ${sampleFrame}`).toBeLessThan(0.001);
            }
        }
    }
});
