import { Buffer } from 'node:buffer';

import { chooseProjectDirectory } from './chosenProjectDirectory';
import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

test('built-in synth stereo spread survives project reopen and measures offline PCM', async ({ page }, info) => {
    test.setTimeout(240_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await chooseProjectDirectory(page);

    const measured = await page.evaluate(async () => {
        const commandUrl = '/src/modules/Command/useCases/index.ts';
        const audioUrl = '/src/modules/AudioEngine/useCases/index.ts';
        const projectUrl = '/src/modules/Project/useCases/index.ts';
        const tracksUrl = '/src/modules/Arrangement/stores/index.ts';
        const automationUrl = '/src/modules/Automation/stores/index.ts';
        const command: typeof import('../../src/modules/Command/useCases') = await import(commandUrl);
        const audio: typeof import('../../src/modules/AudioEngine/useCases') = await import(audioUrl);
        const project: typeof import('../../src/modules/Project/useCases') = await import(projectUrl);
        const { trackStore }: typeof import('../../src/modules/Arrangement/stores') = await import(tracksUrl);
        const { automationStore }: typeof import('../../src/modules/Automation/stores') = await import(automationUrl);
        if (!crossOriginIsolated || typeof OfflineAudioContext !== 'function') {
            throw new Error('The spread measurement requires isolated Web Audio');
        }

        const { insertAutomationLanePoints }: typeof import('../../src/modules/Automation/useCases') =
            await import('/src/modules/Automation/useCases/index.ts');
        const sampleRate = 48_000;
        const trackId = crypto.randomUUID();
        const deviceId = crypto.randomUUID();
        const clipId = crypto.randomUUID();
        await command.executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
        await command.executeAppAction({
            type: 'addTrack',
            payload: { id: trackId, name: 'Synthetic spread measurement', kind: 'midi', initialDeviceId: deviceId },
        });

        async function setParameter(paramId: string, value: number): Promise<void> {
            await command.executeAppAction({
                type: 'setDeviceParameter',
                payload: { deviceId, paramId, value, automationRecordingPolicy: 'suppressed' },
            });
            if (
                trackStore.value?.tracks
                    .find((track) => track.id === trackId)
                    ?.devices.find((device) => device.id === deviceId)?.parameterValues[paramId] !== value
            ) {
                throw new Error(`The project did not retain ${paramId}=${value}`);
            }
        }

        for (const [paramId, value] of Object.entries({
            waveform: 0,
            osc2Waveform: 2,
            osc2Detune: 7,
            osc2Mix: 0.5,
            attack: 0.01,
            decay: 0.01,
            sustain: 1,
            release: 0.01,
            gain: 0.15,
            subOscLevel: 0,
            noiseLevel: 0,
            vibratoDepth: 0,
            filterEnvAmount: 0,
        })) {
            await setParameter(paramId, value);
        }
        await command.executeAppAction({
            type: 'addClip',
            payload: { id: clipId, trackId, name: 'Held synthetic note', type: 'midi', startBeat: 0, endBeat: 3 },
        });
        await command.executeAppAction({
            type: 'addNotes',
            payload: { clipId, notes: [{ pitch: 69, velocity: 100, startBeat: 0.25, duration: 2.5 }] },
        });

        function snapshot() {
            const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
            const device = track?.devices.find((candidate) => candidate.id === deviceId);
            if (!track || !device || device.type !== 'builtin-synth') {
                throw new Error('The synthetic track or built-in synth is missing');
            }
            const lanes = automationStore.value?.lanes
                .filter((lane) => lane.trackId === trackId && lane.parameterId === `${deviceId}:stereoSpread`)
                .map(({ id, enabled, points }) => ({
                    id,
                    enabled,
                    points: points.map(({ beat, value, curve, tension }) => ({ beat, value, curve, tension })),
                }));
            if (!lanes) {
                throw new Error('Automation state is unavailable');
            }
            return { parameters: structuredClone(device.parameterValues), automationMode: track.automationMode, lanes };
        }

        type SynthInputSnapshot = ReturnType<typeof snapshot>;

        // Automerge projects map keys in lexicographical order after reopen, whereas in-memory parameter writes follow insertion order.
        function canonicalizeParameters(parameters: Record<string, number>): Record<string, number> {
            const canonical: Record<string, number> = {};
            for (const key of Object.keys(parameters).sort()) {
                canonical[key] = parameters[key];
            }
            return canonical;
        }

        function canonicalizeSnapshot(value: SynthInputSnapshot): SynthInputSnapshot {
            return {
                parameters: canonicalizeParameters(value.parameters),
                automationMode: value.automationMode,
                lanes: value.lanes,
            };
        }

        function findFirstSnapshotDifference(before: SynthInputSnapshot, after: SynthInputSnapshot): string | null {
            if (before.automationMode !== after.automationMode) {
                return `automationMode: ${JSON.stringify(before.automationMode)} -> ${JSON.stringify(after.automationMode)}`;
            }

            const parameterKeys = Array.from(
                new Set([...Object.keys(before.parameters), ...Object.keys(after.parameters)])
            ).sort();
            for (const key of parameterKeys) {
                if (!Object.hasOwn(after.parameters, key)) {
                    return `parameters.${key}: removed (was ${JSON.stringify(before.parameters[key])})`;
                }
                if (!Object.hasOwn(before.parameters, key)) {
                    return `parameters.${key}: added (${JSON.stringify(after.parameters[key])})`;
                }
                if (!Object.is(before.parameters[key], after.parameters[key])) {
                    return `parameters.${key}: ${JSON.stringify(before.parameters[key])} -> ${JSON.stringify(after.parameters[key])}`;
                }
            }

            if (before.lanes.length !== after.lanes.length) {
                return `lanes.length: ${before.lanes.length} -> ${after.lanes.length}`;
            }

            for (let laneIndex = 0; laneIndex < before.lanes.length; laneIndex++) {
                const beforeLane = before.lanes[laneIndex];
                const afterLane = after.lanes[laneIndex];
                if (!Object.is(beforeLane.id, afterLane.id)) {
                    return `lanes[${laneIndex}].id: ${JSON.stringify(beforeLane.id)} -> ${JSON.stringify(afterLane.id)}`;
                }
                if (!Object.is(beforeLane.enabled, afterLane.enabled)) {
                    return `lanes[${laneIndex}].enabled: ${JSON.stringify(beforeLane.enabled)} -> ${JSON.stringify(afterLane.enabled)}`;
                }
                if (beforeLane.points.length !== afterLane.points.length) {
                    return `lanes[${laneIndex}].points.length: ${beforeLane.points.length} -> ${afterLane.points.length}`;
                }

                for (let pointIndex = 0; pointIndex < beforeLane.points.length; pointIndex++) {
                    const beforePoint = beforeLane.points[pointIndex];
                    const afterPoint = afterLane.points[pointIndex];
                    for (const field of ['beat', 'value', 'curve', 'tension'] as const) {
                        if (!Object.is(beforePoint[field], afterPoint[field])) {
                            return `lanes[${laneIndex}].points[${pointIndex}].${field}: ${JSON.stringify(beforePoint[field])} -> ${JSON.stringify(afterPoint[field])}`;
                        }
                    }
                }
            }

            return null;
        }

        type ExpectedLane = {
            id: string;
            enabled: boolean;
            points: Array<{ beat: number; value: number; curve: 'linear'; tension: number }>;
        };
        function assertInputs(spread: number, mix: number, expectedLane?: ExpectedLane) {
            const actual = snapshot();
            if (
                actual.parameters.stereoSpread !== spread ||
                actual.parameters.osc2Mix !== mix ||
                actual.automationMode !== 'read'
            ) {
                throw new Error(`Unexpected stored synth inputs: ${JSON.stringify(actual)}`);
            }
            if (!expectedLane) {
                if (actual.lanes.length > 0) {
                    throw new Error('Unexpected stereo spread lane');
                }
                return;
            }
            if (
                actual.lanes.length !== 1 ||
                actual.lanes[0].id !== expectedLane.id ||
                actual.lanes[0].enabled !== expectedLane.enabled ||
                JSON.stringify(actual.lanes[0].points) !== JSON.stringify(expectedLane.points)
            ) {
                throw new Error(`Unexpected stereo spread lane: ${JSON.stringify(actual.lanes)}`);
            }
        }

        async function reopen(spread: number, mix: number, lane?: ExpectedLane): Promise<void> {
            assertInputs(spread, mix, lane);
            const before = snapshot();
            if (!(await project.saveProject({ requestFolderSelection: true }))) {
                throw new Error('Could not save the synthetic project');
            }
            const recent = project.getRecentProjects().at(0);
            if (!recent) {
                throw new Error('The saved project is missing from Recent');
            }
            const loaded = await project.loadRecentProject(recent.key, {
                outgoingProject: 'discard',
                requireDurable: true,
            });
            if (loaded !== 'committed') {
                throw new Error(`Recent reopen did not commit: ${loaded}`);
            }
            assertInputs(spread, mix, lane);
            const canonicalBefore = canonicalizeSnapshot(before);
            const canonicalAfter = canonicalizeSnapshot(snapshot());
            const firstDifference = findFirstSnapshotDifference(canonicalBefore, canonicalAfter);
            if (firstDifference !== null || JSON.stringify(canonicalAfter) !== JSON.stringify(canonicalBefore)) {
                throw new Error(
                    `The reopened project did not retain the exact synthetic inputs (${firstDifference ?? 'canonical snapshot mismatch'}): before=${JSON.stringify(canonicalBefore)} after=${JSON.stringify(canonicalAfter)}`
                );
            }
        }

        async function render(): Promise<Float32Array[]> {
            const warnings: string[] = [];
            const buffer = await audio.renderOffline({
                startBeat: 0,
                durationBeats: 3,
                sampleRate,
                tailSeconds: 0,
                onWarning: (warning) => warnings.push(warning),
            });
            if (
                warnings.length > 0 ||
                buffer.numberOfChannels !== 2 ||
                buffer.sampleRate !== sampleRate ||
                buffer.length !== 72_000
            ) {
                throw new Error(`Unexpected offline render: ${warnings.join('; ')}`);
            }
            return Array.from({ length: 2 }, (_, channel) => {
                const samples = buffer.getChannelData(channel).slice();
                if (!samples.every(Number.isFinite)) {
                    throw new Error('The offline render contains nonfinite samples');
                }
                return samples;
            });
        }

        const windows = [
            { name: 'sustain', start: 9_600, end: 19_200 },
            { name: 'around-zero', start: 23_040, end: 24_960 },
            { name: 'after-zero', start: 28_800, end: 38_400 },
        ];
        function metrics(channels: Float32Array[], repeat: Float32Array[]) {
            return windows.map(({ name, start, end }) => {
                let left = 0;
                let right = 0;
                let mid = 0;
                let side = 0;
                let difference = 0;
                for (let frame = start; frame < end; frame++) {
                    const l = channels[0][frame];
                    const r = channels[1][frame];
                    left += l * l;
                    right += r * r;
                    mid += ((l + r) / 2) ** 2;
                    side += ((l - r) / 2) ** 2;
                    difference += (l - repeat[0][frame]) ** 2 + (r - repeat[1][frame]) ** 2;
                }
                const count = end - start;
                return {
                    name,
                    start,
                    end,
                    leftRms: Math.sqrt(left / count),
                    rightRms: Math.sqrt(right / count),
                    midRms: Math.sqrt(mid / count),
                    sideRms: Math.sqrt(side / count),
                    differenceRms: Math.sqrt(difference / (2 * count)),
                };
            });
        }

        function encodePcmPair(first: Float32Array[], repeat: Float32Array[]): string {
            const bytes = new Uint8Array(2 * 2 * 72_000 * Float32Array.BYTES_PER_ELEMENT);
            const view = new DataView(bytes.buffer);
            let offset = 0;
            for (const channels of [first, repeat]) {
                for (const channel of channels) {
                    for (const sample of channel) {
                        view.setFloat32(offset, sample, true);
                        offset += Float32Array.BYTES_PER_ELEMENT;
                    }
                }
            }
            if (offset !== bytes.byteLength) {
                throw new Error('The stereo PCM pair has an unexpected length');
            }
            const chunks: string[] = [];
            for (let start = 0; start < bytes.length; start += 8192) {
                chunks.push(String.fromCharCode(...bytes.subarray(start, start + 8192)));
            }
            return btoa(chunks.join(''));
        }

        const observations: Array<{
            name: string;
            inputs: ReturnType<typeof snapshot>;
            windows: ReturnType<typeof metrics>;
        }> = [];
        const pcm: Array<{ name: string; base64: string }> = [];
        const renders: Array<{ name: string; channels: Float32Array[] }> = [];
        async function observe(name: string) {
            const inputs = snapshot();
            const channels = await render();
            const repeat = await render();
            observations.push({ name, inputs, windows: metrics(channels, repeat) });
            pcm.push({ name, base64: encodePcmPair(channels, repeat) });
            renders.push({ name, channels });
        }

        await command.executeAppAction({ type: 'setAutomationMode', payload: { trackId, mode: 'read' } });
        await setParameter('stereoSpread', 0);
        await reopen(0, 0.5);
        await observe('static-zero');
        await setParameter('stereoSpread', 0.001);
        await reopen(0.001, 0.5);
        await observe('static-small');
        await setParameter('stereoSpread', 0.5);
        assertInputs(0.5, 0.5);
        await observe('static-wide');
        await setParameter('osc2Mix', 0);
        assertInputs(0.5, 0);
        await observe('osc2-off-wide');
        await setParameter('stereoSpread', 0);
        assertInputs(0, 0);
        await observe('osc2-off-zero');
        await setParameter('osc2Mix', 0.5);
        await setParameter('stereoSpread', 0.5);

        const laneId = crypto.randomUUID();
        await command.executeAppAction({
            type: 'addAutomationLane',
            payload: { trackId, parameterId: `${deviceId}:stereoSpread`, parameterName: 'Stereo Spread', laneId },
        });
        const lane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
        if (!lane) {
            throw new Error('The stereo spread lane was not created');
        }
        const flatPoints = [{ beat: 0, value: 0, curve: 'linear' as const, tension: 0 }];
        await insertAutomationLanePoints(lane, { kind: 'stroke', points: flatPoints });
        await command.executeAppAction({
            type: 'setAutomationLaneEnabled',
            payload: { laneId, enabled: false },
        });
        const flatLane = { id: laneId, enabled: false, points: flatPoints };
        await reopen(0.5, 0.5, flatLane);
        await observe('disabled-flat-zero-stored-wide');
        await command.executeAppAction({
            type: 'setAutomationLaneEnabled',
            payload: { laneId, enabled: true },
        });
        await reopen(0.5, 0.5, { ...flatLane, enabled: true });
        await observe('enabled-flat-zero');

        const throughPoints = [
            { beat: 0, value: 0.5, curve: 'linear' as const, tension: 0 },
            { beat: 1, value: 0, curve: 'linear' as const, tension: 0 },
            { beat: 2, value: 0.5, curve: 'linear' as const, tension: 0 },
        ];
        const currentLane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
        if (!currentLane) {
            throw new Error('The reopened stereo spread lane is missing');
        }
        await insertAutomationLanePoints(currentLane, { kind: 'stroke', points: throughPoints });
        await reopen(0.5, 0.5, { id: laneId, enabled: true, points: throughPoints });
        await observe('through-zero');

        const pairs = [
            ['static-zero', 'static-small'],
            ['static-zero', 'enabled-flat-zero'],
            ['disabled-flat-zero-stored-wide', 'enabled-flat-zero'],
            ['osc2-off-wide', 'osc2-off-zero'],
        ];
        const comparisons = pairs.map(([first, second]) => {
            const a = renders.find((entry) => entry.name === first);
            const b = renders.find((entry) => entry.name === second);
            if (!a || !b) {
                throw new Error('A comparison render is missing');
            }
            return { first, second, windows: metrics(a.channels, b.channels) };
        });
        return {
            sampleRate,
            pcmLayout: {
                format: 'float32-le',
                order: 'render-channel-frame',
                renders: 2,
                channels: 2,
                frames: 72_000,
            },
            observations,
            comparisons,
            pcm,
        };
    });

    const { pcm, ...summary } = measured;
    expect(pcm).toHaveLength(summary.observations.length);
    for (const { name, base64 } of pcm) {
        const bytes = Buffer.from(base64, 'base64');
        expect(bytes.byteLength).toBe(
            summary.pcmLayout.renders *
                summary.pcmLayout.channels *
                summary.pcmLayout.frames *
                Float32Array.BYTES_PER_ELEMENT
        );
        await info.attach(`synth-stereo-spread-${name}-pcm`, {
            body: bytes,
            contentType: 'application/octet-stream',
        });
    }
    await info.attach('synth-stereo-spread-pcm', {
        body: JSON.stringify(summary, null, 2),
        contentType: 'application/json',
    });
    expect(summary.observations).toHaveLength(8);
    for (const observation of summary.observations) {
        expect(observation.inputs.parameters.stereoSpread).toBeGreaterThanOrEqual(0);
        expect(observation.inputs.parameters.stereoSpread).toBeLessThanOrEqual(1);
        for (const window of observation.windows) {
            expect(Number.isFinite(window.leftRms)).toBe(true);
            expect(Number.isFinite(window.rightRms)).toBe(true);
            expect(Number.isFinite(window.midRms)).toBe(true);
            expect(Number.isFinite(window.sideRms)).toBe(true);
            expect(window.midRms).toBeGreaterThan(0.0001);
            expect(Number.isFinite(window.differenceRms)).toBe(true);
        }
    }
});
