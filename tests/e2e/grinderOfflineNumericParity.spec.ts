import { chooseProjectDirectory } from './chosenProjectDirectory';
import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

test('bootstrapped Grinder automation blocks retained latency targets and preserves safe Gain edits across Recent reopen', async ({
    page,
}) => {
    test.setTimeout(120_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await chooseProjectDirectory(page);

    const seeded = await page.evaluate(async () => {
        const { executeAppAction } = await import('/src/modules/Command/useCases/index.ts');
        const { restoreAutomationLanes } = await import('/src/modules/Automation/useCases/index.ts');
        const { automationStore } = await import('/src/modules/Automation/stores/index.ts');
        const { undoHistoryStore } = await import('/src/modules/Command/stores/index.ts');
        const { saveProject, loadRecentProject, getRecentProjects } =
            await import('/src/modules/Project/useCases/index.ts');
        const trackId = crypto.randomUUID();
        const deviceId = 'grinder-automation-proof';
        await executeAppAction({ type: 'addTrack', payload: { id: trackId, name: 'Automation proof', kind: 'audio' } });
        await executeAppAction({
            type: 'addDevice',
            payload: { trackId, deviceId, deviceType: 'grinder' },
        });
        const laneCountBeforeRefusal = automationStore.value?.lanes.length ?? 0;
        const historyBeforeRefusal = undoHistoryStore.value?.past.length ?? 0;
        async function addLane(parameterId: string): Promise<string> {
            try {
                await executeAppAction({
                    type: 'addAutomationLane',
                    payload: { trackId, parameterId, parameterName: parameterId },
                });
                return 'committed';
            } catch (error) {
                return error instanceof Error ? error.message : String(error);
            }
        }
        const channelAdmission = await addLane(`${deviceId}:channel`);
        const engineModeAdmission = await addLane(`${deviceId}:engineMode`);
        const laneCountAfterRefusal = automationStore.value?.lanes.length ?? 0;
        const historyAfterRefusal = undoHistoryStore.value?.past.length ?? 0;
        const points = [
            { id: 'saved-channel-start', beat: 0, value: 0.25, curve: 'linear' as const, tension: 0 },
            { id: 'saved-channel-end', beat: 8, value: 0.75, curve: 'linear' as const, tension: 0 },
        ];
        restoreAutomationLanes([
            {
                id: 'saved-grinder-channel-lane',
                trackId,
                parameterId: `${deviceId}:channel`,
                parameterName: 'Channel',
                points,
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: 0,
                maxValue: 1,
            },
        ]);
        if (!(await saveProject({ requestFolderSelection: true }))) {
            throw new Error('Could not save the Grinder automation proof project');
        }
        const recent = getRecentProjects().at(0);
        if (!recent) {
            throw new Error('The saved Grinder automation project is not in Recent');
        }
        const loaded = await loadRecentProject(recent.key, { outgoingProject: 'discard', requireDurable: true });
        if (loaded !== 'committed') {
            throw new Error(`Recent reopen did not commit: ${loaded}`);
        }
        return {
            trackId,
            deviceId,
            points,
            laneCountBeforeRefusal,
            laneCountAfterRefusal,
            historyBeforeRefusal,
            historyAfterRefusal,
            channelAdmission,
            engineModeAdmission,
        };
    });
    expect(seeded.laneCountAfterRefusal).toBe(seeded.laneCountBeforeRefusal);
    expect(seeded.historyAfterRefusal).toBe(seeded.historyBeforeRefusal);
    expect(seeded.channelAdmission).toContain('processing latency');
    expect(seeded.engineModeAdmission).toContain('processing latency');

    const refusal = await page.evaluate(async ({ trackId }) => {
        const { insertAutomationLanePoints } = await import('/src/modules/Automation/useCases/index.ts');
        const { automationStore } = await import('/src/modules/Automation/stores/index.ts');
        const { undoHistoryStore } = await import('/src/modules/Command/stores/index.ts');
        const lane = automationStore.value?.lanes.find((candidate) => candidate.trackId === trackId);
        if (!lane) {
            throw new Error('The saved Channel lane was not restored from Recent');
        }
        const before = structuredClone(lane.points);
        const historyLength = undoHistoryStore.value?.past.length ?? 0;
        await insertAutomationLanePoints(lane, {
            kind: 'point',
            point: { beat: 4, value: 0.5, curve: 'linear', tension: 0 },
        });
        await insertAutomationLanePoints(lane, {
            kind: 'stroke',
            points: [
                { beat: 4, value: 0.4, curve: 'linear', tension: 0 },
                { beat: 5, value: 0.6, curve: 'linear', tension: 0 },
            ],
        });
        const restored = automationStore.value?.lanes.find((candidate) => candidate.id === lane.id);
        return {
            before,
            after: restored?.points,
            historyBefore: historyLength,
            historyAfter: undoHistoryStore.value?.past.length ?? 0,
            laneCount: automationStore.value?.lanes.length ?? 0,
        };
    }, seeded);
    expect(refusal.before).toEqual(seeded.points);
    expect(refusal.after).toEqual(refusal.before);
    expect(refusal.historyAfter).toBe(refusal.historyBefore);
    expect(refusal.laneCount).toBe(1);
    await expect(
        page.getByTestId('notification-toast').getByText(/Changing Grinder oversampling changes its processing latency/)
    ).toBeVisible();

    const safeGain = await page.evaluate(async ({ trackId, deviceId }) => {
        const { insertAutomationLanePoints } = await import('/src/modules/Automation/useCases/index.ts');
        const { automationStore } = await import('/src/modules/Automation/stores/index.ts');
        const { executeAppAction, undo, redo } = await import('/src/modules/Command/useCases/index.ts');
        await executeAppAction({
            type: 'addAutomationLane',
            payload: { trackId, parameterId: `${deviceId}:gain`, parameterName: 'Gain' },
        });
        const gain = automationStore.value?.lanes.find((candidate) => candidate.parameterId === `${deviceId}:gain`);
        if (!gain) {
            throw new Error('The safe Grinder Gain lane could not be created');
        }
        const gainStartingPoints = structuredClone(gain.points);
        await insertAutomationLanePoints(gain, {
            kind: 'stroke',
            points: [
                { beat: 4, value: 0.4, curve: 'linear', tension: 0 },
                { beat: 5, value: 0.6, curve: 'linear', tension: 0 },
            ],
        });
        const painted = structuredClone(
            automationStore.value?.lanes.find((candidate) => candidate.id === gain.id)?.points
        );
        await undo({ stepOverConflicts: false });
        const undone = structuredClone(
            automationStore.value?.lanes.find((candidate) => candidate.id === gain.id)?.points
        );
        await redo({ stepOverConflicts: false });
        const redone = automationStore.value?.lanes.find((candidate) => candidate.id === gain.id)?.points;
        return { painted, undone, redone, gainStartingPoints };
    }, seeded);
    expect(safeGain.painted).toHaveLength(safeGain.gainStartingPoints.length + 2);
    expect(safeGain.undone).toEqual(safeGain.gainStartingPoints);
    expect(safeGain.redone).toEqual(safeGain.painted);
});

for (const route of ['mixdown', 'stems', 'freeze', 'bounce'] as const) {
    test(`public Web Audio ${route} renders persisted Grinder numeric capture controls`, async ({ page }, testInfo) => {
        test.setTimeout(120_000);
        await setupWorkspace(page);
        await launch_new_project(page);

        const rendered = await page.evaluate(
            async (urls) => {
                const command: typeof import('../../src/modules/Command/useCases') = await import(urls.command);
                const arrangement: typeof import('../../src/modules/Arrangement/useCases') = await import(
                    urls.arrangement
                );
                const audio: typeof import('../../src/modules/AudioEngine/useCases') = await import(urls.audio);
                const stores: typeof import('../../src/modules/Arrangement/stores') = await import(urls.stores);
                if (!crossOriginIsolated || typeof OfflineAudioContext !== 'function') {
                    throw new Error('The public Grinder render requires real isolated Web Audio');
                }
                const setupAdmissions: unknown[] = [];
                const OriginalWorkletNode = AudioWorkletNode;
                window.AudioWorkletNode = class extends OriginalWorkletNode {
                    constructor(context: BaseAudioContext, name: string, options?: AudioWorkletNodeOptions) {
                        super(context, name, options);
                        if (context instanceof OfflineAudioContext && name === 'grinder-processor') {
                            this.port.addEventListener('message', (event: MessageEvent<unknown>) => {
                                const data = event.data;
                                if (
                                    data &&
                                    typeof data === 'object' &&
                                    'phase' in data &&
                                    data.phase === 'offline-grinder-setup'
                                ) {
                                    setupAdmissions.push(data);
                                }
                            });
                        }
                    }
                };
                const sampleRate = 48_000;
                const trackId = crypto.randomUUID();
                const deviceId = crypto.randomUUID();
                await command.executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
                await command.executeAppAction({
                    type: 'addTrack',
                    payload: { id: trackId, name: 'Grinder numeric export', kind: 'audio' },
                });
                const source = new AudioBuffer({ numberOfChannels: 2, length: sampleRate * 2, sampleRate });
                for (let channel = 0; channel < source.numberOfChannels; channel++) {
                    const samples = source.getChannelData(channel);
                    for (let frame = 0; frame < samples.length; frame++) {
                        samples[frame] = 0.05 * Math.sin((2 * Math.PI * 220 * frame) / sampleRate);
                    }
                }
                const audioBufferId = audio.cacheAudioBuffer({ buffer: source });
                await command.executeAppAction({
                    type: 'addClip',
                    payload: {
                        trackId,
                        name: 'Deterministic guitar input',
                        startBeat: 0,
                        endBeat: 4,
                        type: 'audio',
                        audioBufferId,
                    },
                });
                await command.executeAppAction({
                    type: 'addDevice',
                    payload: { trackId, deviceId, deviceType: 'grinder' },
                });

                async function setParam(paramId: string, value: number): Promise<void> {
                    await command.executeAppAction({
                        type: 'setDeviceParameter',
                        payload: { deviceId, paramId, value, automationRecordingPolicy: 'suppressed' },
                    });
                    if (arrangement.getEligibleDeviceParameterValues(deviceId)?.[paramId] !== value) {
                        throw new Error(`The project did not retain Grinder ${paramId}=${String(value)}`);
                    }
                }

                // Rig capture bypasses the circuit/cabinet path. After the 40 ms
                // warmup crossfade, the 15 Hz output DC blocker (crates/daw-dsp/src/grinder/engine.rs
                // output_dc_block) still carries the crossfade's untrimmed dry term, so
                // output_trim proportionality holds only once it settles.
                // No model asset or modelJson is installed by this fixture.
                const parameters = {
                    neuralEnabled: 1,
                    engineMode: 1,
                    neuralPlacement: 1,
                    neuralMix: 1,
                    neuralModelMode: 1,
                    neuralCustomTier: 0,
                    neuralCustomInputDrive: 1,
                    neuralCustomAsymmetry: 0,
                    neuralCustomContourMix: 0,
                    neuralCustomLstmBias: 0,
                    limiterEnabled: 0,
                    gateEnabled: 0,
                    fat: 0,
                    outputMix: 1,
                    cleanBlend: 0,
                };
                for (const [name, value] of Object.entries(parameters)) {
                    await setParam(name, value);
                }

                async function render(): Promise<Float32Array[]> {
                    const warnings: string[] = [];
                    const options = {
                        durationBeats: 4,
                        sampleRate,
                        tailSeconds: 0,
                        onWarning: (message: string) => warnings.push(message),
                    };
                    let buffer: AudioBuffer | null | undefined;
                    if (urls.route === 'mixdown') {
                        buffer = await audio.renderOffline(options);
                    } else if (urls.route === 'stems') {
                        buffer = (await audio.exportStems(options)).get(trackId);
                    } else {
                        const track = stores.trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
                        if (!track) {
                            throw new Error('The public subgraph render requires its persisted track');
                        }
                        // Arrangement's freeze and bounce call this public engine route.
                        // Freeze replays through the live mixer; bounce bakes the mixer.
                        let targetMixer: 'bake' | 'keepLive' = 'bake';
                        if (urls.route === 'freeze') {
                            targetMixer = 'keepLive';
                        }
                        buffer = await audio.renderTrackSubgraphOffline({
                            targetTrackId: trackId,
                            renderTracks: [track],
                            startBeat: 0,
                            endBeat: 4,
                            tailSeconds: 0,
                            targetMixer,
                            onWarning: options.onWarning,
                        });
                    }
                    if (
                        !buffer ||
                        warnings.length > 0 ||
                        buffer.numberOfChannels !== 2 ||
                        buffer.sampleRate !== sampleRate
                    ) {
                        throw new Error(`The real Grinder render was degraded: ${warnings.join('; ')}`);
                    }
                    return Array.from({ length: buffer.numberOfChannels }, (_, channel) =>
                        buffer.getChannelData(channel).slice()
                    );
                }

                await setParam('neuralCustomOutputTrim', 0.2);
                const low = await render();
                await setParam('neuralCustomOutputTrim', 1.4);
                const high = await render();
                const repeated = await render();
                const ratio = 1.4 / 0.2;
                const warmupFrames = Math.ceil(sampleRate * 0.04) + 128;
                const outputDcBlockCutoffHz = 15;
                // Wait 19 time constants (~0.202 s) for the 15 Hz DC blocker transient to decay below float32 epsilon.
                const outputDcBlockSettleFrames = Math.ceil((sampleRate * 19) / (2 * Math.PI * outputDcBlockCutoffHz));
                const steadyStateFrames = warmupFrames + outputDcBlockSettleFrames;
                let lowEnergy = 0;
                let highEnergy = 0;
                let peak = 0;
                let residual = 0;
                let repeatDifference = 0;
                let finite = true;
                for (let channel = 0; channel < low.length; channel++) {
                    const lowChannel = low[channel];
                    const highChannel = high[channel];
                    const repeatChannel = repeated[channel];
                    if (lowChannel.length !== highChannel.length || highChannel.length !== repeatChannel.length) {
                        throw new Error('Repeated public renders changed frame count');
                    }
                    for (let frame = 0; frame < lowChannel.length; frame++) {
                        const a = lowChannel[frame];
                        const b = highChannel[frame];
                        const c = repeatChannel[frame];
                        finite = finite && Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c);
                        repeatDifference = Math.max(repeatDifference, Math.abs(b - c));
                        if (frame >= steadyStateFrames) {
                            lowEnergy += a * a;
                            highEnergy += b * b;
                            peak = Math.max(peak, Math.abs(b));
                            residual = Math.max(residual, Math.abs(b - ratio * a));
                        }
                    }
                }

                await setParam('neuralModelMode', 0);
                await setParam('neuralModelSlot', 0);
                const firstBuiltin = await render();
                await setParam('neuralModelSlot', 1);
                const secondBuiltin = await render();
                let builtinDifference = 0;
                for (let channel = 0; channel < firstBuiltin.length; channel++) {
                    const first = firstBuiltin[channel];
                    const second = secondBuiltin[channel];
                    for (let frame = warmupFrames; frame < first.length; frame++) {
                        if (!Number.isFinite(first[frame]) || !Number.isFinite(second[frame])) {
                            throw new TypeError('Builtin Grinder slot rendered non-finite PCM');
                        }
                        builtinDifference = Math.max(builtinDifference, Math.abs(first[frame] - second[frame]));
                    }
                }
                function encodePcm(channels: Float32Array[]): string {
                    const bytes = new Uint8Array(channels.length * channels[0].byteLength);
                    for (const [index, channel] of channels.entries()) {
                        bytes.set(
                            new Uint8Array(channel.buffer, channel.byteOffset, channel.byteLength),
                            index * channel.byteLength
                        );
                    }
                    const chunks: string[] = [];
                    for (let start = 0; start < bytes.length; start += 8192) {
                        chunks.push(String.fromCharCode(...bytes.subarray(start, start + 8192)));
                    }
                    return btoa(chunks.join(''));
                }
                return {
                    setupAdmissions,
                    pcm: {
                        low: encodePcm(low),
                        high: encodePcm(high),
                        repeated: encodePcm(repeated),
                        firstBuiltin: encodePcm(firstBuiltin),
                        secondBuiltin: encodePcm(secondBuiltin),
                    },
                    finite,
                    lowEnergy,
                    highEnergy,
                    peak,
                    residual,
                    repeatDifference,
                    ratio,
                    builtinDifference,
                    channels: low.length,
                    frames: low[0]?.length,
                };
            },
            {
                command: '/src/modules/Command/useCases/index.ts',
                arrangement: '/src/modules/Arrangement/useCases/index.ts',
                audio: '/src/modules/AudioEngine/useCases/index.ts',
                stores: '/src/modules/Arrangement/stores/index.ts',
                route,
            }
        );

        for (const [name, pcm] of Object.entries(rendered.pcm)) {
            await testInfo.attach(`real-grinder-pcm-${name}`, {
                body: Buffer.from(pcm, 'base64'),
                contentType: 'application/octet-stream',
            });
        }
        const { pcm: _pcm, ...observations } = rendered;
        await testInfo.attach('real-grinder-pcm', {
            body: JSON.stringify({ route, ...observations }, null, 2),
            contentType: 'application/json',
        });
        expect(rendered.setupAdmissions).toHaveLength(5);
        for (const admission of rendered.setupAdmissions) {
            expect(admission).toMatchObject({
                type: 'ready',
                phase: 'offline-grinder-setup',
                schemaVersion: 1,
                sampleFrame: 0,
                target: { deviceType: 'grinder' },
            });
        }
        expect(rendered.channels).toBe(2);
        expect(rendered.frames).toBe(96_000);
        expect(rendered.finite).toBe(true);
        expect(rendered.lowEnergy).toBeGreaterThan(0);
        expect(rendered.highEnergy).toBeGreaterThan(rendered.lowEnergy);
        expect(rendered.repeatDifference).toBe(0);
        // Float32 rounding at the DSP and Web Audio copies, scaled by measured PCM.
        const float32Epsilon = 2 ** -23;
        expect(rendered.residual).toBeLessThanOrEqual(rendered.peak * float32Epsilon * 16);
        expect(rendered.builtinDifference).toBeGreaterThan(0);
    });
}

test('public Web Audio mixdown binds a Grinder gain lane to the exported PCM', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    await setupWorkspace(page);
    await launch_new_project(page);

    const measured = await page.evaluate(
        async (urls) => {
            const command: typeof import('../../src/modules/Command/useCases') = await import(urls.command);
            const audio: typeof import('../../src/modules/AudioEngine/useCases') = await import(urls.audio);
            const automation: typeof import('../../src/modules/Automation/useCases') = await import(urls.automation);
            const { automationStore }: typeof import('../../src/modules/Automation/stores') = await import(urls.stores);
            const {
                NativeDspDeviceStrategy,
            }: typeof import('../../src/modules/AudioEngine/repositories/deviceStrategy/NativeDspDeviceStrategy') =
                await import(urls.strategy);
            if (!crossOriginIsolated || typeof OfflineAudioContext !== 'function') {
                throw new Error('The public Grinder automation render requires real isolated Web Audio');
            }

            // The real strategy resolves the binding the scheduler consumes during
            // the public render; record that resolution without replacing it.
            const observedBindings: Array<{
                parameterId: string;
                kind: string;
                targets: Array<{ scale: number; offset: number; audioParam: boolean }> | null;
            }> = [];
            const originalResolve = NativeDspDeviceStrategy.prototype.resolveOfflineAutomation;
            NativeDspDeviceStrategy.prototype.resolveOfflineAutomation = function (parameterId: string) {
                const binding = originalResolve.call(this, parameterId);
                if (binding) {
                    let targets: Array<{ scale: number; offset: number; audioParam: boolean }> | null = null;
                    if (binding.kind === 'audioParam') {
                        targets = binding.targets.map((target) => ({
                            scale: target.scale,
                            offset: target.offset,
                            audioParam: target.audioParam instanceof AudioParam,
                        }));
                    }
                    observedBindings.push({
                        parameterId,
                        kind: binding.kind,
                        targets,
                    });
                }
                return binding;
            };

            try {
                const sampleRate = 48_000;
                const bpm = 120;
                const beatsPerSecond = bpm / 60;
                const frameAtBeat = (beat: number): number => Math.round((beat / beatsPerSecond) * sampleRate);
                const durationBeats = 8;
                // Gain 5 is the declared default, so the static-target export has
                // no stored-value entry transient. A constant lane at 5 must match
                // it from frame 0, while stored contrast 3 would render differently.
                const staticTarget = 5;
                const storedContrast = 3;
                // The issue lane at 120 BPM spans 256 beats; this is the same
                // shape scaled by 1/32 into a bounded 8-beat export region. The
                // source stays low enough that gain moves the amp's RMS
                // monotonically, so each window's direction is an observable.
                const movingPoints = [
                    { beat: 0, value: 2.8, curve: 'linear' as const, tension: 0 },
                    { beat: 1, value: 3.4, curve: 'linear' as const, tension: 0 },
                    { beat: 3, value: 4.4, curve: 'linear' as const, tension: 0 },
                    { beat: 4.5, value: 2.6, curve: 'linear' as const, tension: 0 },
                    { beat: 5.5, value: 4.8, curve: 'linear' as const, tension: 0 },
                    { beat: 7, value: 2.9, curve: 'linear' as const, tension: 0 },
                    { beat: 8, value: 2.2, curve: 'linear' as const, tension: 0 },
                ];

                const trackId = crypto.randomUUID();
                const deviceId = crypto.randomUUID();
                await command.executeAppAction({ type: 'setTempo', payload: { bpm } });
                await command.executeAppAction({
                    type: 'addTrack',
                    payload: { id: trackId, name: 'Grinder automation export', kind: 'audio' },
                });
                const source = new AudioBuffer({ numberOfChannels: 2, length: sampleRate * 4, sampleRate });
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
                        name: 'Deterministic guitar input',
                        startBeat: 0,
                        endBeat: durationBeats,
                        type: 'audio',
                        audioBufferId,
                    },
                });
                await command.executeAppAction({
                    type: 'addDevice',
                    payload: { trackId, deviceId, deviceType: 'grinder' },
                });

                async function setGain(value: number): Promise<void> {
                    await command.executeAppAction({
                        type: 'setDeviceParameter',
                        payload: { deviceId, paramId: 'gain', value, automationRecordingPolicy: 'suppressed' },
                    });
                }

                async function render(): Promise<Float32Array[]> {
                    const warnings: string[] = [];
                    const buffer = await audio.renderOffline({
                        durationBeats,
                        sampleRate,
                        tailSeconds: 0,
                        onWarning: (message: string) => warnings.push(message),
                    });
                    if (warnings.length > 0 || buffer.numberOfChannels !== 2 || buffer.sampleRate !== sampleRate) {
                        throw new Error(`The real Grinder automation render was degraded: ${warnings.join('; ')}`);
                    }
                    return Array.from({ length: buffer.numberOfChannels }, (_, channel) =>
                        buffer.getChannelData(channel).slice()
                    );
                }

                function peakOf(channels: Float32Array[]): number {
                    let peak = 0;
                    for (const channel of channels) {
                        for (const sample of channel) {
                            peak = Math.max(peak, Math.abs(sample));
                        }
                    }
                    return peak;
                }

                function finiteOf(channels: Float32Array[]): boolean {
                    return channels.every((channel) => channel.every(Number.isFinite));
                }

                function maxDifference(a: Float32Array[], b: Float32Array[]): number {
                    let difference = 0;
                    for (let channel = 0; channel < a.length; channel++) {
                        const left = a[channel];
                        const right = b[channel];
                        for (let frame = 0; frame < left.length; frame++) {
                            difference = Math.max(difference, Math.abs(left[frame] - right[frame]));
                        }
                    }
                    return difference;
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

                await setGain(staticTarget);
                const staticTargetRender = await render();

                await setGain(storedContrast);
                const laneId = `grinder-gain-automation-${crypto.randomUUID()}`;
                await command.executeAppAction({
                    type: 'addAutomationLane',
                    payload: {
                        trackId,
                        parameterId: `${deviceId}:gain`,
                        parameterName: 'Gain',
                        laneId,
                    },
                });
                const lane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
                if (!lane) {
                    throw new Error('The Grinder gain lane was not created');
                }
                await automation.insertAutomationLanePoints(lane, {
                    kind: 'point',
                    point: { beat: 0, value: staticTarget, curve: 'linear', tension: 0 },
                });
                const constantLaneRender = await render();

                await command.executeAppAction({
                    type: 'setAutomationLaneEnabled',
                    payload: { laneId, enabled: false },
                });
                const storedRender = await render();
                automation.replaceAutomationLanePoints({ laneId, points: movingPoints });
                await command.executeAppAction({
                    type: 'setAutomationLaneEnabled',
                    payload: { laneId, enabled: true },
                });
                const movingRender = await render();
                await command.executeAppAction({
                    type: 'setAutomationLaneEnabled',
                    payload: { laneId, enabled: false },
                });
                const disabledRender = await render();

                const dB = (value: number): number => (value === 0 ? Number.NEGATIVE_INFINITY : 20 * Math.log10(value));
                const residualPeak = maxDifference(staticTargetRender, constantLaneRender);
                // A whole-render fallback to the AudioParam default (5) would make
                // the stored gain-3 render identical to the static-target export
                // from its first frames; 10 ms is one setTargetAtTime constant.
                const earlyFrameCount = Math.round(sampleRate * 0.01);

                const windowBeats = [
                    { name: 'rise', startBeat: 1.25, endBeat: 2.75, direction: 'up' as const },
                    { name: 'peak', startBeat: 2.85, endBeat: 3.15, direction: 'up' as const },
                    { name: 'drop', startBeat: 4.2, endBeat: 4.8, direction: 'down' as const },
                    { name: 'secondPeak', startBeat: 5.35, endBeat: 5.65, direction: 'up' as const },
                    { name: 'settle', startBeat: 7.1, endBeat: 7.8, direction: 'down' as const },
                ];
                const windows = windowBeats.map((window) => {
                    const start = frameAtBeat(window.startBeat);
                    const end = frameAtBeat(window.endBeat);
                    let movingEnergy = 0;
                    let storedEnergy = 0;
                    let differenceEnergy = 0;
                    let count = 0;
                    for (let channel = 0; channel < movingRender.length; channel++) {
                        const moving = movingRender[channel];
                        const stored = storedRender[channel];
                        for (let frame = start; frame < end; frame++) {
                            const m = moving[frame];
                            const s = stored[frame];
                            movingEnergy += m * m;
                            storedEnergy += s * s;
                            differenceEnergy += (m - s) * (m - s);
                            count++;
                        }
                    }
                    return {
                        ...window,
                        movingRms: Math.sqrt(movingEnergy / count),
                        storedRms: Math.sqrt(storedEnergy / count),
                        differenceRms: Math.sqrt(differenceEnergy / count),
                    };
                });

                return {
                    bindingObserved: observedBindings.some(
                        (binding) =>
                            binding.parameterId === 'gain' &&
                            binding.kind === 'audioParam' &&
                            binding.targets?.length === 1 &&
                            binding.targets[0]?.scale === 1 &&
                            binding.targets[0]?.offset === 0 &&
                            binding.targets[0]?.audioParam === true
                    ),
                    observedBindingKinds: [
                        ...new Set(observedBindings.map((binding) => `${binding.parameterId}:${binding.kind}`)),
                    ],
                    frames: staticTargetRender[0]?.length,
                    channels: staticTargetRender.length,
                    finite:
                        finiteOf(staticTargetRender) &&
                        finiteOf(constantLaneRender) &&
                        finiteOf(storedRender) &&
                        finiteOf(movingRender) &&
                        finiteOf(disabledRender),
                    staticTargetPeak: peakOf(staticTargetRender),
                    constantLanePeak: peakOf(constantLaneRender),
                    storedPeak: peakOf(storedRender),
                    movingPeak: peakOf(movingRender),
                    disabledPeak: peakOf(disabledRender),
                    residualPeak,
                    residualPeakDbfs: dB(residualPeak),
                    disabledResidualPeak: maxDifference(storedRender, disabledRender),
                    disabledResidualPeakDbfs: dB(maxDifference(storedRender, disabledRender)),
                    movingDifferencePeak: maxDifference(storedRender, movingRender),
                    staticVsStoredDifferencePeak: maxDifference(staticTargetRender, storedRender),
                    earlyStoredVsStaticDifferencePeak: maxDifferenceInRange(
                        staticTargetRender,
                        storedRender,
                        0,
                        earlyFrameCount
                    ),
                    earlyFrameCount,
                    windows,
                };
            } finally {
                NativeDspDeviceStrategy.prototype.resolveOfflineAutomation = originalResolve;
            }
        },
        {
            command: '/src/modules/Command/useCases/index.ts',
            audio: '/src/modules/AudioEngine/useCases/index.ts',
            automation: '/src/modules/Automation/useCases/index.ts',
            stores: '/src/modules/Automation/stores/index.ts',
            strategy: '/src/modules/AudioEngine/repositories/deviceStrategy/NativeDspDeviceStrategy.ts',
        }
    );

    await testInfo.attach('real-grinder-automation-metrics', {
        body: JSON.stringify(measured, null, 2),
        contentType: 'application/json',
    });
    expect(measured.bindingObserved).toBe(true);
    expect(measured.frames).toBe(192_000);
    expect(measured.channels).toBe(2);
    expect(measured.finite).toBe(true);
    expect(measured.staticTargetPeak).toBeGreaterThan(0.01);
    expect(measured.constantLanePeak).toBeGreaterThan(0.01);
    expect(measured.storedPeak).toBeGreaterThan(0.01);
    expect(measured.movingPeak).toBeGreaterThan(0.01);
    expect(measured.disabledPeak).toBeGreaterThan(0.01);
    expect(measured.residualPeakDbfs).toBeLessThanOrEqual(-90);
    expect(measured.disabledResidualPeakDbfs).toBeLessThanOrEqual(-90);
    expect(measured.movingDifferencePeak).toBeGreaterThan(0);
    expect(measured.staticVsStoredDifferencePeak).toBeGreaterThan(0);
    expect(measured.storedPeak).toBeLessThan(measured.staticTargetPeak);
    expect(measured.earlyStoredVsStaticDifferencePeak).toBeGreaterThan(0);
    expect(measured.earlyStoredVsStaticDifferencePeak).toBeGreaterThan(measured.storedPeak * 0.05);
    for (const window of measured.windows) {
        expect(window.name).toBeTruthy();
        expect(window.differenceRms).toBeGreaterThan(window.storedRms * 0.05);
        expect(Math.abs(window.movingRms - window.storedRms) / window.storedRms).toBeGreaterThan(0.02);
        if (window.direction === 'up') {
            expect(window.movingRms).toBeGreaterThan(window.storedRms);
        } else {
            expect(window.movingRms).toBeLessThan(window.storedRms);
        }
    }
});
