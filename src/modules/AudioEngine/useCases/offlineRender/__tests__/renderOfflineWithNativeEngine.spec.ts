/**
 * Native offline routing (#3082): the producer emits a bus-source send the
 * same way live `sendCommands` does (#5067), without a native addon. Device
 * parameter automation (#3776): a native body's lane reaches the batch under
 * the body's own name and the declared law, and a lane the law will not carry
 * declines the render instead of vanishing from the file.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { takeLaneStore, type Clip, type Device, type Track } from '#/modules/Arrangement/stores';
import {
    clampDeviceParameterValue,
    isDeviceParameterAutomatable,
    quantiseDeviceParameterValue,
} from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { midiStore, type MidiStoreState } from '#/modules/MIDI/stores';
import { createGrooveMidiEventProjector, shouldPlayMidiEvent } from '#/modules/MIDI/useCases';
import { defaultTransportState } from '#/modules/Transport/stores';

vi.mock('../../latencyCompensation/compensation/getCompensationDelay', () => ({
    getCompensationDelay: vi.fn(() => 0),
}));

vi.mock('../resolveTrackClipsWithComping', async (importOriginal) => {
    const original = await importOriginal<typeof import('../resolveTrackClipsWithComping')>();
    return { ...original, resolveTrackClipsWithComping: vi.fn(original.resolveTrackClipsWithComping) };
});

import { withNativeTimelineMaterialTransport } from '../../../repositories/nativeGraph/__tests__/withNativeTimelineMaterialTransport';
import {
    type MapGraphBatchInput,
    type NativeGraphTransport,
} from '../../../repositories/nativeGraph/nativeGraphTransport';
import { type NativeGraphWireCommand } from '../../../repositories/nativeGraph/serializeAudioGraphCommand';
import { offlineDeviceParameterLawState } from '../../../repositories/offlineScheduler/offlineDeviceParameterLawState';
import { offlineMidiEventProjectorState } from '../../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { offlinePpqEndpointProjectorState } from '../../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { audioBufferCache } from '../../../stores/audioBufferCache';
import { configureAudioDeviceRuntimeSink } from '../../configureAudioDeviceRuntimeSink';
import { getCompensationDelay } from '../../latencyCompensation/compensation/getCompensationDelay';
import { captureOfflineRenderInput } from '../captureOfflineRenderInput';
import { type NativeOfflineHostedRuntime } from '../nativeOfflineHostedDevice';
import { offlineRenderCapturePorts } from '../offlineRenderCapturePorts';
import { type OfflineRenderProjectSource } from '../OfflineRenderSource';
import { renderOfflineWithNativeEngine, type NativeOfflineRenderInput } from '../renderOfflineWithNativeEngine';
import { resolveTrackClipsWithComping } from '../resolveTrackClipsWithComping';

registerDeviceEnginePorts();

class StubAudioBuffer {
    readonly length: number;
    readonly numberOfChannels: number;
    readonly sampleRate: number;
    readonly duration: number;
    private readonly channels: Float32Array<ArrayBuffer>[];

    constructor(options: { length: number; numberOfChannels: number; sampleRate: number }) {
        this.length = options.length;
        this.numberOfChannels = options.numberOfChannels;
        this.sampleRate = options.sampleRate;
        this.duration = options.length / options.sampleRate;
        this.channels = Array.from({ length: options.numberOfChannels }, () => new Float32Array(options.length));
    }

    getChannelData(channel: number): Float32Array<ArrayBuffer> {
        const data = this.channels[channel];
        if (!data) {
            throw new Error(`StubAudioBuffer has no channel ${String(channel)}`);
        }
        return data;
    }

    copyToChannel(source: Float32Array<ArrayBuffer>, channel: number): void {
        this.getChannelData(channel).set(source);
    }
}

function createTrack(overrides?: Partial<Track>): Track {
    return {
        id: 'track-1',
        name: 'Track 1',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#ff0000',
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
        outputId: 'hw_out',
        automationMode: 'off',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
        ...overrides,
    };
}

/** `acceptsSamples` lets a render upload the decoded material of its audio clips; the default refuses it. */
function capturingTransport(
    frames: number,
    { acceptsSamples = false }: { acceptsSamples?: boolean } = {}
): {
    transport: NativeGraphTransport;
    commands: NativeGraphWireCommand[];
} {
    const commands: NativeGraphWireCommand[] = [];
    const transport: NativeGraphTransport = {
        registerTimelineSample: () => {
            if (acceptsSamples) {
                return Promise.resolve({ frames });
            }
            return Promise.reject(new Error('routing spec registers no sample'));
        },
        beginLevainBank: () => Promise.reject(new Error('routing spec stages no levain bank')),
        registerLevainSample: () => Promise.reject(new Error('routing spec stages no levain bank')),
        commitLevainBank: () => Promise.reject(new Error('routing spec stages no levain bank')),
        releaseLevainBank: () => Promise.reject(new Error('routing spec stages no levain bank')),
        renderGraphOffline: () => Promise.resolve(new Uint8Array(frames * 8)),
        beginGraphOffline: () => Promise.reject(new Error('this spec renders no compensation head')),
        nextGraphOfflineSection: () => Promise.reject(new Error('this spec renders no compensation head')),
        applyGraphCommands: () => Promise.reject(new Error('an export must never start the live engine')),
        mapGraphBatch: (input: MapGraphBatchInput) => {
            commands.push(...input.batch.commands);
            return Promise.resolve({ acceptance: 'accepted', application: 'applied', reports: [] });
        },
    };
    return { transport: withNativeTimelineMaterialTransport(transport), commands };
}

beforeEach(() => {
    configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
});

describe('renderOfflineWithNativeEngine — routing', () => {
    beforeEach(() => {
        vi.stubGlobal('AudioBuffer', StubAudioBuffer);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('emits a track send and a bus-source send to another built bus', async () => {
        const frames = 8;
        const { transport, commands } = capturingTransport(frames);
        const audio = createTrack({
            id: 'audio-1',
            sends: [{ busId: 'verb', level: 0.3, preFader: false }] as Track['sends'],
        });
        const verb = createTrack({
            id: 'verb',
            kind: 'bus',
            sends: [{ busId: 'parallel-comp', level: 0.5, preFader: false }] as Track['sends'],
        });
        const parallel = createTrack({ id: 'parallel-comp', kind: 'bus' });
        const renderableTracks = [audio, verb, parallel];

        const result = await renderOfflineWithNativeEngine({
            transport,
            sampleRate: 48_000,
            frameCount: frames,
            durationSeconds: frames / 48_000,
            regionEndSeconds: frames / 48_000,
            masterGainValue: 1,
            defaultTempo: 120,
            changes: [],
            projectPpqEndpoints: ({ startPpq, endPpq, sampleRate }) => {
                const startSeconds = startPpq * 0.5;
                const endSeconds = endPpq * 0.5;
                return {
                    startSamples: startSeconds * sampleRate,
                    endSamples: endSeconds * sampleRate,
                    durationSamples: (endSeconds - startSeconds) * sampleRate,
                    startSeconds,
                    endSeconds,
                    durationSeconds: endSeconds - startSeconds,
                };
            },
            resolveTempoAtBeat: ({ defaultTempo }) => defaultTempo,
            renderableTracks,
            scheduledTracks: [],
            contributingTrackIds: new Set(),
            soloGatedByTrackId: new Map(),
            vcaMultiplierByTrackId: new Map(),
        });

        expect(result.outcome).toBe('rendered');
        expect(commands.filter((command) => command.kind === 'add-send')).toEqual([
            { kind: 'add-send', trackId: 'audio-1', busId: 'verb', tap: 'post-fader', level: 0.3 },
            { kind: 'add-send', trackId: 'verb', busId: 'parallel-comp', tap: 'post-fader', level: 0.5 },
        ]);
    });

    it('marks a solo-gated destination bus on create-bus-strip while the source stays ungated', async () => {
        const frames = 8;
        const { transport, commands } = capturingTransport(frames);
        const audio = createTrack({
            id: 'audio-1',
            sends: [{ busId: 'verb', level: 0.3, preFader: false }] as Track['sends'],
        });
        const verb = createTrack({ id: 'verb', kind: 'bus' });
        const renderableTracks = [audio, verb];

        const result = await renderOfflineWithNativeEngine({
            transport,
            sampleRate: 48_000,
            frameCount: frames,
            durationSeconds: frames / 48_000,
            regionEndSeconds: frames / 48_000,
            masterGainValue: 1,
            defaultTempo: 120,
            changes: [],
            projectPpqEndpoints: ({ startPpq, endPpq, sampleRate }) => {
                const startSeconds = startPpq * 0.5;
                const endSeconds = endPpq * 0.5;
                return {
                    startSamples: startSeconds * sampleRate,
                    endSamples: endSeconds * sampleRate,
                    durationSamples: (endSeconds - startSeconds) * sampleRate,
                    startSeconds,
                    endSeconds,
                    durationSeconds: endSeconds - startSeconds,
                };
            },
            resolveTempoAtBeat: ({ defaultTempo }) => defaultTempo,
            renderableTracks,
            scheduledTracks: [audio],
            contributingTrackIds: new Set(['audio-1']),
            soloGatedByTrackId: new Map([['verb', true]]),
            vcaMultiplierByTrackId: new Map(),
        });

        expect(result.outcome).toBe('rendered');

        const busStrip = commands.find(
            (command): command is Extract<NativeGraphWireCommand, { kind: 'create-bus-strip' }> =>
                command.kind === 'create-bus-strip' && command.busId === 'verb'
        );
        const sourceStrip = commands.find(
            (command): command is Extract<NativeGraphWireCommand, { kind: 'create-track-strip' }> =>
                command.kind === 'create-track-strip' && command.trackId === 'audio-1'
        );

        expect(busStrip?.state.soloGated).toBe(true);
        expect(sourceStrip?.state.soloGated).toBe(false);
        expect(busStrip?.state.soloGateAuthoritative).toBe(true);
        expect(sourceStrip?.state.soloGateAuthoritative).toBe(true);
    });

    it('creates a silent sink strip for a disabled bus target instead of falling back to master', async () => {
        const frames = 8;
        const { transport, commands } = capturingTransport(frames);
        const feeder = createTrack({
            id: 'feeder',
            outputId: 'disabled-bus',
            sends: [
                { busId: 'disabled-bus', level: 0.6, preFader: true },
                { busId: 'enabled-bus', level: 0.4, preFader: false },
            ] as Track['sends'],
        });
        const enabledBus = createTrack({ id: 'enabled-bus', kind: 'bus', outputId: 'hw_out' });
        const disabledBus = createTrack({
            id: 'disabled-bus',
            name: 'Disabled Bus',
            kind: 'bus',
            disabled: true,
            gain: 0.9,
            sends: [{ busId: 'enabled-bus', level: 0.5, preFader: true }] as Track['sends'],
        });

        const result = await renderOfflineWithNativeEngine({
            transport,
            sampleRate: 48_000,
            frameCount: frames,
            durationSeconds: frames / 48_000,
            regionEndSeconds: frames / 48_000,
            masterGainValue: 1,
            defaultTempo: 120,
            changes: [],
            projectPpqEndpoints: ({ startPpq, endPpq, sampleRate }) => {
                const startSeconds = startPpq * 0.5;
                const endSeconds = endPpq * 0.5;
                return {
                    startSamples: startSeconds * sampleRate,
                    endSamples: endSeconds * sampleRate,
                    durationSamples: (endSeconds - startSeconds) * sampleRate,
                    startSeconds,
                    endSeconds,
                    durationSeconds: endSeconds - startSeconds,
                };
            },
            resolveTempoAtBeat: ({ defaultTempo }) => defaultTempo,
            renderableTracks: [feeder, enabledBus],
            projectTracks: [feeder, enabledBus, disabledBus],
            scheduledTracks: [feeder],
            contributingTrackIds: new Set(['feeder']),
            soloGatedByTrackId: new Map(),
            vcaMultiplierByTrackId: new Map(),
        });

        expect(result.outcome).toBe('rendered');
        expect(commands).toContainEqual({
            kind: 'create-bus-strip',
            busId: 'disabled-bus',
            name: 'Disabled Bus',
            devices: [],
            state: { gain: 0, pan: 0, muted: true, soloGated: true, vcaMultiplier: 1 },
            honorMuted: true,
            contributesAudio: false,
        });
        expect(commands.filter((command) => command.kind === 'set-track-output')).toEqual([
            { kind: 'set-track-output', trackId: 'feeder', target: { kind: 'bus', busId: 'disabled-bus' } },
            { kind: 'set-track-output', trackId: 'enabled-bus', target: { kind: 'master' } },
            { kind: 'set-track-output', trackId: 'disabled-bus', target: { kind: 'master' } },
        ]);
        expect(commands.filter((command) => command.kind === 'add-send')).toEqual([
            { kind: 'add-send', trackId: 'feeder', busId: 'enabled-bus', tap: 'post-fader', level: 0.4 },
        ]);
    });
});

describe('renderOfflineWithNativeEngine — device projection', () => {
    beforeEach(() => {
        vi.stubGlobal('AudioBuffer', StubAudioBuffer);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    // Project truth spells a Fermenter's parameters as the ids a panel authors;
    // the native mapper resolves `parameterValues` against the engine's own
    // names and refuses the whole batch, by strip, over one it cannot name
    // (#3893). The strip command this producer sends must already carry the
    // projected names.
    it('projects a fermenter device on a scheduled track onto the engine parameter names', async () => {
        const frames = 8;
        const { transport, commands } = capturingTransport(frames);
        const fermenter: Device = {
            id: 'ferm',
            name: 'Fermenter',
            type: 'fermenter',
            bypassed: false,
            parameterValues: { oscEngine: 2 },
        };
        const audio = createTrack({ id: 'audio-1', devices: [fermenter] });

        const result = await renderOfflineWithNativeEngine({
            transport,
            sampleRate: 48_000,
            frameCount: frames,
            durationSeconds: frames / 48_000,
            regionEndSeconds: frames / 48_000,
            masterGainValue: 1,
            defaultTempo: 120,
            changes: [],
            projectPpqEndpoints: ({ startPpq, endPpq, sampleRate }) => {
                const startSeconds = startPpq * 0.5;
                const endSeconds = endPpq * 0.5;
                return {
                    startSamples: startSeconds * sampleRate,
                    endSamples: endSeconds * sampleRate,
                    durationSamples: (endSeconds - startSeconds) * sampleRate,
                    startSeconds,
                    endSeconds,
                    durationSeconds: endSeconds - startSeconds,
                };
            },
            resolveTempoAtBeat: ({ defaultTempo }) => defaultTempo,
            renderableTracks: [audio],
            scheduledTracks: [audio],
            contributingTrackIds: new Set(['audio-1']),
            soloGatedByTrackId: new Map(),
            vcaMultiplierByTrackId: new Map(),
        });

        expect(result.outcome).toBe('rendered');
        const trackStrip = commands.find(
            (command): command is Extract<NativeGraphWireCommand, { kind: 'create-track-strip' }> =>
                command.kind === 'create-track-strip' && command.trackId === 'audio-1'
        );
        expect(trackStrip?.devices.find((device) => device.id === 'ferm')?.parameterValues).toMatchObject({
            engine: 2,
            eq_low_freq: 100,
            eq_high_freq: 8000,
            delay_time: 375,
            delay_feedback: 0.35,
            chorus_rate: 1.2,
            chorus_depth: 0.4,
            phaser_rate: 0.5,
            comp_threshold: -20,
            unison_detune: 15,
            unison_spread: 0.7,
            ks_brightness: 0.7,
            fm_ratio1: 1,
            fm_ratio2: 2,
            fm_ratio3: 3,
            fm_ratio4: 4,
            fm_level1: 1,
            fm_level2: 0.8,
            fm_level3: 0.5,
            fm_level4: 0.3,
        });
        expect(trackStrip?.devices.find((device) => device.id === 'ferm')?.parameterValues).not.toHaveProperty(
            'oscEngine'
        );
    });

    // This engine hosts every strip in the render, so an engine-compensated
    // body's delay is the engine's to hold back on any of them and none of
    // them may be counted here as well. Read at the compensation boundary,
    // because the correction is invisible in a project holding no such body.
    it('reads its compensation with every renderable strip named as engine-hosted', async () => {
        const frames = 8;
        const { transport } = capturingTransport(frames);
        vi.mocked(getCompensationDelay).mockClear();
        const bus = createTrack({ id: 'verb', kind: 'bus' });
        const audio = createTrack({ id: 'audio-1', outputId: 'verb' });

        const result = await renderOfflineWithNativeEngine({
            transport,
            sampleRate: 48_000,
            frameCount: frames,
            durationSeconds: frames / 48_000,
            regionEndSeconds: frames / 48_000,
            masterGainValue: 1,
            defaultTempo: 120,
            changes: [],
            projectPpqEndpoints: ({ startPpq, endPpq, sampleRate }) => {
                const startSeconds = startPpq * 0.5;
                const endSeconds = endPpq * 0.5;
                return {
                    startSamples: startSeconds * sampleRate,
                    endSamples: endSeconds * sampleRate,
                    durationSamples: (endSeconds - startSeconds) * sampleRate,
                    startSeconds,
                    endSeconds,
                    durationSeconds: endSeconds - startSeconds,
                };
            },
            resolveTempoAtBeat: ({ defaultTempo }) => defaultTempo,
            renderableTracks: [audio, bus],
            scheduledTracks: [audio],
            contributingTrackIds: new Set(['audio-1']),
            soloGatedByTrackId: new Map(),
            vcaMultiplierByTrackId: new Map(),
        });

        expect(result.outcome).toBe('rendered');
        expect(vi.mocked(getCompensationDelay).mock.calls).toEqual([
            ['audio-1', undefined, new Set(['audio-1', 'verb'])],
        ]);
    });
});

type StoredAutomationLane = NonNullable<typeof automationStore.value>['lanes'][number];

describe('renderOfflineWithNativeEngine — device parameter automation (#3776)', () => {
    /** The declared ceiling the law clamps every stamped value to. */
    const DECLARED_CEILING = 12;

    const gluten: Device = {
        id: 'glue-1',
        name: 'Gluten',
        type: 'gluten',
        bypassed: false,
        parameterValues: { inputGain: 0 },
    };

    function deviceLane(parameterId: string, value: number): StoredAutomationLane {
        return {
            id: `lane-${parameterId}`,
            trackId: 'audio-1',
            parameterId,
            parameterName: parameterId,
            // Two points, because the device slew — where the declared clamp
            // runs — only engages on a curve with more than one event.
            points: [
                { beat: 0, value, curve: 'step', tension: 0 },
                { beat: 0.004, value, curve: 'step', tension: 0 },
            ],
            enabled: true,
            visible: true,
            collapsed: false,
            objects: [],
            minValue: -24,
            maxValue: 24,
        };
    }

    async function render(lanes: StoredAutomationLane[], automationMode: 'read' | 'off' = 'read', device = gluten) {
        const frames = 480;
        const { transport, commands } = capturingTransport(frames);
        automationStore.set({ lanes });
        const audio = createTrack({ id: 'audio-1', name: 'Glued', automationMode, devices: [device] });
        const result = await renderOfflineWithNativeEngine({
            transport,
            sampleRate: 48_000,
            frameCount: frames,
            durationSeconds: frames / 48_000,
            regionEndSeconds: frames / 48_000,
            masterGainValue: 1,
            defaultTempo: 120,
            changes: [],
            projectPpqEndpoints: ({ startPpq, endPpq, sampleRate }) => {
                const startSeconds = startPpq * 0.5;
                const endSeconds = endPpq * 0.5;
                return {
                    startSamples: startSeconds * sampleRate,
                    endSamples: endSeconds * sampleRate,
                    durationSamples: (endSeconds - startSeconds) * sampleRate,
                    startSeconds,
                    endSeconds,
                    durationSeconds: endSeconds - startSeconds,
                };
            },
            resolveTempoAtBeat: ({ defaultTempo }) => defaultTempo,
            renderableTracks: [audio],
            scheduledTracks: [audio],
            contributingTrackIds: new Set(['audio-1']),
            soloGatedByTrackId: new Map(),
            vcaMultiplierByTrackId: new Map(),
        });
        const deviceWrites = commands.filter(
            (command): command is Extract<NativeGraphWireCommand, { kind: 'write-device-parameter' }> =>
                command.kind === 'write-device-parameter'
        );
        return { result, commands, deviceWrites };
    }

    beforeEach(() => {
        vi.stubGlobal('AudioBuffer', StubAudioBuffer);
        offlineDeviceParameterLawState.isAutomatable = () => true;
        offlineDeviceParameterLawState.clampValue = ({ value }) => Math.min(value, DECLARED_CEILING);
        offlineDeviceParameterLawState.quantiseValue = ({ value }) => value;
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        automationStore.set({ lanes: [] });
        offlineDeviceParameterLawState.isAutomatable = null;
        offlineDeviceParameterLawState.clampValue = null;
        offlineDeviceParameterLawState.quantiseValue = null;
    });

    it('stamps a native body lane under the body’s own name, held to the declared clamp', async () => {
        const { result, deviceWrites } = await render([deviceLane('glue-1:inputGain', 20)]);

        expect(result.outcome).toBe('rendered');
        expect(deviceWrites).toEqual([
            {
                kind: 'write-device-parameter',
                target: { kind: 'device-parameter', trackId: 'audio-1', deviceId: 'glue-1', parameterId: 'input_gain' },
                write: { shape: 'step', value: DECLARED_CEILING, time: 0 },
            },
        ]);
    });

    it('declines retained Bacteria routing while carrying safe gain', async () => {
        offlineDeviceParameterLawState.isAutomatable = isDeviceParameterAutomatable;
        offlineDeviceParameterLawState.clampValue = clampDeviceParameterValue;
        offlineDeviceParameterLawState.quantiseValue = quantiseDeviceParameterValue;
        const bacteria: Device = {
            id: 'bacteria-1',
            name: 'Bacteria',
            type: 'bacteria',
            bypassed: false,
            parameterValues: { globalRouting: 1, outputGain: 0 },
        };
        const routing = {
            ...deviceLane('bacteria-1:globalRouting', 1),
            minValue: 0,
            maxValue: 2,
            points: [
                { beat: 0, value: 1, curve: 'step' as const, tension: 0 },
                { beat: 0.004, value: 0, curve: 'step' as const, tension: 0 },
            ],
        };
        const gain = deviceLane('bacteria-1:outputGain', 3);
        const refused = await render([routing, gain], 'read', bacteria);
        expect(refused.result).toEqual({
            outcome: 'declined',
            reason: 'automation lane "bacteria-1:globalRouting" on track "Glued" names a device parameter the native render cannot carry',
        });
        expect(refused.commands).toEqual([]);
        const safe = await render([{ ...routing, enabled: false }, gain], 'read', bacteria);
        expect(safe.result.outcome).toBe('rendered');
        expect(safe.deviceWrites.map((write) => write.target.parameterId)).toContain('outputGain');
        expect(safe.deviceWrites.map((write) => write.target.parameterId)).not.toContain('globalRouting');
    });

    it('declines a lane naming a device on the strip that the law will not carry', async () => {
        const { result, commands } = await render([deviceLane('glue-1:notOnTheDevice', 3)]);

        expect(result).toEqual({
            outcome: 'declined',
            reason:
                'automation lane "glue-1:notOnTheDevice" on track "Glued" names a device parameter the native ' +
                'render cannot carry',
        });
        expect(commands).toEqual([]);
    });

    it('declines a bare legacy lane whose key a device on the strip holds but the law refuses', async () => {
        offlineDeviceParameterLawState.isAutomatable = ({ paramId }) => paramId !== 'inputGain';

        const { result, commands } = await render([deviceLane('inputGain', 3)]);

        expect(result).toEqual({
            outcome: 'declined',
            reason: 'automation lane "inputGain" on track "Glued" names a device parameter the native render cannot carry',
        });
        expect(commands).toEqual([]);
    });

    it('declines a typed legacy lane naming a device type on the strip whose key the law refuses', async () => {
        offlineDeviceParameterLawState.isAutomatable = ({ paramId }) => paramId !== 'inputGain';

        const { result, commands } = await render([deviceLane('gluten:inputGain', 3)]);

        expect(result).toEqual({
            outcome: 'declined',
            reason:
                'automation lane "gluten:inputGain" on track "Glued" names a device parameter the native render ' +
                'cannot carry',
        });
        expect(commands).toEqual([]);
    });

    it('renders a strip reading no automation natively, whatever its device lanes name', async () => {
        const { result, deviceWrites } = await render([deviceLane('glue-1:notOnTheDevice', 3)], 'off');

        expect(result.outcome).toBe('rendered');
        expect(deviceWrites.filter((command) => command.target.deviceId === 'glue-1')).toEqual([]);
    });

    it('writes nothing for an orphan lane whose device has left the chain, as the web render does', async () => {
        const { result, deviceWrites } = await render([deviceLane('removed-1:inputGain', 3)]);

        expect(result.outcome).toBe('rendered');
        expect(deviceWrites).toEqual([]);
    });

    function clip(id: string, startBeat: number, endBeat: number): Clip {
        return {
            id,
            trackId: 'audio-1',
            name: id,
            type: 'audio',
            startBeat,
            endBeat,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#00ff00',
            locked: false,
            muted: false,
        };
    }

    /** A one-point lane on the same parameter, scoped to `clipId` when given. */
    function pointLane(id: string, value: number, beat: number, clipId?: string): StoredAutomationLane {
        return {
            id,
            trackId: 'audio-1',
            clipId,
            parameterId: 'glue-1:inputGain',
            parameterName: 'glue-1:inputGain',
            points: [{ beat, value, curve: 'step', tension: 0 }],
            enabled: true,
            visible: true,
            collapsed: false,
            objects: [],
            minValue: -24,
            maxValue: 24,
        };
    }

    /**
     * Two disjoint clip-scoped lanes on one device parameter (Fixture D):
     * `clip-a`[0, 0.01) holds `lane-clip-a`'s value 3, `clip-b`[0.01, 0.02)
     * holds `lane-clip-b`'s value 9. Neither one's window overlaps the
     * other's, so `scheduleTrackAutomation` merges them into the single
     * schedule this recorder can hold, and the render carries both values.
     */
    async function renderFixtureD(lanes: StoredAutomationLane[]) {
        const frames = 480;
        const { transport, commands } = capturingTransport(frames);
        automationStore.set({ lanes });
        const audio = createTrack({
            id: 'audio-1',
            name: 'Glued',
            automationMode: 'read',
            devices: [gluten],
            clips: [clip('clip-a', 0, 0.01), clip('clip-b', 0.01, 0.02)],
        });
        const result = await renderOfflineWithNativeEngine({
            transport,
            sampleRate: 48_000,
            frameCount: frames,
            durationSeconds: frames / 48_000,
            regionEndSeconds: frames / 48_000,
            masterGainValue: 1,
            defaultTempo: 120,
            changes: [],
            projectPpqEndpoints: ({ startPpq, endPpq, sampleRate }) => {
                const startSeconds = startPpq * 0.5;
                const endSeconds = endPpq * 0.5;
                return {
                    startSamples: startSeconds * sampleRate,
                    endSamples: endSeconds * sampleRate,
                    durationSamples: (endSeconds - startSeconds) * sampleRate,
                    startSeconds,
                    endSeconds,
                    durationSeconds: endSeconds - startSeconds,
                };
            },
            resolveTempoAtBeat: ({ defaultTempo }) => defaultTempo,
            renderableTracks: [audio],
            scheduledTracks: [audio],
            contributingTrackIds: new Set(['audio-1']),
            soloGatedByTrackId: new Map(),
            vcaMultiplierByTrackId: new Map(),
        });
        const deviceWrites = commands.filter(
            (command): command is Extract<NativeGraphWireCommand, { kind: 'write-device-parameter' }> =>
                command.kind === 'write-device-parameter'
        );
        return { result, commands, deviceWrites };
    }

    it('renders both disjoint clip-scoped lanes on one device parameter, lane-a then lane-b (Fixture D)', async () => {
        const { result, deviceWrites } = await renderFixtureD([
            pointLane('lane-clip-a', 3, 0, 'clip-a'),
            pointLane('lane-clip-b', 9, 0.01, 'clip-b'),
        ]);

        expect(result.outcome).toBe('rendered');
        expect(deviceWrites).toEqual([
            {
                kind: 'write-device-parameter',
                target: { kind: 'device-parameter', trackId: 'audio-1', deviceId: 'glue-1', parameterId: 'input_gain' },
                write: { shape: 'step', value: 3, time: 0 },
            },
            {
                kind: 'write-device-parameter',
                target: { kind: 'device-parameter', trackId: 'audio-1', deviceId: 'glue-1', parameterId: 'input_gain' },
                write: { shape: 'step', value: 9, time: 0.005 },
            },
        ]);
    });

    it('renders the same disjoint pair in the opposite lane-array order, unchanged (Fixture D)', async () => {
        const { result, deviceWrites } = await renderFixtureD([
            pointLane('lane-clip-b', 9, 0.01, 'clip-b'),
            pointLane('lane-clip-a', 3, 0, 'clip-a'),
        ]);

        expect(result.outcome).toBe('rendered');
        expect(deviceWrites).toEqual([
            {
                kind: 'write-device-parameter',
                target: { kind: 'device-parameter', trackId: 'audio-1', deviceId: 'glue-1', parameterId: 'input_gain' },
                write: { shape: 'step', value: 3, time: 0 },
            },
            {
                kind: 'write-device-parameter',
                target: { kind: 'device-parameter', trackId: 'audio-1', deviceId: 'glue-1', parameterId: 'input_gain' },
                write: { shape: 'step', value: 9, time: 0.005 },
            },
        ]);
    });

    it('renders the strip natively, spliced by scope, when a track-level lane overlaps a clip-scoped lane on one device parameter (Fixture O) (#4736)', async () => {
        const trackLane: StoredAutomationLane = {
            id: 'lane-track',
            trackId: 'audio-1',
            // Track-level (no clipId): held across the whole render, with a
            // second point at the render's own end so its own schedule
            // genuinely spans past clip-b's start — a real overlap, not two
            // lanes that merely compile back to back.
            parameterId: 'glue-1:inputGain',
            parameterName: 'glue-1:inputGain',
            points: [
                { beat: 0, value: 3, curve: 'step', tension: 0 },
                { beat: 0.02, value: 3, curve: 'step', tension: 0 },
            ],
            enabled: true,
            visible: true,
            collapsed: false,
            objects: [],
            minValue: -24,
            maxValue: 24,
        };
        // The clip lane holds its value across its whole window, so its
        // schedule spans it rather than collapsing to a lone terminator.
        const clipLane: StoredAutomationLane = {
            ...pointLane('lane-clip-b', 9, 0.01, 'clip-b'),
            points: [
                { beat: 0.01, value: 9, curve: 'step', tension: 0 },
                { beat: 0.02, value: 9, curve: 'step', tension: 0 },
            ],
        };
        const { result, deviceWrites } = await renderFixtureD([trackLane, clipLane]);

        // The scope law hands clip-b's window to the clip lane and every
        // other span to the track lane. Nothing is withheld, so the native
        // export has no overlap to decline over and renders with the splice.
        expect(result.outcome).toBe('rendered');
        expect(deviceWrites).toEqual([
            {
                kind: 'write-device-parameter',
                target: { kind: 'device-parameter', trackId: 'audio-1', deviceId: 'glue-1', parameterId: 'input_gain' },
                write: { shape: 'step', value: 3, time: 0 },
            },
            {
                kind: 'write-device-parameter',
                target: { kind: 'device-parameter', trackId: 'audio-1', deviceId: 'glue-1', parameterId: 'input_gain' },
                write: { shape: 'step', value: 9, time: 0.005 },
            },
        ]);
    });
});

/** The beat→seconds law every case here renders under: 120 BPM, no map. */
const halfSecondPerBeat: NativeOfflineRenderInput['projectPpqEndpoints'] = ({ startPpq, endPpq, sampleRate }) => {
    const startSeconds = startPpq * 0.5;
    const endSeconds = endPpq * 0.5;
    return {
        startSamples: startSeconds * sampleRate,
        endSamples: endSeconds * sampleRate,
        durationSamples: (endSeconds - startSeconds) * sampleRate,
        startSeconds,
        endSeconds,
        durationSeconds: endSeconds - startSeconds,
    };
};

/** A render of one audio track carrying `devices`, at 48 kHz, over `frames`. */
function renderOneTrack(input: {
    transport: NativeGraphTransport;
    frames: number;
    devices: Device[];
    hostedPluginRuntime?: NativeOfflineHostedRuntime;
    abortSignal?: AbortSignal;
}) {
    const audio = createTrack({ id: 'audio-1', name: 'Vocals', automationMode: 'read', devices: input.devices });
    return renderOfflineWithNativeEngine({
        transport: input.transport,
        sampleRate: 48_000,
        frameCount: input.frames,
        durationSeconds: input.frames / 48_000,
        regionEndSeconds: input.frames / 48_000,
        masterGainValue: 1,
        defaultTempo: 120,
        changes: [],
        projectPpqEndpoints: halfSecondPerBeat,
        resolveTempoAtBeat: ({ defaultTempo }) => defaultTempo,
        renderableTracks: [audio],
        scheduledTracks: [audio],
        contributingTrackIds: new Set(['audio-1']),
        soloGatedByTrackId: new Map(),
        vcaMultiplierByTrackId: new Map(),
        hostedPluginRuntime: input.hostedPluginRuntime,
        abortSignal: input.abortSignal,
    });
}

describe('renderOfflineWithNativeEngine — a loaded hosted plugin (#4592, #6777)', () => {
    /** The plugin's own published ceiling, which every stamped value is held to. */
    const PUBLISHED_CEILING = 0.6;

    const hostedReverb: Device = {
        id: 'plugin-1',
        name: 'Valhalla',
        type: 'external-plugin',
        bypassed: false,
        parameterValues: {},
        externalPluginId: 'valhalla',
        externalInstanceId: 'instance-1',
    };

    const loadedEffect: NativeOfflineHostedRuntime = {
        loadedInstanceIds: new Set(['instance-1']),
        onDesktopRuntime: true,
        pluginKind: () => 'effect',
    };

    /** A ride on the plugin's parameter 7: 0.2 at beat 0, then 0.9 from beat 1 (0.5 s). */
    const mixRide: StoredAutomationLane = {
        id: 'lane-mix',
        trackId: 'audio-1',
        parameterId: 'plugin-1:7',
        parameterName: 'Mix',
        points: [
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 1, value: 0.9, curve: 'step', tension: 0 },
        ],
        enabled: true,
        visible: true,
        collapsed: false,
        objects: [],
        minValue: 0,
        maxValue: 1,
    };

    beforeEach(() => {
        vi.stubGlobal('AudioBuffer', StubAudioBuffer);
        offlineDeviceParameterLawState.quantiseValue = ({ value }) => value;
        offlineDeviceParameterLawState.acceptsExternalPluginParameter = (instanceId, parameterId) =>
            instanceId === 'instance-1' && parameterId === '7';
        offlineDeviceParameterLawState.clampExternalPluginValue = ({ value }) => Math.min(value, PUBLISHED_CEILING);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        automationStore.set({ lanes: [] });
        offlineDeviceParameterLawState.quantiseValue = null;
        offlineDeviceParameterLawState.acceptsExternalPluginParameter = null;
        offlineDeviceParameterLawState.clampExternalPluginValue = null;
    });

    function deviceWrites(commands: readonly NativeGraphWireCommand[]) {
        return commands.filter(
            (command): command is Extract<NativeGraphWireCommand, { kind: 'write-device-parameter' }> =>
                command.kind === 'write-device-parameter'
        );
    }

    it('puts the hosted device on its strip, naming the instance the engine prints it from', async () => {
        const frames = 48_000;
        const { transport, commands } = capturingTransport(frames);

        const result = await renderOneTrack({
            transport,
            frames,
            devices: [hostedReverb],
            hostedPluginRuntime: loadedEffect,
        });

        expect(result.outcome).toBe('rendered');
        const strip = commands.find(
            (command): command is Extract<NativeGraphWireCommand, { kind: 'create-track-strip' }> =>
                command.kind === 'create-track-strip' && command.trackId === 'audio-1'
        );
        expect(strip?.devices).toEqual([
            {
                id: 'plugin-1',
                name: 'Valhalla',
                type: 'external-plugin',
                bypassed: false,
                parameterValues: {},
                externalPluginId: 'valhalla',
                externalInstanceId: 'instance-1',
            },
        ]);
    });

    it('prints a mixed rack in saved order with the Delay and Bitcrusher controls', async () => {
        const frames = 480;
        const { transport, commands } = capturingTransport(frames);
        const result = await renderOneTrack({
            transport,
            frames,
            devices: [
                {
                    id: 'delay',
                    name: 'Delay',
                    type: 'builtin-delay',
                    bypassed: false,
                    parameterValues: {
                        'delay-time': 137.5,
                        'delay-feedback': 0.4,
                        'delay-lowcut': 300,
                        'delay-highcut': 9000,
                        'delay-mix': 0.6,
                    },
                },
                hostedReverb,
                {
                    id: 'crush',
                    name: 'Bitcrusher',
                    type: 'builtin-bitcrusher',
                    bypassed: false,
                    parameterValues: { 'crush-bits': 5, 'crush-rate': 3.25, 'crush-mix': 0.7 },
                },
            ],
            hostedPluginRuntime: loadedEffect,
        });

        expect(result.outcome).toBe('rendered');
        const strip = commands.find(
            (command): command is Extract<NativeGraphWireCommand, { kind: 'create-track-strip' }> =>
                command.kind === 'create-track-strip' && command.trackId === 'audio-1'
        );
        expect(strip?.devices).toEqual([
            {
                id: 'delay',
                name: 'Delay',
                type: 'builtin-delay',
                bypassed: false,
                parameterValues: { time_ms: 137.5, feedback: 0.4, lowcut_hz: 300, highcut_hz: 9000, mix: 0.6 },
            },
            hostedReverb,
            {
                id: 'crush',
                name: 'Bitcrusher',
                type: 'builtin-bitcrusher',
                bypassed: false,
                parameterValues: { bits: 5, rate: 3.25, mix: 0.7 },
            },
        ]);
    });

    it('stamps the hosted parameter ride on that device at its frames, held to the plugin’s own law', async () => {
        const frames = 48_000;
        const { transport, commands } = capturingTransport(frames);
        automationStore.set({ lanes: [mixRide] });

        const result = await renderOneTrack({
            transport,
            frames,
            devices: [hostedReverb],
            hostedPluginRuntime: loadedEffect,
        });

        expect(result.outcome).toBe('rendered');
        const target = { kind: 'device-parameter', trackId: 'audio-1', deviceId: 'plugin-1', parameterId: '7' };
        // The step at beat 1 (0.5 s) rides the device slew the live writer
        // stamps too: one tick part-way, then the plugin's ceiling.
        expect(deviceWrites(commands)).toEqual([
            { kind: 'write-device-parameter', target, write: { shape: 'step', value: 0.2, time: 0 } },
            { kind: 'write-device-parameter', target, write: { shape: 'step', value: 0.48, time: 0.5 } },
            { kind: 'write-device-parameter', target, write: { shape: 'step', value: PUBLISHED_CEILING, time: 0.51 } },
        ]);
    });

    it('declines by name when the capture carries no hosted law for an automated hosted lane', async () => {
        offlineDeviceParameterLawState.acceptsExternalPluginParameter = null;
        offlineDeviceParameterLawState.clampExternalPluginValue = null;
        const { transport, commands } = capturingTransport(480);
        automationStore.set({ lanes: [mixRide] });

        const result = await renderOneTrack({
            transport,
            frames: 480,
            devices: [hostedReverb],
            hostedPluginRuntime: loadedEffect,
        });

        expect(result).toEqual({
            outcome: 'declined',
            reason: 'automation lane "Mix" on track "Vocals" names a device parameter the native render cannot carry',
        });
        expect(commands).toEqual([]);
    });

    it('stamps a loaded hosted instrument’s ride exactly as a hosted effect’s', async () => {
        const frames = 48_000;
        const { transport, commands } = capturingTransport(frames);
        automationStore.set({ lanes: [mixRide] });

        const result = await renderOneTrack({
            transport,
            frames,
            devices: [hostedReverb],
            hostedPluginRuntime: { ...loadedEffect, pluginKind: () => 'instrument' },
        });

        expect(result.outcome).toBe('rendered');
        const target = { kind: 'device-parameter', trackId: 'audio-1', deviceId: 'plugin-1', parameterId: '7' };
        expect(deviceWrites(commands)).toEqual([
            { kind: 'write-device-parameter', target, write: { shape: 'step', value: 0.2, time: 0 } },
            { kind: 'write-device-parameter', target, write: { shape: 'step', value: 0.48, time: 0.5 } },
            { kind: 'write-device-parameter', target, write: { shape: 'step', value: PUBLISHED_CEILING, time: 0.51 } },
        ]);
    });

    it('stamps nothing for a hosted device the shared predicate does not admit, and declines its ride', async () => {
        const { transport, commands } = capturingTransport(480);
        automationStore.set({ lanes: [mixRide] });

        const result = await renderOneTrack({
            transport,
            frames: 480,
            devices: [hostedReverb],
            hostedPluginRuntime: { ...loadedEffect, pluginKind: () => null },
        });

        expect(result.outcome).toBe('declined');
        expect(deviceWrites(commands)).toEqual([]);
    });
});

describe('renderOfflineWithNativeEngine — a loaded hosted instrument plays the track’s MIDI (#6777)', () => {
    const synth: Device = {
        id: 'synth-1',
        name: 'Synth',
        type: 'external-plugin',
        bypassed: false,
        parameterValues: {},
        externalPluginId: 'synth',
        externalInstanceId: 'instance-synth',
    };
    const gluten: Device = { id: 'glue-1', name: 'Gluten', type: 'gluten', bypassed: false, parameterValues: {} };
    const loadedInstrument: NativeOfflineHostedRuntime = {
        loadedInstanceIds: new Set(['instance-synth']),
        onDesktopRuntime: true,
        pluginKind: () => 'instrument',
    };
    const PROBABILITY_SEED = 0x5eed;
    /** 48 kHz, 8 s: every clip below fits. */
    const FRAMES = 48_000 * 8;

    type MidiNote = MidiStoreState['notesByClipId'][string][number];
    const notes: MidiNote[] = [
        { id: 'n-low', pitch: 60, startBeat: 0, duration: 1, velocity: 100 },
        { id: 'n-high', pitch: 64, startBeat: 2, duration: 1, velocity: 64 },
        { id: 'n-never', pitch: 67, startBeat: 3, duration: 0.5, velocity: 90, probability: 0 },
    ];

    function midiClip(overrides: Partial<Clip> & { id: string }): Clip {
        return {
            name: overrides.id,
            trackId: 'midi-1',
            startBeat: 0,
            endBeat: 4,
            type: 'midi',
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#00ff00',
            locked: false,
            muted: false,
            ...overrides,
        };
    }

    beforeEach(() => {
        vi.stubGlobal('AudioBuffer', StubAudioBuffer);
        midiStore.set({
            probabilitySeed: PROBABILITY_SEED,
            notesByClipId: { 'clip-a': notes },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        offlineMidiEventProjectorState.createProjector = () => createGrooveMidiEventProjector();
        offlineMidiEventProjectorState.selectProbability = shouldPlayMidiEvent;
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        midiStore.set(null);
        takeLaneStore.set(null);
        offlineRenderCapturePorts.createMidiProjector = null;
        offlinePpqEndpointProjectorState.project = null;
        offlinePpqEndpointProjectorState.resolveTempoAtBeat = null;
        offlinePpqEndpointProjectorState.beatAtSecondsFromAnchor = null;
        offlineMidiEventProjectorState.createProjector = null;
        offlineMidiEventProjectorState.selectProbability = null;
    });

    function renderKeys(input: {
        transport: NativeGraphTransport;
        clips: Clip[];
        devices?: Device[];
        captured?: NativeOfflineRenderInput['captured'];
        /** Seconds after which no event starts; defaults to the whole render. */
        regionEndSeconds?: number;
    }) {
        const keys = createTrack({
            id: 'midi-1',
            name: 'Keys',
            kind: 'midi',
            devices: input.devices ?? [synth],
            clips: input.clips,
        });
        return renderOfflineWithNativeEngine({
            transport: input.transport,
            sampleRate: 48_000,
            frameCount: FRAMES,
            durationSeconds: FRAMES / 48_000,
            regionEndSeconds: input.regionEndSeconds ?? FRAMES / 48_000,
            masterGainValue: 1,
            defaultTempo: 120,
            changes: [],
            projectPpqEndpoints: halfSecondPerBeat,
            resolveTempoAtBeat: ({ defaultTempo }) => defaultTempo,
            renderableTracks: [keys],
            scheduledTracks: [keys],
            contributingTrackIds: new Set(['midi-1']),
            soloGatedByTrackId: new Map(),
            vcaMultiplierByTrackId: new Map(),
            hostedPluginRuntime: loadedInstrument,
            captured: input.captured,
        });
    }

    const noteEvent = (time: number, note: number, velocity: number, isNoteOn: boolean) => ({
        time,
        note,
        velocity,
        channel: 0,
        isNoteOn,
    });

    it('sends the looped clip to the instrument on the render timeline, after the strip that holds it', async () => {
        const { transport, commands } = capturingTransport(FRAMES);

        // The clip starts at beat 4 (2 s) and loops a 4-beat pattern twice.
        const result = await renderKeys({
            transport,
            clips: [midiClip({ id: 'clip-a', startBeat: 4, endBeat: 12, loopEnabled: true, loopLength: 4 })],
        });

        expect(result.outcome).toBe('rendered');
        const scheduled = commands.filter((command) => command.kind === 'schedule-midi');
        expect(scheduled).toEqual([
            {
                kind: 'schedule-midi',
                trackId: 'midi-1',
                deviceId: 'synth-1',
                probabilitySeed: PROBABILITY_SEED,
                notes: [
                    noteEvent(2, 60, 100, true),
                    noteEvent(2.5, 60, 0, false),
                    noteEvent(3, 64, 64, true),
                    noteEvent(3.5, 64, 0, false),
                    noteEvent(4, 60, 100, true),
                    noteEvent(4.5, 60, 0, false),
                    noteEvent(5, 64, 64, true),
                    noteEvent(5.5, 64, 0, false),
                ],
            },
        ]);
        const kinds = commands.map((command) => command.kind);
        expect(kinds.indexOf('schedule-midi')).toBeGreaterThan(kinds.indexOf('create-track-strip'));
    });

    it('sends no note that starts after the region end and releases a held one at it', async () => {
        const { transport, commands } = capturingTransport(FRAMES);

        // 120 BPM: the notes sound 0-0.5 s and 1-1.5 s; the region ends at 1.25 s, inside the second note.
        await renderKeys({
            transport,
            clips: [midiClip({ id: 'clip-a', startBeat: 0, endBeat: 4 })],
            regionEndSeconds: 1.25,
        });

        const scheduled = commands.find((command) => command.kind === 'schedule-midi');
        expect(scheduled?.kind === 'schedule-midi' ? scheduled.notes : null).toEqual([
            noteEvent(0, 60, 100, true),
            noteEvent(0.5, 60, 0, false),
            noteEvent(1, 64, 64, true),
            noteEvent(1.25, 64, 0, false),
        ]);
    });

    it('prints the notes of the comp the render captured, not the live comp edited since', async () => {
        const { transport, commands } = capturingTransport(FRAMES);
        const clips = [
            midiClip({ id: 'clip-x', startBeat: 0, endBeat: 4 }),
            midiClip({ id: 'clip-y', startBeat: 0, endBeat: 4 }),
        ];
        midiStore.set({
            probabilitySeed: PROBABILITY_SEED,
            notesByClipId: {
                'clip-x': [{ id: 'n-x', pitch: 72, startBeat: 1, duration: 1, velocity: 100 }],
                'clip-y': [{ id: 'n-y', pitch: 76, startBeat: 1, duration: 1, velocity: 100 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const keys = createTrack({ id: 'midi-1', name: 'Keys', kind: 'midi', devices: [synth], clips });
        const compOf = (takeId: string, clipId: string): NonNullable<typeof takeLaneStore.value> => ({
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 'midi-1',
                    takes: [{ id: takeId, clipId, name: takeId, startBeat: 0, endBeat: 4, selected: false }],
                    activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId }],
                },
            ],
        });
        const project: OfflineRenderProjectSource = {
            tracks: { tracks: [keys], selectedTrackId: null },
            midi: midiStore.value,
            transport: { ...defaultTransportState, tempo: 120 },
            tempoMap: null,
            timeSignatureMap: null,
            automationLanes: [],
            // The export started with take X comped over the whole clip span.
            takeLanes: compOf('take-x', 'clip-x'),
            gainEnvelopes: {},
            sidechainRoutes: [],
            grooveTemplates: null,
            chordTrack: null,
            yeastProcessorsByDevice: {},
        };
        offlineRenderCapturePorts.createMidiProjector = () => createGrooveMidiEventProjector();
        offlinePpqEndpointProjectorState.project = halfSecondPerBeat;
        offlinePpqEndpointProjectorState.resolveTempoAtBeat = ({ defaultTempo }) => defaultTempo;
        offlinePpqEndpointProjectorState.beatAtSecondsFromAnchor = (_changes, anchorBeat, elapsedSeconds, tempo) =>
            anchorBeat + (elapsedSeconds * tempo) / 60;
        const captured = captureOfflineRenderInput({ durationBeats: 8, sampleRate: 48_000 }, { project });
        // The musician then comped take Y instead.
        takeLaneStore.set(compOf('take-y', 'clip-y'));

        await renderKeys({ transport, clips, captured });

        const scheduled = commands.find((command) => command.kind === 'schedule-midi');
        expect(scheduled?.kind === 'schedule-midi' ? scheduled.notes : null).toEqual([
            noteEvent(0.5, 72, 100, true),
            noteEvent(1, 72, 0, false),
        ]);
    });

    it('prints the notes the render captured, not the live notes edited since', async () => {
        const { transport, commands } = capturingTransport(FRAMES);
        const clips = [midiClip({ id: 'clip-a', startBeat: 0, endBeat: 4 })];
        const notesAt = (pitch: number): MidiStoreState => ({
            probabilitySeed: PROBABILITY_SEED,
            notesByClipId: { 'clip-a': [{ id: 'n-a', pitch, startBeat: 1, duration: 1, velocity: 100 }] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        midiStore.set(notesAt(72));
        const keys = createTrack({ id: 'midi-1', name: 'Keys', kind: 'midi', devices: [synth], clips });
        const project: OfflineRenderProjectSource = {
            tracks: { tracks: [keys], selectedTrackId: null },
            midi: midiStore.value,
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
        offlineRenderCapturePorts.createMidiProjector = () => createGrooveMidiEventProjector();
        offlinePpqEndpointProjectorState.project = halfSecondPerBeat;
        offlinePpqEndpointProjectorState.resolveTempoAtBeat = ({ defaultTempo }) => defaultTempo;
        offlinePpqEndpointProjectorState.beatAtSecondsFromAnchor = (_changes, anchorBeat, elapsedSeconds, tempo) =>
            anchorBeat + (elapsedSeconds * tempo) / 60;
        const captured = captureOfflineRenderInput({ durationBeats: 8, sampleRate: 48_000 }, { project });
        // The musician then transposed the note in the live session.
        midiStore.set(notesAt(76));

        await renderKeys({ transport, clips, captured });

        const scheduled = commands.find((command) => command.kind === 'schedule-midi');
        expect(scheduled?.kind === 'schedule-midi' ? scheduled.notes : null).toEqual([
            noteEvent(0.5, 72, 100, true),
            noteEvent(1, 72, 0, false),
        ]);
    });

    it('comps a MIDI clip against the render’s own tempo map, not the live one, after a tempo change', async () => {
        const { transport, commands } = capturingTransport(FRAMES);
        // 120 BPM to beat 2 (0.5 s a beat), then 60 BPM (1 s a beat): beat 4 sits at 3 s.
        // The live session holds the default map, which puts beat 4 at 2 s.
        const secondsAtBeat = (beat: number) => (beat <= 2 ? beat * 0.5 : beat - 1);
        const tempoAtBeat = (beat: number) => (beat < 2 ? 120 : 60);
        const tempoChangeEndpoints: NativeOfflineRenderInput['projectPpqEndpoints'] = ({
            startPpq,
            endPpq,
            sampleRate,
        }) => {
            const startSeconds = secondsAtBeat(startPpq);
            const endSeconds = secondsAtBeat(endPpq);
            return {
                startSamples: startSeconds * sampleRate,
                endSamples: endSeconds * sampleRate,
                durationSamples: (endSeconds - startSeconds) * sampleRate,
                startSeconds,
                endSeconds,
                durationSeconds: endSeconds - startSeconds,
            };
        };
        const clips = [midiClip({ id: 'clip-a', startBeat: 4, endBeat: 8 })];
        takeLaneStore.set({
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 'midi-1',
                    takes: [
                        { id: 'take-a', clipId: 'clip-a', name: 'take-a', startBeat: 4, endBeat: 8, selected: false },
                    ],
                    activeCompRegions: [{ startBeat: 4, endBeat: 8, takeId: 'take-a' }],
                },
            ],
        });
        vi.mocked(resolveTrackClipsWithComping).mockClear();
        const keys = createTrack({ id: 'midi-1', name: 'Keys', kind: 'midi', devices: [synth], clips });

        const result = await renderOfflineWithNativeEngine({
            transport,
            sampleRate: 48_000,
            frameCount: FRAMES,
            durationSeconds: FRAMES / 48_000,
            regionEndSeconds: FRAMES / 48_000,
            masterGainValue: 1,
            defaultTempo: 120,
            changes: [{ id: 'tempo-change-1', beat: 2, tempo: 60, curve: 'instant' }],
            projectPpqEndpoints: tempoChangeEndpoints,
            resolveTempoAtBeat: ({ beat }) => tempoAtBeat(beat),
            renderableTracks: [keys],
            scheduledTracks: [keys],
            contributingTrackIds: new Set(['midi-1']),
            soloGatedByTrackId: new Map(),
            vcaMultiplierByTrackId: new Map(),
            hostedPluginRuntime: loadedInstrument,
        });

        expect(result.outcome).toBe('rendered');
        const scheduled = commands.find((command) => command.kind === 'schedule-midi');
        expect(scheduled?.kind === 'schedule-midi' ? scheduled.notes : null).toEqual([
            noteEvent(3, 60, 100, true),
            noteEvent(4, 60, 0, false),
            noteEvent(5, 64, 64, true),
            noteEvent(6, 64, 0, false),
        ]);
        // Comping of a MIDI clip never converts through the map, so no note time
        // can tell the render's timeline from the live one: the map handed to the
        // resolver is the observable. Every resolution of this render reads it.
        const timelines = vi.mocked(resolveTrackClipsWithComping).mock.calls.map((call) => call[3]);
        expect(timelines.length).toBeGreaterThan(0);
        for (const timeline of timelines) {
            expect(timeline?.secondsAtBeat(4)).toBe(3);
            expect(timeline?.tempoAtBeat(4)).toBe(60);
        }
    });

    it('moves every note by the strip’s latency compensation, as the audio clips and the web notes move', async () => {
        const { transport, commands } = capturingTransport(FRAMES);
        vi.mocked(getCompensationDelay).mockReturnValueOnce(0.25);

        await renderKeys({ transport, clips: [midiClip({ id: 'clip-a', startBeat: 0, endBeat: 4 })] });

        const scheduled = commands.find((command) => command.kind === 'schedule-midi');
        expect(scheduled?.kind === 'schedule-midi' ? scheduled.notes.map((entry) => entry.time) : null).toEqual([
            0.25, 0.75, 1.25, 1.75,
        ]);
    });

    it('sends nothing for a muted clip, and no command at all for a track with no notes', async () => {
        const { transport, commands } = capturingTransport(FRAMES);

        const result = await renderKeys({
            transport,
            clips: [midiClip({ id: 'clip-a', muted: true })],
        });

        expect(result.outcome).toBe('rendered');
        expect(commands.filter((command) => command.kind === 'schedule-midi')).toEqual([]);
    });

    it('declines a hosted instrument track when no MIDI projection is configured, sending no notes', async () => {
        const { transport, commands } = capturingTransport(FRAMES);
        offlineMidiEventProjectorState.createProjector = null;

        const result = await renderKeys({ transport, clips: [midiClip({ id: 'clip-a' })] });

        expect(result).toEqual({
            outcome: 'declined',
            reason: 'the MIDI projection is not configured for the native render',
        });
        expect(commands.some((command) => command.kind === 'schedule-midi')).toBe(false);
    });

    it('declines a MIDI track whose note sink is not a loaded hosted instrument', async () => {
        const { transport } = capturingTransport(FRAMES);

        const result = await renderKeys({
            transport,
            devices: [gluten],
            clips: [midiClip({ id: 'clip-a' })],
        });

        expect(result).toEqual({
            outcome: 'declined',
            reason: 'MIDI clip on track "Keys" reached the native path',
        });
    });
});

describe('renderOfflineWithNativeEngine — Cancel during the native render (#4592)', () => {
    /**
     * A transport whose render waits until cancelled, then rejects the way the
     * native side does — with the IPC prefix the desktop bridge adds in front.
     */
    function cancellableTransport(
        frames: number,
        cancelledFailure = new Error(
            "Error invoking remote method 'sourdaw:invoke:render_graph_offline': " +
                'Error: offline-render-cancelled: the render was cancelled'
        )
    ) {
        const renderIds: (string | undefined)[] = [];
        const cancels: string[] = [];
        let cancelRender: () => void = () => {};
        let finishRender: () => void = () => {};
        const base = capturingTransport(frames).transport;
        const transport: NativeGraphTransport = {
            ...base,
            renderGraphOffline: ({ renderId }) => {
                renderIds.push(renderId);
                return new Promise<Uint8Array>((resolve, reject) => {
                    finishRender = () => resolve(new Uint8Array(frames * 8));
                    cancelRender = () => reject(cancelledFailure);
                });
            },
            cancelGraphOfflineRender: (renderId) => {
                cancels.push(renderId);
                cancelRender();
                return Promise.resolve();
            },
        };
        return {
            transport,
            renderIds,
            cancels,
            finish: () => finishRender(),
            cancelNatively: () => cancelRender(),
        };
    }

    beforeEach(() => {
        vi.stubGlobal('AudioBuffer', StubAudioBuffer);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('cancels the render it started, by the id it started it under, and ends as Export cancelled', async () => {
        const frames = 480;
        const { transport, renderIds, cancels } = cancellableTransport(frames);
        const controller = new AbortController();

        const rendering = renderOneTrack({ transport, frames, devices: [], abortSignal: controller.signal });
        await vi.waitFor(() => expect(renderIds).toHaveLength(1));
        controller.abort();

        await expect(rendering).rejects.toThrow('Export cancelled');
        expect(renderIds[0]).toEqual(expect.any(String));
        expect(cancels).toEqual([renderIds[0]]);
    });

    it('ends as Export cancelled when the cancelled render fails for a reason of its own', async () => {
        const frames = 480;
        const { transport, renderIds } = cancellableTransport(frames, new Error('engine stream stopped'));
        const controller = new AbortController();

        const rendering = renderOneTrack({ transport, frames, devices: [], abortSignal: controller.signal });
        await vi.waitFor(() => expect(renderIds).toHaveLength(1));
        controller.abort();

        await expect(rendering).rejects.toThrow('Export cancelled');
    });

    it('ends as Export cancelled when the native side cancels the render with no signal or flag raised (#6911)', async () => {
        // Quit cancels every native render in flight from the native side:
        // no abort signal fires and no export flag is raised, so only the
        // native refusal's own text says the render was cancelled.
        const frames = 480;
        const { transport, renderIds, cancels, cancelNatively } = cancellableTransport(frames);

        const rendering = renderOneTrack({ transport, frames, devices: [] });
        await vi.waitFor(() => expect(renderIds).toHaveLength(1));
        cancelNatively();

        await expect(rendering).rejects.toThrow('Export cancelled');
        expect(cancels).toEqual([]);
    });

    it('sends no cancel for an abort after the render settled', async () => {
        const frames = 480;
        const { transport, renderIds, cancels, finish } = cancellableTransport(frames);
        const controller = new AbortController();

        const rendering = renderOneTrack({ transport, frames, devices: [], abortSignal: controller.signal });
        await vi.waitFor(() => expect(renderIds).toHaveLength(1));
        finish();
        const result = await rendering;
        controller.abort();

        expect(result.outcome).toBe('rendered');
        expect(cancels).toEqual([]);
    });

    it('sends no cancel and starts no render for an export cancelled before it reached the render', async () => {
        const frames = 480;
        const { transport, renderIds, cancels } = cancellableTransport(frames);
        const controller = new AbortController();
        controller.abort();

        await expect(
            renderOneTrack({ transport, frames, devices: [], abortSignal: controller.signal })
        ).rejects.toThrow('Export cancelled');
        expect(renderIds).toEqual([]);
        expect(cancels).toEqual([]);
    });

    it('names a fresh render id for every render', async () => {
        const frames = 480;
        const { transport, renderIds, finish } = cancellableTransport(frames);

        for (let attempt = 0; attempt < 2; attempt++) {
            const rendering = renderOneTrack({ transport, frames, devices: [] });
            await vi.waitFor(() => expect(renderIds).toHaveLength(attempt + 1));
            finish();
            await rendering;
        }

        expect(new Set(renderIds).size).toBe(2);
    });
});

describe('Proof retained Lookahead native automation', () => {
    function lane(
        parameter: string,
        start: number,
        end: number,
        min: number,
        max: number,
        enabled = true
    ): StoredAutomationLane {
        return {
            id: `lane-${parameter}`,
            trackId: 'audio-1',
            parameterId: `proof-1:${parameter}`,
            parameterName: parameter,
            points: [
                { id: `${parameter}-point-0`, beat: 0, value: start, curve: 'step', tension: 0 },
                { id: `${parameter}-point-1`, beat: 1, value: end, curve: 'step', tension: 0 },
            ],
            enabled,
            visible: true,
            collapsed: false,
            objects: [],
            minValue: min,
            maxValue: max,
        };
    }

    async function project(start: number, lanes: StoredAutomationLane[]) {
        const { restoreAutomationSnapshot } = await import('#/modules/Automation/useCases');
        const { isDeviceParameterAutomatable, clampDeviceParameterValue, quantiseDeviceParameterValue } =
            await import('#/modules/Arrangement/useCases');
        const { nativeLiveGraphSession } = await import('../../livePlayback/nativeLiveGraphSessionState');
        const { readLiveAutomationWrites } = await import('../../livePlayback/readLiveAutomationWrites');
        const previousAutomation = automationStore.value;
        const previousProjector = offlinePpqEndpointProjectorState.project;
        const previousIsAutomatable = offlineDeviceParameterLawState.isAutomatable;
        const previousClamp = offlineDeviceParameterLawState.clampValue;
        const previousQuantise = offlineDeviceParameterLawState.quantiseValue;
        const previousStrips = nativeLiveGraphSession.carriedStripIds;
        const previousChains = nativeLiveGraphSession.nativeChainByStripId;
        offlineDeviceParameterLawState.isAutomatable = isDeviceParameterAutomatable;
        offlineDeviceParameterLawState.clampValue = clampDeviceParameterValue;
        offlineDeviceParameterLawState.quantiseValue = quantiseDeviceParameterValue;
        offlinePpqEndpointProjectorState.project = halfSecondPerBeat;
        nativeLiveGraphSession.carriedStripIds = new Set(['audio-1']);
        nativeLiveGraphSession.nativeChainByStripId = new Map([['audio-1', ['proof-1']]]);
        vi.stubGlobal('AudioBuffer', StubAudioBuffer);
        try {
            const device: Device = {
                id: 'proof-1',
                name: 'Proof',
                type: 'proof',
                bypassed: false,
                parameterValues: { lim_lookahead: start, output_gain: 0 },
            };
            const track = createTrack({ id: 'audio-1', name: 'Proof', automationMode: 'read', devices: [device] });
            const savedProject = JSON.stringify({ lanes });
            restoreAutomationSnapshot(JSON.parse(savedProject));
            const live = readLiveAutomationWrites({
                stripTracks: [track],
                sampleRate: 48_000,
                regionStartSeconds: 0,
                regionEndSeconds: 1,
            });
            const liveWrites: { parameter: string; frame: number; value: number }[] = [];
            for (const { target, writes } of live.entries) {
                if (target.kind !== 'device-parameter') {
                    continue;
                }
                for (const write of writes) {
                    if (write.shape === 'step') {
                        liveWrites.push({
                            parameter: target.parameterId,
                            frame: Math.round(write.time * 48_000),
                            value: write.value,
                        });
                    }
                }
            }
            const gainWrites = liveWrites.filter((write) => write.parameter === 'output_gain');
            expect(liveWrites.some((write) => write.parameter === 'lim_lookahead')).toBe(false);
            expect(gainWrites[0]).toEqual({ parameter: 'output_gain', frame: 0, value: 0 });
            expect(gainWrites.find((write) => write.value !== 0)?.frame).toBe(24_000);
            expect(gainWrites.at(-1)?.value).toBeCloseTo(-6, 3);
            expect(gainWrites.every((write, index) => index === 0 || write.value <= gainWrites[index - 1]!.value)).toBe(
                true
            );
            const { transport, commands } = capturingTransport(48_000);
            const result = await renderOneTrack({ transport, frames: 48_000, devices: [device] });
            expect(automationStore.value?.lanes).toEqual(lanes);
            return { device, live, liveWrites, commands, result };
        } finally {
            automationStore.set(previousAutomation);
            offlinePpqEndpointProjectorState.project = previousProjector;
            offlineDeviceParameterLawState.isAutomatable = previousIsAutomatable;
            offlineDeviceParameterLawState.clampValue = previousClamp;
            offlineDeviceParameterLawState.quantiseValue = previousQuantise;
            nativeLiveGraphSession.carriedStripIds = previousStrips;
            nativeLiveGraphSession.nativeChainByStripId = previousChains;
            vi.unstubAllGlobals();
        }
    }

    it.each([
        { name: 'static 1 ms', start: 1, lanes: [lane('output_gain', 0, -6, -24, 24)] },
        { name: 'static 10 ms', start: 10, lanes: [lane('output_gain', 0, -6, -24, 24)] },
        {
            name: 'disabled retained lane',
            start: 1,
            lanes: [lane('lim_lookahead', 1, 10, 0.5, 10, false), lane('output_gain', 0, -6, -24, 24)],
        },
    ])('renders $name with static Lookahead and matching Gain writes', async ({ start, lanes }) => {
        const { device, live, liveWrites, commands, result } = await project(start, lanes);
        expect(live.exclusions.some((entry) => entry.subjectId === 'lane-lim_lookahead')).toBe(false);
        expect(result.outcome).toBe('rendered');
        const strip = commands.find(
            (command): command is Extract<NativeGraphWireCommand, { kind: 'create-track-strip' }> =>
                command.kind === 'create-track-strip' && command.trackId === 'audio-1'
        );
        expect(strip?.devices.find((item) => item.id === device.id)?.parameterValues).toEqual(device.parameterValues);
        const offlineWrites: { parameter: string; frame: number; value: number }[] = [];
        for (const command of commands) {
            if (command.kind === 'write-device-parameter' && command.write.shape === 'step') {
                offlineWrites.push({
                    parameter: command.target.parameterId,
                    frame: Math.round(command.write.time * 48_000),
                    value: command.write.value,
                });
            }
        }
        expect(offlineWrites).toEqual(liveWrites);
    });

    it.each([
        { name: '1 to 10 ms', start: 1, end: 10 },
        { name: '10 to 1 ms', start: 10, end: 1 },
    ])('declines active retained Lookahead $name without native commands', async ({ start, end }) => {
        const lanes = [lane('lim_lookahead', start, end, 0.5, 10), lane('output_gain', 0, -6, -24, 24)];
        const { live, commands, result } = await project(start, lanes);
        expect(live.exclusions.some((entry) => entry.subjectId === 'lane-lim_lookahead')).toBe(true);
        expect(result).toEqual({
            outcome: 'declined',
            reason: 'automation lane "lim_lookahead" on track "Vocals" names a device parameter the native render cannot carry',
        });
        expect(commands).toEqual([]);
    });
});

describe('renderOfflineWithNativeEngine — audio clips end at the region end', () => {
    const BUFFER_ID = 'region-end-buffer';

    beforeEach(() => {
        vi.stubGlobal('AudioBuffer', StubAudioBuffer);
        audioBufferCache.set(
            BUFFER_ID,
            new StubAudioBuffer({
                length: 48_000 * 10,
                numberOfChannels: 2,
                sampleRate: 48_000,
            }) as unknown as AudioBuffer
        );
    });

    afterEach(() => {
        audioBufferCache.remove(BUFFER_ID);
        vi.unstubAllGlobals();
        vi.mocked(getCompensationDelay).mockReturnValue(0);
    });

    /** The [start, length] of every clip sent for one audio clip over beats 2-4 (1 s to 2 s at 120 BPM), rendered over 8 s. */
    async function scheduledClips(regionEndSeconds: number) {
        const playbacks = await scheduledPlaybacks(regionEndSeconds);
        return playbacks.map((playback) => [playback.startTime, playback.durationSeconds]);
    }

    async function runNativeRender(
        regionEndSeconds: number,
        clipFields: Pick<Clip, 'startBeat' | 'endBeat' | 'fadeInBeats' | 'fadeOutBeats'> & Partial<Clip> = {
            startBeat: 2,
            endBeat: 4,
            fadeInBeats: 0,
            fadeOutBeats: 0,
        },
        timeline: Pick<NativeOfflineRenderInput, 'sampleRate' | 'defaultTempo' | 'projectPpqEndpoints'> = {
            sampleRate: 48_000,
            defaultTempo: 120,
            projectPpqEndpoints: halfSecondPerBeat,
        },
        options: {
            capability?: 'supported' | 'mismatched';
            contributes?: boolean;
            frameCount?: number;
            gain?: number;
        } = {}
    ) {
        const frameCount = options.frameCount ?? timeline.sampleRate * 8;
        const { transport, commands } = capturingTransport(frameCount, { acceptsSamples: true });
        const registerSample = vi.spyOn(transport, 'registerTimelineSample');
        const mapBatch = vi.spyOn(transport, 'mapGraphBatch');
        const render = vi.spyOn(transport, 'renderGraphOffline');
        const audio = createTrack({
            id: 'audio-1',
            name: 'Vocals',
            clips: [
                {
                    id: 'clip-audio',
                    trackId: 'audio-1',
                    name: 'clip-audio',
                    type: 'audio',
                    audioBufferId: BUFFER_ID,
                    ...clipFields,
                    gain: options.gain ?? 1,
                    color: '#00ff00',
                    locked: false,
                    muted: false,
                },
            ],
        });
        let receipt: NativeOfflineRenderInput['receipt'];
        if (options.capability) {
            let receiptTransport = transport;
            if (options.capability !== 'supported') {
                receiptTransport = capturingTransport(frameCount).transport;
            }
            receipt = {
                available: true,
                transport: receiptTransport,
                graphCapabilities: { fractionalClipFadeIntervals: true },
            };
        }
        const result = await renderOfflineWithNativeEngine({
            transport,
            receipt,
            ...timeline,
            frameCount,
            durationSeconds: 8,
            regionEndSeconds,
            masterGainValue: 1,
            changes: [],
            resolveTempoAtBeat: ({ defaultTempo }) => defaultTempo,
            renderableTracks: [audio],
            scheduledTracks: [audio],
            contributingTrackIds: new Set(options.contributes === false ? [] : ['audio-1']),
            soloGatedByTrackId: new Map(),
            vcaMultiplierByTrackId: new Map(),
        });
        return { result, commands, registerSample, mapBatch, render };
    }

    async function scheduledPlaybacks(
        regionEndSeconds: number,
        clipFields?: Pick<Clip, 'startBeat' | 'endBeat' | 'fadeInBeats' | 'fadeOutBeats'> & Partial<Clip>,
        timeline?: Pick<NativeOfflineRenderInput, 'sampleRate' | 'defaultTempo' | 'projectPpqEndpoints'>,
        options?: {
            capability?: 'supported' | 'mismatched';
            contributes?: boolean;
            frameCount?: number;
            gain?: number;
        }
    ) {
        const { result, commands } = await runNativeRender(regionEndSeconds, clipFields, timeline, options);
        expect(result.outcome === 'declined' ? result.reason : result.outcome).toBe('rendered');
        return commands.flatMap((command) => (command.kind === 'schedule-clip' ? [command.playback] : []));
    }

    it('plays a clip that ends inside the region whole, with no window', async () => {
        expect(await scheduledClips(4)).toEqual([[1, 1]]);
        expect((await scheduledPlaybacks(4))[0]).not.toHaveProperty('window');
    });

    it('sends a straddling clip whole, windowed to the region end with a closing fade', async () => {
        const [playback] = await scheduledPlaybacks(1.5);

        expect(playback).toMatchObject({ startTime: 1, durationSeconds: 1 });
        expect(playback!.window).toEqual({
            fromFrame: 0,
            toFrame: 24_000,
            atFrame: 48_000,
            sampleRate: 48_000,
            closingFadeFrames: 144,
        });
    });

    it('states the drawn fades of the uncut clip for a region end that cuts inside its fade-out', async () => {
        const [playback] = await scheduledPlaybacks(6, {
            startBeat: 0,
            endBeat: 16,
            fadeInBeats: 8,
            fadeOutBeats: 8,
        });

        expect(playback).toMatchObject({
            startTime: 0,
            durationSeconds: 8,
            fade: { fadeIn: { reachesFullAt: 4 }, fadeOut: { beginsAt: 4 } },
            window: { fromFrame: 0, toFrame: 288_000, atFrame: 0, sampleRate: 48_000, closingFadeFrames: 144 },
        });
    });

    it('holds the closing fade to a window shorter than 3 ms', async () => {
        const [playback] = await scheduledPlaybacks(1.002);

        expect(playback!.window).toMatchObject({ toFrame: 96, closingFadeFrames: 96 });
    });

    it('sends no clip that starts at or after the region end', async () => {
        expect(await scheduledClips(1)).toEqual([]);
    });

    it('windows only the pass a region end cuts in a looped clip', async () => {
        const playbacks = await scheduledPlaybacks(1.25, {
            startBeat: 0,
            endBeat: 4,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            loopEnabled: true,
            loopLength: 1,
        });

        expect(playbacks.map((playback) => playback.startTime)).toEqual([0, 0.5, 1]);
        expect(playbacks.map((playback) => playback.window)).toEqual([
            undefined,
            undefined,
            { fromFrame: 0, toFrame: 12_000, atFrame: 48_000, sampleRate: 48_000, closingFadeFrames: 144 },
        ]);
    });

    it('sends absolute crossing intervals and keeps the region cut independent', async () => {
        const playbacks = await scheduledPlaybacks(
            3.25,
            { startBeat: 0, endBeat: 8, fadeInBeats: 3.00001, fadeOutBeats: 3.00001, loopEnabled: true, loopLength: 1 },
            undefined,
            { capability: 'supported' }
        );
        expect(playbacks[0]?.fade).toMatchObject({
            fractionalIntervals: { fadeIn: { startTime: 0, endTime: 3.00001 * 0.5, startGain: 0, endGain: 1 } },
        });
        expect(playbacks[5]?.fade).toMatchObject({
            fractionalIntervals: {
                legacy: { microFadeSeconds: 0.003 },
                fadeOut: { startTime: (8 - 3.00001) * 0.5, endTime: 4, startGain: 1, endGain: 0 },
            },
        });
        expect(playbacks[6]?.window).toMatchObject({ toFrame: 12_000, closingFadeFrames: 144 });
    });

    it.each([undefined, 'mismatched'] as const)(
        'declines a crossing without the matching capability (%s) before native writes',
        async (capability) => {
            const { result, commands, registerSample, mapBatch, render } = await runNativeRender(
                3.25,
                { startBeat: 0, endBeat: 8, fadeInBeats: 3, fadeOutBeats: 3, loopEnabled: true, loopLength: 1 },
                undefined,
                { capability }
            );
            expect(result).toEqual({
                outcome: 'declined',
                reason: 'clip "clip-audio" on track "Vocals" has a loop-spanning fade; update the native addon to a version matching the app',
            });
            expect(commands).toEqual([]);
            expect(registerSample).not.toHaveBeenCalled();
            expect(mapBatch).not.toHaveBeenCalled();
            expect(render).not.toHaveBeenCalled();
        }
    );

    it('keeps inaudible crossings and noncontributing tracks on the legacy path', async () => {
        const clip = { startBeat: 0, endBeat: 8, fadeInBeats: 0, fadeOutBeats: 3, loopEnabled: true, loopLength: 1 };
        const early = await scheduledPlaybacks(1, clip);
        expect(early.every((playback) => !('fractionalIntervals' in playback.fade))).toBe(true);
        const silent = await scheduledPlaybacks(4, clip, undefined, { contributes: false });
        expect(silent.every((playback) => !('fractionalIntervals' in playback.fade))).toBe(true);
    });

    it('keeps a crossing beyond the rendered frames and a zero-gain crossing on the legacy path', async () => {
        const release = { startBeat: 0, endBeat: 8, fadeInBeats: 0, fadeOutBeats: 3, loopEnabled: true, loopLength: 1 };
        const bounded = await scheduledPlaybacks(4, release, undefined, { frameCount: 48_000 });
        expect(bounded.every((playback) => !('fractionalIntervals' in playback.fade))).toBe(true);
        const silent = await scheduledPlaybacks(4, { ...release, fadeInBeats: 3 }, undefined, { gain: 0 });
        expect(silent.every((playback) => !('fractionalIntervals' in playback.fade))).toBe(true);
    });

    it('sends no window for a playback under half a frame at the region end', async () => {
        vi.mocked(getCompensationDelay).mockReturnValue(0.25);
        const wholeFrameBeats: NativeOfflineRenderInput['projectPpqEndpoints'] = ({ startPpq, endPpq, sampleRate }) => {
            const startSamples = Math.round(startPpq * 0.625 * sampleRate);
            const endSamples = Math.round(endPpq * 0.625 * sampleRate);
            return {
                startSamples,
                endSamples,
                durationSamples: endSamples - startSamples,
                startSeconds: startSamples / sampleRate,
                endSeconds: endSamples / sampleRate,
                durationSeconds: (endSamples - startSamples) / sampleRate,
            };
        };

        // The loop's second playback is what a negative source start leaves of its segment: under half a frame,
        // beginning 60 us before the delayed region end.
        const playbacks = await scheduledPlaybacks(
            2.81255717,
            {
                startBeat: 3,
                endBeat: 7.5,
                fadeInBeats: 0,
                fadeOutBeats: 0,
                loopEnabled: true,
                loopLength: 1.5,
                loopOriginBeat: 2.55,
            },
            { sampleRate: 22_050, defaultTempo: 96, projectPpqEndpoints: wholeFrameBeats }
        );

        const slivers = playbacks.filter((playback) => playback.durationSeconds * 22_050 < 0.5);
        expect(slivers).not.toEqual([]);
        expect(playbacks.filter((playback) => playback.window?.toFrame === 0)).toEqual([]);
    });
});
