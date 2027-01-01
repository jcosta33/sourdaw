import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { type Clip, trackStore } from '#/modules/Arrangement/stores';
import {
    getAutomationDeviceDescriptor,
    getSynthParamsForTrack,
    resolveClipsWithComping,
} from '#/modules/Arrangement/useCases';
import {
    builtinSynthVoice,
    ensureTrackStrip,
    getAudioContext,
    getCompensationDelay,
    getCurrentTime,
    registerScheduledSource,
} from '#/modules/AudioEngine/useCases';
import { automationStore, modulationStore } from '#/modules/Automation/stores';
import {
    buildOfflineModulatorPlans,
    isRecordingAutomation,
    setModulationDependencies,
} from '#/modules/Automation/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { projectClipMidiEvents } from '#/modules/MIDI/useCases';
import { getSynthParamsFromDevices, scheduleAutomatedNote, scheduleNote } from '#/modules/Synth/useCases';

import { defaultTransportState } from '../../../models/TransportState';
import { tempoMapStore } from '../../../stores/tempoMapStore';
import { disposePlayheadScheduler } from '../../playheadScheduler/disposePlayheadScheduler';
import { stopPlayheadScheduler } from '../../playheadScheduler/stopPlayheadScheduler';
import { panicAllNotes } from '../../transportControls/panicAllNotes';
import { createSynthAutomationWindow } from '../createSynthAutomationWindow';
import { createSynthVoiceReader } from '../createSynthVoiceReader';
import { createWindowProjections } from '../createWindowProjections';
import { forgetHeldSynthVoices } from '../forgetHeldSynthVoices';
import { heldSynthVoicesByTrack, monitoredSynthVoices, registerMonitoredSynthVoice } from '../heldSynthVoiceState';
import { scheduleMidiNotes } from '../scheduleMidiNotes';
import { prepareMonitoredSynthVoice } from '../startMonitoredSynthVoice';

import type { PreparedInitialMidiWindow } from '../prepareInitialMidiWindow';

registerDeviceEnginePorts();

// The scheduler, the lane rule, the lane evaluation and the built-in synth voice are the real ones. The
// doubles are the project stores and the Web Audio surface the voice writes into.
vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    trackStore: { value: { tracks: [] }, subscribe: () => () => undefined },
    persistDeviceParam: vi.fn(),
    resolveEligibleDeviceWriteTarget: vi.fn(),
}));
vi.mock('#/modules/MIDI/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/stores')>()),
    midiStore: { value: null, subscribe: () => () => undefined },
}));
vi.mock('#/modules/Automation/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/stores')>()),
    automationStore: { value: null, subscribe: () => () => undefined },
}));
vi.mock('#/modules/Automation/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Automation/useCases')>();
    const { automationStore: lanes } = await import('#/modules/Automation/stores');
    return {
        ...actual,
        // The real evaluation, reading the lanes of this spec's store double.
        getAutomationValueAtBeat: (laneId: string, beat: number) =>
            actual.getAutomationValueAtBeat(laneId, beat, new Set(), lanes.value?.lanes ?? []),
        isRecordingAutomation: vi.fn(() => false),
    };
});
vi.mock('../../../stores/tempoMapStore', () => ({ tempoMapStore: { value: { changes: [] } } }));
vi.mock('../../../stores/timeSignatureMapStore', () => ({ timeSignatureMapStore: { value: { changes: [] } } }));
vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    resolveClipsWithComping: vi.fn(),
    getSynthParamsForTrack: vi.fn(),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    registerScheduledSource: vi.fn(),
    getCompensationDelay: vi.fn(),
    ensureTrackStrip: vi.fn(),
    getCurrentTime: vi.fn(),
    getAudioContext: vi.fn(),
    stopAllScheduled: vi.fn(),
    stopAudioRecording: vi.fn(),
    cancelTrackAutomationRamps: vi.fn(),
}));
vi.mock('#/modules/Synth/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Synth/useCases')>();
    return {
        ...actual,
        scheduleNote: vi.fn(actual.scheduleNote),
        scheduleAutomatedNote: vi.fn(actual.scheduleAutomatedNote),
    };
});
vi.mock('#/modules/MIDI/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/MIDI/useCases')>();
    return { ...actual, projectClipMidiEvents: vi.fn(actual.projectClipMidiEvents), panicLiveNotes: vi.fn() };
});
vi.mock('../../transportControls/panicYeastRuntime', () => ({ panicYeastRuntime: vi.fn() }));
vi.mock('../../transportControls/notePanicParticipants', () => ({
    notePanicParticipants: { configure: () => {}, read: () => ({ voiceReleases: [] }) },
}));

type ParamEvent = { method: string; value: number; time: number };

function makeParam() {
    const events: ParamEvent[] = [];
    return {
        events,
        // As Web Audio does: every event at or after the time goes.
        cancelScheduledValues: (time: number) => {
            const kept = events.filter((event) => event.time < time);
            events.splice(0, events.length, ...kept);
        },
        set value(value: number) {
            events.push({ method: 'value', value, time: -1 });
        },
        setValueAtTime: (value: number, time: number) => events.push({ method: 'setValueAtTime', value, time }),
        linearRampToValueAtTime: (value: number, time: number) =>
            events.push({ method: 'linearRampToValueAtTime', value, time }),
        exponentialRampToValueAtTime: (value: number, time: number) =>
            events.push({ method: 'exponentialRampToValueAtTime', value, time }),
    };
}

type FakeParam = ReturnType<typeof makeParam>;

function makeNode() {
    const outputs: unknown[] = [];
    return { outputs, connect: (destination: unknown) => outputs.push(destination), disconnect: () => {} };
}

function makeSource() {
    return { ...makeNode(), start: () => {}, stop: () => {}, onended: null as null | (() => void) };
}

function makeGraph(sampleRate = 48_000) {
    const filters: { outputs: unknown[]; frequency: FakeParam; Q: FakeParam }[] = [];
    const oscillators: { outputs: unknown[]; frequency: FakeParam; detune: FakeParam }[] = [];
    const bufferSources: { outputs: unknown[] }[] = [];
    const panners: { pan: FakeParam }[] = [];
    const constants: { outputs: unknown[]; offset: FakeParam; targets: number[][] }[] = [];
    const ctx = {
        sampleRate,
        get currentTime() {
            return now;
        },
        createConstantSource: () => {
            const targets: number[][] = [];
            const offset = Object.assign(makeParam(), { setTargetAtTime: (...args: number[]) => targets.push(args) });
            const node = {
                ...makeNode(),
                offset,
                targets,
                start: () => {},
                stop: () => {},
            };
            constants.push(node);
            return node;
        },
        createGain: () => ({ ...makeNode(), gain: makeParam() }),
        createOscillator: () => {
            const node = { ...makeSource(), type: 'sine', frequency: makeParam(), detune: makeParam() };
            oscillators.push(node);
            return node;
        },
        createBiquadFilter: () => {
            const node = { ...makeNode(), type: 'lowpass', frequency: makeParam(), Q: makeParam() };
            filters.push(node);
            return node;
        },
        createBufferSource: () => {
            const node = makeSource();
            bufferSources.push(node);
            return node;
        },
    } as unknown as AudioContext;
    const strip = { gainNode: ctx.createGain(), deviceNodes: [] };
    return { ctx, filters, oscillators, bufferSources, panners, constants, strip };
}

class FakeStereoPanner {
    pan = makeParam();
    constructor() {
        graph.panners.push(this);
    }
    connect() {}
    disconnect() {}
}

class FakeAudioBuffer {
    readonly sampleRate: number;
    private readonly channel: Float32Array;
    constructor(options: { length: number; sampleRate: number }) {
        this.sampleRate = options.sampleRate;
        this.channel = new Float32Array(options.length);
    }
    getChannelData(): Float32Array {
        return this.channel;
    }
}

const synthDescriptor = getAutomationDeviceDescriptor('builtin-synth')!;
const automatableParameters = synthDescriptor.parameters.filter((parameter) => parameter.automatable);

/** The stored settings: a cutoff the lanes below never read, and every optional layer off. */
const STORED: Record<string, number> = {
    ...Object.fromEntries(synthDescriptor.parameters.map((parameter) => [parameter.id, parameter.defaultValue])),
    attack: 0.01,
    decay: 0.2,
    sustain: 0.7,
    release: 0.3,
    filterCutoff: 3000,
    filterResonance: 1,
    filterEnvAmount: 0,
    detune: 0,
    gain: 0.3,
    osc2Mix: 0,
    subOscLevel: 0,
    noiseLevel: 0,
    vibratoRate: 0,
    vibratoDepth: 0,
    stereoSpread: 0,
    filterVelocitySensitivity: 0,
};

type Device = { id: string; type: string; bypassed?: boolean; parameterValues: Record<string, number> };

function synthDevice(overrides: Partial<Device> = {}): Device {
    return { id: 'synth-1', type: 'builtin-synth', parameterValues: STORED, ...overrides };
}

function midiClip(overrides: Record<string, unknown> = {}): Clip {
    return {
        id: 'clip-1',
        type: 'midi',
        muted: false,
        startBeat: 0,
        endBeat: 16,
        gain: 1,
        loopEnabled: false,
        ...overrides,
    } as Clip;
}

function midiTrack(overrides: Record<string, unknown> = {}) {
    return {
        id: 'track-1',
        kind: 'midi',
        muted: false,
        parentId: null,
        sends: [],
        followChordTrack: false,
        automationMode: 'read',
        freezeState: { status: 'unfrozen' },
        devices: [synthDevice()],
        clips: [midiClip()],
        ...overrides,
    };
}

function lane(overrides: Record<string, unknown> = {}) {
    return {
        id: 'lane-1',
        trackId: 'track-1',
        parameterId: 'synth-1:filterCutoff',
        parameterName: 'Cutoff',
        // 500 at beat 0 rising 500 a beat: at 120 BPM from time 0, 500 + 1000 a second.
        points: [
            { beat: 0, value: 500, curve: 'linear', tension: 0 },
            { beat: 8, value: 4500, curve: 'linear', tension: 0 },
        ],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 20,
        maxValue: 20_000,
        ...overrides,
    };
}

function note(id: string, startBeat: number, duration: number) {
    return { id, pitch: 69, startBeat, duration, velocity: 127 };
}

let graph = makeGraph();
let now = 0;
let compensation = 0;

function setTrack(track: ReturnType<typeof midiTrack> | null): void {
    (trackStore as { value: unknown }).value = { tracks: track ? [track] : [] };
}

function setLanes(...lanes: ReturnType<typeof lane>[]): void {
    (automationStore as { value: unknown }).value = { lanes };
}

function setNotes(...notes: ReturnType<typeof note>[]): void {
    (midiStore as { value: unknown }).value = {
        notesByClipId: { 'clip-1': notes },
        ccByClipId: {},
        pitchBendByClipId: {},
        probabilitySeed: 1,
    };
}

async function play(
    fromBeat: number,
    toBeat: number,
    accumulatedPosition: number,
    opensAtRelocation = false
): Promise<void> {
    await scheduleMidiNotes(
        fromBeat,
        toBeat,
        accumulatedPosition,
        new Set<string>(),
        [],
        defaultTransportState,
        120,
        undefined,
        opensAtRelocation
    );
}

/** Window `index` of a roll from beat 0: a fifth of a beat, a tenth of a second at 120 BPM. */
async function playWindows(first: number, count: number): Promise<void> {
    for (let index = first; index < first + count; index++) {
        now = index * 0.1;
        await play(index * 0.2, (index + 1) * 0.2, index * 0.2);
    }
}

function cutoffOf(voice = 0): FakeParam {
    return graph.filters[voice]!.frequency;
}

function envelopeOf(voice = 0): FakeParam {
    return (graph.filters[voice]!.outputs[0] as { gain: FakeParam }).gain;
}

function lastEvent(param: FakeParam): ParamEvent {
    return param.events.at(-1)!;
}

/** The first voice's cutoff is on the default lane's sweep and has been written past `time`. */
function expectSweeping(time: number): void {
    const last = lastEvent(cutoffOf());
    expect(last.time).toBeGreaterThan(time);
    expect(last.value).toBeCloseTo(500 + 1000 * last.time, 1);
}

function followedSets(): string[][] {
    return vi.mocked(scheduleAutomatedNote).mock.calls.map(([input]) => Array.from(input.followedParams));
}

beforeEach(() => {
    vi.clearAllMocks();
    disposePlayheadScheduler();
    vi.stubGlobal('AudioBuffer', FakeAudioBuffer);
    vi.stubGlobal('StereoPannerNode', FakeStereoPanner);
    graph = makeGraph();
    now = 0;
    compensation = 0;
    (tempoMapStore as { value: unknown }).value = { changes: [] };
    vi.mocked(getCurrentTime).mockImplementation(() => now);
    vi.mocked(getCompensationDelay).mockImplementation(() => compensation);
    vi.mocked(getAudioContext).mockImplementation(() => graph.ctx);
    vi.mocked(ensureTrackStrip).mockImplementation(() => graph.strip as unknown as ReturnType<typeof ensureTrackStrip>);
    vi.mocked(isRecordingAutomation).mockReturnValue(false);
    vi.mocked(resolveClipsWithComping).mockImplementation((_trackId, clips) =>
        clips.map((clip) => ({
            ...clip,
            regionStartBeat: clip.startBeat,
            regionEndBeat: clip.endBeat,
            sourceStartBeat: clip.startBeat,
        }))
    );
    vi.mocked(getSynthParamsForTrack).mockImplementation((trackId) =>
        getSynthParamsFromDevices(trackStore.value?.tracks.find((track) => track.id === trackId)?.devices ?? [])
    );
    setTrack(midiTrack());
    setNotes(note('held', 0, 8));
    setLanes(lane());
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('monitored synth voice registry', () => {
    it('starts a real follower only for an eligible receiver and retires it independently', () => {
        modulationStore.set({ modulators: [] });
        const params = getSynthParamsFromDevices(trackStore.value!.tracks[0]!.devices);
        const noteInput = {
            ctx: graph.ctx,
            destination: graph.strip.gainNode,
            pitch: 69,
            startTime: 0.5,
            duration: 4,
            velocity: 127,
            params,
        };
        setLanes();
        expect(prepareMonitoredSynthVoice('track-1', 'synth-1')?.(1, noteInput) ?? null).toBeNull();
        setLanes(lane({ enabled: false }));
        expect(prepareMonitoredSynthVoice('track-1', 'synth-1')?.(1, noteInput) ?? null).toBeNull();
        setLanes(lane());
        expect(prepareMonitoredSynthVoice('track-1', 'missing')?.(1, noteInput) ?? null).toBeNull();
        expect(graph.oscillators).toHaveLength(0);
        const first = prepareMonitoredSynthVoice('track-1', 'synth-1')!(1, noteInput, 75)!;
        const sibling = prepareMonitoredSynthVoice('track-1', 'synth-1')!(1, noteInput)!;
        expect(graph.constants).toHaveLength(1);
        expect(graph.constants[0]!.outputs).toEqual([graph.oscillators[0]!.detune]);
        expect(graph.constants[0]!.offset.events).toEqual([{ method: 'setValueAtTime', value: 75, time: 0.5 }]);
        first.setPitchBend(-25, 0.55);
        expect(graph.constants[0]!.targets).toEqual([[-25, 0.55, 0.003]]);
        expect(scheduleAutomatedNote).toHaveBeenCalledTimes(2);
        expect(vi.mocked(scheduleAutomatedNote).mock.calls[0]![0]).toMatchObject({ startTime: 0.5, params });
        expect(graph.filters[0]!.frequency.events[0]).toMatchObject({ time: 0.5, value: 1000 });
        expect(params.filterCutoff).toBe(3000);
        const track = trackStore.value!.tracks[0]!;
        const window = createSynthAutomationWindow({
            voice: builtinSynthVoice.read('test'),
            tracks: [track],
            lanes: automationStore.value!.lanes,
            fromBeat: 1,
            toBeat: 2,
            eventSchedulingAnchor: 0,
            sampleFrameAtBeatOnTrack: () => (beat) => beat * 48000,
            beatAtFrameOnTrack: () => (frame) => frame / 48000,
        });
        try {
            window.advanceHeldVoices(() => true);
            expect(first.retire(0.6)).toBe(false);
            const firstCount = graph.filters[0]!.frequency.events.length;
            const siblingCount = graph.filters[1]!.frequency.events.length;
            const nextWindow = createSynthAutomationWindow({
                voice: builtinSynthVoice.read('test'),
                tracks: [track],
                lanes: automationStore.value!.lanes,
                fromBeat: 2,
                toBeat: 3,
                eventSchedulingAnchor: 0,
                sampleFrameAtBeatOnTrack: () => (beat) => beat * 48000,
                beatAtFrameOnTrack: () => (frame) => frame / 48000,
            });
            nextWindow.advanceHeldVoices(() => true);
            expect(graph.filters[0]!.frequency.events).toHaveLength(firstCount);
            expect(graph.filters[1]!.frequency.events.length).toBeGreaterThan(siblingCount);
        } finally {
            first.retire(0.6);
            sibling.retire(0.6);
        }
    });

    it('captures the registration callback against later caller mutation', () => {
        const retire = vi.fn(() => true);
        const other = vi.fn(() => false);
        const track = trackStore.value!.tracks[0]!;
        const record = {
            trackId: track.id,
            voice: {
                deviceId: track.devices[0]!.id,
                params: getSynthParamsFromDevices(track.devices),
                lastRead: new Map(),
                laneParams: new Set<string>(),
                advance: vi.fn(() => false),
            },
            retireAutomation: retire,
        };
        const release = registerMonitoredSynthVoice(record);
        record.retireAutomation = other;
        expect(release(1)).toBe(true);
        expect(release(1)).toBe(false);
        expect(retire).toHaveBeenCalledOnce();
        expect(other).not.toHaveBeenCalled();
    });

    it('retires exact registrations and advances live and scheduled voices in one window', () => {
        const track = trackStore.value!.tracks[0]!;
        const device = track.devices[0]!;
        const params = getSynthParamsFromDevices([device]);
        const makeHeld = () => ({
            deviceId: device.id,
            params,
            lastRead: new Map(),
            laneParams: new Set(['filterCutoff']),
            advance: vi.fn(
                (
                    _slice: Parameters<
                        ReturnType<ReturnType<typeof builtinSynthVoice.read>['scheduleAutomatedNote']>['advance']
                    >[0]
                ) => false
            ),
        });
        const a = makeHeld();
        const b = makeHeld();
        const scheduled = makeHeld();
        const retireA = vi.fn(() => true);
        const retireB = vi.fn(() => true);
        const releaseA = registerMonitoredSynthVoice({ trackId: track.id, voice: a, retireAutomation: retireA });
        const releaseB = registerMonitoredSynthVoice({ trackId: track.id, voice: b, retireAutomation: retireB });
        heldSynthVoicesByTrack.set(track.id, [scheduled]);
        const window = createSynthAutomationWindow({
            voice: builtinSynthVoice.read('test'),
            tracks: [track],
            lanes: automationStore.value!.lanes,
            fromBeat: 1,
            toBeat: 2,
            eventSchedulingAnchor: 0,
            sampleFrameAtBeatOnTrack: () => (beat) => beat * 48000,
            beatAtFrameOnTrack: () => (frame) => frame / 48000,
        });
        try {
            expect(releaseA(0.5)).toBe(true);
            expect(releaseA(0.6)).toBe(false);
            expect(retireA).toHaveBeenCalledOnce();
            expect(retireA).toHaveBeenCalledWith(0.5);
            window.advanceHeldVoices(() => false);
            expect(b.advance).not.toHaveBeenCalled();
            expect(scheduled.advance).not.toHaveBeenCalled();
            window.advanceHeldVoices(() => true);
            expect(a.advance).not.toHaveBeenCalled();
            expect(b.advance).toHaveBeenCalledOnce();
            expect(scheduled.advance).toHaveBeenCalledOnce();
            const liveRead = b.advance.mock.calls[0]![0].valueAt;
            const scheduledRead = scheduled.advance.mock.calls[0]![0].valueAt;
            expect(liveRead('filterCutoff', 0.5)).toBeCloseTo(750 + (500 * 0.5) / 48000, 6);
            expect(scheduledRead('filterCutoff', 0.5)).toBeCloseTo(1000, 2);
            forgetHeldSynthVoices();
            expect(monitoredSynthVoices.size).toBe(1);
            expect(retireB).not.toHaveBeenCalled();
            b.advance.mockReturnValueOnce(true);
            window.advanceHeldVoices(() => true);
            expect(monitoredSynthVoices.size).toBe(0);
            expect(releaseB(0.9)).toBe(true);
            expect(releaseB(1)).toBe(false);
            expect(retireB).toHaveBeenCalledOnce();
            expect(retireB).toHaveBeenCalledWith(0.9);
        } finally {
            releaseB(1);
            forgetHeldSynthVoices();
        }
    });
});

describe('synth automation at an admitted frame', () => {
    it('starts monitored voices only for eligible receivers and lanes', () => {
        modulationStore.set({ modulators: [] });
        const params = getSynthParamsFromDevices([trackStore.value!.tracks[0]!.devices[0]!]);
        const note = {
            ctx: graph.ctx,
            destination: graph.strip.gainNode,
            pitch: 69,
            startTime: 0.5,
            duration: 4,
            velocity: 127,
            params,
        };
        const prepare = () => prepareMonitoredSynthVoice('track-1', 'synth-1');
        const monitored = prepare()!(1, note)!;
        expect(params.filterCutoff).toBe(3000);
        expect(graph.filters[0]!.frequency.events[0]).toMatchObject({ time: 0.5, value: 1000 });
        expect(monitoredSynthVoices.size).toBe(1);
        const registration = [...monitoredSynthVoices][0]!;
        expect(monitoredSynthVoices.has(registration)).toBe(true);
        expect(monitored.retire(0.5)).toBe(false);
        expect(monitoredSynthVoices.has(registration)).toBe(false);
        expect(monitoredSynthVoices.size).toBe(0);
        expect(monitored.retire(0.5)).toBe(false);
        expect(prepareMonitoredSynthVoice('missing', 'synth-1')).toBeNull();
        expect(prepareMonitoredSynthVoice('track-1', 'missing')).toBeNull();
        setTrack(midiTrack({ devices: [synthDevice({ type: 'other' })] }));
        expect(prepare()).toBeNull();
        setTrack(midiTrack({ devices: [synthDevice({ bypassed: true })] }));
        expect(prepare()).toBeNull();
        setTrack(midiTrack());
        setLanes();
        expect(prepare()).toBeNull();
        setLanes(lane({ enabled: false }));
        expect(prepare()?.(1, note) ?? null).toBeNull();
        setLanes(lane({ points: [] }));
        expect(prepare()?.(1, note) ?? null).toBeNull();
        setLanes(lane({ parameterId: 'synth-1:missing' }));
        expect(prepare()?.(1, note) ?? null).toBeNull();
        setLanes(lane({ parameterId: 'synth-1:waveform' }));
        expect(prepare()?.(1, note) ?? null).toBeNull();
    });

    it('reads the current lane and modulation before the next scheduler window', () => {
        const cutoffLane = lane({
            points: [
                { beat: 0, value: 1000, curve: 'step', tension: 0 },
                { beat: 2, value: 19000, curve: 'step', tension: 0 },
            ],
        });
        setTrack(midiTrack());
        setModulationDependencies({
            updateDeviceParam: () => {},
            getPluginParamRange: () => ({ min: 20, max: 20000, defaultValue: 5000, automatable: true }),
            quantiseValue: ({ value }) => value,
        });

        function readCutoff(lanes: ReturnType<typeof lane>[]) {
            setLanes(...lanes);
            const track = trackStore.value!.tracks[0]!;
            const device = track.devices[0]!;
            const voice = builtinSynthVoice.read('scheduleMidiNotes');
            const projection = createWindowProjections(voice, automationStore.value!.lanes, [track])(track, device);
            const params = getSynthParamsFromDevices([device]);
            const laneParams = projection?.parametersForNote(1.5, 2.5).laneParams ?? new Set<string>();
            const read = createSynthVoiceReader({
                projection,
                params,
                lastRead: new Map(),
                laneParams,
                lateLanes: undefined,
                beatAtFrame: () => (frame) => frame / 48000,
                windowOpeningTime: () => 2,
            });
            return { value: read('filterCutoff', 1.5), params, projection, read };
        }

        modulationStore.set({ modulators: [] });
        expect(readCutoff([cutoffLane]).value).toBe(1000);
        expect(readCutoff([]).value).toBe(3000);
        expect(readCutoff([{ ...cutoffLane, enabled: false }]).value).toBe(3000);

        modulationStore.set({
            modulators: [
                {
                    id: 'lfo',
                    name: 'Cutoff',
                    trackId: 'track-1',
                    kind: 'lfo',
                    config: { kind: 'lfo', waveform: 'square', rate: 4, sync: true, phase: 0, depth: 1 },
                    mappings: [
                        {
                            targetTrackId: 'track-1',
                            targetDeviceId: 'synth-1',
                            targetParamId: 'filterCutoff',
                            amount: 0.1,
                        },
                    ],
                    enabled: true,
                },
            ],
        });
        try {
            const withoutLane = readCutoff([]);
            expect(withoutLane.value).toBeCloseTo(4998, 6);
            const modulationOnly = prepareMonitoredSynthVoice('track-1', 'synth-1')!(1.5, {
                ctx: graph.ctx,
                destination: graph.strip.gainNode,
                pitch: 69,
                startTime: 0.5,
                duration: 4,
                velocity: 127,
                params: withoutLane.params,
            })!;
            expect(graph.filters[0]!.frequency.events[0]!.value).toBeCloseTo(4998, 6);
            expect(monitoredSynthVoices.size).toBe(1);
            const registration = [...monitoredSynthVoices][0]!;
            expect(monitoredSynthVoices.has(registration)).toBe(true);
            expect(modulationOnly.retire(0.5)).toBe(false);
            expect(monitoredSynthVoices.has(registration)).toBe(false);
            expect(monitoredSynthVoices.size).toBe(0);
            const withLane = readCutoff([cutoffLane]);
            expect(withLane.value).toBeCloseTo(2998, 6);
            const monitored = prepareMonitoredSynthVoice('track-1', 'synth-1')!(1.5, {
                ctx: graph.ctx,
                destination: graph.strip.gainNode,
                pitch: 69,
                startTime: 0.5,
                duration: 4,
                velocity: 127,
                params: withLane.params,
            })!;
            try {
                expect(graph.filters[1]!.frequency.events[0]!.time).toBe(0.5);
                expect(graph.filters[1]!.frequency.events[0]!.value).toBeCloseTo(2998, 6);
            } finally {
                monitored.retire(0.5);
            }
            expect(withLane.read('filterCutoff', 4.5)).toBe(20000);
            expect(withLane.params.filterCutoff).toBe(3000);
            expect(trackStore.value!.tracks[0]!.devices[0]!.parameterValues.filterCutoff).toBe(3000);
        } finally {
            modulationStore.set({ modulators: [] });
        }
    });
});

describe('scheduleMidiNotes with automation on the built-in synth', () => {
    it('sweeps the cutoff of a held note over later windows', async () => {
        await playWindows(0, 3);

        expect(followedSets()).toEqual([['filterCutoff']]);
        expect(scheduleNote).not.toHaveBeenCalled();
        expect(registerScheduledSource).toHaveBeenCalledTimes(1);
        const written = cutoffOf().events;
        expect(written[0]).toMatchObject({ method: 'setValueAtTime', time: 0 });
        expect(lastEvent(cutoffOf()).time).toBeGreaterThan(0.29);
        expect(lastEvent(cutoffOf()).time).toBeLessThan(0.3);
        for (const event of written) {
            expect(event.value).toBeCloseTo(500 + 1000 * event.time, 1);
        }
    });

    it('follows the lane on a note started by a later window', async () => {
        setNotes(note('first', 0, 8), note('second', 1, 2));

        await playWindows(0, 7);

        expect(followedSets()).toHaveLength(2);
        expect(cutoffOf(1).events[0]!.time).toBeCloseTo(0.5, 6);
        expect(cutoffOf(1).events[0]!.value).toBeCloseTo(1000, 1);
        expect(lastEvent(cutoffOf(1)).time).toBeGreaterThan(0.69);
    });

    it('reads the lane where playback starts inside it', async () => {
        setNotes(note('held', 4, 4));

        await play(4, 4.2, 4);

        expect(cutoffOf().events[0]!.value).toBeCloseTo(2500, 1);
        expect(lastEvent(cutoffOf()).value).toBeCloseTo(2500 + 1000 * lastEvent(cutoffOf()).time, 1);
    });

    it('ends a note on time when the ticks across its note-off are missed', async () => {
        setLanes(
            lane({
                parameterId: 'synth-1:gain',
                points: [
                    { beat: 0, value: 0.4, curve: 'linear', tension: 0 },
                    { beat: 8, value: 0.4, curve: 'linear', tension: 0 },
                ],
                minValue: 0,
                maxValue: 1,
            })
        );
        setNotes(note('short', 0, 0.8));
        await playWindows(0, 2);

        // Note-off at 0.4 s and the release end at 0.7 s both fall in the stall.
        expect(lastEvent(envelopeOf())).toMatchObject({ value: 0, time: expect.closeTo(0.7, 6) });
        const scheduled = [...envelopeOf().events];
        now = 1;
        await play(2, 2.2, 2, true);

        expect(envelopeOf().events).toEqual(scheduled);
    });

    it('follows an existing clip lane reached only after a mapped note crosses a loop seam', async () => {
        const track = midiTrack({
            clips: [
                midiClip(),
                midiClip({ id: 'lane-clip', startBeat: 1, endBeat: 3 }),
                midiClip({ id: 'ahead-clip', startBeat: 11, endBeat: 13 }),
            ],
        });
        setTrack(track);
        setNotes(note('held', 7, 3));
        setLanes(
            lane({ clipId: 'lane-clip', points: [{ beat: 1, value: 1000, curve: 'linear', tension: 0 }] }),
            lane({
                id: 'ahead-lane',
                clipId: 'ahead-clip',
                points: [{ beat: 11, value: 1000, curve: 'linear', tension: 0 }],
            })
        );
        setModulationDependencies({
            updateDeviceParam: () => {},
            getPluginParamRange: () => ({ min: 20, max: 20_000, defaultValue: 5000, automatable: true }),
            quantiseValue: ({ value }) => value,
        });
        const rack = [
            {
                id: 'lfo',
                name: 'Cutoff',
                trackId: 'track-1',
                kind: 'lfo' as const,
                config: { kind: 'lfo' as const, waveform: 'square' as const, rate: 4, sync: true, phase: 0, depth: 1 },
                mappings: [
                    { targetTrackId: 'track-1', targetDeviceId: 'synth-1', targetParamId: 'filterCutoff', amount: 0.1 },
                ],
                enabled: true,
            },
        ];
        modulationStore.set({ modulators: rack });
        try {
            const plans = buildOfflineModulatorPlans({ tracks: [track] });
            expect(plans).toHaveLength(1);
            expect(plans[0]).toMatchObject({
                targetTrackId: 'track-1',
                deviceId: 'synth-1',
                parameterId: 'filterCutoff',
            });
            expect(plans[0]!.deltaAtBeat(7)).toBe(0);
            expect(plans[0]!.deltaAtBeat(1.5)).toBeCloseTo(1998, 6);
            now = 0;
            await play(6, 8, 6);
            expect(followedSets()).toEqual([['filterCutoff']]);
            const before = cutoffOf().events.findLast((event) => event.time <= 0.75);
            expect(before?.value).toBeCloseTo(3000, 6);
            now = 0.9;
            await play(0, 0.2, -0.2, true);
            now = 1.4;
            await play(0.8, 1.8, 0.8);
            const after = cutoffOf().events.findLast((event) => event.time <= 1.7);
            expect(after?.value, JSON.stringify({ before, after, events: cutoffOf().events })).toBeCloseTo(2998, 6);
        } finally {
            modulationStore.set({ modulators: [] });
        }
    });

    it.each([
        'existing lane switched to read',
        'lane added after note start',
        'clip lane reached only in release',
        'clip lane reached after a stalled release',
    ])('handles a mapped sounding note with an %s', async (scenario) => {
        const existing = scenario === 'existing lane switched to read';
        const releaseOnly =
            scenario === 'clip lane reached only in release' ||
            scenario === 'clip lane reached after a stalled release';
        const clips = [midiClip()];
        if (releaseOnly) {
            clips.push(midiClip({ id: 'release-clip', startBeat: 1, endBeat: 3 }));
        }
        const track = midiTrack({ automationMode: existing ? 'off' : 'read', clips });
        setTrack(track);
        setNotes(note('held', 0, releaseOnly ? 0.8 : 8));
        const cutoffLane = lane({
            clipId: releaseOnly ? 'release-clip' : undefined,
            points: [{ beat: 0, value: 1000, curve: 'linear', tension: 0 }],
        });
        if (existing || releaseOnly) {
            setLanes(cutoffLane);
        } else {
            setLanes();
        }
        setModulationDependencies({
            updateDeviceParam: () => {},
            getPluginParamRange: () => ({ min: 20, max: 20_000, defaultValue: 5000, automatable: true }),
            quantiseValue: ({ value }) => value,
        });
        modulationStore.set({
            modulators: [
                {
                    id: 'lfo',
                    name: 'Cutoff',
                    trackId: 'track-1',
                    kind: 'lfo',
                    config: { kind: 'lfo', waveform: 'square', rate: 4, sync: true, phase: 0, depth: 1 },
                    mappings: [
                        {
                            targetTrackId: 'track-1',
                            targetDeviceId: 'synth-1',
                            targetParamId: 'filterCutoff',
                            amount: 0.1,
                        },
                    ],
                    enabled: true,
                },
            ],
        });
        try {
            const plans = buildOfflineModulatorPlans({ tracks: [track] });
            expect(plans).toHaveLength(1);
            expect(plans[0]!.deltaAtBeat(1)).toBeCloseTo(1998, 6);
            await play(0, 0.2, 0);
            expect(followedSets()).toEqual([['filterCutoff']]);
            expect(cutoffOf().events[0]!.value).toBeCloseTo(4998, 6);
            if (existing) {
                setTrack(midiTrack());
            } else if (!releaseOnly) {
                setLanes(cutoffLane);
            }
            if (scenario === 'clip lane reached only in release') {
                await playWindows(1, 4);
            }
            now = 0.5;
            await play(1, 1.2, 1);
            const after = cutoffOf().events.findLast((event) => event.time <= 0.55);
            expect(after?.value, JSON.stringify(cutoffOf().events)).toBeCloseTo(existing ? 2998 : 4998, 6);
        } finally {
            modulationStore.set({ modulators: [] });
        }
    });

    it('follows the next pass of a loop on a note held across the seam', async () => {
        await play(0, 2, 0);
        expect(lastEvent(cutoffOf()).value).toBeCloseTo(1495, 0);

        // The seam is due at 1 s: at 0.9 s the incoming pass stands a fifth of a beat before its start.
        now = 0.9;
        await play(0, 0.2, -0.2, true);

        expect(lastEvent(cutoffOf()).time).toBeGreaterThan(1.09);
        expect(lastEvent(cutoffOf()).value).toBeCloseTo(500 + 1000 * (lastEvent(cutoffOf()).time - 1), 1);
    });

    it.each([
        ['disabled', () => setLanes(lane({ enabled: false }))],
        ['deleted', () => setLanes()],
        ['off with the track automation mode', () => setTrack(midiTrack({ automationMode: 'off' }))],
    ])('returns a sounding note to the stored cutoff when its lane is %s', async (_name, change) => {
        await playWindows(0, 2);
        expectSweeping(0.19);

        change();
        await playWindows(2, 1);

        expect(lastEvent(cutoffOf()).value).toBe(3000);
    });

    it('returns a sounding note to the stored cutoff when its track lane is disabled ahead of a clip lane', async () => {
        const trackLane = lane({ points: [{ beat: 0, value: 900, curve: 'linear', tension: 0 }] });
        const clipLane = lane({ id: 'lane-2', clipId: 'far' });
        setTrack(midiTrack({ clips: [midiClip(), midiClip({ id: 'far', startBeat: 100, endBeat: 104 })] }));
        setLanes(trackLane, clipLane);
        await playWindows(0, 2);
        expect(lastEvent(cutoffOf()).value).toBe(900);

        setLanes({ ...trackLane, enabled: false }, clipLane);
        await playWindows(2, 1);

        expect(lastEvent(cutoffOf()).value).toBe(3000);
    });

    it('writes the stored cutoff while the lane is being recorded', async () => {
        await playWindows(0, 1);
        expectSweeping(0.09);

        vi.mocked(isRecordingAutomation).mockReturnValue(true);
        await playWindows(1, 1);

        expect(followedSets()).toEqual([['filterCutoff']]);
        expect(lastEvent(cutoffOf()).value).toBe(3000);
    });

    it.each([
        ['muted', () => setTrack(midiTrack({ muted: true }))],
        ['without a clip in the window', () => setTrack(midiTrack({ clips: [] }))],
        ['disabled', () => setTrack(midiTrack({ disabled: true }))],
    ])('keeps advancing a sounding note while its track is %s', async (_name, change) => {
        await playWindows(0, 1);

        change();
        await playWindows(1, 2);

        expect(lastEvent(cutoffOf()).time).toBeGreaterThan(0.29);
        expect(lastEvent(cutoffOf()).value).toBeCloseTo(500 + 1000 * lastEvent(cutoffOf()).time, 1);
    });

    it.each([
        ['the track is gone', () => setTrack(null)],
        ['the device is gone', () => setTrack(midiTrack({ devices: [] }))],
        [
            'the device is bypassed',
            () =>
                setTrack(
                    midiTrack({
                        devices: [synthDevice({ bypassed: true, parameterValues: { ...STORED, filterCutoff: 9000 } })],
                    })
                ),
        ],
    ])('finishes a sounding note on the last stored settings when %s', async (_name, change) => {
        setNotes(note('short', 0, 1));
        await playWindows(0, 2);
        expectSweeping(0.19);

        change();
        await playWindows(2, 8);

        expect(lastEvent(cutoffOf()).value).toBe(3000);
        expect(lastEvent(envelopeOf())).toMatchObject({ value: 0 });
        expect(lastEvent(envelopeOf()).time).toBeCloseTo(0.8, 6);
    });

    it.each<[string, () => void | Promise<void>]>([
        ['the transport stops', () => stopPlayheadScheduler()],
        ['a MIDI panic silences it', () => panicAllNotes()],
    ])('writes nothing more to a voice once %s', async (_name, stop) => {
        await playWindows(0, 2);
        expect(lastEvent(cutoffOf()).time).toBeGreaterThan(0.19);
        const written = cutoffOf().events.length;

        await stop();
        setNotes();
        await playWindows(2, 2);

        expect(cutoffOf().events).toHaveLength(written);
    });

    it('writes the start of a note the groove places past the window end', async () => {
        setTrack(midiTrack({ devices: [synthDevice(), { id: 'yeast-1', type: 'yeast', parameterValues: {} }] }));
        const { projectClipMidiEvents: realProjection } =
            await vi.importActual<typeof import('#/modules/MIDI/useCases')>('#/modules/MIDI/useCases');
        // The groove moves the start from beat 0.1 to beat 0.5, past the window's end.
        vi.mocked(projectClipMidiEvents).mockImplementationOnce((input) =>
            realProjection(input).map((event) => ({ ...event, startBeat: event.startBeat + 0.4 }))
        );

        await scheduleMidiNotes(0, 0.2, 0, new Set<string>(), [], defaultTransportState, 120, undefined, false, {
            fromBeat: 0,
            toBeat: 0.2,
            isCurrent: () => true,
            yeastByTrack: new Map([
                [
                    'track-1',
                    {
                        yeastDevice: { id: 'yeast-1', type: 'yeast', parameterValues: {} },
                        liveYeastNotesByRoute: new Map([['live-yeast:track-1:clip-1:0', [note('late', 0.1, 1)]]]),
                        trackScopedYeastNoteIds: new Set<string>(),
                        processedEventsByNoteId: new Map(),
                    },
                ],
            ]),
        } as unknown as PreparedInitialMidiWindow);

        expect(cutoffOf().events[0]).toMatchObject({ method: 'setValueAtTime', time: 0.25 });
        expect(cutoffOf().events[0]!.value).toBeCloseTo(750, 1);
    });

    it('places points and reads beats through the compensation and a tempo change', async () => {
        compensation = 0.05;
        (tempoMapStore as { value: unknown }).value = {
            changes: [
                { id: 'a', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'b', beat: 1, tempo: 60, curve: 'instant' },
            ],
        };

        await play(0, 2, 0);

        // Beat 1 falls at 0.5 s and beat 2 at 1.5 s, each heard 0.05 s later.
        expect(cutoffOf().events[0]!.time).toBeCloseTo(0.05, 6);
        expect(lastEvent(cutoffOf()).time).toBeGreaterThan(1.544);
        expect(lastEvent(cutoffOf()).time).toBeLessThan(1.55);
        const atBeatOneAndAHalf = cutoffOf().events.find((event) => Math.abs(event.time - 1.05) < 1e-6);
        expect(atBeatOneAndAHalf?.value).toBeCloseTo(1250, 1);
    });

    it('follows a clip lane inside its clip and keeps its last value after it', async () => {
        setTrack(midiTrack({ clips: [midiClip(), midiClip({ id: 'window', startBeat: 0, endBeat: 0.4 })] }));
        setLanes(lane({ clipId: 'window' }));

        await playWindows(0, 2);
        expect(lastEvent(cutoffOf()).value).toBeCloseTo(500 + 1000 * lastEvent(cutoffOf()).time, 1);
        await playWindows(2, 2);

        expect(lastEvent(cutoffOf()).value).toBeCloseTo(700, 1);
    });

    it("keeps a clip lane's last cutoff through the release of a note ending on the clip's last beat", async () => {
        setTrack(midiTrack({ clips: [midiClip(), midiClip({ id: 'window', startBeat: 0, endBeat: 0.4 })] }));
        setLanes(lane({ clipId: 'window' }));
        setNotes(note('short', 0, 0.4));

        await playWindows(0, 7);

        expect(lastEvent(envelopeOf()).time).toBeCloseTo(0.5, 6);
        const released = cutoffOf().events.filter((event) => event.time >= 0.2 - 1e-9);
        expect(released.length).toBeGreaterThan(0);
        for (const event of released) {
            expect(event.value, `cutoff at ${event.time} s`).toBeCloseTo(700, 1);
        }
    });

    it('gives the stored default to a followed setting the device no longer holds', async () => {
        setLanes(lane(), lane({ id: 'lane-2', parameterId: 'synth-1:filterResonance', minValue: 0, maxValue: 30 }));
        await playWindows(0, 1);
        expectSweeping(0.09);

        const withoutCutoff = Object.fromEntries(Object.entries(STORED).filter(([id]) => id !== 'filterCutoff'));
        setTrack(midiTrack({ devices: [synthDevice({ parameterValues: withoutCutoff })] }));
        await playWindows(1, 1);

        expect(lastEvent(cutoffOf()).value).toBe(getSynthParamsFromDevices([]).filterCutoff);
    });

    it('places a voice and reads its lane from the window anchor, not from a later context clock', async () => {
        // The window's position stands for 0.5 s; the context has moved 60 ms past that.
        now = 0.56;

        await scheduleMidiNotes(
            0,
            0.4,
            0,
            new Set<string>(),
            [],
            defaultTransportState,
            120,
            undefined,
            false,
            undefined,
            undefined,
            0.5
        );

        expect(cutoffOf().events[0]).toMatchObject({ time: 0.5, value: expect.closeTo(500, 1) });
        expect(lastEvent(cutoffOf()).time).toBeGreaterThan(0.69);
        expect(lastEvent(cutoffOf()).time).toBeLessThan(0.7);
        for (const event of cutoffOf().events) {
            expect(event.value).toBeCloseTo(500 + 1000 * (event.time - 0.5), 1);
        }
    });

    it('holds a sounding voice on the window start when the window skips ahead', async () => {
        await playWindows(0, 2);
        expectSweeping(0.19);

        // Nothing ran from 0.2 s to 1 s; the next window opens on beat 2.
        now = 1;
        await play(2, 2.2, 2);

        const skipped = cutoffOf().events.filter((event) => event.time >= 0.2 && event.time <= 1);
        expect(skipped.length).toBeGreaterThan(0);
        for (const event of skipped) {
            expect(event.value, `cutoff at ${event.time} s`).toBeCloseTo(1500, 1);
        }
    });

    it('holds a lane value inside the range the synth declares', async () => {
        const resonance = synthDescriptor.parameters.find((parameter) => parameter.id === 'filterResonance')!;
        setLanes(
            lane({
                parameterId: 'synth-1:filterResonance',
                points: [{ beat: 0, value: 90_000, curve: 'linear', tension: 0 }],
                minValue: 0,
                maxValue: 90_000,
            })
        );

        await playWindows(0, 1);

        expect(lastEvent(graph.filters[0]!.Q).value).toBe(resonance.maxValue);
    });

    it('follows the lane of the first synth on the track, which is the one that plays', async () => {
        setTrack(midiTrack({ devices: [synthDevice(), synthDevice({ id: 'synth-2' })] }));
        setLanes(
            lane(),
            lane({
                id: 'lane-2',
                parameterId: 'synth-2:filterCutoff',
                points: [{ beat: 0, value: 9000, curve: 'linear', tension: 0 }],
            })
        );

        await playWindows(0, 2);

        const last = lastEvent(cutoffOf());
        expect(last.time).toBeGreaterThan(0.19);
        expect(last.value).toBeCloseTo(500 + 1000 * last.time, 1);
    });

    it('keeps reading its own synth when another one moves ahead of it mid-note', async () => {
        const other = synthDevice({ id: 'synth-2', parameterValues: { ...STORED, filterCutoff: 9000 } });
        setTrack(midiTrack({ devices: [synthDevice(), other] }));
        await playWindows(0, 1);
        expectSweeping(0.09);

        setTrack(midiTrack({ devices: [other, synthDevice()] }));
        await playWindows(1, 2);

        const last = lastEvent(cutoffOf());
        expect(last.time).toBeGreaterThan(0.29);
        expect(last.value).toBeCloseTo(500 + 1000 * last.time, 1);
    });

    it('finishes on the settings the synth held last, not those the note started with', async () => {
        await playWindows(0, 1);
        const stored = { ...STORED, filterCutoff: 4000 };
        setTrack(midiTrack({ devices: [synthDevice({ parameterValues: stored })] }));
        await playWindows(1, 1);
        expectSweeping(0.19);

        setTrack(midiTrack({ devices: [] }));
        await playWindows(2, 1);

        expect(lastEvent(cutoffOf()).value).toBe(4000);
    });

    it("opens a followed note's filter by the note's own pressure", async () => {
        setNotes({ ...note('pressed', 0, 8), pressure: 127 } as ReturnType<typeof note>);

        await playWindows(0, 1);

        expect(followedSets()).toEqual([['filterCutoff']]);
        // Full pressure adds 2000 Hz to what the lane reads.
        expect(cutoffOf().events[0]!.value).toBeCloseTo(2500, 1);
    });

    it("scales a followed note's envelope by the clip gain", async () => {
        setTrack(midiTrack({ clips: [midiClip({ gain: 0.5 })] }));

        await playWindows(0, 2);

        expect(followedSets()).toEqual([['filterCutoff']]);
        // Velocity 127 at the stored gain of 0.3 peaks at 0.3, halved by the clip.
        expect(Math.max(...envelopeOf().events.map((event) => event.value))).toBeCloseTo(0.15, 9);
    });

    it('declares at least one automatable synth parameter', () => {
        expect(automatableParameters.length).toBeGreaterThan(0);
    });

    /** The AudioParam each automatable parameter is heard through, on a voice with every layer. */
    const ownAudioParam: Record<string, () => FakeParam> = {
        attack: () => envelopeOf(),
        decay: () => envelopeOf(),
        sustain: () => envelopeOf(),
        release: () => envelopeOf(),
        gain: () => envelopeOf(),
        filterCutoff: () => cutoffOf(),
        filterEnvAmount: () => cutoffOf(),
        filterResonance: () => graph.filters[0]!.Q,
        detune: () => graph.oscillators[0]!.detune,
        osc2Detune: () => graph.oscillators[1]!.detune,
        osc2Mix: () => gainAfter(graph.oscillators[1]!),
        subOscLevel: () => gainAfter(graph.oscillators[2]!),
        noiseLevel: () => gainAfter(graph.bufferSources[0]!),
        vibratoRate: () => graph.oscillators[3]!.frequency,
        vibratoDepth: () => gainAfter(graph.oscillators[3]!),
        stereoSpread: () => graph.panners[0]!.pan,
    };

    function gainAfter(source: { outputs: unknown[] }): FakeParam {
        return (source.outputs[0] as { gain: FakeParam }).gain;
    }

    it.each(automatableParameters.map((parameter) => [parameter.id, parameter] as const))(
        'moves the own AudioParam of %s with its lane',
        async (parameterId, parameter) => {
            const layered = { ...STORED, osc2Mix: 0.5, subOscLevel: 0.2, noiseLevel: 0.2, stereoSpread: 0.5 };
            const parameterValues = { ...layered, vibratoRate: 5, vibratoDepth: 10 };

            async function playLaneAt(value: number): Promise<ParamEvent[]> {
                disposePlayheadScheduler();
                graph = makeGraph();
                setTrack(midiTrack({ devices: [synthDevice({ parameterValues })] }));
                setNotes(note('short', 0, 1));
                setLanes(
                    lane({
                        parameterId: `synth-1:${parameterId}`,
                        points: [{ beat: 0, value, curve: 'linear', tension: 0 }],
                        minValue: parameter.minValue,
                        maxValue: parameter.maxValue,
                    })
                );
                await playWindows(0, 7);
                return ownAudioParam[parameterId]!().events;
            }

            const low = await playLaneAt(parameter.minValue);
            const high = await playLaneAt(parameter.maxValue);

            expect(followedSets()).toEqual([[parameterId], [parameterId]]);
            expect(high).not.toEqual(low);
        }
    );
});

describe('scheduleMidiNotes with a voice sounding across a loop wrap ahead of its clip lane', () => {
    const storedCutoff = 5000;

    /** A loop of beats 0 to 8 whose clip on 4 to 8 takes the cutoff from 1000 down to 200, held from beat 6. */
    function setLoopedClipLane(): void {
        const device = synthDevice({
            parameterValues: { ...STORED, filterCutoff: storedCutoff, release: 3 },
        });
        setTrack(
            midiTrack({ devices: [device], clips: [midiClip(), midiClip({ id: 'window', startBeat: 4, endBeat: 8 })] })
        );
        setLanes(
            lane({
                clipId: 'window',
                points: [
                    { beat: 4, value: 1000, curve: 'linear', tension: 0 },
                    { beat: 6, value: 200, curve: 'linear', tension: 0 },
                ],
            })
        );
    }

    /** The dying window from beat 6, then the incoming one: the seam falls at 1 s, when beat 0 sounds again. */
    async function playAcrossSeam(): Promise<void> {
        await play(6, 8, 6);
        now = 0.9;
        await play(0, 0.2, -0.2, true);
    }

    function expectCutoffHeldFromSeam(voice: number, value: number): void {
        const fromSeam = cutoffOf(voice).events.filter((event) => event.time >= 1 - 1e-9);
        for (const event of fromSeam) {
            expect(event.value, `voice ${voice} cutoff at ${event.time} s`).toBeCloseTo(value, 6);
        }
    }

    it("keeps the clip lane's last value on a tail that rings past the wrap", async () => {
        setLoopedClipLane();
        setNotes(note('tail', 6, 2));

        await playAcrossSeam();
        now = 1.1;
        await play(0.2, 0.4, 0.2);

        expectCutoffHeldFromSeam(0, 200);
        expect(lastEvent(cutoffOf(0)).value).toBeCloseTo(200, 6);
    });

    it('takes the clip lane again on a sustained note once the next pass reaches the clip', async () => {
        setLoopedClipLane();
        setNotes(note('sustained', 6, 10));
        await playAcrossSeam();

        // Beat 4 of the next pass sounds at 3 s, beat 5 at 3.5 s.
        now = 1.1;
        await play(0.2, 5, 0.2);

        const beforeClip = cutoffOf().events.filter((event) => event.time >= 1 && event.time < 3 - 1e-9);
        for (const event of beforeClip) {
            expect(event.value, `cutoff at ${event.time} s`).toBeCloseTo(200, 6);
        }
        const last = lastEvent(cutoffOf());
        expect(last.time).toBeGreaterThan(3.49);
        expect(last.value).toBeCloseTo(1000 - 400 * (2 * (last.time - 1) - 4), 1);
    });

    it('returns a sounding note to the stored cutoff when the lane is deleted after the wrap', async () => {
        setLoopedClipLane();
        setNotes(note('tail', 6, 2));
        await playAcrossSeam();

        setLanes();
        now = 1.1;
        await play(0.2, 0.4, 0.2);

        expect(lastEvent(cutoffOf()).value).toBe(storedCutoff);
    });

    it('holds each sounding voice on the value that voice read last', async () => {
        setLoopedClipLane();
        // The second note starts on the next pass, before the clip, so it has read only the stored cutoff.
        setNotes(note('tail', 6, 2), note('next', 0, 8));

        await playAcrossSeam();
        now = 1.1;
        await play(0.2, 0.4, 0.2);

        expectCutoffHeldFromSeam(0, 200);
        expect(lastEvent(cutoffOf(0)).value).toBeCloseTo(200, 6);
        expectCutoffHeldFromSeam(1, storedCutoff);
        expect(lastEvent(cutoffOf(1)).value).toBeCloseTo(storedCutoff, 6);
    });
});

describe('scheduleMidiNotes reading a lane step on a beat a note turns on', () => {
    /** One window over beats 0 to 8, long enough to write a note's whole envelope. */
    async function playAtTempo(tempo: number): Promise<void> {
        await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], { ...defaultTransportState, tempo }, tempo);
    }

    function stepLane(parameterId: string, stepBeat: number, before: number, after: number) {
        return lane({
            parameterId: `synth-1:${parameterId}`,
            points: [
                { beat: 0, value: before, curve: 'step', tension: 0 },
                { beat: stepBeat, value: after, curve: 'linear', tension: 0 },
            ],
            minValue: 0,
            maxValue: 20_000,
        });
    }

    // At 140 BPM and 48 kHz beat 1 is 20 571.43 samples, so the note sits 0.43 of a sample early.
    const beatOneSeconds = 20_571 / 48_000;

    it('runs the whole attack on a value that steps on the note beat', async () => {
        setNotes(note('stepped', 1, 2));
        setLanes(stepLane('attack', 1, 0.01, 0.4));

        await playAtTempo(140);

        // Velocity 127 halves the attack, so the stored gain of 0.3 is reached 0.2 s after the start.
        const attack = envelopeOf().events.filter((event) => event.time <= beatOneSeconds + 0.2 + 1e-9);
        expect(attack.at(-1)!.value).toBeCloseTo(0.3, 9);
        for (const event of attack) {
            expect(event.value, `level at ${event.time} s`).toBeCloseTo((0.3 * (event.time - beatOneSeconds)) / 0.2, 9);
        }
    });

    it('takes a release that steps on the note-off beat', async () => {
        setNotes(note('short', 0, 1));
        setLanes(stepLane('release', 1, 0.1, 1));

        await playAtTempo(140);

        expect(lastEvent(envelopeOf())).toMatchObject({ value: 0, time: expect.closeTo(beatOneSeconds + 1, 9) });
    });

    const stepPlacements = [
        { placement: 'on the note beat', stepBeat: 1, atNoteStart: 4000 },
        { placement: '0.01 beat after the note beat', stepBeat: 1.01, atNoteStart: 1000 },
    ];
    const clocks = [97, 120, 133.7, 140, 174].flatMap((tempo) =>
        [44_100, 48_000].flatMap((sampleRate) =>
            [0, 0.0123].map((delay) => ({ tempo, sampleRate, delay, changes: [] as unknown[] }))
        )
    );
    const rampedClock = {
        tempo: 100,
        sampleRate: 48_000,
        delay: 0,
        changes: [
            { id: 'a', beat: 0, tempo: 100, curve: 'linear' },
            { id: 'b', beat: 2, tempo: 163, curve: 'instant' },
        ],
    };

    describe.each(stepPlacements)('a step $placement', ({ stepBeat, atNoteStart }) => {
        it.each([...clocks, rampedClock])(
            `opens the note on ${atNoteStart} at $tempo BPM, $sampleRate Hz, delay $delay s, changes $changes.length`,
            async ({ tempo, sampleRate, delay, changes }) => {
                graph = makeGraph(sampleRate);
                compensation = delay;
                (tempoMapStore as { value: unknown }).value = { changes };
                setNotes(note('stepped', 1, 2));
                setLanes(stepLane('filterCutoff', stepBeat, 1000, 4000));

                await playAtTempo(tempo);

                expect(cutoffOf().events[0]!.value).toBeCloseTo(atNoteStart, 6);
            }
        );
    });
});

describe('scheduleMidiNotes with no automation driving the built-in synth', () => {
    const SPREAD = 'synth-1:stereoSpread';

    it.each([
        ['there is no lane', () => setLanes()],
        ['the lane is empty', () => setLanes(lane({ parameterId: SPREAD, points: [] }))],
        [
            'the lane is linked to an empty source',
            () =>
                setLanes(
                    lane({ parameterId: SPREAD, points: [], linkedLaneId: 'source' }),
                    lane({ id: 'source', trackId: 'elsewhere', points: [] })
                ),
        ],
        ['the lane is disabled', () => setLanes(lane({ parameterId: SPREAD, enabled: false }))],
        [
            'the track automation mode is off',
            () => {
                setTrack(midiTrack({ automationMode: 'off' }));
                setLanes(lane({ parameterId: SPREAD }));
            },
        ],
        [
            'the lane belongs to a clip the note does not overlap',
            () => {
                setTrack(midiTrack({ clips: [midiClip(), midiClip({ id: 'later', startBeat: 2, endBeat: 4 })] }));
                setLanes(lane({ parameterId: SPREAD, clipId: 'later' }));
            },
        ],
        [
            // A bypassed synth with nothing after it is silent. A Fermenter with no engine node falls
            // back to the built-in voice, which reads the first synth on the track, bypassed or not.
            'the synth is bypassed',
            () => {
                const fallbackInstrument = { id: 'ferm-1', type: 'fermenter', parameterValues: {} };
                setTrack(midiTrack({ devices: [synthDevice({ bypassed: true }), fallbackInstrument] }));
                setLanes(lane({ parameterId: SPREAD }));
            },
        ],
    ])('makes the plain note call when %s', async (_name, arrange) => {
        setNotes(note('plain', 0, 2));
        arrange();

        await playWindows(0, 1);

        expect(scheduleAutomatedNote).not.toHaveBeenCalled();
        expect(vi.mocked(scheduleNote).mock.calls).toEqual([
            [graph.ctx, graph.strip.gainNode, 69, 0, 1, 127, getSynthParamsFromDevices([synthDevice()]), undefined, 1],
        ]);
    });
});
