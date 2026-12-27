import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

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
                        const left = a[channel]!;
                        const right = b[channel]!;
                        for (let frame = startFrame; frame < endFrame; frame++) {
                            difference = Math.max(difference, Math.abs(left[frame]! - right[frame]!));
                        }
                    }
                    return difference;
                }

                function rmsOf(channels: Float32Array[], startFrame: number, endFrame: number): number {
                    let energy = 0;
                    let count = 0;
                    for (const channel of channels) {
                        for (let frame = startFrame; frame < endFrame; frame++) {
                            const value = channel[frame]!;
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
                const disabledPeakDifference = maxDifferenceInRange(baseline, disabledRender, 0, baseline[0]!.length);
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
