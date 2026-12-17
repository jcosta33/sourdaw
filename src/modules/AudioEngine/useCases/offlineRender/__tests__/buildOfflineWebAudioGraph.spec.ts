import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { adjustmentLayerStore, type AdjustmentLayer, type Track } from '#/modules/Arrangement/stores';
import { defaultTransportState } from '#/modules/Transport/stores';
import { beatAtSecondsFromAnchor, projectPpqEndpoints, resolveTempoAtBeat } from '#/modules/Transport/useCases';

import { configureAudioDeviceRuntimeSink } from '../../configureAudioDeviceRuntimeSink';
import { configureOfflineMidiEventProjection } from '../../configureOfflineMidiEventProjection';
import { configureOfflinePpqEndpointProjection } from '../../configureOfflinePpqEndpointProjection';
import { configureOfflineYeastMidiProcessing } from '../../configureOfflineYeastMidiProcessing';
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
    vcaGroups: [],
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
            expect(strip.outputNode.disconnect).toHaveBeenCalledWith(master);
            const firstBusInput = vi.mocked(strip.outputNode.connect).mock.calls.at(-1)![0] as unknown as ReturnType<
                typeof node
            >;
            expect(firstBusInput.connect).toHaveBeenCalledWith(filters[0]);
            const firstWet = filters[2]!.connect.mock.calls[0]![0] as ReturnType<typeof node>;
            const firstOutput = firstWet.connect.mock.calls[0]![0] as ReturnType<typeof node>;
            const secondBusInput = firstOutput.connect.mock.calls[0]![0] as ReturnType<typeof node>;
            expect(secondBusInput.connect).toHaveBeenCalledWith(filters[3]);
            const secondWet = filters[5]!.connect.mock.calls[0]![0] as ReturnType<typeof node>;
            const secondOutput = secondWet.connect.mock.calls[0]![0] as ReturnType<typeof node>;
            expect(secondOutput.connect).toHaveBeenCalledWith(master);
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
                expect(busInput.connect).toHaveBeenCalledWith(filters[0]);
                const wet = filters[2]!.connect.mock.calls[0]![0] as ReturnType<typeof node>;
                const busOutput = wet.connect.mock.calls[0]![0] as ReturnType<typeof node>;
                expect(busOutput.connect).toHaveBeenCalledWith(masterNode);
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
            expect(disabledSinkStrip!.outputNode.connect).toHaveBeenCalledWith(masterNode);

            const feederWithSendStrip = graph.trackStripsById.get('feeder-with-send')!;
            const feederNoSendStrip = graph.trackStripsById.get('feeder-no-send')!;
            expect(feederWithSendStrip.outputNode.connect).toHaveBeenCalledWith(disabledSinkBus!.gainNode);
            expect(feederWithSendStrip.outputNode.connect).not.toHaveBeenCalledWith(masterNode);
            expect(feederNoSendStrip.outputNode.connect).toHaveBeenCalledWith(disabledSinkBus!.gainNode);
            expect(feederNoSendStrip.outputNode.connect).not.toHaveBeenCalledWith(masterNode);

            const sendParams = graph.sendAutomationParamsByTrack.get('feeder-with-send');
            expect(sendParams?.has('send:enabled-bus')).toBe(true);
            expect(sendParams?.has('send:disabled-bus')).toBe(false);
        } finally {
            backend.dispose();
        }
    });
});
