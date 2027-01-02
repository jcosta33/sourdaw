import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';

import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    adjustmentLayerStore,
    trackStore,
    type AdjustmentLayer,
    type Device,
    type Track,
} from '#/modules/Arrangement/stores';
import { getEffectiveGain } from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { defaultExternalPluginParameterState, externalPluginParameterStore } from '#/modules/PluginHost/stores';
import * as synthVoices from '#/modules/Synth/useCases';
import { defaultTransportState } from '#/modules/Transport/stores';
import { beatAtSecondsFromAnchor, projectPpqEndpoints, resolveTempoAtBeat } from '#/modules/Transport/useCases';

import { setAudioDeviceRuntimeSink } from '../../../engine/audioDeviceRuntimeSink';
import { registeredParameterChase } from '../../../ports/registeredParameterChase';
import { type AudioDeviceStrategy } from '../../../repositories/deviceStrategy/setupDeviceStrategies';
import { UnsupportedDeviceTypeError } from '../../../repositories/deviceStrategy/unsupportedDeviceTypeError';
import { withNativeTimelineMaterialTransport } from '../../../repositories/nativeGraph/__tests__/withNativeTimelineMaterialTransport';
import {
    type MapGraphBatchInput,
    type NativeGraphTransport,
} from '../../../repositories/nativeGraph/nativeGraphTransport';
import { type NativeGraphWireCommand } from '../../../repositories/nativeGraph/serializeAudioGraphCommand';
import { offlineDeviceParameterLawState } from '../../../repositories/offlineScheduler/offlineDeviceParameterLawState';
import { type DeviceNodeEntry } from '../../buildDeviceChain';
import { clearAllReportedLatency } from '../../latencyCompensation/compensation/externalLatencyRegistry';
import { reportLatency } from '../../latencyCompensation/compensation/reportLatency';
import { builtinSynthVoice } from '../../scheduling/builtinSynthVoice';
import { exportCancellationState } from '../exportCancellationState';
import { type OfflineRenderProjectSource } from '../OfflineRenderSource';
import { renderTrackSubgraphOffline } from '../renderTrackSubgraphOffline';

// The voices this spec's notes sound through, as the composition root registers them.
builtinSynthVoice.configure(synthVoices);

const SAMPLE_RATE = 44_100;
const TEMPO = 120;

// Local, field-identical replica of Arrangement's TrackDummy fixture — foreign
// test fixtures have no compliant cross-module path (models are not re-exported).
const TrackDummy = {
    create: (overrides?: Partial<Track>): Track => ({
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
        outputId: 'master',
        automationMode: 'read',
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
    }),
};

function midiClip(overrides: Partial<Track['clips'][number]> = {}): Track['clips'][number] {
    return {
        id: 'clip-1',
        trackId: 'track-1',
        name: 'MIDI Clip',
        startBeat: 0,
        endBeat: 4,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#fff',
        locked: false,
        muted: false,
        ...overrides,
    };
}

// ---------------------------------------------------------------------------
// Sample-rendering harness
//
// The offline path is proved on the *samples it produces*, not on which calls
// it made: MD-4's failure is that a Fermenter track bakes as a triangle
// oscillator, and only the waveform tells those apart. Nodes here are
// unity-gain summing points; the two things that can emit signal are a
// `createOscillator()` (which renders its `type` at its `frequency`) and the
// instrument node the device chain hands back (which renders a pure sine for
// each held note). A triangle carries a 3rd harmonic at 1/9 of the fundamental;
// a sine carries none. That ratio is the assertion.
// ---------------------------------------------------------------------------

type Contribution = {
    startFrame: number;
    endFrame: number;
    sample: (frame: number) => number;
};

const contributions: Contribution[] = [];
const createdGains: { gain: { value: number }; connect: { mock: { calls: unknown[][] } } }[] = [];
const createdContexts: RenderHarnessContext[] = [];

/** What the tests read back off a strip the real builder produced. */
type HarnessStrip = {
    outputNode: { connect: { mock: { calls: unknown[][] } } };
    inputNode: Record<string, unknown>;
    postFaderGain: { gain: { value: number } };
    faderNode: { gain: ReturnType<typeof createParam> };
    panNode: { pan: ReturnType<typeof createParam> };
};

class RenderHarnessBuffer {
    readonly duration: number;
    readonly numberOfChannels: number;
    readonly sampleRate: number;
    readonly length: number;
    private readonly channels: Float32Array[];

    constructor({
        length,
        numberOfChannels,
        sampleRate,
    }: {
        length: number;
        numberOfChannels: number;
        sampleRate: number;
    }) {
        this.duration = length / sampleRate;
        this.length = length;
        this.numberOfChannels = numberOfChannels;
        this.sampleRate = sampleRate;
        this.channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
    }

    getChannelData(channel: number): Float32Array {
        return this.channels[channel]!;
    }

    copyToChannel(source: Float32Array, channel: number, startInChannel = 0): void {
        this.channels[channel]!.set(source, startInChannel);
    }
}

function triangleSample(frequency: number, frame: number): number {
    const phase = ((frequency * frame) / SAMPLE_RATE) % 1;
    return 4 * Math.abs(phase - 0.5) - 1;
}

function sineSample(frequency: number, frame: number): number {
    return Math.sin((2 * Math.PI * frequency * frame) / SAMPLE_RATE);
}

function midiFrequency(pitch: number): number {
    return 440 * 2 ** ((pitch - 69) / 12);
}

function createParam(value = 0) {
    return {
        value,
        setValueAtTime: vi.fn(),
        setTargetAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
        cancelScheduledValues: vi.fn(),
    };
}

function createNode() {
    return {
        connect: vi.fn((destination: unknown) => destination),
        disconnect: vi.fn(),
        numberOfInputs: 1,
    };
}

/** Whether a direct connect or a connector's unity-gain tree leads to `destination`. */
function connectionReaches(source: { connect: { mock: { calls: unknown[][] } } }, destination: unknown): boolean {
    const seen = new Set<object>();
    const stack: unknown[] = [source];
    while (stack.length > 0) {
        const current = stack.pop();
        if (current === destination) {
            return true;
        }
        if (!current || typeof current !== 'object' || seen.has(current)) {
            continue;
        }
        seen.add(current);
        const calls = (current as { connect?: { mock?: { calls?: unknown[][] } } }).connect?.mock?.calls;
        if (!Array.isArray(calls)) {
            continue;
        }
        for (const call of calls) {
            stack.push(call[0]);
        }
    }
    return false;
}

class RenderHarnessContext {
    readonly destination = createNode();
    currentTime = 0;

    constructor(
        readonly numberOfChannels: number,
        readonly length: number,
        readonly sampleRate: number
    ) {
        createdContexts.push(this);
    }

    createGain() {
        const gain = { ...createNode(), gain: createParam(1) };
        createdGains.push(gain);
        return gain;
    }

    createStereoPanner() {
        return { ...createNode(), pan: createParam(0) };
    }

    readonly createBiquadFilter = vi.fn(() => ({
        ...createNode(),
        type: 'lowpass',
        frequency: createParam(350),
        Q: createParam(1),
        gain: createParam(0),
    }));

    createDelay() {
        return { ...createNode(), delayTime: createParam(0) };
    }

    createBufferSource() {
        return {
            ...createNode(),
            buffer: null as AudioBuffer | null,
            playbackRate: createParam(1),
            start: vi.fn(),
            stop: vi.fn(),
        };
    }

    createOscillator() {
        const oscillator = {
            ...createNode(),
            type: 'sine',
            frequency: createParam(440),
            detune: createParam(0),
            start: vi.fn((when = 0) => {
                oscillator.startFrame = Math.round(when * SAMPLE_RATE);
            }),
            stop: vi.fn((when = 0) => {
                contributions.push({
                    startFrame: oscillator.startFrame,
                    endFrame: Math.round(when * SAMPLE_RATE),
                    sample: (frame) => triangleSample(oscillator.frequency.value, frame),
                });
            }),
            startFrame: 0,
        };
        return oscillator;
    }

    suspend(_seconds?: number): Promise<void> {
        return Promise.resolve();
    }

    resume(): Promise<void> {
        return Promise.resolve();
    }

    startRendering(): Promise<AudioBuffer> {
        const buffer = new RenderHarnessBuffer({
            length: this.length,
            numberOfChannels: this.numberOfChannels,
            sampleRate: this.sampleRate,
        });
        const channel = buffer.getChannelData(0);
        for (const contribution of contributions) {
            const end = Math.min(this.length, contribution.endFrame);
            for (let frame = Math.max(0, contribution.startFrame); frame < end; frame++) {
                channel[frame] = channel[frame]! + contribution.sample(frame);
            }
        }
        return Promise.resolve(buffer as unknown as AudioBuffer);
    }
}

/** Magnitude of `data` at `frequency`, normalized by window length. */
function magnitudeAt(data: Float32Array, frequency: number): number {
    let real = 0;
    let imaginary = 0;
    for (let frame = 0; frame < data.length; frame++) {
        const angle = (2 * Math.PI * frequency * frame) / SAMPLE_RATE;
        real += data[frame]! * Math.cos(angle);
        imaginary += data[frame]! * Math.sin(angle);
    }
    return Math.hypot(real, imaginary) / data.length;
}

const mocks = vi.hoisted(() => ({
    buildDeviceChain: vi.fn(),
    getAudioContext: vi.fn(() => ({ sampleRate: SAMPLE_RATE })),
    instrumentNoteOn: vi.fn(),
    instrumentNoteOff: vi.fn(),
    /** Device factories for the cases that drive the real chain build. */
    createDevice: vi.fn<(ctx: BaseAudioContext, device: Device) => Promise<AudioDeviceStrategy>>(),
    isDesktopRuntime: vi.fn<() => boolean>(() => true),
    /** Fader level the real strip builder computed, per track, in build order. */
    builtFaderGains: new Map<string, number>(),
    /** The full strip the real builder produced, per track id, for wiring reads. */
    builtStripsById: new Map<string, HarnessStrip>(),
    /** What a latent built-in's throwaway engine measures, per device type, in seconds. */
    measuredLatencySeconds: new Map<string, number>(),
    probeNativeGraphTransport: vi.fn(),
    readNativeOfflineHostedRuntime: vi.fn(),
}));

vi.mock('../../../repositories/nativeGraph/probeNativeGraphTransport', () => ({
    probeNativeGraphTransport: mocks.probeNativeGraphTransport,
}));
vi.mock('../readNativeOfflineHostedRuntime', () => ({
    readNativeOfflineHostedRuntime: mocks.readNativeOfflineHostedRuntime,
}));

vi.mock('../../buildDeviceChain', () => ({ buildDeviceChain: mocks.buildDeviceChain }));
vi.mock('../../../repositories/deviceLatency/measureLatentDeviceLatency', () => ({
    measureLatentDeviceLatency: (deviceType: string, _parameters: unknown, sampleRate: number) =>
        Promise.resolve((mocks.measuredLatencySeconds.get(deviceType) ?? 0) * sampleRate),
}));
vi.mock('../../engineAccess/getAudioContext', () => ({ getAudioContext: mocks.getAudioContext }));
vi.mock('../../../repositories/deviceStrategy/isDesktopExternalPluginRuntime', () => ({
    isDesktopExternalPluginRuntime: mocks.isDesktopRuntime,
}));
vi.mock('../../../repositories/deviceStrategy/setupDeviceStrategies', () => ({
    createDeviceRegistry: () => ({ createDevice: mocks.createDevice }),
}));

// The real strip builder runs; this only records the level it computed so a
// rendered track's fader can be read back and compared against live.
vi.mock('../createOfflineTrackStrip', async (importOriginal) => {
    const original = await importOriginal<typeof import('../createOfflineTrackStrip')>();
    return {
        createOfflineTrackStrip: async (
            ...args: Parameters<typeof original.createOfflineTrackStrip>
        ): ReturnType<typeof original.createOfflineTrackStrip> => {
            const strip = await original.createOfflineTrackStrip(...args);
            mocks.builtFaderGains.set(
                stripKeyForGain(args[1].gain),
                strip.faderNode.gain.value * strip.vcaGainNode.gain.value
            );
            mocks.builtStripsById.set(args[1].id, strip as unknown as HarnessStrip);
            return strip;
        },
    };
});

/** Tracks in these cases carry distinct stored gains, so gain identifies them. */
function stripKeyForGain(gain: number): string {
    return `gain:${gain}`;
}

/**
 * Stands in for a worklet instrument's control surface: each note it is handed
 * renders as a sine at that pitch, so the buffer says which generator sounded.
 */
function createInstrumentEntry(deviceId: string, deviceType: string): DeviceNodeEntry {
    const heldNotes = new Map<number, number>();
    return {
        deviceId,
        deviceType,
        contributesAudio: true,
        node: {} as DeviceNodeEntry['node'],
        strategy: {} as DeviceNodeEntry['strategy'],
        instrumentControls: {
            noteOn: ({ noteOrPad: note, velocity, midiNote, sampleFrame }) => {
                mocks.instrumentNoteOn(note, velocity, midiNote, sampleFrame);
                heldNotes.set(note, sampleFrame ?? 0);
            },
            noteOff: ({ noteOrPad: note, sampleFrame }) => {
                mocks.instrumentNoteOff(note, sampleFrame);
                const startFrame = heldNotes.get(note);
                if (startFrame === undefined) {
                    return;
                }
                heldNotes.delete(note);
                const frequency = midiFrequency(note);
                contributions.push({
                    startFrame,
                    endFrame: sampleFrame ?? startFrame,
                    sample: (frame) => sineSample(frequency, frame),
                });
            },
        },
    };
}

function createHistorySensitiveInstrumentEntry(deviceId: string): DeviceNodeEntry {
    let previousPitch: number | null = null;
    const heldNotes = new Map<number, { startFrame: number; amplitude: number }>();
    return {
        deviceId,
        deviceType: 'fermenter',
        contributesAudio: true,
        node: {} as DeviceNodeEntry['node'],
        strategy: {} as DeviceNodeEntry['strategy'],
        instrumentControls: {
            noteOn: ({ noteOrPad: note, sampleFrame }) => {
                const amplitude = previousPitch === null ? 0.25 : previousPitch / 100;
                previousPitch = note;
                heldNotes.set(note, { startFrame: sampleFrame ?? 0, amplitude });
            },
            noteOff: ({ noteOrPad: note, sampleFrame }) => {
                const held = heldNotes.get(note);
                if (!held) {
                    return;
                }
                heldNotes.delete(note);
                contributions.push({
                    startFrame: held.startFrame,
                    endFrame: sampleFrame ?? held.startFrame,
                    sample: (frame) => held.amplitude * sineSample(midiFrequency(note), frame),
                });
            },
        },
    };
}

/**
 * The stand-in the stubbed device factories hand back for a device that does
 * build: just enough node surface for `buildDeviceChain`'s wiring and for
 * `connectOfflineSidechainRoutes` to see a two-input detector.
 */
function createCompressorStrategy(): AudioDeviceStrategy {
    const inputNode = { ...createNode(), numberOfInputs: 2 } as unknown as AudioNode;
    const outputNode = createNode() as unknown as AudioNode;
    return {
        node: { inputNode, outputNode, nodes: [] },
        acceptsNotes: false,
        setParam: vi.fn(),
        resolveOfflineAutomation: () => null,
        destroy: vi.fn(),
    };
}

describe('renderTrackSubgraphOffline', () => {
    beforeEach(async () => {
        setAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        vi.clearAllMocks();
        contributions.length = 0;
        createdGains.length = 0;
        createdContexts.length = 0;
        mocks.builtStripsById.clear();
        vi.stubGlobal('OfflineAudioContext', RenderHarnessContext);
        vi.stubGlobal('AudioBuffer', RenderHarnessBuffer);
        mocks.getAudioContext.mockReturnValue({ sampleRate: SAMPLE_RATE });
        mocks.buildDeviceChain.mockResolvedValue([]);
        mocks.probeNativeGraphTransport.mockResolvedValue({
            available: false,
            reason: 'test browser default',
            runtime: 'browser',
        });
        mocks.readNativeOfflineHostedRuntime.mockReturnValue({
            loadedInstanceIds: new Set<string>(),
            onDesktopRuntime: true,
            pluginKind: () => null,
        });

        const { configureOfflineMidiEventProjection } = await import('../../configureOfflineMidiEventProjection');
        const { configureOfflinePpqEndpointProjection } = await import('../../configureOfflinePpqEndpointProjection');
        const { configureOfflineYeastMidiProcessing } = await import('../../configureOfflineYeastMidiProcessing');
        configureOfflinePpqEndpointProjection({
            resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
            project: ({ startPpq, endPpq, defaultTempo, sampleRate }) => {
                const startSamples = Math.round((startPpq / defaultTempo) * 60 * sampleRate);
                const endSamples = Math.round((endPpq / defaultTempo) * 60 * sampleRate);
                return {
                    startSamples,
                    endSamples,
                    durationSamples: endSamples - startSamples,
                    startSeconds: startSamples / sampleRate,
                    endSeconds: endSamples / sampleRate,
                    durationSeconds: (endSamples - startSamples) / sampleRate,
                };
            },
        });
        registeredParameterChase.fill(() => []);
        configureOfflineMidiEventProjection({
            createProjector: () => (input) => input.events,
            selectProbability: () => true,
            createChordPitchProjector: () => (input) => input.pitch,
            evaluateAutomationValue: () => 0,
        });
        configureOfflineYeastMidiProcessing({ createProcessor: () => () => [] });

        const { trackStore } = await import('#/modules/Arrangement/stores');
        const { midiStore } = await import('#/modules/MIDI/stores');
        const { transportStore } = await import('#/modules/Transport/stores');
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        transportStore.set({ ...transportStore.value!, tempo: TEMPO });
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: { 'clip-1': [{ id: 'note-1', pitch: 69, startBeat: 0, duration: 1, velocity: 100 }] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
    });

    it('bakes the track instrument, not a triangle oscillator, into the rendered samples', async () => {
        const track = TrackDummy.create({
            id: 'track-1',
            kind: 'midi',
            clips: [midiClip()],
            devices: [
                { id: 'fermenter-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
            ],
        });
        mocks.buildDeviceChain.mockResolvedValue([createInstrumentEntry('fermenter-1', 'fermenter')]);

        const buffer = await renderTrackSubgraphOffline({
            targetTrackId: track.id,
            renderTracks: [track],
            startBeat: 0,
            endBeat: 4,
        });

        expect(buffer).not.toBeNull();
        // The note is A4 for one beat at 120 bpm: frames 0..22050.
        const note = buffer!.getChannelData(0).subarray(0, Math.round(0.5 * SAMPLE_RATE));
        const fundamental = magnitudeAt(note, 440);
        const thirdHarmonic = magnitudeAt(note, 1320);

        // The instrument sounded: a fundamental at the note's pitch is present…
        expect(fundamental).toBeGreaterThan(0.4);
        // …and it carries no third harmonic. A triangle-oscillator stub renders
        // the 3rd at 1/9 (≈0.111) of the fundamental — that is the MD-4 signature.
        expect(thirdHarmonic / fundamental).toBeLessThan(0.02);
        expect(mocks.instrumentNoteOn).toHaveBeenCalledWith(69, 100, undefined, 0);
        expect(mocks.instrumentNoteOff).toHaveBeenCalledWith(69, Math.round(0.5 * SAMPLE_RATE));
    });

    it('returns the requested region with the same instrument history as a full playthrough', async () => {
        const track = TrackDummy.create({
            id: 'track-1',
            kind: 'midi',
            clips: [midiClip({ endBeat: 8 })],
            devices: [
                { id: 'fermenter-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
            ],
        });
        const { midiStore } = await import('#/modules/MIDI/stores');
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: {
                'clip-1': [
                    { id: 'origin', pitch: 48, startBeat: 0, duration: 1, velocity: 100 },
                    { id: 'region', pitch: 72, startBeat: 4, duration: 1, velocity: 100 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        mocks.buildDeviceChain.mockImplementation(() =>
            Promise.resolve([createHistorySensitiveInstrumentEntry('fermenter-1')])
        );
        let scheduleTally = {
            scheduledNotes: 0,
            scheduledBuffers: [] as AudioBuffer[],
            withheldDeviceTypes: [] as string[],
        };

        const full = await renderTrackSubgraphOffline({
            targetTrackId: track.id,
            renderTracks: [track],
            startBeat: 0,
            endBeat: 8,
        });
        const expected = full!.getChannelData(0).slice(2 * SAMPLE_RATE, 4 * SAMPLE_RATE);
        contributions.length = 0;

        const region = await renderTrackSubgraphOffline({
            targetTrackId: track.id,
            renderTracks: [track],
            startBeat: 4,
            endBeat: 8,
            onScheduled: (tally) => {
                scheduleTally = tally;
            },
        });

        expect(region!.length).toBe(expected.length);
        expect(region!.getChannelData(0).subarray(0, 2048)).toEqual(expected.subarray(0, 2048));
        expect(scheduleTally.scheduledNotes).toBe(1);
    });

    it('stops history scheduling as soon as the caller aborts', async () => {
        const abortController = new AbortController();
        const track = TrackDummy.create({
            id: 'track-1',
            kind: 'midi',
            clips: [midiClip({ endBeat: 8 })],
            devices: [
                { id: 'fermenter-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
            ],
        });
        const { midiStore } = await import('#/modules/MIDI/stores');
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: {
                'clip-1': [
                    { id: 'history-1', pitch: 48, startBeat: 0, duration: 0.5, velocity: 100 },
                    { id: 'history-2', pitch: 60, startBeat: 1, duration: 0.5, velocity: 100 },
                    { id: 'region', pitch: 72, startBeat: 4, duration: 0.5, velocity: 100 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const { configureOfflineMidiEventProjection } = await import('../../configureOfflineMidiEventProjection');
        registeredParameterChase.fill(() => []);
        configureOfflineMidiEventProjection({
            createProjector: () => (input) => {
                abortController.abort();
                return input.events;
            },
            selectProbability: () => true,
            createChordPitchProjector: () => (input) => input.pitch,
            evaluateAutomationValue: () => 0,
        });
        mocks.buildDeviceChain.mockResolvedValue([createInstrumentEntry('fermenter-1', 'fermenter')]);

        await expect(
            renderTrackSubgraphOffline({
                targetTrackId: track.id,
                renderTracks: [track],
                startBeat: 4,
                endBeat: 8,
                abortSignal: abortController.signal,
            })
        ).rejects.toThrow('Render aborted');
        expect(mocks.instrumentNoteOn).not.toHaveBeenCalled();
    });

    it('includes muted Toaster child content in a deliverable subgraph render', async () => {
        const parent = TrackDummy.create({
            id: 'toaster-parent',
            kind: 'folder',
            clips: [],
            devices: [{ id: 'toaster-1', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} }],
        });
        const child = TrackDummy.create({
            id: 'toaster-kick',
            kind: 'midi',
            parentId: parent.id,
            muted: true,
            clips: [midiClip({ id: 'kick-clip', trackId: 'toaster-kick' })],
        });
        const { midiStore } = await import('#/modules/MIDI/stores');
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: {
                'kick-clip': [{ id: 'kick-note', pitch: 36, startBeat: 0, duration: 0.25, velocity: 100 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        mocks.buildDeviceChain.mockImplementation((_context: OfflineAudioContext, devices: Track['devices']) =>
            Promise.resolve(
                devices.some((device) => device.type === 'toaster')
                    ? [createInstrumentEntry('toaster-1', 'toaster')]
                    : []
            )
        );

        await renderTrackSubgraphOffline({
            targetTrackId: parent.id,
            renderTracks: [parent, child],
            startBeat: 0,
            endBeat: 4,
        });

        expect(mocks.instrumentNoteOn).toHaveBeenCalledWith(0, 100, 60, 0);
        expect(mocks.instrumentNoteOff).not.toHaveBeenCalled();
    });

    it('builds the target device chain from the project devices and captures its strip output', async () => {
        const track = TrackDummy.create({
            id: 'track-1',
            kind: 'midi',
            clips: [midiClip()],
            devices: [
                { id: 'fermenter-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
            ],
        });
        mocks.buildDeviceChain.mockResolvedValue([createInstrumentEntry('fermenter-1', 'fermenter')]);

        await renderTrackSubgraphOffline({
            targetTrackId: track.id,
            renderTracks: [track],
            startBeat: 0,
            endBeat: 4,
        });

        expect(mocks.buildDeviceChain).toHaveBeenCalledTimes(1);
        expect(mocks.buildDeviceChain.mock.calls[0]?.[1]).toEqual(track.devices);
    });

    it('keeps the instrument but drops the effects when a bounce excludes inserts', async () => {
        const track = TrackDummy.create({
            id: 'track-1',
            kind: 'midi',
            clips: [midiClip()],
            devices: [
                { id: 'fermenter-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
                { id: 'reverb-1', name: 'Reverb', type: 'proof-chamber', bypassed: false, parameterValues: {} },
            ],
        });
        mocks.buildDeviceChain.mockResolvedValue([createInstrumentEntry('fermenter-1', 'fermenter')]);

        await renderTrackSubgraphOffline({
            targetTrackId: track.id,
            renderTracks: [track],
            startBeat: 0,
            endBeat: 4,
            includeInserts: false,
        });

        expect(mocks.buildDeviceChain.mock.calls[0]?.[1]).toEqual([track.devices[0]]);
    });

    // MD-4 review — freeze and bounce are deliverables, not monitoring
    // snapshots. Baking mute in hands back a zeroed buffer, and
    // bounce-to-new-track then installs that silent waveform on a track it
    // marks unmuted. The renderer this replaced never consulted `muted`.
    it('does not bake a muted source track down to silence', async () => {
        const track = TrackDummy.create({
            id: 'track-1',
            kind: 'midi',
            muted: true,
            clips: [midiClip()],
            devices: [
                { id: 'fermenter-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
            ],
        });
        mocks.buildDeviceChain.mockResolvedValue([createInstrumentEntry('fermenter-1', 'fermenter')]);

        const buffer = await renderTrackSubgraphOffline({
            targetTrackId: track.id,
            renderTracks: [track],
            startBeat: 0,
            endBeat: 4,
        });

        // No node in the rendered graph is zeroed: the mute never reached the strip.
        expect(createdGains.filter((node) => node.gain.value === 0)).toEqual([]);
        const note = buffer!.getChannelData(0).subarray(0, Math.round(0.5 * SAMPLE_RATE));
        expect(magnitudeAt(note, 440)).toBeGreaterThan(0.4);
    });

    it('bends the baked notes by the channel bend projection the render was configured with', async () => {
        const { configureOfflineMidiEventProjection } = await import('../../configureOfflineMidiEventProjection');
        registeredParameterChase.fill(() => []);
        configureOfflineMidiEventProjection({
            createProjector: () => (input) => input.events,
            selectProbability: () => true,
            createChordPitchProjector: () => (input) => input.pitch,
            evaluateAutomationValue: () => 0,
            projectChannelBend: ({ frameAtBeat }) => [
                {
                    beat: 0.25,
                    frame: frameAtBeat(0.25),
                    recordedBeat: 0.25,
                    value: 4_096,
                    rangeSemitones: 12,
                    channel: 0,
                    channelScoped: false,
                },
            ],
        });
        const { midiStore } = await import('#/modules/MIDI/stores');
        midiStore.set({
            ...midiStore.value!,
            pitchBendByClipId: { 'clip-1': [{ id: 'pb-1', value: 4_096, beat: 0.25, channel: 0 }] },
        });
        const bends: number[] = [];
        const entry = createInstrumentEntry('fermenter-1', 'fermenter');
        entry.strategy.noteExpression = ({ bendSemitones }) => {
            bends.push(bendSemitones);
        };
        mocks.buildDeviceChain.mockResolvedValue([entry]);
        const track = TrackDummy.create({
            id: 'track-1',
            kind: 'midi',
            clips: [midiClip()],
            devices: [
                { id: 'fermenter-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
            ],
        });

        await renderTrackSubgraphOffline({ targetTrackId: track.id, renderTracks: [track], startBeat: 0, endBeat: 4 });

        // 4096 of 8192 over a 12-semitone range.
        expect(bends).toEqual([6]);
    });

    it('cancels pending instrument setup and can render again', async () => {
        const controller = new AbortController();
        const track = TrackDummy.create({ id: 'track-1', kind: 'audio' });
        let enterSetup: () => void = () => {};
        const entered = new Promise<void>((resolve) => {
            enterSetup = resolve;
        });
        mocks.buildDeviceChain.mockImplementationOnce(
            (
                _ctx: unknown,
                _devices: unknown,
                _input: unknown,
                _output: unknown,
                options: { cancellationSignal?: AbortSignal }
            ) => {
                const signal = options.cancellationSignal;
                if (!signal) {
                    return Promise.reject(new Error('setup received no cancellation signal'));
                }
                enterSetup();
                return new Promise((_resolve, reject) => {
                    signal.addEventListener('abort', () => reject(new Error('Export cancelled')), { once: true });
                });
            }
        );
        const rendering = renderTrackSubgraphOffline({
            targetTrackId: track.id,
            renderTracks: [track],
            startBeat: 0,
            endBeat: 4,
            abortSignal: controller.signal,
        });
        const settled = rendering.then(
            () => 'resolved',
            (error: Error) => error.message
        );
        expect(await Promise.race([entered.then(() => 'entered'), settled])).toBe('entered');
        controller.abort();
        expect(await settled).toBe('Render aborted');
        mocks.buildDeviceChain.mockResolvedValueOnce([]);
        await expect(
            renderTrackSubgraphOffline({
                targetTrackId: track.id,
                renderTracks: [track],
                startBeat: 0,
                endBeat: 4,
            })
        ).resolves.not.toBeNull();
    });

    it('rejects an already-aborted render instead of returning a buffer', async () => {
        const controller = new AbortController();
        controller.abort();
        const track = TrackDummy.create({ id: 'track-1', kind: 'audio' });

        await expect(
            renderTrackSubgraphOffline({
                targetTrackId: track.id,
                renderTracks: [track],
                startBeat: 0,
                endBeat: 4,
                abortSignal: controller.signal,
            })
        ).rejects.toThrow('Render aborted');
    });

    it('returns null for a region with no duration rather than allocating a context', async () => {
        const track = TrackDummy.create({ id: 'track-1', kind: 'audio' });

        const buffer = await renderTrackSubgraphOffline({
            targetTrackId: track.id,
            renderTracks: [track],
            startBeat: 4,
            endBeat: 4,
        });

        expect(buffer).toBeNull();
        expect(mocks.buildDeviceChain).not.toHaveBeenCalled();
    });

    describe('content that latency compensation delays past the region end', () => {
        const LATENCY_SECONDS = 0.25;
        const SHIFT_FRAMES = Math.round(LATENCY_SECONDS * SAMPLE_RATE);
        // Beats 0-4 at 120 bpm are 2 s. The note runs 1.85-1.95 s, ending 0.05 s before the region end,
        // so held back 250 ms it lands wholly past that end.
        const REGION_FRAMES = 2 * SAMPLE_RATE;
        const NOTE_START_FRAME = Math.round(1.85 * SAMPLE_RATE);
        const NOTE_END_FRAME = Math.round(1.95 * SAMPLE_RATE);
        const target = TrackDummy.create({
            id: 'track-1',
            kind: 'midi',
            clips: [midiClip()],
            devices: [
                { id: 'fermenter-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
            ],
        });

        beforeEach(async () => {
            // Another strip's device measures 250 ms, so the target is held back by that much to meet it.
            // Its live report is stale, and no render reads it.
            mocks.measuredLatencySeconds.set('knead', LATENCY_SECONDS);
            reportLatency('deepest-device', 40);
            const deepest = TrackDummy.create({
                id: 'deepest',
                devices: [
                    { id: 'deepest-device', name: 'Deepest', type: 'knead', bypassed: false, parameterValues: {} },
                ],
            });
            trackStore.set({ tracks: [target, deepest], selectedTrackId: null, ghostClips: [] });
            const { midiStore } = await import('#/modules/MIDI/stores');
            midiStore.set({
                probabilitySeed: 1,
                notesByClipId: {
                    'clip-1': [{ id: 'late', pitch: 69, startBeat: 3.7, duration: 0.2, velocity: 100 }],
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
            mocks.buildDeviceChain.mockResolvedValue([createInstrumentEntry('fermenter-1', 'fermenter')]);
        });

        afterEach(() => {
            clearAllReportedLatency();
            mocks.measuredLatencySeconds.clear();
        });

        function soundingFrames(buffer: AudioBuffer): { first: number; last: number } {
            const data = buffer.getChannelData(0);
            let first = -1;
            let last = -1;
            for (let frame = 0; frame < data.length; frame++) {
                if (data[frame] !== 0) {
                    first = first === -1 ? frame : first;
                    last = frame;
                }
            }
            return { first, last };
        }

        it('prints the delayed note and crops the delay from the head when the caller puts the print on the timeline', async () => {
            const buffer = await renderTrackSubgraphOffline({
                targetTrackId: target.id,
                renderTracks: [target],
                startBeat: 0,
                endBeat: 4,
                cropPrintedLatency: true,
            });

            // The length the region asks for, with the note on its own frame, not 250 ms late.
            expect(buffer!.length).toBe(REGION_FRAMES);
            expect(soundingFrames(buffer!)).toEqual({ first: NOTE_START_FRAME, last: NOTE_END_FRAME - 1 });
            expect(createdContexts[0]!.length).toBe(REGION_FRAMES + SHIFT_FRAMES);
        });

        it('keeps the delayed note out of a render that keeps its base span, as before', async () => {
            const buffer = await renderTrackSubgraphOffline({
                targetTrackId: target.id,
                renderTracks: [target],
                startBeat: 0,
                endBeat: 4,
            });

            expect(buffer!.length).toBe(REGION_FRAMES);
            expect(createdContexts[0]!.length).toBe(REGION_FRAMES);
            expect(soundingFrames(buffer!)).toEqual({ first: -1, last: -1 });
        });

        it('keeps the printed delay at the head and runs that much longer when asked to extend, as freeze does', async () => {
            const onScheduled = vi.fn();
            const buffer = await renderTrackSubgraphOffline({
                targetTrackId: target.id,
                renderTracks: [target],
                startBeat: 0,
                endBeat: 4,
                extendByPrintedLatency: true,
                onScheduled,
            });

            expect(onScheduled).toHaveBeenCalledWith(
                expect.objectContaining({ printedLatencySeconds: SHIFT_FRAMES / SAMPLE_RATE })
            );
            expect(buffer!.length).toBe(REGION_FRAMES + SHIFT_FRAMES);
            expect(soundingFrames(buffer!)).toEqual({
                first: NOTE_START_FRAME + SHIFT_FRAMES,
                last: NOTE_END_FRAME + SHIFT_FRAMES - 1,
            });
        });

        it('crops a bounce without inserts by the compensation alone, since the withheld insert prints no latency', async () => {
            // The insert measures 100 ms, so compensation holds this strip back 150 ms to meet the 250 ms
            // strip. A bounce without inserts prints that 150 ms and not the insert's own 100 ms.
            const INSERT_SECONDS = 0.1;
            const COMPENSATION_FRAMES = Math.round((LATENCY_SECONDS - INSERT_SECONDS) * SAMPLE_RATE);
            // Beat 0 at 120 bpm, half a beat long: frames 0 to 0.25 s on the timeline.
            const NOTE_FRAMES = Math.round(0.25 * SAMPLE_RATE);
            mocks.measuredLatencySeconds.set('grinder', INSERT_SECONDS);
            const withInsert = TrackDummy.create({
                ...target,
                devices: [
                    ...target.devices,
                    { id: 'insert-1', name: 'Insert', type: 'grinder', bypassed: false, parameterValues: {} },
                ],
            });
            const deepest = trackStore.value!.tracks.find((track) => track.id === 'deepest')!;
            trackStore.set({ tracks: [withInsert, deepest], selectedTrackId: null, ghostClips: [] });
            const { midiStore } = await import('#/modules/MIDI/stores');
            midiStore.set({
                probabilitySeed: 1,
                notesByClipId: {
                    'clip-1': [{ id: 'downbeat', pitch: 60, startBeat: 0, duration: 0.5, velocity: 100 }],
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            });

            const buffer = await renderTrackSubgraphOffline({
                targetTrackId: withInsert.id,
                renderTracks: [withInsert],
                startBeat: 0,
                endBeat: 4,
                includeInserts: false,
                cropPrintedLatency: true,
            });

            expect(createdContexts[0]!.length).toBe(REGION_FRAMES + COMPENSATION_FRAMES);
            expect(buffer!.length).toBe(REGION_FRAMES);
            expect(soundingFrames(buffer!)).toEqual({ first: 0, last: NOTE_FRAMES - 1 });
        });

        it('crops a region that starts after beat 0 by the delay as well as its history', async () => {
            const buffer = await renderTrackSubgraphOffline({
                targetTrackId: target.id,
                renderTracks: [target],
                startBeat: 2,
                endBeat: 4,
                cropPrintedLatency: true,
            });

            // Beats 2-4 are one second, starting 1 s in; the note runs 0.85-0.95 s into it.
            expect(buffer!.length).toBe(SAMPLE_RATE);
            expect(soundingFrames(buffer!)).toEqual({
                first: NOTE_START_FRAME - SAMPLE_RATE,
                last: NOTE_END_FRAME - SAMPLE_RATE - 1,
            });
        });
    });

    describe('VCA group levels in a freeze/bounce render', () => {
        const GROUP_GAIN = 0.5;

        function seedVcaSubgraph(): { target: Track; upstream: Track } {
            // Upstream feeds the target, so its audio is summed into the print.
            const upstream = TrackDummy.create({
                id: 'up-1',
                name: 'Upstream',
                kind: 'audio',
                gain: 1,
                vcaGroupId: 'vca-1',
                outputId: 'track-1',
            });
            const target = TrackDummy.create({
                id: 'track-1',
                kind: 'audio',
                gain: 0.5,
                vcaGroupId: 'vca-1',
            });
            const vcaTrack = TrackDummy.create({
                id: 'vca-1',
                name: 'Drums',
                kind: 'vca',
                gain: GROUP_GAIN,
            });
            trackStore.set({ tracks: [target, upstream, vcaTrack], selectedTrackId: null, ghostClips: [] });
            mocks.builtFaderGains.clear();
            return { target, upstream };
        }

        it('bakes an upstream contributor at the level it plays, not at its raw fader', async () => {
            const { target, upstream } = seedVcaSubgraph();

            await renderTrackSubgraphOffline({
                targetTrackId: target.id,
                renderTracks: [target, upstream],
                startBeat: 0,
                endBeat: 4,
            });

            // The upstream track's contribution is summed into the buffer exactly
            // once and is never recomposed afterwards — the routing edge that got
            // baked stops carrying live signal the moment the target is frozen.
            // So its group master has to be in the print.
            const live = getEffectiveGain(upstream.id, upstream.gain);
            const baked = mocks.builtFaderGains.get(stripKeyForGain(upstream.gain));

            expect(live).toBeCloseTo(0.5, 10);
            expect(baked).toBeCloseTo(live, 10);
        });

        it('leaves the target track uncomposed, because its own strip applies the group live', async () => {
            const { target } = seedVcaSubgraph();

            await renderTrackSubgraphOffline({
                targetTrackId: target.id,
                renderTracks: [target],
                startBeat: 0,
                endBeat: 4,
            });

            // The frozen buffer replays through this same strip, which the live
            // VCA writer keeps driving. Composing the group master here would
            // apply it twice.
            expect(mocks.builtFaderGains.get(stripKeyForGain(target.gain))).toBeCloseTo(target.gain, 10);
        });

        it('bakes the group gain into the target only when a measurement asks for it, never by default', async () => {
            const { target } = seedVcaSubgraph();

            await renderTrackSubgraphOffline({
                targetTrackId: target.id,
                renderTracks: [target],
                startBeat: 0,
                endBeat: 4,
            });

            // Freeze and bounce never set `includeTargetVca` — their default must
            // stay exactly what the sibling test above already proves.
            expect(mocks.builtFaderGains.get(stripKeyForGain(target.gain))).toBeCloseTo(target.gain, 10);

            mocks.builtFaderGains.clear();
            await renderTrackSubgraphOffline({
                targetTrackId: target.id,
                renderTracks: [target],
                startBeat: 0,
                endBeat: 4,
                includeTargetVca: true,
            });

            // A measurement's buffer is never replayed through a live strip, so
            // its target has to carry the group master itself or the figure loses it.
            const live = getEffectiveGain(target.id, target.gain);
            expect(live).toBeCloseTo(target.gain * GROUP_GAIN, 10);
            expect(mocks.builtFaderGains.get(stripKeyForGain(target.gain))).toBeCloseTo(live, 10);
        });

        it('leaves an upstream contributor outside every group at its own fader', async () => {
            const upstream = TrackDummy.create({ id: 'up-1', kind: 'audio', gain: 0.6, outputId: 'track-1' });
            const target = TrackDummy.create({ id: 'track-1', kind: 'audio', gain: 0.5 });
            trackStore.set({ tracks: [target, upstream], selectedTrackId: null, ghostClips: [] });
            mocks.builtFaderGains.clear();

            await renderTrackSubgraphOffline({
                targetTrackId: target.id,
                renderTracks: [target, upstream],
                startBeat: 0,
                endBeat: 4,
            });

            expect(mocks.builtFaderGains.get(stripKeyForGain(0.6))).toBeCloseTo(0.6, 10);
        });
    });

    describe('render kernel', () => {
        /**
         * A context that never finishes and never reaches a checkpoint — the
         * shape of a wedged render. Freeze and bounce run full track lengths
         * through this path, so a wedge here is an application that never
         * un-freezes.
         */
        class StalledRenderContext extends RenderHarnessContext {
            /** The instance the render under test most recently constructed. */
            static latest: StalledRenderContext | null = null;

            readonly resumeCalls: number[] = [];
            closeCalls = 0;
            private readonly checkpoints = new Map<number, () => void>();

            constructor(channels: number, length: number, sampleRate: number) {
                super(channels, length, sampleRate);
                StalledRenderContext.latest = this;
            }

            override suspend(seconds: number): Promise<void> {
                return new Promise<void>((resolve) => {
                    this.checkpoints.set(seconds, resolve);
                });
            }

            override resume(): Promise<void> {
                this.resumeCalls.push(this.resumeCalls.length);
                return Promise.resolve();
            }

            override startRendering(): Promise<AudioBuffer> {
                return new Promise<AudioBuffer>(() => undefined);
            }

            close(): Promise<void> {
                this.closeCalls += 1;
                return Promise.resolve();
            }

            /** Simulate the render arriving at the earliest scheduled checkpoint. */
            async reachFirstCheckpoint(): Promise<void> {
                const earliest = [...this.checkpoints.keys()].sort((a, b) => a - b)[0];
                if (earliest === undefined) {
                    throw new Error('no checkpoint was scheduled');
                }
                this.checkpoints.get(earliest)?.();
                await Promise.resolve();
                await Promise.resolve();
                await Promise.resolve();
            }

            scheduledCheckpointCount(): number {
                return this.checkpoints.size;
            }
        }

        afterEach(() => {
            vi.useRealTimers();
        });

        /** The context the render under test built, once it has built one. */
        function renderedContext(): StalledRenderContext {
            const context = StalledRenderContext.latest;
            if (!context) {
                throw new Error('the render never constructed an OfflineAudioContext');
            }
            return context;
        }

        /**
         * Let the render get through strip building, clip scheduling and its
         * yield-to-main before the checkpoints are inspected.
         */
        async function untilCheckpointsScheduled(): Promise<void> {
            for (let tick = 0; tick < 20; tick++) {
                await new Promise((resolve) => setTimeout(resolve, 0));
                if ((StalledRenderContext.latest?.scheduledCheckpointCount() ?? 0) > 0) {
                    return;
                }
            }
        }

        function stubStalledContext(): void {
            StalledRenderContext.latest = null;
            vi.stubGlobal('OfflineAudioContext', StalledRenderContext);
        }

        // SPEC-offline-live-collapse AC-10: the freeze path's backstop is now
        // the no-progress watchdog rather than a total-elapsed budget. This
        // case previously advanced past the 60 s floor and asserted a "timed
        // out" rejection — a wedged render is still rejected, but for making no
        // progress, and after 10 s rather than 60.
        it('rejects a wedged render once it stops making progress instead of hanging forever', async () => {
            vi.useFakeTimers();
            stubStalledContext();
            const track = TrackDummy.create({ id: 'track-1', kind: 'audio' });

            const rendering = renderTrackSubgraphOffline({
                targetTrackId: track.id,
                renderTracks: [track],
                startBeat: 0,
                endBeat: 4,
            });
            const settled = expect(rendering).rejects.toThrow(/made no progress/);

            // Without a backstop this promise never settles at all.
            await vi.advanceTimersByTimeAsync(15_000);
            await settled;

            vi.useRealTimers();
        });

        it('stops at a checkpoint when the caller aborts mid-render and never resumes the context', async () => {
            stubStalledContext();
            const controller = new AbortController();
            const track = TrackDummy.create({ id: 'track-1', kind: 'audio' });

            const rendering = renderTrackSubgraphOffline({
                targetTrackId: track.id,
                renderTracks: [track],
                startBeat: 0,
                endBeat: 4,
                abortSignal: controller.signal,
            });
            const settled = expect(rendering).rejects.toThrow(/abort|cancel/i);

            await untilCheckpointsScheduled();
            expect(renderedContext().scheduledCheckpointCount()).toBeGreaterThan(0);

            controller.abort();
            await renderedContext().reachFirstCheckpoint();
            await settled;

            // Not resuming is what actually stops the work; rejecting alone
            // would leave the render running to completion in the background.
            expect(renderedContext().resumeCalls).toEqual([]);
            // And the abandoned context is torn down rather than left resident
            // with its whole device graph.
            expect(renderedContext().closeCalls).toBe(1);
        });

        it('segments a freeze render so an abort has somewhere to land', async () => {
            stubStalledContext();
            const track = TrackDummy.create({ id: 'track-1', kind: 'audio' });

            void renderTrackSubgraphOffline({
                targetTrackId: track.id,
                renderTracks: [track],
                startBeat: 0,
                endBeat: 8,
            }).catch(() => undefined);

            await untilCheckpointsScheduled();

            // 8 beats at 120 BPM is 4 s of audio; the shared kernel's segment
            // length puts a cancel point strictly inside each second.
            expect(renderedContext().scheduledCheckpointCount()).toBe(3);
        });
    });

    // The silence guard reads this tally instead of predicting what the
    // scheduler ought to have done. These cases pin the property that makes
    // that sound: the count is taken *downstream* of every filter, so a note
    // sitting in the store contributes nothing to it.
    describe('schedule tally', () => {
        it('counts a note the scheduler actually handed to an instrument', async () => {
            const track = TrackDummy.create({
                id: 'track-1',
                kind: 'midi',
                clips: [midiClip()],
                devices: [
                    { id: 'fermenter-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
                ],
            });
            mocks.buildDeviceChain.mockResolvedValue([createInstrumentEntry('fermenter-1', 'fermenter')]);
            const onScheduled = vi.fn();

            await renderTrackSubgraphOffline({
                targetTrackId: track.id,
                renderTracks: [track],
                startBeat: 0,
                endBeat: 4,
                onScheduled,
            });

            expect(onScheduled).toHaveBeenCalledWith({
                scheduledNotes: 1,
                scheduledBuffers: [],
                withheldDeviceTypes: [],
                compensationInput: expect.objectContaining({ deviceLatencyMs: expect.any(Map) }),
                printedLatencySeconds: 0,
            });
        });

        it('counts nothing when the clip length has projected every note away', async () => {
            // What a non-destructive right-edge trim leaves behind: the note is
            // still in `notesByClipId`, and `getGrooveProjection` drops it for
            // starting at or past the clip's own length. Presence in the store
            // is not scheduling, and the tally must agree with the scheduler.
            const { configureOfflineMidiEventProjection } = await import('../../configureOfflineMidiEventProjection');
            registeredParameterChase.fill(() => []);
            configureOfflineMidiEventProjection({
                createProjector: () => () => [],
                selectProbability: () => true,
                createChordPitchProjector: () => (input) => input.pitch,
                evaluateAutomationValue: () => 0,
            });
            const { midiStore } = await import('#/modules/MIDI/stores');
            const track = TrackDummy.create({
                id: 'track-1',
                kind: 'midi',
                clips: [midiClip()],
                devices: [
                    { id: 'fermenter-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
                ],
            });
            mocks.buildDeviceChain.mockResolvedValue([createInstrumentEntry('fermenter-1', 'fermenter')]);
            const onScheduled = vi.fn();

            await renderTrackSubgraphOffline({
                targetTrackId: track.id,
                renderTracks: [track],
                startBeat: 0,
                endBeat: 4,
                onScheduled,
            });

            expect(midiStore.value?.notesByClipId['clip-1']).toHaveLength(1);
            expect(onScheduled).toHaveBeenCalledWith({
                scheduledNotes: 0,
                scheduledBuffers: [],
                withheldDeviceTypes: [],
                compensationInput: expect.objectContaining({ deviceLatencyMs: expect.any(Map) }),
                printedLatencySeconds: 0,
            });
        });

        it('counts nothing when every note loses its probability roll', async () => {
            const { configureOfflineMidiEventProjection } = await import('../../configureOfflineMidiEventProjection');
            registeredParameterChase.fill(() => []);
            configureOfflineMidiEventProjection({
                createProjector: () => (input) => input.events,
                selectProbability: () => false,
                createChordPitchProjector: () => (input) => input.pitch,
                evaluateAutomationValue: () => 0,
            });
            const track = TrackDummy.create({
                id: 'track-1',
                kind: 'midi',
                clips: [midiClip()],
                devices: [
                    { id: 'fermenter-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
                ],
            });
            mocks.buildDeviceChain.mockResolvedValue([createInstrumentEntry('fermenter-1', 'fermenter')]);
            const onScheduled = vi.fn();

            await renderTrackSubgraphOffline({
                targetTrackId: track.id,
                renderTracks: [track],
                startBeat: 0,
                endBeat: 4,
                onScheduled,
            });

            expect(onScheduled).toHaveBeenCalledWith({
                scheduledNotes: 0,
                scheduledBuffers: [],
                withheldDeviceTypes: [],
                compensationInput: expect.objectContaining({ deviceLatencyMs: expect.any(Map) }),
                printedLatencySeconds: 0,
            });
        });

        it('records the source buffer of an audio clip it started, so the caller can read its samples', async () => {
            const { audioBufferCache } = await import('../../../stores/audioBufferCache');
            const sourceBuffer = {
                duration: 2,
                length: 2 * SAMPLE_RATE,
                numberOfChannels: 1,
                sampleRate: SAMPLE_RATE,
                getChannelData: () => new Float32Array(2 * SAMPLE_RATE),
            } as unknown as AudioBuffer;
            audioBufferCache.set('take-1', sourceBuffer);
            const track = TrackDummy.create({
                id: 'track-1',
                kind: 'audio',
                clips: [midiClip({ type: 'audio', audioBufferId: 'take-1' })],
            });
            const onScheduled = vi.fn();

            await renderTrackSubgraphOffline({
                targetTrackId: track.id,
                renderTracks: [track],
                startBeat: 0,
                endBeat: 4,
                onScheduled,
            });

            expect(onScheduled).toHaveBeenCalledWith({
                scheduledNotes: 0,
                scheduledBuffers: [sourceBuffer],
                withheldDeviceTypes: [],
                compensationInput: expect.objectContaining({ deviceLatencyMs: expect.any(Map) }),
                printedLatencySeconds: 0,
            });
        });

        it('records the frozen buffer an already-frozen contributor plays back', async () => {
            // A frozen track inside the subgraph feeds the target from its
            // buffer and never reaches clip scheduling, so this is the only
            // place its contribution can be observed.
            const { audioBufferCache } = await import('../../../stores/audioBufferCache');
            const frozenBuffer = {
                duration: 2,
                length: 2 * SAMPLE_RATE,
                numberOfChannels: 1,
                sampleRate: SAMPLE_RATE,
                getChannelData: () => new Float32Array(2 * SAMPLE_RATE),
            } as unknown as AudioBuffer;
            audioBufferCache.set('frozen-1', frozenBuffer);
            const track = TrackDummy.create({
                id: 'track-1',
                kind: 'audio',
                clips: [midiClip({ type: 'audio' })],
                frozen: true,
                frozenBufferId: 'frozen-1',
                freezeState: { status: 'frozen', frozenBufferId: 'frozen-1' },
            });
            const onScheduled = vi.fn();

            await renderTrackSubgraphOffline({
                targetTrackId: track.id,
                renderTracks: [track],
                startBeat: 0,
                endBeat: 4,
                onScheduled,
            });

            expect(onScheduled).toHaveBeenCalledWith({
                scheduledNotes: 0,
                scheduledBuffers: [frozenBuffer],
                withheldDeviceTypes: [],
                compensationInput: expect.objectContaining({ deviceLatencyMs: expect.any(Map) }),
                printedLatencySeconds: 0,
            });
        });

        it('records nothing for an audio clip whose buffer is missing from the cache', async () => {
            const track = TrackDummy.create({
                id: 'track-1',
                kind: 'audio',
                clips: [midiClip({ type: 'audio', audioBufferId: 'evicted' })],
            });
            const onScheduled = vi.fn();

            await renderTrackSubgraphOffline({
                targetTrackId: track.id,
                renderTracks: [track],
                startBeat: 0,
                endBeat: 4,
                onScheduled,
            });

            expect(onScheduled).toHaveBeenCalledWith({
                scheduledNotes: 0,
                scheduledBuffers: [],
                withheldDeviceTypes: [],
                compensationInput: expect.objectContaining({ deviceLatencyMs: expect.any(Map) }),
                printedLatencySeconds: 0,
            });
        });
    });

    // ── SPEC-offline-live-collapse AC-9 and AC-1 ───────────────────────────
    //
    // Both are properties of the *context this path constructs*, so they share
    // a stub that allocates nothing: the real freeze path builds its
    // `OfflineAudioContext` immediately after the clamp, and a 2^30-frame
    // context is ~8.6 GB, which fails allocation long before the assertion
    // could run. `RenderHarnessContext` above also allocates its channel in
    // `startRendering`, so it cannot be reused here either.
    describe('the context it constructs', () => {
        /** Every `addModule` specifier this render registered, in call order. */
        let registeredModules: string[] = [];
        /** Frame counts the render asked its context for, in construction order. */
        let requestedFrameCounts: number[] = [];

        class ProbeContext {
            readonly destination = createNode();
            readonly audioWorklet = {
                addModule: (specifier: string): Promise<void> => {
                    registeredModules.push(specifier);
                    return Promise.resolve();
                },
            };

            constructor(
                readonly numberOfChannels: number,
                readonly length: number,
                readonly sampleRate: number
            ) {
                requestedFrameCounts.push(length);
            }

            createGain() {
                return { ...createNode(), gain: createParam(1) };
            }
            createStereoPanner() {
                return { ...createNode(), pan: createParam(0) };
            }
            createDelay() {
                return { ...createNode(), delayTime: createParam(0) };
            }
            createBufferSource() {
                return { ...createNode(), buffer: null, playbackRate: createParam(1), start: vi.fn(), stop: vi.fn() };
            }
            createOscillator() {
                return { ...createNode(), type: 'sine', frequency: createParam(440), start: vi.fn(), stop: vi.fn() };
            }
            suspend(): Promise<void> {
                return Promise.resolve();
            }
            resume(): Promise<void> {
                return Promise.resolve();
            }
            startRendering(): Promise<AudioBuffer> {
                // One frame of nothing. The assertions here read what the render
                // *built*, never what it rendered, so the buffer is a stub.
                return Promise.resolve({
                    duration: 0,
                    length: 1,
                    numberOfChannels: 1,
                    sampleRate: this.sampleRate,
                    getChannelData: () => new Float32Array(1),
                } as unknown as AudioBuffer);
            }
        }

        beforeEach(() => {
            registeredModules = [];
            requestedFrameCounts = [];
            vi.stubGlobal('OfflineAudioContext', ProbeContext);
        });

        /**
         * AC-9. The clamp is shared so the truncation is *reported*; the frame
         * count itself is deliberately not asserted, because both sides would
         * read it from `MAX_OFFLINE_FRAMES` and the comparison would survive
         * the only mutation available (re-inlining the `Math.min` leaves the
         * count correct and the warning gone). ADR 0015 rule 3.
         */
        it('reports the truncation when the requested timeline exceeds the renderer cap', async () => {
            const onWarning = vi.fn();
            // 2^30 frames at 44 100 Hz is ~6.8 h; at 120 bpm a beat is 0.5 s, so
            // 200 000 beats (~27.8 h) is comfortably past the cap.
            const track = TrackDummy.create({ id: 'track-1', kind: 'audio' });

            await renderTrackSubgraphOffline({
                targetTrackId: track.id,
                renderTracks: [track],
                startBeat: 0,
                endBeat: 200_000,
                onWarning,
            });

            expect(onWarning).toHaveBeenCalledWith(expect.stringContaining('Export truncated to'));
        });

        it('rejects a bounded range beyond the frame cap before allocating a context', async () => {
            const track = TrackDummy.create({ id: 'track-1', kind: 'audio' });

            await expect(
                renderTrackSubgraphOffline({
                    targetTrackId: track.id,
                    renderTracks: [track],
                    startBeat: 100_000,
                    endBeat: 100_004,
                })
            ).rejects.toThrow('requested region exceeds');
            expect(requestedFrameCounts).toEqual([]);
        });

        it('budgets the retained history buffer and cropped output before allocating a context', async () => {
            const track = TrackDummy.create({ id: 'track-1', kind: 'audio' });

            await expect(
                renderTrackSubgraphOffline({
                    targetTrackId: track.id,
                    renderTracks: [track],
                    startBeat: 48_691,
                    endBeat: 48_695,
                })
            ).rejects.toThrow();
            expect(requestedFrameCounts).toEqual([]);
        });

        /**
         * AC-1. The freeze/bounce path builds a bare context and registers
         * neither out-of-band module, so freezing a sidechained track bakes
         * self-keyed compression and freezing a bitcrusher bakes no decimation
         * — both silently, because `onWarning` lives on a `prepared` record
         * that was never created.
         */
        it('registers the sidechain key module before any strip is built', async () => {
            const { sidechainStore } = await import('#/modules/Routing/stores');
            const source = TrackDummy.create({ id: 'source-1', kind: 'audio' });
            const target = TrackDummy.create({
                id: 'track-1',
                kind: 'audio',
                devices: [
                    {
                        id: 'sc-1',
                        name: 'Sidechain',
                        type: 'builtin-sidechain-compressor',
                        bypassed: false,
                        parameterValues: {},
                    },
                ],
            });
            sidechainStore.set({
                ...sidechainStore.value!,
                routes: [
                    {
                        id: 'route-1',
                        sourceTrackId: 'source-1',
                        targetTrackId: 'track-1',
                        targetDeviceId: 'sc-1',
                        targetParameterId: 'threshold',
                        gain: 1,
                        tap: 'post-fader',
                    },
                ],
            });

            await renderTrackSubgraphOffline({
                targetTrackId: target.id,
                renderTracks: [target, source],
                startBeat: 0,
                endBeat: 4,
            });

            expect(registeredModules).toContain('/audio/worklets/sidechain-compressor-processor.js');
        });

        it('registers the bitcrusher rate module when the subgraph carries a bitcrusher', async () => {
            const track = TrackDummy.create({
                id: 'track-1',
                kind: 'audio',
                devices: [
                    {
                        id: 'bc-1',
                        name: 'Bitcrusher',
                        type: 'builtin-bitcrusher',
                        bypassed: false,
                        parameterValues: {},
                    },
                ],
            });

            await renderTrackSubgraphOffline({
                targetTrackId: track.id,
                renderTracks: [track],
                startBeat: 0,
                endBeat: 4,
            });

            expect(registeredModules).toHaveLength(1);
        });

        /**
         * The negative half. A prepare that ran unconditionally would satisfy
         * both assertions above while making every freeze pay two module
         * fetches, so the population half is pinned too.
         */
        it('registers neither module for a subgraph that carries neither device', async () => {
            const track = TrackDummy.create({ id: 'track-1', kind: 'audio' });

            await renderTrackSubgraphOffline({
                targetTrackId: track.id,
                renderTracks: [track],
                startBeat: 0,
                endBeat: 4,
            });

            expect(registeredModules).toEqual([]);
        });

        // ── SPEC-offline-live-collapse AC-2 ───────────────────────────────
        //
        // The three exits are asserted separately because they are three
        // different ways out of the same function, and a teardown written after
        // the returned buffer satisfies only the first. A render that times out
        // or is cancelled built exactly as many devices as one that finished,
        // and every metered one is holding a telemetry slot that only
        // `destroy()` gives back.
        describe('device teardown', () => {
            function meteredDevice() {
                return {
                    id: 'gluten-1',
                    name: 'Gluten',
                    type: 'gluten',
                    bypassed: false,
                    parameterValues: {},
                };
            }

            /** A chain entry whose strategy records its own teardown. */
            function meteredEntry(destroy: ReturnType<typeof vi.fn>): DeviceNodeEntry {
                return {
                    deviceId: 'gluten-1',
                    deviceType: 'gluten',
                    contributesAudio: true,
                    node: {} as DeviceNodeEntry['node'],
                    strategy: { destroy } as unknown as DeviceNodeEntry['strategy'],
                };
            }

            it('destroys what it built when the render succeeds', async () => {
                const destroy = vi.fn();
                mocks.buildDeviceChain.mockResolvedValue([meteredEntry(destroy)]);
                const track = TrackDummy.create({ id: 'track-1', kind: 'audio', devices: [meteredDevice()] });

                await renderTrackSubgraphOffline({
                    targetTrackId: track.id,
                    renderTracks: [track],
                    startBeat: 0,
                    endBeat: 4,
                });

                expect(destroy).toHaveBeenCalledTimes(1);
            });

            it('destroys what it built when the render fails', async () => {
                const destroy = vi.fn();
                mocks.buildDeviceChain.mockResolvedValue([meteredEntry(destroy)]);
                class FailingContext extends ProbeContext {
                    override startRendering(): Promise<AudioBuffer> {
                        return Promise.reject(new Error('rendering failed'));
                    }
                }
                vi.stubGlobal('OfflineAudioContext', FailingContext);
                const track = TrackDummy.create({ id: 'track-1', kind: 'audio', devices: [meteredDevice()] });

                await expect(
                    renderTrackSubgraphOffline({
                        targetTrackId: track.id,
                        renderTracks: [track],
                        startBeat: 0,
                        endBeat: 4,
                    })
                ).rejects.toThrow();

                expect(destroy).toHaveBeenCalledTimes(1);
            });

            it('destroys what it built when the caller cancels', async () => {
                const destroy = vi.fn();
                mocks.buildDeviceChain.mockResolvedValue([meteredEntry(destroy)]);
                const controller = new AbortController();
                controller.abort();
                const track = TrackDummy.create({ id: 'track-1', kind: 'audio', devices: [meteredDevice()] });

                await expect(
                    renderTrackSubgraphOffline({
                        targetTrackId: track.id,
                        renderTracks: [track],
                        startBeat: 0,
                        endBeat: 4,
                        abortSignal: controller.signal,
                    })
                ).rejects.toThrow();

                expect(destroy).toHaveBeenCalledTimes(1);
            });
        });
    });

    describe('send-return wet capture (#3690)', () => {
        function createSendSubgraph(): { target: Track; returnBus: Track } {
            const target = TrackDummy.create({
                id: 'lead-synth',
                kind: 'midi',
                // The instrument the mocked chain build hands back for it.
                devices: [
                    { id: 'fermenter-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
                ],
                clips: [midiClip()],
                sends: [{ busId: 'return-bus', level: 0.5, preFader: false }],
            });
            const returnBus = TrackDummy.create({
                id: 'return-bus',
                kind: 'bus',
                devices: [
                    { id: 'reverb-1', name: 'Reverb', type: 'proof-chamber', bypassed: false, parameterValues: {} },
                ],
            });
            trackStore.set({ tracks: [target, returnBus], selectedTrackId: null, ghostClips: [] });
            return { target, returnBus };
        }

        it('wires an included return bus into the mixdown so its wet output prints', async () => {
            const { target, returnBus } = createSendSubgraph();
            mocks.buildDeviceChain.mockResolvedValue([createInstrumentEntry('fermenter-1', 'fermenter')]);

            await renderTrackSubgraphOffline({
                targetTrackId: target.id,
                renderTracks: [target, returnBus],
                printTrackIds: ['return-bus'],
                startBeat: 0,
                endBeat: 4,
            });

            const destination = createdContexts.at(-1)!.destination;
            const busStrip = mocks.builtStripsById.get('return-bus');
            expect(busStrip).toBeDefined();
            // The return's own output routing ('master') lies outside the
            // subgraph; the print marking is what carries its wet to the file.
            expect(connectionReaches(busStrip!.outputNode, destination)).toBe(true);

            // The target's send edge feeds the bus strip through a gain set to
            // the send level — the wet that bus then processes.
            const sendEdge = createdGains.find(
                (gain) => gain.gain.value === 0.5 && connectionReaches(gain, busStrip!.inputNode)
            );
            expect(sendEdge).toBeDefined();
            expect(sendEdge!.gain.value).toBe(0.5);
        });

        it('suppresses a MIDI-only source’s audio strip and send while its routed notes still print on the target', async () => {
            const target = TrackDummy.create({
                id: 'target',
                kind: 'midi',
                devices: [
                    { id: 'fermenter-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
                ],
                sends: [{ busId: 'return-bus', level: 0.5, preFader: false }],
            });
            const midiOnlySource = TrackDummy.create({
                id: 'midi-source',
                kind: 'midi',
                midiOutputTrackId: 'target',
                clips: [
                    midiClip({ id: 'clip-1', trackId: 'midi-source' }),
                    {
                        ...midiClip({ id: 'source-audio', trackId: 'midi-source' }),
                        type: 'audio',
                        audioBufferId: 'source-buffer',
                    },
                ],
                sends: [{ busId: 'return-bus', level: 0.25, preFader: false }],
            });
            const returnBus = TrackDummy.create({ id: 'return-bus', kind: 'bus' });
            trackStore.set({
                tracks: [target, midiOnlySource, returnBus],
                selectedTrackId: null,
                ghostClips: [],
            });
            mocks.buildDeviceChain.mockResolvedValue([createInstrumentEntry('fermenter-1', 'fermenter')]);

            await renderTrackSubgraphOffline({
                targetTrackId: target.id,
                renderTracks: [target, midiOnlySource, returnBus],
                printTrackIds: ['return-bus'],
                midiOnlyTrackIds: [midiOnlySource.id],
                startBeat: 0,
                endBeat: 4,
            });

            expect(mocks.builtStripsById.has(midiOnlySource.id)).toBe(false);
            expect(createdGains.some((gain) => gain.gain.value === 0.25)).toBe(false);
            expect(mocks.instrumentNoteOn).toHaveBeenCalledWith(69, 100, undefined, 0);
        });

        it('does not schedule a frozen buffer from a MIDI-only source beside the return bus', async () => {
            const { audioBufferCache } = await import('../../../stores/audioBufferCache');
            const frozenBuffer = {
                duration: 2,
                length: 2 * SAMPLE_RATE,
                numberOfChannels: 1,
                sampleRate: SAMPLE_RATE,
                getChannelData: () => new Float32Array(2 * SAMPLE_RATE),
            } as unknown as AudioBuffer;
            audioBufferCache.set('midi-source-frozen', frozenBuffer);
            const target = TrackDummy.create({ id: 'target', kind: 'midi' });
            const midiOnlySource = TrackDummy.create({
                id: 'midi-source',
                kind: 'midi',
                midiOutputTrackId: 'target',
                clips: [midiClip({ id: 'clip-1', trackId: 'midi-source' })],
                frozen: true,
                frozenBufferId: 'midi-source-frozen',
                freezeState: { status: 'frozen', frozenBufferId: 'midi-source-frozen' },
                sends: [{ busId: 'return-bus', level: 0.25, preFader: false }],
            });
            const returnBus = TrackDummy.create({ id: 'return-bus', kind: 'bus' });
            trackStore.set({
                tracks: [target, midiOnlySource, returnBus],
                selectedTrackId: null,
                ghostClips: [],
            });
            const onScheduled = vi.fn();

            await renderTrackSubgraphOffline({
                targetTrackId: target.id,
                renderTracks: [target, midiOnlySource, returnBus],
                printTrackIds: ['return-bus'],
                midiOnlyTrackIds: [midiOnlySource.id],
                startBeat: 0,
                endBeat: 4,
                onScheduled,
            });

            expect(mocks.builtStripsById.has(midiOnlySource.id)).toBe(false);
            expect(onScheduled).toHaveBeenCalledWith(expect.objectContaining({ scheduledBuffers: [] }));
        });

        it('leaves an unmarked return bus unconnected, so nothing prints without the marking', async () => {
            const { target, returnBus } = createSendSubgraph();
            mocks.buildDeviceChain.mockResolvedValue([createInstrumentEntry('fermenter-1', 'fermenter')]);

            await renderTrackSubgraphOffline({
                targetTrackId: target.id,
                renderTracks: [target, returnBus],
                startBeat: 0,
                endBeat: 4,
            });

            const busStrip = mocks.builtStripsById.get('return-bus');
            expect(busStrip).toBeDefined();
            expect(busStrip!.outputNode.connect).not.toHaveBeenCalled();
        });
    });

    describe('sidechain key mute parity (#3692)', () => {
        function createKeySubgraph(): Track[] {
            const target = TrackDummy.create({
                id: 'comp-target',
                kind: 'audio',
                devices: [
                    {
                        id: 'comp-1',
                        name: 'Sidechain',
                        type: 'builtin-sidechain-compressor',
                        bypassed: false,
                        parameterValues: {},
                    },
                ],
            });
            const key = TrackDummy.create({ id: 'kick-key', kind: 'audio', muted: true, outputId: 'master' });
            const mutedContributor = TrackDummy.create({
                id: 'muted-upstream',
                kind: 'audio',
                muted: true,
                outputId: 'comp-target',
            });
            trackStore.set({ tracks: [target, key, mutedContributor], selectedTrackId: null, ghostClips: [] });
            return [target, key, mutedContributor];
        }

        function mockCompressorEntry(): void {
            mocks.buildDeviceChain.mockImplementation((_context: OfflineAudioContext, devices: Track['devices']) => {
                if (devices.some((device) => device.type === 'builtin-sidechain-compressor')) {
                    const inputNode = { ...createNode(), numberOfInputs: 2 };
                    return Promise.resolve([
                        {
                            deviceId: 'comp-1',
                            deviceType: 'builtin-sidechain-compressor',
                            node: { inputNode },
                            strategy: {},
                        } as unknown as DeviceNodeEntry,
                    ]);
                }
                return Promise.resolve([]);
            });
        }

        async function seedKeyRoute(tap: 'pre-fader' | 'post-fader' = 'post-fader'): Promise<void> {
            const { sidechainStore } = await import('#/modules/Routing/stores');
            sidechainStore.set({
                ...sidechainStore.value!,
                routes: [
                    {
                        id: 'route-1',
                        sourceTrackId: 'kick-key',
                        targetTrackId: 'comp-target',
                        targetDeviceId: 'comp-1',
                        targetParameterId: 'threshold',
                        gain: 1,
                        tap,
                    },
                ],
            });
        }

        it('honors a muted sidechain key mute at the strip the detector is fed from', async () => {
            const tracks = createKeySubgraph();
            await seedKeyRoute('post-fader');
            mockCompressorEntry();

            await renderTrackSubgraphOffline({
                targetTrackId: 'comp-target',
                renderTracks: tracks,
                startBeat: 0,
                endBeat: 4,
            });

            // Live taps the post-fader key after the mute zeroes it, so a muted
            // post-fader key feeds the detector silence.
            expect(mocks.builtStripsById.get('kick-key')!.postFaderGain.gain.value).toBe(0);
            // The target's own mute stays ignored, exactly as before.
            expect(mocks.builtStripsById.get('comp-target')!.postFaderGain.gain.value).toBe(1);
            // And a muted track whose role here is content, not key, keeps the
            // force-unmute the deliverable-print rule gives it.
            expect(mocks.builtStripsById.get('muted-upstream')!.postFaderGain.gain.value).toBe(1);
        });

        it('keeps a muted pre-fader sidechain key open because preFaderTap sits upstream of mute', async () => {
            const tracks = createKeySubgraph();
            await seedKeyRoute('pre-fader');
            mockCompressorEntry();

            await renderTrackSubgraphOffline({
                targetTrackId: 'comp-target',
                renderTracks: tracks,
                startBeat: 0,
                endBeat: 4,
            });

            expect(mocks.builtStripsById.get('kick-key')!.postFaderGain.gain.value).toBe(1);
            expect(mocks.builtStripsById.get('comp-target')!.postFaderGain.gain.value).toBe(1);
            expect(mocks.builtStripsById.get('muted-upstream')!.postFaderGain.gain.value).toBe(1);
        });

        it('keeps an unmuted sidechain key strip open', async () => {
            const target = TrackDummy.create({
                id: 'comp-target',
                kind: 'audio',
                devices: [
                    {
                        id: 'comp-1',
                        name: 'Sidechain',
                        type: 'builtin-sidechain-compressor',
                        bypassed: false,
                        parameterValues: {},
                    },
                ],
            });
            const key = TrackDummy.create({ id: 'kick-key', kind: 'audio', muted: false });
            trackStore.set({ tracks: [target, key], selectedTrackId: null, ghostClips: [] });
            await seedKeyRoute();
            mockCompressorEntry();

            await renderTrackSubgraphOffline({
                targetTrackId: target.id,
                renderTracks: [target, key],
                startBeat: 0,
                endBeat: 4,
            });

            expect(mocks.builtStripsById.get('kick-key')!.postFaderGain.gain.value).toBe(1);
        });

        it.each([
            { print: 'freeze', options: { targetMixer: 'keepLive', extendByPrintedLatency: true } as const },
            { print: 'whole-track bounce', options: {} },
        ])('keeps a sidechain key playing through the tail of a $print', async ({ options }) => {
            const compressor: Track['devices'][number] = {
                id: 'comp-1',
                name: 'Sidechain',
                type: 'builtin-sidechain-compressor',
                bypassed: false,
                parameterValues: {},
            };
            const pad = TrackDummy.create({
                id: 'comp-target',
                kind: 'audio',
                devices: [compressor],
            });
            const kick = TrackDummy.create({
                id: 'kick-key',
                kind: 'midi',
                clips: [midiClip({ id: 'kick-clip', trackId: 'kick-key', endBeat: 8 })],
                devices: [
                    { id: 'fermenter-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
                ],
            });
            trackStore.set({ tracks: [pad, kick], selectedTrackId: null, ghostClips: [] });
            const { midiStore } = await import('#/modules/MIDI/stores');
            midiStore.set({
                probabilitySeed: 1,
                notesByClipId: {
                    'kick-clip': [
                        { id: 'held', pitch: 36, startBeat: 1, duration: 4, velocity: 100 },
                        { id: 'late', pitch: 38, startBeat: 6, duration: 1, velocity: 100 },
                    ],
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
            await seedKeyRoute();
            mockCompressorEntry();
            const buildCompressor = mocks.buildDeviceChain.getMockImplementation()!;
            mocks.buildDeviceChain.mockImplementation((context: OfflineAudioContext, devices: Track['devices']) => {
                if (devices.some((device) => device.type === 'fermenter')) {
                    return Promise.resolve([createInstrumentEntry('fermenter-1', 'fermenter')]);
                }
                return buildCompressor(context, devices);
            });

            // At 120 bpm the printed region of beats 0-2 is 1 s and the tail runs to 4 s. One key note is
            // held across the region end, from 0.5 s to 2.5 s; the other sounds wholly in the tail, 3 s to 3.5 s.
            await renderTrackSubgraphOffline({
                targetTrackId: pad.id,
                renderTracks: [pad, kick],
                startBeat: 0,
                endBeat: 2,
                tailSeconds: 3,
                ...options,
            });

            expect(mocks.instrumentNoteOn.mock.calls).toEqual([
                [36, 100, undefined, 0.5 * SAMPLE_RATE],
                [38, 100, undefined, 3 * SAMPLE_RATE],
            ]);
            expect(mocks.instrumentNoteOff.mock.calls).toEqual([
                [36, 2.5 * SAMPLE_RATE],
                [38, 3.5 * SAMPLE_RATE],
            ]);
        });
    });

    // #4355 — the plugin refusal exists because dropping a loaded instance bakes
    // a file the session does not play. The real question is whether this
    // render would print the device's output at all, so every case below drives
    // the real chain build and reads back whether the render refuses or
    // completes with a warning.
    describe('hosted plugin refusal per strip (#4355)', () => {
        const COMPRESSOR_DEVICE: Track['devices'][number] = {
            id: 'comp-1',
            name: 'Sidechain',
            type: 'builtin-sidechain-compressor',
            bypassed: false,
            parameterValues: {},
        };

        function pluginDevice(deviceId: string): Track['devices'][number] {
            return {
                id: deviceId,
                name: 'Analog EQ',
                type: 'external-plugin',
                bypassed: false,
                parameterValues: {},
                externalInstanceId: 'inst-1',
            };
        }

        async function seedSidechainRoute(
            sourceTrackId: string,
            targetTrackId: string,
            tap: 'pre-fader' | 'post-fader' = 'post-fader'
        ): Promise<void> {
            const { sidechainStore } = await import('#/modules/Routing/stores');
            sidechainStore.set({
                ...sidechainStore.value!,
                routes: [
                    {
                        id: 'route-1',
                        sourceTrackId,
                        targetTrackId,
                        targetDeviceId: 'comp-1',
                        targetParameterId: 'threshold',
                        gain: 1,
                        tap,
                    },
                ],
            });
        }

        beforeEach(async () => {
            // The real chain build, so the refusal and the degrade are the ones
            // the user's render actually runs; only the device factories are
            // stubbed, because no factory in this process can build a hosted
            // plugin.
            mocks.createDevice.mockImplementation(async (_ctx, device) => {
                if (device.type === 'external-plugin') {
                    throw new UnsupportedDeviceTypeError(device.type, 'the native engine hosts this device');
                }
                return createCompressorStrategy();
            });
            mocks.isDesktopRuntime.mockReturnValue(true);
            // Written the way `activateExternalPlugin` writes a plugin loaded
            // while the transport is parked: a snapshot exists, the engine has
            // not attached it yet, and it still sounds on the next Play.
            externalPluginParameterStore.set({
                byInstanceId: { 'inst-1': { engineAttached: false, parameters: [] } },
            });
            const { buildDeviceChain: realBuildDeviceChain } =
                await vi.importActual<typeof import('../../buildDeviceChain')>('../../buildDeviceChain');
            mocks.buildDeviceChain.mockImplementation(realBuildDeviceChain);
        });

        afterEach(async () => {
            externalPluginParameterStore.set(defaultExternalPluginParameterState);
            const { sidechainStore } = await import('#/modules/Routing/stores');
            sidechainStore.set({ ...sidechainStore.value!, routes: [] });
        });

        function pluginWarningFor(onWarning: ReturnType<typeof vi.fn>, trackName: string): boolean {
            const warnings = onWarning.mock.calls.map(([message]) => String(message));
            return warnings.some((message) => message.includes('external-plugin') && message.includes(trackName));
        }

        it('degrades a loaded plugin on a muted key source with no rendered send, and still produces the render', async () => {
            const target = TrackDummy.create({
                id: 'comp-target',
                name: 'Comp Target',
                kind: 'audio',
                devices: [COMPRESSOR_DEVICE],
            });
            const key = TrackDummy.create({
                id: 'kick-key',
                name: 'Kick Key',
                kind: 'audio',
                muted: true,
                outputId: 'master',
                devices: [pluginDevice('plugin-1')],
            });
            trackStore.set({ tracks: [target, key], selectedTrackId: null, ghostClips: [] });
            await seedSidechainRoute('kick-key', 'comp-target');
            const onWarning = vi.fn();

            const buffer = await renderTrackSubgraphOffline({
                targetTrackId: 'comp-target',
                renderTracks: [target, key],
                startBeat: 0,
                endBeat: 4,
                onWarning,
            });

            expect(buffer).not.toBeNull();
            expect(pluginWarningFor(onWarning, 'Kick Key')).toBe(true);
        });

        it('refuses a loaded plugin on a muted pre-fader key source, whose pre-fader tap prints into the detector', async () => {
            const target = TrackDummy.create({
                id: 'comp-target',
                name: 'Comp Target',
                kind: 'audio',
                devices: [COMPRESSOR_DEVICE],
            });
            const key = TrackDummy.create({
                id: 'kick-key',
                name: 'Kick Key',
                kind: 'audio',
                muted: true,
                outputId: 'master',
                devices: [pluginDevice('plugin-1')],
            });
            trackStore.set({ tracks: [target, key], selectedTrackId: null, ghostClips: [] });
            await seedSidechainRoute('kick-key', 'comp-target', 'pre-fader');

            await expect(
                renderTrackSubgraphOffline({
                    targetTrackId: 'comp-target',
                    renderTracks: [target, key],
                    startBeat: 0,
                    endBeat: 4,
                    onWarning: vi.fn(),
                })
            ).rejects.toThrow('Bypass or remove the plugin');
        });

        it('refuses a loaded plugin on an unmuted key source, whose detector feed the print carries', async () => {
            const target = TrackDummy.create({
                id: 'comp-target',
                name: 'Comp Target',
                kind: 'audio',
                devices: [COMPRESSOR_DEVICE],
            });
            const key = TrackDummy.create({
                id: 'kick-key',
                name: 'Kick Key',
                kind: 'audio',
                muted: false,
                outputId: 'master',
                devices: [pluginDevice('plugin-1')],
            });
            trackStore.set({ tracks: [target, key], selectedTrackId: null, ghostClips: [] });
            await seedSidechainRoute('kick-key', 'comp-target');

            await expect(
                renderTrackSubgraphOffline({
                    targetTrackId: 'comp-target',
                    renderTracks: [target, key],
                    startBeat: 0,
                    endBeat: 4,
                    onWarning: vi.fn(),
                })
            ).rejects.toThrow('Bypass or remove the plugin');
        });

        it('refuses a loaded plugin on a muted key source whose pre-fader send still prints into this render', async () => {
            const target = TrackDummy.create({
                id: 'comp-target',
                name: 'Comp Target',
                kind: 'audio',
                devices: [COMPRESSOR_DEVICE],
            });
            // The pre-fader tap sits upstream of the mute, so this strip's
            // device chain reaches the cue bus even though the track is muted.
            const key = TrackDummy.create({
                id: 'kick-key',
                name: 'Kick Key',
                kind: 'audio',
                muted: true,
                outputId: 'master',
                devices: [pluginDevice('plugin-1')],
                sends: [{ busId: 'cue-bus', level: 1, preFader: true }],
            });
            const cueBus = TrackDummy.create({ id: 'cue-bus', name: 'Cue Bus', kind: 'bus' });
            trackStore.set({ tracks: [target, key, cueBus], selectedTrackId: null, ghostClips: [] });
            await seedSidechainRoute('kick-key', 'comp-target');

            await expect(
                renderTrackSubgraphOffline({
                    targetTrackId: 'comp-target',
                    renderTracks: [target, key, cueBus],
                    startBeat: 0,
                    endBeat: 4,
                    onWarning: vi.fn(),
                })
            ).rejects.toThrow('Bypass or remove the plugin');
        });

        it('degrades a loaded plugin on a self-keyed muted target, whose captured output the mute zeroes', async () => {
            const target = TrackDummy.create({
                id: 'comp-target',
                name: 'Comp Target',
                kind: 'audio',
                muted: true,
                devices: [COMPRESSOR_DEVICE, pluginDevice('plugin-1')],
            });
            trackStore.set({ tracks: [target], selectedTrackId: null, ghostClips: [] });
            await seedSidechainRoute('comp-target', 'comp-target');
            const onWarning = vi.fn();

            const buffer = await renderTrackSubgraphOffline({
                targetTrackId: 'comp-target',
                renderTracks: [target],
                startBeat: 0,
                endBeat: 4,
                onWarning,
            });

            expect(buffer).not.toBeNull();
            expect(pluginWarningFor(onWarning, 'Comp Target')).toBe(true);
        });

        it('refuses a loaded plugin on a muted target that is not a key source, because its mute is not honoured', async () => {
            const target = TrackDummy.create({
                id: 'comp-target',
                name: 'Comp Target',
                kind: 'audio',
                muted: true,
                devices: [pluginDevice('plugin-1')],
            });
            trackStore.set({ tracks: [target], selectedTrackId: null, ghostClips: [] });

            await expect(
                renderTrackSubgraphOffline({
                    targetTrackId: 'comp-target',
                    renderTracks: [target],
                    startBeat: 0,
                    endBeat: 4,
                    onWarning: vi.fn(),
                })
            ).rejects.toThrow('Bypass or remove the plugin');
        });

        // #4376 — the refusal asks whether dropping the device could change what
        // *this render prints*, which is a question about the routing graph, not
        // about the strip's own mute. These cases drive the real chain build, so
        // the observable is the user's own: the render either refuses naming the
        // track and plugin, or completes with the dropped-device warning.
        describe('print reachability (#4376)', () => {
            async function seedSidechainRoutes(routes: readonly { source: string; target: string }[]): Promise<void> {
                const { sidechainStore } = await import('#/modules/Routing/stores');
                sidechainStore.set({
                    ...sidechainStore.value!,
                    routes: routes.map((route, index) => ({
                        id: `route-${index}`,
                        sourceTrackId: route.source,
                        targetTrackId: route.target,
                        targetDeviceId: 'comp-1',
                        targetParameterId: 'threshold',
                        gain: 1,
                        tap: 'post-fader' as const,
                    })),
                });
            }

            function audio(id: string, name: string, overrides: Partial<Track> = {}): Track {
                return TrackDummy.create({ id, name, kind: 'audio', ...overrides });
            }

            it('refuses a plugin on a contributor that prints through a chain of unmuted hops', async () => {
                const target = audio('target', 'Target');
                const mid = audio('mid', 'Mid', { outputId: 'target' });
                const source = audio('source', 'Source', {
                    outputId: 'mid',
                    devices: [pluginDevice('plugin-1')],
                });
                trackStore.set({ tracks: [source, mid, target], selectedTrackId: null, ghostClips: [] });

                await expect(
                    renderTrackSubgraphOffline({
                        targetTrackId: 'target',
                        // Upstream first: a single left-to-right pass would not yet
                        // know that `mid` reaches the printed target.
                        renderTracks: [source, mid, target],
                        startBeat: 0,
                        endBeat: 4,
                        onWarning: vi.fn(),
                    })
                ).rejects.toThrow('Bypass or remove the plugin');
            });

            it('refuses a plugin on the target itself, which this render prints', async () => {
                const target = audio('target', 'Target', { devices: [pluginDevice('plugin-1')] });
                trackStore.set({ tracks: [target], selectedTrackId: null, ghostClips: [] });

                await expect(
                    renderTrackSubgraphOffline({
                        targetTrackId: 'target',
                        renderTracks: [target],
                        startBeat: 0,
                        endBeat: 4,
                        onWarning: vi.fn(),
                    })
                ).rejects.toThrow('Bypass or remove the plugin');
            });

            it('refuses a plugin on a contributor routed through a muted non-key bus, because a deliverable print force-unmutes that bus', async () => {
                const target = audio('target', 'Target');
                const rail = TrackDummy.create({
                    id: 'rail-bus',
                    name: 'Rail Bus',
                    kind: 'bus',
                    muted: true,
                    outputId: 'target',
                });
                const source = audio('source', 'Source', {
                    outputId: 'rail-bus',
                    devices: [pluginDevice('plugin-1')],
                });
                trackStore.set({ tracks: [source, rail, target], selectedTrackId: null, ghostClips: [] });

                await expect(
                    renderTrackSubgraphOffline({
                        targetTrackId: 'target',
                        renderTracks: [source, rail, target],
                        startBeat: 0,
                        endBeat: 4,
                        onWarning: vi.fn(),
                    })
                ).rejects.toThrow('Bypass or remove the plugin');
            });

            it('degrades a plugin on a contributor whose only route dies at a muted sidechain key source', async () => {
                const target = audio('comp-target', 'Comp Target', { devices: [COMPRESSOR_DEVICE] });
                const keyBus = TrackDummy.create({
                    id: 'key-bus',
                    name: 'Key Bus',
                    kind: 'bus',
                    muted: true,
                    outputId: 'master',
                });
                const source = audio('source', 'Source', {
                    outputId: 'key-bus',
                    devices: [pluginDevice('plugin-1')],
                });
                trackStore.set({ tracks: [target, keyBus, source], selectedTrackId: null, ghostClips: [] });
                await seedSidechainRoutes([{ source: 'key-bus', target: 'comp-target' }]);
                const onWarning = vi.fn();

                const buffer = await renderTrackSubgraphOffline({
                    targetTrackId: 'comp-target',
                    renderTracks: [source, keyBus, target],
                    startBeat: 0,
                    endBeat: 4,
                    onWarning,
                });

                expect(buffer).not.toBeNull();
                expect(pluginWarningFor(onWarning, 'Source')).toBe(true);
            });

            it('degrades a plugin on a muted key source whose only send is post-fader', async () => {
                const target = audio('comp-target', 'Comp Target', { devices: [COMPRESSOR_DEVICE] });
                const key = audio('kick-key', 'Kick Key', {
                    muted: true,
                    outputId: 'master',
                    devices: [pluginDevice('plugin-1')],
                    sends: [{ busId: 'cue-bus', level: 1, preFader: false }],
                });
                const cueBus = TrackDummy.create({ id: 'cue-bus', name: 'Cue Bus', kind: 'bus' });
                trackStore.set({ tracks: [target, key, cueBus], selectedTrackId: null, ghostClips: [] });
                await seedSidechainRoutes([{ source: 'kick-key', target: 'comp-target' }]);
                const onWarning = vi.fn();

                const buffer = await renderTrackSubgraphOffline({
                    targetTrackId: 'comp-target',
                    renderTracks: [target, key, cueBus],
                    startBeat: 0,
                    endBeat: 4,
                    onWarning,
                });

                expect(buffer).not.toBeNull();
                expect(pluginWarningFor(onWarning, 'Kick Key')).toBe(true);
            });

            it('refuses a plugin on an unmuted contributor whose live post-fader send still prints', async () => {
                const target = audio('comp-target', 'Comp Target', { devices: [COMPRESSOR_DEVICE] });
                const keyBus = TrackDummy.create({
                    id: 'key-bus',
                    name: 'Key Bus',
                    kind: 'bus',
                    muted: true,
                    outputId: 'master',
                });
                const fxBus = TrackDummy.create({ id: 'fx-bus', name: 'FX Bus', kind: 'bus', outputId: 'master' });
                // Its main route dies at the muted key source. The post-fader send
                // taps this strip's post-mute output, which is open precisely
                // because this strip is not the muted one.
                const source = audio('source', 'Source', {
                    outputId: 'key-bus',
                    devices: [pluginDevice('plugin-1')],
                    sends: [{ busId: 'fx-bus', level: 1, preFader: false }],
                });
                trackStore.set({ tracks: [target, keyBus, fxBus, source], selectedTrackId: null, ghostClips: [] });
                await seedSidechainRoutes([{ source: 'key-bus', target: 'comp-target' }]);

                await expect(
                    renderTrackSubgraphOffline({
                        targetTrackId: 'comp-target',
                        renderTracks: [source, keyBus, fxBus, target],
                        startBeat: 0,
                        endBeat: 4,
                        onWarning: vi.fn(),
                    })
                ).rejects.toThrow('Bypass or remove the plugin');
            });

            it('refuses a plugin on a key whose detector feed changes a printed compressor, though its own route is cut', async () => {
                const target = audio('comp-target', 'Comp Target', { devices: [COMPRESSOR_DEVICE] });
                const mutedKeyBus = TrackDummy.create({
                    id: 'muted-key-bus',
                    name: 'Muted Key Bus',
                    kind: 'bus',
                    muted: true,
                    outputId: 'master',
                });
                const key = audio('kick-key', 'Kick Key', {
                    outputId: 'muted-key-bus',
                    devices: [pluginDevice('plugin-1')],
                });
                trackStore.set({ tracks: [target, key, mutedKeyBus], selectedTrackId: null, ghostClips: [] });
                await seedSidechainRoutes([
                    { source: 'muted-key-bus', target: 'comp-target' },
                    { source: 'kick-key', target: 'comp-target' },
                ]);

                await expect(
                    renderTrackSubgraphOffline({
                        targetTrackId: 'comp-target',
                        renderTracks: [target, key, mutedKeyBus],
                        startBeat: 0,
                        endBeat: 4,
                        onWarning: vi.fn(),
                    })
                ).rejects.toThrow('Bypass or remove the plugin');
            });

            it('degrades a plugin on a muted target whose pre-fader send this render drops', async () => {
                const target = audio('comp-target', 'Comp Target', {
                    muted: true,
                    devices: [COMPRESSOR_DEVICE, pluginDevice('plugin-1')],
                    sends: [{ busId: 'cue-bus', level: 1, preFader: true }],
                });
                const cueBus = TrackDummy.create({ id: 'cue-bus', name: 'Cue Bus', kind: 'bus' });
                trackStore.set({ tracks: [target, cueBus], selectedTrackId: null, ghostClips: [] });
                await seedSidechainRoutes([{ source: 'comp-target', target: 'comp-target' }]);
                const onWarning = vi.fn();

                const buffer = await renderTrackSubgraphOffline({
                    targetTrackId: 'comp-target',
                    renderTracks: [target, cueBus],
                    startBeat: 0,
                    endBeat: 4,
                    includeSends: false,
                    onWarning,
                });

                expect(buffer).not.toBeNull();
                expect(pluginWarningFor(onWarning, 'Comp Target')).toBe(true);
            });
        });
    });

    describe('a supplied document (#4369)', () => {
        const SUPPLIED_PITCH = 72;
        const FERMENTER: Device = {
            id: 'fermenter-1',
            name: 'Fermenter',
            type: 'fermenter',
            bypassed: false,
            parameterValues: { cutoff: 0.4 },
        };

        function suppliedDocument(
            tracks: Track[],
            overrides: Partial<OfflineRenderProjectSource> = {}
        ): OfflineRenderProjectSource {
            return {
                tracks: { tracks, selectedTrackId: null },
                midi: {
                    probabilitySeed: 1,
                    notesByClipId: {
                        'clip-1': [{ id: 'note-1', pitch: SUPPLIED_PITCH, startBeat: 0, duration: 1, velocity: 100 }],
                    },
                    ccByClipId: {},
                    pitchBendByClipId: {},
                },
                transport: { ...defaultTransportState, tempo: TEMPO },
                tempoMap: null,
                timeSignatureMap: null,
                automationLanes: [],
                takeLanes: null,
                gainEnvelopes: {},
                sidechainRoutes: [],
                grooveTemplates: null,
                chordTrack: null,
                yeastProcessorsByDevice: {},
                ...overrides,
            };
        }

        afterEach(() => {
            setAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        });

        it.each([
            { effectType: 'volume' as const, movingDsp: false },
            { effectType: 'pan' as const, movingDsp: false },
            { effectType: 'volume' as const, movingDsp: true },
        ])(
            'keeps contributor EQ in a keepLive crop with historical $effectType and moving DSP=$movingDsp',
            async ({ effectType, movingDsp }) => {
                const { configureOfflinePpqEndpointProjection } =
                    await import('../../configureOfflinePpqEndpointProjection');
                configureOfflinePpqEndpointProjection({
                    project: projectPpqEndpoints,
                    resolveTempoAtBeat,
                    beatAtSecondsFromAnchor,
                });
                const contributor = TrackDummy.create({ id: 'contributor', outputId: 'target' });
                const target = TrackDummy.create({ id: 'target', kind: 'bus', gain: 0.4, pan: 20 });
                const earlyLayer: AdjustmentLayer = {
                    id: 'early-mixer',
                    name: 'Early mixer change',
                    effectType,
                    parameters: [
                        {
                            name: effectType === 'volume' ? 'Gain' : 'Pan',
                            value: -12,
                            min: -100,
                            max: 100,
                            unit: effectType === 'volume' ? 'dB' : '%',
                        },
                    ],
                    affectedTrackIds: [contributor.id, target.id],
                    insertionIndex: 0,
                    regions: [{ id: 'early', startBeat: 0, endBeat: 4, blend: 1, fadeInBeats: 0, fadeOutBeats: 4 }],
                    enabled: true,
                    mix: 1,
                    color: '#fff',
                };
                const eq: AdjustmentLayer = {
                    ...earlyLayer,
                    id: 'steady-eq',
                    effectType: 'eq',
                    parameters: [{ name: 'Low Gain', value: 6, min: -24, max: 24, unit: 'dB' }],
                    regions: [],
                };
                const secondEq: AdjustmentLayer = {
                    ...eq,
                    id: 'second-eq',
                    parameters: [{ name: 'High Gain', value: -4, min: -24, max: 24, unit: 'dB' }],
                };
                const movingFilter: AdjustmentLayer = { ...earlyLayer, id: 'moving-filter', effectType: 'filter' };
                const layers = movingDsp ? [earlyLayer, eq, movingFilter, secondEq] : [earlyLayer, eq, secondEq];
                adjustmentLayerStore.set({ layers });
                try {
                    const onWarning = vi.fn();
                    const buffer = await renderTrackSubgraphOffline({
                        targetTrackId: target.id,
                        renderTracks: [contributor, target],
                        startBeat: 4,
                        endBeat: 8,
                        targetMixer: 'keepLive',
                        source: { project: suppliedDocument([contributor, target]) },
                        onWarning,
                    });
                    const context = createdContexts.at(-1)!;
                    const filters = context.createBiquadFilter.mock.results.map(({ value }) => value);
                    // The real EQ factories must run only for the contributor,
                    // with its saved gain, while the target remains live.
                    expect(filters).toHaveLength(6);
                    expect(filters.map((filter) => filter.gain.value)).toEqual([6, 0, 0, 0, 0, -4]);
                    const contributorStrip = mocks.builtStripsById.get(contributor.id)!;
                    const targetStrip = mocks.builtStripsById.get(target.id)!;
                    const busLeaf = contributorStrip.outputNode.connect.mock.calls[0]![0] as ReturnType<
                        typeof createNode
                    >;
                    const busInput = busLeaf.connect.mock.calls.at(-1)![0] as ReturnType<typeof createNode>;
                    expect(busInput.connect).toHaveBeenCalledWith(filters[0]);
                    const wetGain = filters[2]!.connect.mock.calls[0]![0] as ReturnType<
                        RenderHarnessContext['createGain']
                    >;
                    const busOutput = wetGain.connect.mock.calls[0]![0] as ReturnType<typeof createNode>;
                    const secondBusLeaf = busOutput.connect.mock.calls.at(-1)![0] as ReturnType<typeof createNode>;
                    const secondBusInput = secondBusLeaf.connect.mock.calls.at(-1)![0] as ReturnType<typeof createNode>;
                    expect(secondBusInput.connect).toHaveBeenCalledWith(filters[3]);
                    const secondWetGain = filters[5]!.connect.mock.calls[0]![0] as ReturnType<
                        RenderHarnessContext['createGain']
                    >;
                    const secondBusOutput = secondWetGain.connect.mock.calls[0]![0] as ReturnType<typeof createNode>;
                    const finalLeaf = secondBusOutput.connect.mock.calls.at(-1)![0] as ReturnType<typeof createNode>;
                    expect(finalLeaf.connect).toHaveBeenCalledWith(targetStrip.inputNode, 0, 0);
                    expect(targetStrip.faderNode.gain.value).toBe(1);
                    expect(targetStrip.panNode.pan.value).toBe(0);
                    expect(targetStrip.faderNode.gain.setValueAtTime).not.toHaveBeenCalled();
                    expect(targetStrip.panNode.pan.setValueAtTime).not.toHaveBeenCalled();
                    const mixerWrites =
                        effectType === 'volume'
                            ? contributorStrip.faderNode.gain.setValueAtTime.mock.calls
                            : contributorStrip.panNode.pan.setValueAtTime.mock.calls;
                    expect(mixerWrites.length).toBeGreaterThan(1);
                    expect(buffer!.length).toBe(2 * SAMPLE_RATE);
                    if (movingDsp) {
                        expect(onWarning).toHaveBeenCalledExactlyOnceWith(
                            'A DSP adjustment layer that fades across this bounce is skipped; only steady layers render offline.'
                        );
                    } else {
                        expect(onWarning).not.toHaveBeenCalled();
                    }
                } finally {
                    adjustmentLayerStore.set({ layers: [] });
                }
            }
        );

        it.each([
            { layerScope: 'crop', compensationDelay: 0 },
            { layerScope: 'crop', compensationDelay: 0.125 },
            { layerScope: 'crossing', compensationDelay: 0 },
            { layerScope: 'crossing', compensationDelay: 0.125 },
            { layerScope: 'history-only', compensationDelay: 0 },
            { layerScope: 'history-only', compensationDelay: 0.125 },
        ])(
            'emits history-origin gain/pan with $layerScope layers and delay $compensationDelay',
            async ({ layerScope, compensationDelay }) => {
                const tickSeconds = 4.8 * Math.log(175 / 150);
                const historySeconds = 4.8 * Math.log(150 / 100);
                const changes = [
                    { id: 'ramp', beat: 0, tempo: 100, curve: 'linear' as const },
                    { id: 'end', beat: 8, tempo: 200, curve: 'instant' as const },
                ];
                const { configureOfflinePpqEndpointProjection } =
                    await import('../../configureOfflinePpqEndpointProjection');
                configureOfflinePpqEndpointProjection({
                    project: projectPpqEndpoints,
                    resolveTempoAtBeat,
                    beatAtSecondsFromAnchor,
                });
                const compensation = await import('../../latencyCompensation/compensation/getCompensationDelay');
                const delay = vi.spyOn(compensation, 'getCompensationDelay');
                const track = TrackDummy.create({ id: 'track-1', gain: 0.8, clips: [], devices: [] });
                const fade = {
                    id: 'fade',
                    name: 'Fade',
                    effectType: 'volume' as const,
                    enabled: true,
                    mix: 1,
                    parameters: [{ name: 'Gain', value: -12, min: -60, max: 12, unit: 'dB' }],
                    affectedTrackIds: [track.id],
                    insertionIndex: 0,
                    color: 'red',
                    regions: [{ id: 'region', startBeat: 4, endBeat: 8, blend: 1, fadeInBeats: 4, fadeOutBeats: 0 }],
                };
                const pan = {
                    ...fade,
                    id: 'pan',
                    effectType: 'pan' as const,
                    parameters: [{ name: 'Pan', value: 100, min: -100, max: 100, unit: '%' }],
                };
                // The history-only fade has finished by the crop, but its
                // writes must still reach the graph during history warmup.
                const historyEndBeat = layerScope === 'history-only' ? 4 : 8;
                const historyFade = {
                    ...fade,
                    id: 'history-fade',
                    regions: [
                        {
                            id: 'history',
                            startBeat: 0,
                            endBeat: historyEndBeat,
                            blend: 1,
                            fadeInBeats: 0,
                            fadeOutBeats: historyEndBeat,
                        },
                    ],
                };
                const historyPan = { ...pan, id: 'history-pan', regions: historyFade.regions };
                const layers: AdjustmentLayer[] = [];
                if (layerScope !== 'history-only') {
                    layers.push(fade, pan);
                }
                if (layerScope !== 'crop') {
                    layers.push(historyFade, historyPan);
                }
                adjustmentLayerStore.set({ layers });
                const project = suppliedDocument([track], {
                    tempoMap: { changes },
                    transport: { ...defaultTransportState, tempo: TEMPO, scheduleGrainMs: tickSeconds * 1000 },
                });
                const gainAtBeat = (beat: number): number => {
                    const fadeBlend = layerScope === 'history-only' || beat < 4 ? 0 : (beat - 4) / 4;
                    const historyBlend = layerScope === 'crop' ? 0 : Math.max(0, 1 - beat / historyEndBeat);
                    return 0.8 * (1 + (10 ** (-12 / 20) - 1) * fadeBlend) * (1 + (10 ** (-12 / 20) - 1) * historyBlend);
                };
                const panAtBeat = (beat: number): number =>
                    (layerScope === 'history-only' || beat < 4 ? 0 : (beat - 4) / 4) +
                    (layerScope === 'crop' ? 0 : Math.max(0, 1 - beat / historyEndBeat));
                try {
                    delay.mockReturnValue(compensationDelay);
                    const render = async (startBeat: number, targetMixer: 'bake' | 'keepLive' = 'bake') => {
                        const buffer = await renderTrackSubgraphOffline({
                            targetTrackId: track.id,
                            renderTracks: [track],
                            startBeat,
                            endBeat: 8,
                            targetMixer,
                            source: { project },
                        });
                        expect(buffer).not.toBeNull();
                        const strip = mocks.builtStripsById.get(track.id)!;
                        return {
                            buffer: buffer!,
                            gain: strip.faderNode.gain.setValueAtTime.mock.calls,
                            pan: strip.panNode.pan.setValueAtTime.mock.calls,
                        };
                    };
                    const whole = await render(0);
                    const cropped = await render(4);
                    expect({ gain: cropped.gain, pan: cropped.pan }).toEqual({ gain: whole.gain, pan: whole.pan });
                    expect(cropped.buffer.length).toBeLessThan(whole.buffer.length);
                    expect(cropped.buffer.duration).toBeCloseTo(4.8 * Math.log(200 / 150), 4);
                    expect(cropped.gain[0]).toEqual([gainAtBeat(0), 0]);
                    expect(cropped.pan[0]).toEqual([panAtBeat(0), 0]);
                    const seedCount = compensationDelay > 0 ? 1 : 0;
                    // The analytical ramp integral is t = 4.8 ln((100 +
                    // 12.5 beat) / 100). These ticks straddle the crop.
                    expect(2 * tickSeconds).toBeLessThan(historySeconds);
                    expect(3 * tickSeconds).toBeGreaterThan(historySeconds);
                    for (const tick of [1, 2, 3, 4]) {
                        const beat = 8 * ((175 / 150) ** tick - 1);
                        const gainWrite = cropped.gain[seedCount + tick]!;
                        const panWrite = cropped.pan[seedCount + tick]!;
                        expect(gainWrite[0]).toBeCloseTo(gainAtBeat(beat), 10);
                        expect(panWrite[0]).toBeCloseTo(panAtBeat(beat), 10);
                        expect(gainWrite[1]).toBeCloseTo(tick * tickSeconds + compensationDelay, 10);
                        expect(panWrite[1]).toBeCloseTo(tick * tickSeconds + compensationDelay, 10);
                    }
                    const keepLive = await render(4, 'keepLive');
                    expect(keepLive.gain).toEqual([]);
                    expect(keepLive.pan).toEqual([]);
                    expect(keepLive.buffer.length).toBe(cropped.buffer.length);
                } finally {
                    delay.mockRestore();
                    adjustmentLayerStore.set({ layers: [] });
                }
            }
        );

        it('plays the supplied document’s notes at its VCA levels, never the live project’s', async () => {
            const track = TrackDummy.create({
                id: 'track-1',
                kind: 'midi',
                gain: 0.5,
                vcaGroupId: 'vca-1',
                clips: [midiClip()],
                devices: [FERMENTER],
            });
            const liveVca = TrackDummy.create({ id: 'vca-1', name: 'Live', kind: 'vca', gain: 1 });
            const suppliedVca = TrackDummy.create({ id: 'vca-1', name: 'Supplied', kind: 'vca', gain: 0.25 });
            // The live project holds the same identities at other values: a note
            // at A4 (beforeEach) and the VCA track at unity.
            trackStore.set({ tracks: [track, liveVca], selectedTrackId: null, ghostClips: [] });
            mocks.buildDeviceChain.mockResolvedValue([createInstrumentEntry('fermenter-1', 'fermenter')]);
            mocks.builtFaderGains.clear();

            await renderTrackSubgraphOffline({
                targetTrackId: track.id,
                renderTracks: [track],
                startBeat: 0,
                endBeat: 4,
                includeTargetVca: true,
                source: {
                    project: suppliedDocument([track, suppliedVca]),
                },
            });

            expect(mocks.instrumentNoteOn).toHaveBeenCalledWith(SUPPLIED_PITCH, 100, undefined, 0);
            expect(mocks.instrumentNoteOn).not.toHaveBeenCalledWith(69, expect.anything(), undefined, 0);
            expect(mocks.builtFaderGains.get(stripKeyForGain(0.5))).toBeCloseTo(0.5 * 0.25, 10);
        });

        it('sets each device up from the supplied document’s own record, with no live instance behind it', async () => {
            const captureOfflineInstrument = vi.fn(() => () => Promise.resolve());
            setAudioDeviceRuntimeSink({ ...createNoopAudioDeviceRuntimeSink(), captureOfflineInstrument });
            mocks.buildDeviceChain.mockResolvedValue([createInstrumentEntry('fermenter-1', 'fermenter')]);
            const track = TrackDummy.create({ id: 'track-1', kind: 'midi', clips: [midiClip()], devices: [FERMENTER] });

            await renderTrackSubgraphOffline({
                targetTrackId: track.id,
                renderTracks: [track],
                startBeat: 0,
                endBeat: 4,
                source: { project: suppliedDocument([track]) },
            });

            expect(captureOfflineInstrument).toHaveBeenCalledWith(FERMENTER, { projectOnly: true, calibration: null });
            const chainContext = mocks.buildDeviceChain.mock.calls[0]?.[4] as
                { instruments?: ReadonlyMap<string, unknown> } | undefined;
            expect(chainContext?.instruments?.has(FERMENTER.id)).toBe(true);
        });

        // Red when the subgraph captures the supplied document's runtime facts from the live
        // per-device stores, which may belong to another device under the same id.
        it('starts a Grand Boule the supplied document holds on the calibration its record projects, not the live one', async () => {
            const grandBoule: Device = {
                id: 'grand-boule-new',
                name: 'Grand Boule',
                type: 'grand-boule',
                bypassed: false,
                parameterValues: {},
            };
            const freshCalibration = { cc_smoothing_ms: 5 };
            const liveCalibration = { cc_smoothing_ms: 12 };
            const projectNativeDeviceState = vi.fn(({ projectOnly }: { projectOnly?: boolean }) =>
                projectOnly === true ? freshCalibration : liveCalibration
            );
            const captureOfflineInstrument = vi.fn(() => () => Promise.resolve());
            setAudioDeviceRuntimeSink({
                ...createNoopAudioDeviceRuntimeSink(),
                captureOfflineInstrument,
                projectNativeDeviceState,
            });
            mocks.buildDeviceChain.mockResolvedValue([createInstrumentEntry('grand-boule-new', 'grand-boule')]);
            const track = TrackDummy.create({
                id: 'track-1',
                kind: 'midi',
                clips: [midiClip()],
                devices: [grandBoule],
            });

            await renderTrackSubgraphOffline({
                targetTrackId: track.id,
                renderTracks: [track],
                startBeat: 0,
                endBeat: 4,
                source: { project: suppliedDocument([track]) },
            });

            expect(captureOfflineInstrument).toHaveBeenCalledWith(grandBoule, {
                projectOnly: true,
                calibration: freshCalibration,
            });
        });

        // The stack sits at project index 1: below it lies only the target,
        // because the document's first track is a disabled track the subgraph
        // never renders. Live's `resolveAffectedTrackIds` slices the full
        // ordered track list, so the layer reaches the target and its +6 dB
        // must bake into the strip seed. Slicing the subgraph subset at the
        // same index finds nothing and would bake a dry fader.
        it('resolves an implicit layer position against the full supplied track list, not the subgraph', async () => {
            const ahead = TrackDummy.create({ id: 'ahead-1', name: 'Ahead', kind: 'audio', disabled: true });
            const target = TrackDummy.create({
                id: 'track-1',
                kind: 'midi',
                gain: 0.5,
                clips: [midiClip()],
                devices: [FERMENTER],
            });
            adjustmentLayerStore.set({
                layers: [
                    {
                        id: 'layer-1',
                        name: 'Lift',
                        effectType: 'volume',
                        parameters: [{ name: 'Gain', value: 6, min: -24, max: 24, unit: 'dB' }],
                        affectedTrackIds: [],
                        insertionIndex: 1,
                        regions: [],
                        enabled: true,
                        mix: 1,
                        color: '#ff0000',
                    },
                ],
            });
            mocks.buildDeviceChain.mockResolvedValue([createInstrumentEntry('fermenter-1', 'fermenter')]);
            // The recorder keys by the projected gain, which the composition
            // moves; start from an empty map so this render's strip is the
            // only entry.
            mocks.builtFaderGains.clear();

            try {
                await renderTrackSubgraphOffline({
                    targetTrackId: target.id,
                    renderTracks: [target],
                    startBeat: 0,
                    endBeat: 4,
                    source: { project: suppliedDocument([ahead, target]) },
                });

                // Live `applyVolumePan`'s blended volume override —
                // `1 + (dbToGain(Gain) − 1) × mix` — folded into the strip
                // seed on top of the 0.5 stored fader.
                const levels = [...mocks.builtFaderGains.values()];
                expect(levels).toHaveLength(1);
                expect(levels[0]).toBeCloseTo(0.5 * 10 ** (6 / 20), 10);
            } finally {
                adjustmentLayerStore.set({ layers: [] });
            }
        });
    });

    describe('native hosted effect subgraph (#9692)', () => {
        const hostedTone: Device = {
            id: 'plugin-1',
            name: 'Sourdaw Harness Tone',
            type: 'external-plugin',
            bypassed: false,
            parameterValues: {},
            externalPluginId: 'clap-tone',
            externalInstanceId: 'instance-1',
        };

        const levelLane = {
            id: 'lane-level',
            trackId: 'track-1',
            parameterId: 'plugin-1:7',
            parameterName: 'Level',
            points: [
                { beat: 0, value: 0.2, curve: 'step' as const, tension: 0 },
                { beat: 2, value: 0.8, curve: 'step' as const, tension: 0 },
            ],
            enabled: true,
            visible: true,
            collapsed: false,
            objects: [],
            minValue: 0,
            maxValue: 1,
        };

        function createNativeCaptureTransport(): {
            transport: NativeGraphTransport;
            commands: NativeGraphWireCommand[];
            renderGraphOffline: ReturnType<typeof vi.fn>;
        } {
            const commands: NativeGraphWireCommand[] = [];
            const renderGraphOffline = vi.fn((input: { frames: number }) => {
                const interleaved = new Float32Array(input.frames * 2).fill(0.25);
                return Promise.resolve(new Uint8Array(interleaved.buffer));
            });
            let sectionBytes = new Uint8Array(0);
            let sectionOffset = 0;
            const sectionFrames = 4_096;
            const transport = withNativeTimelineMaterialTransport({
                registerTimelineSample: () => Promise.resolve({ frames: 0 }),
                beginLevainBank: () => Promise.reject(new Error('no levain bank')),
                registerLevainSample: () => Promise.reject(new Error('no levain sample')),
                commitLevainBank: () => Promise.reject(new Error('no levain commit')),
                releaseLevainBank: () => Promise.reject(new Error('no levain release')),
                renderGraphOffline,
                beginGraphOffline: async (input) => {
                    sectionBytes = await renderGraphOffline(input);
                    sectionOffset = 0;
                    return { frames: input.frames };
                },
                nextGraphOfflineSection: async () => {
                    const count = Math.min(sectionFrames, sectionBytes.byteLength / 8 - sectionOffset);
                    const chunk = sectionBytes.slice(sectionOffset * 8, (sectionOffset + count) * 8);
                    sectionOffset += count;
                    return chunk;
                },
                applyGraphCommands: () => Promise.reject(new Error('offline must not start live engine')),
                mapGraphBatch: (input: MapGraphBatchInput) => {
                    commands.push(...input.batch.commands);
                    return Promise.resolve({ acceptance: 'accepted', application: 'applied', reports: [] });
                },
            });
            return { transport, commands, renderGraphOffline };
        }

        function audioClip(): Track['clips'][number] {
            return { ...midiClip({ id: 'clip-audio', name: 'Tone Clip' }), type: 'audio' };
        }

        beforeEach(() => {
            offlineDeviceParameterLawState.quantiseValue = ({ value }) => value;
            offlineDeviceParameterLawState.acceptsExternalPluginParameter = () => true;
            offlineDeviceParameterLawState.clampExternalPluginValue = ({ value }) => value;
            mocks.readNativeOfflineHostedRuntime.mockReturnValue({
                loadedInstanceIds: new Set(['instance-1']),
                onDesktopRuntime: true,
                pluginKind: () => 'effect',
            });
            mocks.buildDeviceChain.mockImplementation(
                async (
                    _ctx: BaseAudioContext,
                    devices: Device[],
                    _input: AudioNode,
                    _output: AudioNode,
                    context?: { trackName?: string }
                ) => {
                    for (const device of devices) {
                        if (device.type === 'external-plugin') {
                            throw new Error(
                                `Track "${context?.trackName ?? 'Track 1'}" hosts the plugin "${device.name}" (${device.type}), ` +
                                    'which only the native engine can render, so this render cannot include it.'
                            );
                        }
                    }
                    return [];
                }
            );
        });

        afterEach(() => {
            automationStore.set({ lanes: [] });
            offlineDeviceParameterLawState.quantiseValue = null;
            offlineDeviceParameterLawState.acceptsExternalPluginParameter = null;
            offlineDeviceParameterLawState.clampExternalPluginValue = null;
        });

        it('bounces a track with a loaded hosted effect and its Level automation through native render', async () => {
            const { transport, commands, renderGraphOffline } = createNativeCaptureTransport();
            mocks.probeNativeGraphTransport
                .mockResolvedValue({ available: false, reason: 'changed probe', runtime: 'desktop' })
                .mockResolvedValueOnce({
                    available: true,
                    transport,
                    graphCapabilities: { fractionalClipFadeIntervals: true },
                });
            automationStore.set({ lanes: [levelLane] });
            const track = TrackDummy.create({
                id: 'track-1',
                kind: 'audio',
                outputId: 'master',
                automationMode: 'read',
                devices: [hostedTone],
                clips: [audioClip()],
            });
            const onScheduled = vi.fn();

            const buffer = await renderTrackSubgraphOffline({
                targetTrackId: track.id,
                renderTracks: [track],
                startBeat: 0,
                endBeat: 4,
                cropPrintedLatency: true,
                onScheduled,
            });

            expect(buffer).not.toBeNull();
            expect(buffer!.length).toBe(SAMPLE_RATE * 2);
            expect(buffer!.getChannelData(0)[100]).toBe(0.25);
            expect(renderGraphOffline).toHaveBeenCalledTimes(1);
            expect(mocks.probeNativeGraphTransport).toHaveBeenCalledTimes(1);
            expect(mocks.buildDeviceChain).not.toHaveBeenCalled();

            const strip = commands.find(
                (command): command is Extract<NativeGraphWireCommand, { kind: 'create-track-strip' }> =>
                    command.kind === 'create-track-strip' && command.trackId === track.id
            );
            expect(strip?.devices).toEqual([hostedTone]);
            expect(
                commands.some(
                    (command) =>
                        command.kind === 'set-track-output' &&
                        command.trackId === track.id &&
                        command.target.kind === 'master'
                )
            ).toBe(true);

            const deviceWrites = commands.filter(
                (command): command is Extract<NativeGraphWireCommand, { kind: 'write-device-parameter' }> =>
                    command.kind === 'write-device-parameter'
            );
            expect(deviceWrites.length).toBeGreaterThanOrEqual(2);
            expect(deviceWrites.every((command) => command.target.deviceId === 'plugin-1')).toBe(true);
            expect(deviceWrites.some((command) => command.target.parameterId === '7')).toBe(true);
            expect(onScheduled).toHaveBeenCalledTimes(1);
        });

        it('freezes a hosted effect track at unity mixer while still baking device lanes', async () => {
            const { transport, commands, renderGraphOffline } = createNativeCaptureTransport();
            mocks.probeNativeGraphTransport.mockResolvedValue({ available: true, transport });
            automationStore.set({
                lanes: [
                    levelLane,
                    {
                        ...levelLane,
                        id: 'lane-gain',
                        parameterId: 'gain',
                        parameterName: 'Volume',
                        points: [{ beat: 0, value: 0.1, curve: 'step' as const, tension: 0 }],
                    },
                ],
            });
            const track = TrackDummy.create({
                id: 'track-1',
                kind: 'audio',
                gain: 0.4,
                pan: 0.3,
                outputId: 'master',
                automationMode: 'read',
                devices: [hostedTone],
                clips: [audioClip()],
            });

            const buffer = await renderTrackSubgraphOffline({
                targetTrackId: track.id,
                renderTracks: [track],
                startBeat: 0,
                endBeat: 4,
                targetMixer: 'keepLive',
                includeSends: false,
                extendByPrintedLatency: true,
            });

            expect(buffer).not.toBeNull();
            expect(renderGraphOffline).toHaveBeenCalledTimes(1);
            expect(mocks.buildDeviceChain).not.toHaveBeenCalled();

            const strip = commands.find(
                (command): command is Extract<NativeGraphWireCommand, { kind: 'create-track-strip' }> =>
                    command.kind === 'create-track-strip' && command.trackId === track.id
            );
            expect(strip?.state.gain).toBe(1);
            expect(strip?.state.pan).toBe(0);
            expect(strip?.honorMuted).toBe(false);

            const faderWrites = commands.filter(
                (command) =>
                    command.kind === 'write-parameter' &&
                    'kind' in command.target &&
                    command.target.kind === 'track-fader' &&
                    command.target.trackId === track.id
            );
            expect(faderWrites).toEqual([]);
            const deviceWrites = commands.filter(
                (command): command is Extract<NativeGraphWireCommand, { kind: 'write-device-parameter' }> =>
                    command.kind === 'write-device-parameter'
            );
            expect(deviceWrites.length).toBeGreaterThanOrEqual(2);
        });

        it('keeps a track the native gate rejects on Web Audio (native refusal preserved)', async () => {
            const { transport, renderGraphOffline } = createNativeCaptureTransport();
            mocks.probeNativeGraphTransport.mockResolvedValue({ available: true, transport });
            const faustDevice: Device = {
                id: 'faust-1',
                name: 'Faust Synth',
                type: 'faust-test-module',
                bypassed: false,
                parameterValues: {},
            };
            const track = TrackDummy.create({
                id: 'track-1',
                kind: 'audio',
                outputId: 'master',
                automationMode: 'read',
                devices: [faustDevice, hostedTone],
                clips: [audioClip()],
            });

            await expect(
                renderTrackSubgraphOffline({
                    targetTrackId: track.id,
                    renderTracks: [track],
                    startBeat: 0,
                    endBeat: 4,
                    cropPrintedLatency: true,
                })
            ).rejects.toThrow('which only the native engine can render');

            expect(renderGraphOffline).not.toHaveBeenCalled();
        });

        it('ignores the shared export cancel flag and stops only on its own abortSignal', async () => {
            const { transport, renderGraphOffline } = createNativeCaptureTransport();
            mocks.probeNativeGraphTransport.mockResolvedValue({ available: true, transport });
            const track = TrackDummy.create({
                id: 'track-1',
                kind: 'audio',
                outputId: 'master',
                automationMode: 'read',
                devices: [hostedTone],
                clips: [audioClip()],
            });
            exportCancellationState.cancelFlag = true;
            try {
                const buffer = await renderTrackSubgraphOffline({
                    targetTrackId: track.id,
                    renderTracks: [track],
                    startBeat: 0,
                    endBeat: 4,
                });
                expect(buffer).not.toBeNull();
                expect(renderGraphOffline).toHaveBeenCalledTimes(1);
            } finally {
                exportCancellationState.cancelFlag = false;
            }
        });

        it('creates every VCA track addressed by fader writes and binds target VCA per flags', async () => {
            automationStore.set({
                lanes: [
                    levelLane,
                    {
                        ...levelLane,
                        id: 'lane-vca-gain',
                        trackId: 'vca-1',
                        parameterId: 'gain',
                        parameterName: 'Volume',
                        points: [
                            { beat: 0, value: 0.5, curve: 'step' as const, tension: 0 },
                            { beat: 2, value: 0.25, curve: 'step' as const, tension: 0 },
                        ],
                    },
                ],
            });
            const vcaTrack = TrackDummy.create({ id: 'vca-1', kind: 'vca', gain: 0.5, vcaGroupId: null });
            const target = TrackDummy.create({
                id: 'track-1',
                kind: 'audio',
                outputId: 'master',
                automationMode: 'read',
                vcaGroupId: 'vca-1',
                devices: [hostedTone],
                clips: [audioClip()],
            });
            trackStore.set({ tracks: [vcaTrack, target], selectedTrackId: null });

            const runCase = async (options: { includeTargetVca: boolean; includeAutomation: boolean }) => {
                const { transport, commands, renderGraphOffline } = createNativeCaptureTransport();
                mocks.probeNativeGraphTransport.mockResolvedValue({ available: true, transport });
                const buffer = await renderTrackSubgraphOffline({
                    targetTrackId: target.id,
                    renderTracks: [target],
                    startBeat: 0,
                    endBeat: 4,
                    includeTargetVca: options.includeTargetVca,
                    includeAutomation: options.includeAutomation,
                });
                const createdVcaIds = commands
                    .filter((command) => command.kind === 'create-vca-track')
                    .map((command) => Reflect.get(command, 'vcaId'));
                const vcaFaderIds = commands.flatMap((command) => {
                    if (command.kind === 'write-parameter' && command.target.kind === 'vca-fader') {
                        return [command.target.vcaId];
                    }
                    return [];
                });
                const vcaFaderTargetsCreated = vcaFaderIds.every((id) => id !== '' && createdVcaIds.includes(id));
                const strip = commands.find(
                    (command): command is Extract<NativeGraphWireCommand, { kind: 'create-track-strip' }> =>
                        command.kind === 'create-track-strip' && command.trackId === target.id
                );
                return {
                    rendered: buffer !== null,
                    renderCalls: renderGraphOffline.mock.calls.length,
                    createdVcaIds,
                    vcaWriteCount: vcaFaderIds.length,
                    vcaFaderTargetsCreated,
                    vcaId: strip?.state.vcaId,
                    vcaMultiplier: strip?.state.vcaMultiplier,
                };
            };

            const unboundDefault = await runCase({ includeTargetVca: false, includeAutomation: true });
            expect(unboundDefault.rendered).toBe(true);
            expect(unboundDefault.renderCalls).toBe(1);
            expect(unboundDefault.createdVcaIds).toContain('vca-1');
            expect(unboundDefault.vcaWriteCount).toBeGreaterThan(0);
            expect(unboundDefault.vcaFaderTargetsCreated).toBe(true);
            expect(unboundDefault.vcaId ?? null).toBeNull();

            const boundTarget = await runCase({ includeTargetVca: true, includeAutomation: true });
            expect(boundTarget.rendered).toBe(true);
            expect(boundTarget.renderCalls).toBe(1);
            expect(boundTarget.vcaId).toBe('vca-1');
            expect(boundTarget.vcaFaderTargetsCreated).toBe(true);

            const staticVca = await runCase({ includeTargetVca: true, includeAutomation: false });
            expect(staticVca.rendered).toBe(true);
            expect(staticVca.renderCalls).toBe(1);
            expect(staticVca.vcaId ?? null).toBeNull();
            expect(staticVca.vcaMultiplier ?? 0).toBeCloseTo(0.5, 5);
        });

        it('neutralizes VCA mute and solo on emitted VCA tracks while keeping VCA gain', async () => {
            const { transport, commands, renderGraphOffline } = createNativeCaptureTransport();
            mocks.probeNativeGraphTransport.mockResolvedValue({ available: true, transport });
            const vcaTrack = TrackDummy.create({
                id: 'vca-1',
                kind: 'vca',
                gain: 0.5,
                muted: true,
                soloed: true,
                vcaGroupId: null,
            });
            const target = TrackDummy.create({
                id: 'track-1',
                kind: 'audio',
                outputId: 'master',
                automationMode: 'read',
                vcaGroupId: 'vca-1',
                devices: [hostedTone],
                clips: [audioClip()],
            });
            trackStore.set({ tracks: [vcaTrack, target], selectedTrackId: null });

            const buffer = await renderTrackSubgraphOffline({
                targetTrackId: target.id,
                renderTracks: [target],
                startBeat: 0,
                endBeat: 4,
                includeTargetVca: true,
            });

            expect(buffer).not.toBeNull();
            expect(renderGraphOffline).toHaveBeenCalledTimes(1);
            const vcaCommands = commands.filter(
                (command): command is Extract<NativeGraphWireCommand, { kind: 'create-vca-track' }> =>
                    command.kind === 'create-vca-track' && command.vcaId === 'vca-1'
            );
            expect(
                vcaCommands.map((command) => ({ gain: command.gain, muted: command.muted, soloed: command.soloed }))
            ).toEqual([{ gain: 0.5, muted: false, soloed: false }]);
        });

        it('omits target mixer writes on keepLive while linked followers still resolve target leaders', async () => {
            const targetGainLane = {
                id: 'lane-gain-target',
                trackId: 'track-1',
                parameterId: 'gain',
                parameterName: 'Volume',
                points: [
                    { beat: 0, value: 0.2, curve: 'step' as const, tension: 0 },
                    { beat: 2, value: 0.6, curve: 'step' as const, tension: 0 },
                ],
                enabled: true,
                visible: true,
                collapsed: false,
                objects: [],
                minValue: 0,
                maxValue: 1,
            };
            const followerLane = {
                ...targetGainLane,
                id: 'lane-follower-gain',
                trackId: 'track-2',
                linkedLaneId: 'lane-gain-target',
                linkScale: 1,
                points: [],
            };
            automationStore.set({ lanes: [targetGainLane, followerLane] });
            const target = TrackDummy.create({
                id: 'track-1',
                kind: 'audio',
                outputId: 'master',
                automationMode: 'read',
                devices: [hostedTone],
                clips: [audioClip()],
            });
            const follower = TrackDummy.create({
                id: 'track-2',
                kind: 'audio',
                outputId: 'master',
                automationMode: 'read',
                clips: [],
            });
            trackStore.set({ tracks: [target, follower], selectedTrackId: null });

            const { transport, commands, renderGraphOffline } = createNativeCaptureTransport();
            mocks.probeNativeGraphTransport.mockResolvedValue({ available: true, transport });
            const buffer = await renderTrackSubgraphOffline({
                targetTrackId: target.id,
                renderTracks: [target, follower],
                startBeat: 0,
                endBeat: 4,
                targetMixer: 'keepLive',
            });

            expect(buffer).not.toBeNull();
            expect(renderGraphOffline).toHaveBeenCalledTimes(1);
            const targetFaderWrites = commands.filter(
                (command) =>
                    command.kind === 'write-parameter' &&
                    command.target.kind === 'track-fader' &&
                    command.target.trackId === 'track-1'
            );
            const followerFaderWrites = commands.filter(
                (command) =>
                    command.kind === 'write-parameter' &&
                    command.target.kind === 'track-fader' &&
                    command.target.trackId === 'track-2'
            );
            expect(targetFaderWrites).toEqual([]);
            expect(followerFaderWrites.length).toBeGreaterThan(0);
        });

        it('omits every target lane when includeAutomation is false while followers still read target leaders', async () => {
            const targetGainLane = {
                id: 'lane-gain-target',
                trackId: 'track-1',
                parameterId: 'gain',
                parameterName: 'Volume',
                points: [{ beat: 0, value: 0.3, curve: 'step' as const, tension: 0 }],
                enabled: true,
                visible: true,
                collapsed: false,
                objects: [],
                minValue: 0,
                maxValue: 1,
            };
            automationStore.set({
                lanes: [
                    targetGainLane,
                    levelLane,
                    {
                        ...targetGainLane,
                        id: 'lane-follower-gain',
                        trackId: 'track-2',
                        linkedLaneId: targetGainLane.id,
                        linkScale: 1,
                        points: [],
                    },
                ],
            });
            const target = TrackDummy.create({
                id: 'track-1',
                kind: 'audio',
                outputId: 'master',
                automationMode: 'read',
                devices: [hostedTone],
                clips: [audioClip()],
            });
            const follower = TrackDummy.create({
                id: 'track-2',
                kind: 'audio',
                outputId: 'master',
                automationMode: 'read',
                clips: [],
            });
            trackStore.set({ tracks: [target, follower], selectedTrackId: null });

            const { transport, commands, renderGraphOffline } = createNativeCaptureTransport();
            mocks.probeNativeGraphTransport.mockResolvedValue({ available: true, transport });
            const buffer = await renderTrackSubgraphOffline({
                targetTrackId: target.id,
                renderTracks: [target, follower],
                startBeat: 0,
                endBeat: 4,
                includeAutomation: false,
            });

            expect(buffer).not.toBeNull();
            expect(renderGraphOffline).toHaveBeenCalledTimes(1);
            const targetWrites = commands.filter(
                (command) =>
                    (command.kind === 'write-parameter' &&
                        command.target.kind !== 'vca-fader' &&
                        command.target.trackId === 'track-1') ||
                    (command.kind === 'write-device-parameter' && command.target.trackId === 'track-1')
            );
            const followerFaderWrites = commands.filter(
                (command) =>
                    command.kind === 'write-parameter' &&
                    command.target.kind === 'track-fader' &&
                    command.target.trackId === 'track-2'
            );
            expect(targetWrites).toEqual([]);
            expect(followerFaderWrites.length).toBeGreaterThan(0);
        });

        it('plays audio clips into the tail without a region-end window cut', async () => {
            const { audioBufferCache } = await import('../../../stores/audioBufferCache');
            const sourceBuffer = {
                duration: 6,
                length: 6 * SAMPLE_RATE,
                numberOfChannels: 2,
                sampleRate: SAMPLE_RATE,
                getChannelData: () => new Float32Array(6 * SAMPLE_RATE),
            } as unknown as AudioBuffer;
            audioBufferCache.set('tail-source', sourceBuffer);
            try {
                const { transport, commands, renderGraphOffline } = createNativeCaptureTransport();
                mocks.probeNativeGraphTransport.mockResolvedValue({ available: true, transport });
                const track = TrackDummy.create({
                    id: 'track-1',
                    kind: 'audio',
                    outputId: 'master',
                    automationMode: 'read',
                    devices: [hostedTone],
                    clips: [audioClip()],
                });
                track.clips[0] = { ...track.clips[0]!, endBeat: 12, audioBufferId: 'tail-source' };

                const buffer = await renderTrackSubgraphOffline({
                    targetTrackId: track.id,
                    renderTracks: [track],
                    startBeat: 0,
                    endBeat: 4,
                    tailSeconds: 1,
                });

                expect(buffer).not.toBeNull();
                expect(renderGraphOffline).toHaveBeenCalledTimes(1);
                const clipCommands = commands.filter((command) => command.kind === 'schedule-clip');
                expect(clipCommands.length).toBeGreaterThan(0);
                const windows = clipCommands.map((command) => command.playback.window);
                expect(windows.every((window) => window === undefined)).toBe(true);
                const durations = clipCommands.map((command) => command.playback.durationSeconds);
                expect(Math.max(...durations)).toBeGreaterThan(2);
            } finally {
                audioBufferCache.remove('tail-source');
            }
        });

        it('schedules MIDI onto a loaded hosted instrument and counts note-ons in the tally', async () => {
            const { transport, commands, renderGraphOffline } = createNativeCaptureTransport();
            mocks.probeNativeGraphTransport.mockResolvedValue({ available: true, transport });
            mocks.readNativeOfflineHostedRuntime.mockReturnValue({
                loadedInstanceIds: new Set(['instance-1']),
                onDesktopRuntime: true,
                pluginKind: () => 'instrument',
            });
            const hostedInstrument: Device = {
                ...hostedTone,
                id: 'plugin-inst',
                name: 'Sourdaw Harness Instrument',
            };
            const track = TrackDummy.create({
                id: 'track-1',
                kind: 'midi',
                outputId: 'master',
                automationMode: 'read',
                devices: [hostedInstrument],
                clips: [midiClip({ id: 'clip-1' })],
            });
            const onScheduled = vi.fn();

            const buffer = await renderTrackSubgraphOffline({
                targetTrackId: track.id,
                renderTracks: [track],
                startBeat: 0,
                endBeat: 4,
                onScheduled,
            });

            expect(buffer).not.toBeNull();
            expect(renderGraphOffline).toHaveBeenCalledTimes(1);
            expect(mocks.buildDeviceChain).not.toHaveBeenCalled();
            const scheduledNotes = onScheduled.mock.calls.map((call) => call[0]?.scheduledNotes ?? 0);
            expect(scheduledNotes.length).toBeGreaterThan(0);
            expect(Math.max(...scheduledNotes)).toBeGreaterThan(0);
            const midiCommands = commands.filter(
                (command) => command.kind === 'schedule-midi' && command.deviceId === 'plugin-inst'
            );
            expect(midiCommands.length).toBeGreaterThan(0);
        });

        it('prints a muted routed source in native and Web isolated renders alike', async () => {
            const webDestination = TrackDummy.create({
                id: 'destination',
                kind: 'midi',
                devices: [
                    { id: 'fermenter-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
                ],
            });
            const hostedDestination = TrackDummy.create({
                id: 'destination',
                kind: 'midi',
                devices: [hostedTone],
            });
            const source = TrackDummy.create({
                id: 'source',
                kind: 'midi',
                muted: true,
                midiOutputTrackId: 'destination',
                clips: [midiClip({ id: 'clip-1', trackId: 'source' })],
            });
            trackStore.set({ tracks: [source, webDestination], selectedTrackId: null, ghostClips: [] });
            mocks.readNativeOfflineHostedRuntime.mockReturnValue({
                loadedInstanceIds: new Set(['instance-1']),
                onDesktopRuntime: true,
                pluginKind: () => 'instrument',
            });
            const renderInput = (destination: Track) => ({
                targetTrackId: destination.id,
                renderTracks: [source, destination],
                startBeat: 0,
                endBeat: 4,
            });

            mocks.probeNativeGraphTransport.mockResolvedValue({
                available: false,
                reason: 'test browser',
                runtime: 'browser',
            });
            mocks.buildDeviceChain.mockResolvedValue([createInstrumentEntry('fermenter-1', 'fermenter')]);
            mocks.instrumentNoteOn.mockClear();
            await renderTrackSubgraphOffline(renderInput(webDestination));

            expect(mocks.instrumentNoteOn).toHaveBeenCalledWith(69, 100, undefined, 0);

            const { transport, commands, renderGraphOffline } = createNativeCaptureTransport();
            mocks.probeNativeGraphTransport.mockResolvedValue({ available: true, transport });
            trackStore.set({ tracks: [source, hostedDestination], selectedTrackId: null, ghostClips: [] });
            mocks.instrumentNoteOn.mockClear();
            await renderTrackSubgraphOffline(renderInput(hostedDestination));

            expect(renderGraphOffline).toHaveBeenCalledTimes(1);
            expect(mocks.instrumentNoteOn).not.toHaveBeenCalled();
            const midiCommands = commands.filter(
                (command): command is Extract<NativeGraphWireCommand, { kind: 'schedule-midi' }> =>
                    command.kind === 'schedule-midi'
            );
            expect(
                midiCommands.some(
                    (command) =>
                        command.deviceId === 'plugin-1' &&
                        command.notes.some((note) => 'isNoteOn' in note && note.isNoteOn && note.note === 69)
                )
            ).toBe(true);
        });

        it('suppresses a MIDI-only Toaster source’s audio strip and send in both renders while its routed notes print', async () => {
            const webDestination = TrackDummy.create({
                id: 'destination',
                kind: 'midi',
                devices: [
                    { id: 'fermenter-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
                ],
            });
            const hostedDestination = TrackDummy.create({
                id: 'destination',
                kind: 'midi',
                devices: [hostedTone],
            });
            const padChild = TrackDummy.create({ id: 'pad-child', kind: 'midi', parentId: 'midi-source' });
            const source = TrackDummy.create({
                id: 'midi-source',
                kind: 'midi',
                midiOutputTrackId: 'destination',
                devices: [
                    { id: 'toaster-source', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} },
                ],
                clips: [
                    midiClip({ id: 'clip-1', trackId: 'midi-source' }),
                    {
                        ...midiClip({ id: 'source-audio', trackId: 'midi-source' }),
                        type: 'audio',
                        audioBufferId: 'source-buffer',
                    },
                ],
                sends: [{ busId: 'return-bus', level: 0.25, preFader: false }],
            });
            const returnBus = TrackDummy.create({ id: 'return-bus', kind: 'bus' });
            trackStore.set({
                tracks: [webDestination, source, padChild, returnBus],
                selectedTrackId: null,
                ghostClips: [],
            });
            mocks.readNativeOfflineHostedRuntime.mockReturnValue({
                loadedInstanceIds: new Set(['instance-1']),
                onDesktopRuntime: true,
                pluginKind: () => 'instrument',
            });
            const renderInput = (destination: Track) => ({
                targetTrackId: destination.id,
                renderTracks: [destination, source, returnBus],
                printTrackIds: ['return-bus'],
                midiOnlyTrackIds: [source.id],
                startBeat: 0,
                endBeat: 4,
            });

            const webWarnings: string[] = [];
            mocks.probeNativeGraphTransport.mockResolvedValue({
                available: false,
                reason: 'test browser',
                runtime: 'browser',
            });
            mocks.buildDeviceChain.mockResolvedValue([createInstrumentEntry('fermenter-1', 'fermenter')]);
            mocks.instrumentNoteOn.mockClear();
            await renderTrackSubgraphOffline({
                ...renderInput(webDestination),
                onWarning: (message) => webWarnings.push(message),
            });

            expect(mocks.builtStripsById.has(source.id)).toBe(false);
            expect(createdGains.some((gain) => gain.gain.value === 0.25)).toBe(false);
            expect(mocks.instrumentNoteOn).toHaveBeenCalledWith(69, 100, undefined, 0);
            expect(webWarnings).toEqual([]);

            const { transport, commands, renderGraphOffline } = createNativeCaptureTransport();
            mocks.probeNativeGraphTransport.mockResolvedValue({ available: true, transport });
            trackStore.set({
                tracks: [hostedDestination, source, padChild, returnBus],
                selectedTrackId: null,
                ghostClips: [],
            });
            mocks.instrumentNoteOn.mockClear();
            const nativeWarnings: string[] = [];
            await renderTrackSubgraphOffline({
                ...renderInput(hostedDestination),
                onWarning: (message) => nativeWarnings.push(message),
            });

            expect(renderGraphOffline).toHaveBeenCalledTimes(1);
            expect(mocks.instrumentNoteOn).not.toHaveBeenCalled();
            expect(
                commands.some((command) => command.kind === 'create-track-strip' && command.trackId === source.id)
            ).toBe(false);
            expect(commands.some((command) => command.kind === 'add-send' && command.trackId === source.id)).toBe(
                false
            );
            expect(
                commands.some((command) => command.kind === 'schedule-clip' && command.playback.trackId === source.id)
            ).toBe(false);
            const midiCommands = commands.filter(
                (command): command is Extract<NativeGraphWireCommand, { kind: 'schedule-midi' }> =>
                    command.kind === 'schedule-midi'
            );
            expect(
                midiCommands.some(
                    (command) =>
                        command.deviceId === 'plugin-1' &&
                        command.notes.some((note) => 'isNoteOn' in note && note.isNoteOn && note.note === 69)
                )
            ).toBe(true);
            expect(midiCommands.some((command) => command.deviceId === 'toaster-source')).toBe(false);
            expect(nativeWarnings).toEqual([]);
        });

        it('degrades to Web when a MIDI-only routed source carries a Yeast transform', async () => {
            const { configureOfflineYeastMidiProcessing } = await import('../../configureOfflineYeastMidiProcessing');
            configureOfflineYeastMidiProcessing({
                createProcessor:
                    () =>
                    ({ events }) =>
                        events.map((event) => ({ ...event, timePpq: event.timePpq ?? 0 })),
            });
            const webDestination = TrackDummy.create({
                id: 'destination',
                kind: 'midi',
                devices: [
                    { id: 'fermenter-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
                ],
            });
            const hostedDestination = TrackDummy.create({
                id: 'destination',
                kind: 'midi',
                devices: [hostedTone],
            });
            const source = TrackDummy.create({
                id: 'source',
                kind: 'midi',
                midiOutputTrackId: 'destination',
                devices: [{ id: 'yeast-source', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
                clips: [midiClip({ id: 'clip-1', trackId: 'source' })],
            });
            trackStore.set({ tracks: [source, hostedDestination], selectedTrackId: null, ghostClips: [] });
            mocks.readNativeOfflineHostedRuntime.mockReturnValue({
                loadedInstanceIds: new Set(['instance-1']),
                onDesktopRuntime: true,
                pluginKind: () => 'instrument',
            });
            const renderInput = (destination: Track) => ({
                targetTrackId: destination.id,
                renderTracks: [source, destination],
                midiOnlyTrackIds: [source.id],
                startBeat: 0,
                endBeat: 4,
            });
            const { transport, commands, renderGraphOffline } = createNativeCaptureTransport();
            mocks.probeNativeGraphTransport.mockResolvedValue({ available: true, transport });
            mocks.buildDeviceChain.mockResolvedValue([createInstrumentEntry('plugin-1', 'external-plugin')]);
            mocks.instrumentNoteOn.mockClear();

            await renderTrackSubgraphOffline(renderInput(hostedDestination));

            expect(renderGraphOffline).not.toHaveBeenCalled();
            expect(commands).toEqual([]);

            trackStore.set({ tracks: [source, webDestination], selectedTrackId: null, ghostClips: [] });
            mocks.buildDeviceChain.mockResolvedValue([createInstrumentEntry('fermenter-1', 'fermenter')]);
            mocks.instrumentNoteOn.mockClear();
            await renderTrackSubgraphOffline(renderInput(webDestination));

            expect(mocks.instrumentNoteOn).toHaveBeenCalledWith(69, 100, undefined, 0);
        });

        it('degrades to Web when a MIDI-only routed source feeds a destination with no native MIDI sink', async () => {
            const destination = TrackDummy.create({ id: 'destination', kind: 'midi' });
            const source = TrackDummy.create({
                id: 'source',
                kind: 'midi',
                midiOutputTrackId: 'destination',
                clips: [midiClip({ id: 'clip-1', trackId: 'source' })],
            });
            trackStore.set({ tracks: [source, destination], selectedTrackId: null, ghostClips: [] });
            const { transport, renderGraphOffline } = createNativeCaptureTransport();
            mocks.probeNativeGraphTransport.mockResolvedValue({ available: true, transport });
            const onScheduled = vi.fn();

            await renderTrackSubgraphOffline({
                targetTrackId: destination.id,
                renderTracks: [source, destination],
                midiOnlyTrackIds: [source.id],
                startBeat: 0,
                endBeat: 4,
                onScheduled,
            });

            expect(renderGraphOffline).not.toHaveBeenCalled();
            const scheduledNotes = onScheduled.mock.calls.map((call) => call[0]?.scheduledNotes ?? 0);
            expect(Math.max(...scheduledNotes)).toBeGreaterThan(0);
            expect(mocks.instrumentNoteOn).not.toHaveBeenCalled();
            expect(contributions.length).toBeGreaterThan(0);
        });

        it('keeps a frozen destination’s own buffer and suppresses its inbound routed MIDI through the Web fallback', async () => {
            const { audioBufferCache } = await import('../../../stores/audioBufferCache');
            const frozenBuffer = () =>
                ({
                    duration: 2,
                    length: 2 * SAMPLE_RATE,
                    numberOfChannels: 1,
                    sampleRate: SAMPLE_RATE,
                    getChannelData: () => new Float32Array(2 * SAMPLE_RATE),
                }) as unknown as AudioBuffer;
            const sourceFrozenBuffer = frozenBuffer();
            const destinationFrozenBuffer = frozenBuffer();
            audioBufferCache.set('frozen-source', sourceFrozenBuffer);
            audioBufferCache.set('frozen-destination', destinationFrozenBuffer);
            const source = TrackDummy.create({
                id: 'source',
                kind: 'midi',
                midiOutputTrackId: 'destination',
                clips: [midiClip({ id: 'clip-1', trackId: 'source' })],
                frozen: true,
                frozenBufferId: 'frozen-source',
                freezeState: { status: 'frozen', frozenBufferId: 'frozen-source' },
            });
            const destination = TrackDummy.create({
                id: 'destination',
                kind: 'midi',
                devices: [
                    { id: 'fermenter-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
                ],
                frozen: true,
                frozenBufferId: 'frozen-destination',
                freezeState: { status: 'frozen', frozenBufferId: 'frozen-destination' },
            });
            trackStore.set({ tracks: [source, destination], selectedTrackId: null, ghostClips: [] });
            const { transport, renderGraphOffline } = createNativeCaptureTransport();
            mocks.probeNativeGraphTransport.mockResolvedValue({ available: true, transport });
            const onScheduled = vi.fn();

            await renderTrackSubgraphOffline({
                targetTrackId: destination.id,
                renderTracks: [source, destination],
                startBeat: 0,
                endBeat: 4,
                onScheduled,
            });

            expect(renderGraphOffline).not.toHaveBeenCalled();
            expect(mocks.instrumentNoteOn).not.toHaveBeenCalled();
            expect(onScheduled).toHaveBeenCalledWith(
                expect.objectContaining({
                    scheduledNotes: 0,
                    scheduledBuffers: [destinationFrozenBuffer],
                })
            );
            expect(onScheduled.mock.calls[0]?.[0]?.scheduledBuffers).not.toContain(sourceFrozenBuffer);
        });

        describe('Knead pitch edits', () => {
            const kneadDevice: Device = {
                id: 'knead-1',
                name: 'Knead',
                type: 'knead',
                bypassed: false,
                parameterValues: {},
            };

            function shiftedClip(): Track['clips'][number] {
                return {
                    ...audioClip(),
                    kneadState: {
                        blobs: [
                            {
                                id: 'blob-1',
                                startTime: 0,
                                endTime: 2,
                                pitchCenterCents: 6600,
                                originalPitchCenterCents: 6000,
                                pitchCurveCents: [6000, 6600],
                                voicedConfidence: 0.95,
                            },
                        ],
                        retuneSpeedMs: 25,
                        humanizePercent: 0,
                        formantPreserve: true,
                    },
                };
            }

            it('leaves a Knead-edited freeze or bounce to the Web Audio renderer', async () => {
                const { transport, commands, renderGraphOffline } = createNativeCaptureTransport();
                mocks.probeNativeGraphTransport.mockResolvedValue({ available: true, transport });
                const track = TrackDummy.create({
                    id: 'track-1',
                    kind: 'audio',
                    outputId: 'master',
                    automationMode: 'read',
                    devices: [kneadDevice],
                    clips: [shiftedClip()],
                });

                const buffer = await renderTrackSubgraphOffline({
                    targetTrackId: track.id,
                    renderTracks: [track],
                    startBeat: 0,
                    endBeat: 4,
                    cropPrintedLatency: true,
                });

                expect(buffer).not.toBeNull();
                expect(renderGraphOffline).not.toHaveBeenCalled();
                expect(commands).toEqual([]);
                expect(mocks.buildDeviceChain).toHaveBeenCalled();
            });

            it('still prints a Knead device natively when no clip edit needs its schedule', async () => {
                const { transport, renderGraphOffline } = createNativeCaptureTransport();
                mocks.probeNativeGraphTransport.mockResolvedValue({ available: true, transport });
                const track = TrackDummy.create({
                    id: 'track-1',
                    kind: 'audio',
                    outputId: 'master',
                    automationMode: 'read',
                    devices: [kneadDevice],
                    clips: [audioClip()],
                });

                const buffer = await renderTrackSubgraphOffline({
                    targetTrackId: track.id,
                    renderTracks: [track],
                    startBeat: 0,
                    endBeat: 4,
                    cropPrintedLatency: true,
                });

                expect(buffer).not.toBeNull();
                expect(renderGraphOffline).toHaveBeenCalledTimes(1);
                expect(mocks.buildDeviceChain).not.toHaveBeenCalled();
            });
        });
    });
});
