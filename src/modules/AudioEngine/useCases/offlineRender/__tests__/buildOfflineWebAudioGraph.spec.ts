import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { adjustmentLayerStore, type AdjustmentLayer, type Track } from '#/modules/Arrangement/stores';
import { defaultTransportState } from '#/modules/Transport/stores';
import { beatAtSecondsFromAnchor, projectPpqEndpoints, resolveTempoAtBeat } from '#/modules/Transport/useCases';
import { dbToGain } from '#/utils/audioLevelLaw';

import { registeredParameterChase } from '../../../ports/registeredParameterChase';
import { configureAudioDeviceRuntimeSink } from '../../configureAudioDeviceRuntimeSink';
import { configureOfflineMidiEventProjection } from '../../configureOfflineMidiEventProjection';
import { configureOfflinePpqEndpointProjection } from '../../configureOfflinePpqEndpointProjection';
import { configureOfflineYeastMidiProcessing } from '../../configureOfflineYeastMidiProcessing';
import { panLawState } from '../../engineAccess/panLawState';
import { buildOfflineWebAudioGraph } from '../buildOfflineWebAudioGraph';
import { captureOfflineRenderInput } from '../captureOfflineRenderInput';
import { createWebAudioOfflineBackend } from '../createWebAudioOfflineBackend';
import { type OfflineRenderProjectSource } from '../OfflineRenderSource';
import { resolveOfflineMixPlan } from '../resolveOfflineMixPlan';

const MOVING_DSP_WARNING =
    'A DSP adjustment layer that fades across this export is skipped; only steady layers render offline.';

function param(value = 0) {
    return { value, setValueAtTime: vi.fn(), setTargetAtTime: vi.fn() };
}

function node() {
    return { connect: vi.fn(), disconnect: vi.fn() };
}

type FakeNode = ReturnType<typeof node>;

/** Follow connector tree edges to the one explicit root connect `(destination, 0, inputIndex)`. */
function resolveRootDestination(start: FakeNode): unknown {
    const queue: FakeNode[] = [start];
    const seen = new Set<FakeNode>();
    while (queue.length > 0) {
        const current = queue.pop()!;
        if (seen.has(current)) {
            continue;
        }
        seen.add(current);
        for (const call of current.connect.mock.calls) {
            if (call.length === 3) {
                return call[0];
            }
            const target = call[0];
            if (target && typeof target === 'object' && 'connect' in target) {
                queue.push(target as FakeNode);
            }
        }
    }
    return undefined;
}

/** The audio destinations a source reaches through the connector (one hop per direct connect). */
function routedDestinations(source: FakeNode): Set<unknown> {
    const destinations = new Set<unknown>();
    for (const call of source.connect.mock.calls) {
        const destination = resolveRootDestination(call[0] as FakeNode);
        if (destination !== undefined) {
            destinations.add(destination);
        }
    }
    return destinations;
}

// Local Track fixture: foreign test helpers have no public contract barrel.
const track: Track = {
    id: 'source',
    name: 'Source',
    kind: 'audio',
    muted: false,
    soloed: false,
    armed: false,
    gain: 0.8,
    pan: 0,
    color: '#fff',
    clips: [],
    devices: [],
    sends: [],
    frozen: false,
    freezeState: { status: 'unfrozen' },
    parentId: null,
    collapsed: false,
    inputMonitoring: 'auto',
    hidden: false,
    disabled: false,
    height: 80,
    outputId: 'master',
    automationMode: 'read',
    groupId: null,
    soloSafe: false,
    notes: '',
    inputId: null,
    activeAlternativeId: 'alt',
    alternatives: [{ id: 'alt', name: 'Alternative', clips: [] }],
    vcaGroupId: null,
    midiOutputTrackId: null,
    followChordTrack: false,
    midiFx: [],
};

const project: OfflineRenderProjectSource = {
    tracks: { tracks: [track], selectedTrackId: null },
    midi: { probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
    transport: { ...defaultTransportState, tempo: 120 },
    tempoMap: null,
    timeSignatureMap: null,
    automationLanes: [],
    takeLanes: null,
    gainEnvelopes: {},
    sidechainRoutes: [],
    grooveTemplates: null,
    chordTrack: null,
    yeastProcessorsByDevice: {},
};

const earlyLayer: AdjustmentLayer = {
    id: 'early',
    name: 'Early',
    effectType: 'volume',
    parameters: [{ name: 'Gain', value: -12, min: -24, max: 24, unit: 'dB' }],
    affectedTrackIds: [track.id],
    insertionIndex: 0,
    regions: [{ id: 'early-region', startBeat: 0, endBeat: 4, blend: 1, fadeInBeats: 0, fadeOutBeats: 4 }],
    enabled: true,
    mix: 1,
    color: '#fff',
};

function context() {
    return {
        currentTime: 0,
        createGain: () => ({ ...node(), gain: param(1) }),
        createDelay: () => ({ ...node(), delayTime: param(0) }),
        createStereoPanner: () => ({ ...node(), pan: param(0) }),
        createBiquadFilter: vi.fn(() => ({
            ...node(),
            type: 'lowpass',
            frequency: param(),
            Q: param(),
            gain: param(),
        })),
    };
}

beforeEach(() => {
    configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
});

describe('buildOfflineWebAudioGraph adjustment layer independence', () => {
    afterEach(() => {
        adjustmentLayerStore.set({ layers: [] });
    });

    beforeEach(() => {
        configureOfflinePpqEndpointProjection({
            project: projectPpqEndpoints,
            resolveTempoAtBeat,
            beatAtSecondsFromAnchor,
        });
        registeredParameterChase.fill(() => []);
        configureOfflineMidiEventProjection({
            createProjector: () => (input) => input.events,
            selectProbability: () => true,
            createChordPitchProjector: () => (input) => input.pitch,
            evaluateAutomationValue: () => 0,
        });
        configureOfflineYeastMidiProcessing({ createProcessor: () => () => [] });
    });

    it.each([false, true])('preserves steady DSP beside mixer movement and moving DSP=%s', async (movingDsp) => {
        const firstEq: AdjustmentLayer = {
            ...earlyLayer,
            id: 'first-eq',
            effectType: 'eq',
            regions: [],
            parameters: [{ name: 'Low Gain', value: 6, min: -24, max: 24, unit: 'dB' }],
        };
        const secondEq: AdjustmentLayer = {
            ...firstEq,
            id: 'second-eq',
            parameters: [{ name: 'High Gain', value: -4, min: -24, max: 24, unit: 'dB' }],
        };
        const movingFilter: AdjustmentLayer = { ...earlyLayer, id: 'moving-filter', effectType: 'filter' };
        adjustmentLayerStore.set({
            layers: movingDsp ? [earlyLayer, firstEq, movingFilter, secondEq] : [earlyLayer, firstEq, secondEq],
        });
        const input = captureOfflineRenderInput({ durationBeats: 8 }, { project });
        const plan = resolveOfflineMixPlan(input);
        expect(plan.allRenderableTracks.map((renderTrack) => renderTrack.id)).toEqual([track.id]);
        const ctx = context();
        const offlineCtx = ctx as unknown as OfflineAudioContext;
        const master = node();
        const backend = createWebAudioOfflineBackend({
            context: offlineCtx,
            masterNode: master as unknown as AudioNode,
        });
        const onWarning = vi.fn();
        try {
            const graph = await buildOfflineWebAudioGraph({
                input,
                plan,
                offlineCtx,
                backend,
                masterNode: master as unknown as AudioNode,
                onWarning,
            });
            const filters = ctx.createBiquadFilter.mock.results.map(({ value }) => value);
            expect(filters).toHaveLength(6);
            expect(filters.map((filter) => filter.gain.value)).toEqual([6, 0, 0, 0, 0, -4]);
            const strip = graph.trackStripsById.get(track.id)!;
            const stripOutput = strip.outputNode as unknown as FakeNode;
            const replacedTarget = stripOutput.connect.mock.calls[0]![0] as unknown as FakeNode;
            // The edge taken down is the one that reached master, not whatever
            // the implementation happens to target first.
            expect(resolveRootDestination(replacedTarget)).toBe(master);
            expect(strip.outputNode.disconnect).toHaveBeenCalledWith(replacedTarget);
            const firstBusInput = vi.mocked(strip.outputNode.connect).mock.calls.at(-1)![0] as unknown as ReturnType<
                typeof node
            >;
            const firstBusInputNode = firstBusInput.connect.mock.calls.at(-1)![0] as ReturnType<typeof node>;
            expect(firstBusInputNode.connect).toHaveBeenCalledWith(filters[0]);
            const firstWet = filters[2]!.connect.mock.calls[0]![0] as ReturnType<typeof node>;
            const firstOutput = firstWet.connect.mock.calls[0]![0] as ReturnType<typeof node>;
            const secondBusLeaf = firstOutput.connect.mock.calls.at(-1)![0] as ReturnType<typeof node>;
            const secondBusInput = secondBusLeaf.connect.mock.calls.at(-1)![0] as ReturnType<typeof node>;
            expect(secondBusInput.connect).toHaveBeenCalledWith(filters[3]);
            const secondWet = filters[5]!.connect.mock.calls[0]![0] as ReturnType<typeof node>;
            const secondOutput = secondWet.connect.mock.calls[0]![0] as ReturnType<typeof node>;
            const finalLeaf = secondOutput.connect.mock.calls.at(-1)![0] as ReturnType<typeof node>;
            expect(finalLeaf.connect).toHaveBeenCalledWith(master, 0, 0);
            const expectedWarnings = movingDsp ? [[MOVING_DSP_WARNING]] : [];
            expect(onWarning.mock.calls).toEqual(expectedWarnings);
        } finally {
            backend.dispose();
        }
    });

    it.each([
        {
            name: 'beat-zero acceleration',
            curve: 'instant',
            changeBeat: 0,
            tempo: 240,
            durationBeats: 8,
            tailSeconds: 0,
            fadeStart: 6,
            frames: 96_000,
            moving: true,
        },
        {
            name: 'linear tempo ramp',
            curve: 'linear',
            changeBeat: 8,
            tempo: 240,
            durationBeats: 8,
            tailSeconds: 0,
            fadeStart: 7,
            frames: 133_084,
            moving: true,
        },
        {
            name: 'render tail',
            curve: 'instant',
            changeBeat: 0,
            tempo: 240,
            durationBeats: 6,
            tailSeconds: 0.5,
            fadeStart: 7,
            frames: 96_000,
            moving: true,
        },
        {
            name: 'future tempo change',
            curve: 'instant',
            changeBeat: 20,
            tempo: 60,
            durationBeats: 8,
            tailSeconds: 0,
            fadeStart: 10,
            frames: 192_000,
            moving: false,
        },
    ] as const)(
        'classifies a filter fade through $name',
        async ({ curve, changeBeat, tempo, durationBeats, tailSeconds, fadeStart, frames, moving }) => {
            const steadyEq: AdjustmentLayer = {
                ...earlyLayer,
                id: 'steady-eq',
                effectType: 'eq',
                regions: [{ id: 'steady', startBeat: 0, endBeat: 16, blend: 1, fadeInBeats: 0, fadeOutBeats: 0 }],
                parameters: [{ name: 'Low Gain', value: 6, min: -24, max: 24, unit: 'dB' }],
            };
            const endBeat = fadeStart + 2;
            const filter: AdjustmentLayer = {
                ...earlyLayer,
                id: 'filter',
                effectType: 'filter',
                regions: [{ id: 'fade', startBeat: fadeStart, endBeat, blend: 1, fadeInBeats: 2, fadeOutBeats: 0 }],
            };
            adjustmentLayerStore.set({ layers: [steadyEq, filter] });
            const changes: NonNullable<OfflineRenderProjectSource['tempoMap']>['changes'] = [];
            if (changeBeat > 0) {
                changes.push({ id: 'start', beat: 0, tempo: 120, curve });
            }
            changes.push({ id: 'change', beat: changeBeat, tempo, curve: 'instant' });
            const input = captureOfflineRenderInput(
                { durationBeats, tailSeconds, sampleRate: 48_000 },
                { project: { ...project, tempoMap: { changes } } }
            );
            const plan = resolveOfflineMixPlan(input);
            expect(plan.frameCount).toBe(frames);
            expect(plan.allRenderableTracks.map((renderTrack) => renderTrack.id)).toEqual([track.id]);
            const ctx = context();
            const offlineCtx = ctx as unknown as OfflineAudioContext;
            const masterNode = node() as unknown as AudioNode;
            const backend = createWebAudioOfflineBackend({ context: offlineCtx, masterNode });
            const onWarning = vi.fn();
            try {
                const graph = await buildOfflineWebAudioGraph({
                    input,
                    plan,
                    offlineCtx,
                    backend,
                    masterNode,
                    onWarning,
                });
                const filters = ctx.createBiquadFilter.mock.results.map(({ value }) => value);
                const expectedWarnings = moving ? [[MOVING_DSP_WARNING]] : [];
                expect(onWarning.mock.calls).toEqual(expectedWarnings);
                expect(filters.map((node) => node.type)).toEqual(['peaking', 'peaking', 'peaking']);
                expect(filters[0]?.gain.value).toBe(6);
                const output = graph.trackStripsById.get(track.id)!.outputNode;
                const busInput = vi.mocked(output.connect).mock.calls.at(-1)?.[0] as unknown as ReturnType<typeof node>;
                const busInputNode = busInput.connect.mock.calls.at(-1)![0] as ReturnType<typeof node>;
                expect(busInputNode.connect).toHaveBeenCalledWith(filters[0]);
                const wet = filters[2]!.connect.mock.calls[0]![0] as ReturnType<typeof node>;
                const busOutput = wet.connect.mock.calls[0]![0] as ReturnType<typeof node>;
                const finalLeaf = busOutput.connect.mock.calls.at(-1)![0] as ReturnType<typeof node>;
                expect(finalLeaf.connect).toHaveBeenCalledWith(masterNode, 0, 0);
            } finally {
                backend.dispose();
            }
        }
    );

    it('routes a feeder pointed at a disabled bus to a silent sink instead of master while preserving enabled sends', async () => {
        const disabledBus: Track = {
            ...track,
            id: 'disabled-bus',
            name: 'Disabled Bus',
            kind: 'bus',
            disabled: true,
            outputId: 'master',
        };
        const enabledBus: Track = {
            ...track,
            id: 'enabled-bus',
            name: 'Enabled Bus',
            kind: 'bus',
            disabled: false,
            outputId: 'master',
        };
        const feederWithSend: Track = {
            ...track,
            id: 'feeder-with-send',
            name: 'Feeder With Send',
            outputId: 'disabled-bus',
            sends: [
                { busId: 'disabled-bus', level: 0.6, preFader: true },
                { busId: 'enabled-bus', level: 0.5, preFader: false },
            ] as Track['sends'],
        };
        const feederNoSend: Track = {
            ...track,
            id: 'feeder-no-send',
            name: 'Feeder No Send',
            outputId: 'disabled-bus',
            sends: [],
        };

        const input = captureOfflineRenderInput(
            { durationBeats: 4 },
            {
                project: {
                    ...project,
                    tracks: {
                        tracks: [feederWithSend, feederNoSend, disabledBus, enabledBus],
                        selectedTrackId: null,
                    },
                },
            }
        );
        const plan = resolveOfflineMixPlan(input);
        expect(plan.contributingTrackIds.has('disabled-bus')).toBe(false);
        expect(plan.contributingTrackIds.has('feeder-no-send')).toBe(false);
        expect(plan.contributingTrackIds.has('feeder-with-send')).toBe(true);

        const ctx = context();
        const offlineCtx = ctx as unknown as OfflineAudioContext;
        const masterNode = node() as unknown as AudioNode;
        const backend = createWebAudioOfflineBackend({ context: offlineCtx, masterNode });
        try {
            const graph = await buildOfflineWebAudioGraph({
                input,
                plan,
                offlineCtx,
                backend,
                masterNode,
            });
            const disabledSinkStrip = graph.trackStripsById.get('disabled-bus');
            const disabledSinkBus = backend.getBusStrip('disabled-bus');
            expect(disabledSinkStrip).toBeDefined();
            expect(disabledSinkBus).toBeDefined();
            expect(disabledSinkStrip!.faderNode.gain.value).toBe(0);
            expect(disabledSinkStrip!.postFaderGain.gain.value).toBe(0);
            expect(disabledSinkStrip!.preFaderTap.gain.value).toBe(0);
            expect(routedDestinations(disabledSinkStrip!.outputNode as unknown as FakeNode).has(masterNode)).toBe(true);

            const feederWithSendStrip = graph.trackStripsById.get('feeder-with-send')!;
            const feederNoSendStrip = graph.trackStripsById.get('feeder-no-send')!;
            const withSendDestinations = routedDestinations(feederWithSendStrip.outputNode as unknown as FakeNode);
            expect(withSendDestinations.has(disabledSinkBus!.gainNode)).toBe(true);
            expect(withSendDestinations.has(masterNode)).toBe(false);
            const noSendDestinations = routedDestinations(feederNoSendStrip.outputNode as unknown as FakeNode);
            expect(noSendDestinations.has(disabledSinkBus!.gainNode)).toBe(true);
            expect(noSendDestinations.has(masterNode)).toBe(false);

            const sendParams = graph.sendAutomationParamsByTrack.get('feeder-with-send');
            expect(sendParams?.has('send:enabled-bus')).toBe(true);
            expect(sendParams?.has('send:disabled-bus')).toBe(false);
        } finally {
            backend.dispose();
        }
    });
});

describe('buildOfflineWebAudioGraph master solo-safe', () => {
    beforeEach(() => {
        configureOfflinePpqEndpointProjection({
            project: projectPpqEndpoints,
            resolveTempoAtBeat,
            beatAtSecondsFromAnchor,
        });
        registeredParameterChase.fill(() => []);
        configureOfflineMidiEventProjection({
            createProjector: () => (input) => input.events,
            selectProbability: () => true,
            createChordPitchProjector: () => (input) => input.pitch,
            evaluateAutomationValue: () => 0,
        });
        configureOfflineYeastMidiProcessing({ createProcessor: () => () => [] });
    });

    it.each([
        {
            name: 'a VCA track is soloed',
            vcaSoloed: true,
            unassignedSoloed: false,
            expectedMember: 1,
            expectedUnassigned: 0,
        },
        {
            name: 'a regular audio track is soloed',
            vcaSoloed: false,
            unassignedSoloed: true,
            expectedMember: 0,
            expectedUnassigned: 1,
        },
    ] as const)(
        'keeps master strip preFaderTap open when $name even if master.soloSafe is false',
        async ({ vcaSoloed, unassignedSoloed, expectedMember, expectedUnassigned }) => {
            const masterTrack: Track = {
                ...track,
                id: 'master',
                name: 'Master',
                kind: 'master',
                outputId: 'hw_out',
                soloSafe: false,
            };
            const vcaTrack: Track = {
                ...track,
                id: 'vca-1',
                name: 'Drums VCA',
                kind: 'vca',
                soloed: vcaSoloed,
                soloSafe: false,
            };
            const memberTrack: Track = {
                ...track,
                id: 'member',
                name: 'Kick',
                kind: 'audio',
                vcaGroupId: 'vca-1',
                soloed: false,
                soloSafe: false,
            };
            const unassignedTrack: Track = {
                ...track,
                id: 'unassigned',
                name: 'Bass',
                kind: 'audio',
                soloed: unassignedSoloed,
                soloSafe: false,
            };

            const input = captureOfflineRenderInput(
                { durationBeats: 4 },
                {
                    project: {
                        ...project,
                        tracks: {
                            tracks: [masterTrack, vcaTrack, memberTrack, unassignedTrack],
                            selectedTrackId: null,
                        },
                    },
                }
            );
            const plan = resolveOfflineMixPlan(input);
            expect(plan.allRenderableTracks.map((renderTrack) => renderTrack.id)).toEqual([
                'master',
                'member',
                'unassigned',
            ]);

            const ctx = context();
            const offlineCtx = ctx as unknown as OfflineAudioContext;
            const masterNode = node() as unknown as AudioNode;
            const backend = createWebAudioOfflineBackend({ context: offlineCtx, masterNode });
            try {
                const graph = await buildOfflineWebAudioGraph({
                    input,
                    plan,
                    offlineCtx,
                    backend,
                    masterNode,
                });
                const masterStrip = graph.trackStripsById.get('master')!;
                const memberStrip = graph.trackStripsById.get('member')!;
                const unassignedStrip = graph.trackStripsById.get('unassigned')!;

                expect(masterStrip.preFaderTap.gain.value).toBe(1);
                expect(memberStrip.preFaderTap.gain.value).toBe(expectedMember);
                expect(unassignedStrip.preFaderTap.gain.value).toBe(expectedUnassigned);
            } finally {
                backend.dispose();
            }
        }
    );

    it('bypasses pan law on the master strip while applying it once to tracks routed to master', async () => {
        const previousPanLaw = panLawState.panLawDb;
        panLawState.panLawDb = -6;
        const masterTrack: Track = { ...track, id: 'master', name: 'Master', kind: 'master', pan: 0 };
        const audioTrack: Track = { ...track, id: 'audio-1', name: 'Audio 1', kind: 'audio', pan: 0 };
        const input = captureOfflineRenderInput(
            { durationBeats: 4 },
            { project: { ...project, tracks: { tracks: [masterTrack, audioTrack], selectedTrackId: null } } }
        );
        const plan = resolveOfflineMixPlan(input);
        const offlineCtx = context() as unknown as OfflineAudioContext;
        const masterNode = node() as unknown as AudioNode;
        const backend = createWebAudioOfflineBackend({ context: offlineCtx, masterNode });
        try {
            const graph = await buildOfflineWebAudioGraph({ input, plan, offlineCtx, backend, masterNode });
            const masterStrip = graph.trackStripsById.get('master');
            const audioStrip = graph.trackStripsById.get('audio-1');
            expect(masterStrip?.panLawGain.gain.value).toBe(1);
            expect(audioStrip?.panLawGain.gain.value).toBeCloseTo(dbToGain(-3), 12);
        } finally {
            backend.dispose();
            panLawState.panLawDb = previousPanLaw;
        }
    });

    it('keeps a soloed sidechain feeder preFaderTap open while suppressing direct output, adjustment bus leak, and disallowed sends', async () => {
        const masterTrack: Track = { ...track, id: 'master', name: 'Master', kind: 'master', outputId: 'hw_out' };
        const unsoloedBus: Track = { ...track, id: 'unsoloed-bus', name: 'Reverb', kind: 'bus', soloSafe: false };
        const feederTrack: Track = {
            ...track,
            id: 'feeder',
            name: 'Kick',
            kind: 'audio',
            outputId: 'master',
            sends: [{ busId: 'unsoloed-bus', level: 0.6, preFader: false }],
        };
        const soloedTarget: Track = {
            ...track,
            id: 'target',
            name: 'Bass',
            kind: 'audio',
            outputId: 'master',
            soloed: true,
            devices: [
                {
                    id: 'comp-1',
                    name: 'Sidechain',
                    type: 'builtin-sidechain-compressor',
                    bypassed: false,
                    parameterValues: {},
                },
            ],
        };
        adjustmentLayerStore.set({
            layers: [{ ...earlyLayer, affectedTrackIds: ['feeder', 'target'], regions: [] }],
        });
        const input = captureOfflineRenderInput(
            { durationBeats: 4 },
            {
                project: {
                    ...project,
                    tracks: { tracks: [masterTrack, unsoloedBus, feederTrack, soloedTarget], selectedTrackId: null },
                    sidechainRoutes: [
                        {
                            id: 'sc-1',
                            sourceTrackId: 'feeder',
                            targetTrackId: 'target',
                            targetDeviceId: 'comp-1',
                            targetParameterId: 'threshold',
                            gain: 1,
                            tap: 'pre-fader',
                        },
                    ],
                },
            }
        );
        const plan = resolveOfflineMixPlan(input);
        const offlineCtx = context() as unknown as OfflineAudioContext;
        const masterNode = node() as unknown as AudioNode;
        const backend = createWebAudioOfflineBackend({ context: offlineCtx, masterNode });
        try {
            const graph = await buildOfflineWebAudioGraph({ input, plan, offlineCtx, backend, masterNode });
            const feederStrip = graph.trackStripsById.get('feeder')!;
            expect(feederStrip.preFaderTap.gain.value).toBe(1);
            expect(routedDestinations(feederStrip.outputNode as unknown as FakeNode).size).toBe(0);
            expect(graph.sendAutomationParamsByTrack.get('feeder')?.get('send:unsoloed-bus')?.value).toBe(0);
            const targetOutput = graph.trackStripsById.get('target')!.outputNode as unknown as FakeNode;
            expect(routedDestinations(targetOutput).has(masterNode)).toBe(true);
        } finally {
            adjustmentLayerStore.set({ layers: [] });
            backend.dispose();
        }
    });
});
