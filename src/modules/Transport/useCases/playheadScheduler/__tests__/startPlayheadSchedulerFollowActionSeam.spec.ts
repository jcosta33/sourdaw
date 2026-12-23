import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { createTrack } from '#/modules/Arrangement/useCases';
import { processYeastMidi } from '#/modules/Yeast/useCases';

import { defaultTransportState } from '../../../models/TransportState';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { playheadWrapCountRef } from '../../../stores/playheadWrapCountRef';
import { liveMidiProcessor } from '../../scheduling/liveMidiProcessor';
import { metronomeSchedulingState } from '../../scheduling/metronomeSchedulingState';
import { notePanicParticipants } from '../../transportControls/notePanicParticipants';
import { disposePlayheadScheduler } from '../disposePlayheadScheduler';
import { schedulerSession } from '../schedulerSession';
import { startPlayheadScheduler } from '../startPlayheadScheduler';
import { stopPlayheadScheduler } from '../stopPlayheadScheduler';

/**
 * #6369: clip follow actions must apply throughout an early loop handover
 * (`pendingSeam` active and crossing `pendingSeam.seamAudioTime`) on a 48 kHz
 * AudioContext clock at 10 s, 120 BPM, metronome off.
 */

const SAMPLE_RATE = 48_000;
const ANCHOR_SECONDS = 10;

const transportStoreState: { value: typeof defaultTransportState | null } = { value: null };
const tempoMapStoreState: { value: { changes: unknown[] } | null } = { value: { changes: [] } };
const trackStoreState: { value: { tracks: ReturnType<typeof createTrack>[] } | null } = { value: { tracks: [] } };
const midiStoreState: {
    value: {
        notesByClipId: Record<string, unknown[]>;
        ccByClipId: Record<string, unknown[]>;
        pitchBendByClipId: Record<string, unknown[]>;
        probabilitySeed: number;
    } | null;
} = { value: null };
const ctxTime = { now: ANCHOR_SECONDS };

const noop = () => {};
const audioContextStub = {
    sampleRate: SAMPLE_RATE,
    get currentTime() {
        return ctxTime.now;
    },
    createGain: () => ({
        connect: noop,
        gain: { value: 1, cancelScheduledValues: noop, cancelAndHoldAtTime: noop, setValueAtTime: noop, linearRampToValueAtTime: noop },
    }),
};

const controllerEvents = vi.hoisted(() => [] as string[]);
const grandBouleControls = vi.hoisted(() => ({
    noteOn: vi.fn<(note: number, vel: number, channel?: number, frame?: number) => void>(),
    noteOff: vi.fn<(note: number, channel?: number, frame?: number) => void>(),
    noteExpression: vi.fn(),
    setSustain: vi.fn<(position: number, frame?: number, stored?: boolean) => void>((position, frame, stored) => {
        controllerEvents.push(`sustain:${position}:${frame ?? 'now'}:${stored === true ? 'stored' : 'live'}`);
    }),
    setSostenuto: vi.fn(),
    setUnaCorda: vi.fn(),
    discardStoredPedals: vi.fn(() => {
        controllerEvents.push('discard');
    }),
}));

const trackStripStub = {
    gainNode: {},
    deviceNodes: [] as unknown[],
    preFaderTap: { connect: () => {} },
};

const loggedError = vi.hoisted(() => vi.fn());
vi.mock('#/infra/logger/appLogger', () => ({ logger: { error: loggedError, warn: vi.fn(), info: vi.fn() } }));
vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    captureProjectRootIdentity: vi.fn<typeof import('#/modules/CrdtDocument/useCases').captureProjectRootIdentity>(
        () => 'root-identity'
    ),
}));
vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    appendClipToTrack: vi.fn<typeof import('#/modules/Arrangement/stores').appendClipToTrack>(),
    clipSelectionStore: { value: null },
    resolveEligibleClipWriteTarget: vi.fn<typeof import('#/modules/Arrangement/stores').resolveEligibleClipWriteTarget>(
        () => ({ status: 'ineligible' })
    ),
    updateClipInStore: vi.fn(() => false),
    adjustmentLayerStore: { value: null },
    gainEnvelopeStore: { value: null },
    getTrackEligibility: vi.fn(),
    markerStore: { value: null },
    vcaGroupStore: { value: null },
    warpStateStore: { value: null },
    trackStore: {
        subscribe: () => () => {},
        get value() {
            return trackStoreState.value;
        },
    },
    takeLaneStore: { value: { lanes: [] } },
    activeRecordingRef: { current: [] },
    getGainEnvelopeSeries: () => null,
    persistDeviceParam: vi.fn(),
    resolveEligibleDeviceWriteTarget: vi.fn(),
}));
vi.mock('#/modules/MIDI/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/stores')>()),
    midiStore: {
        get value() {
            return midiStoreState.value;
        },
    },
}));
vi.mock('#/modules/MIDI/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/useCases')>()),
    resetMidiState: vi.fn(),
}));
vi.mock('../../../stores/transportStore', () => ({
    transportStore: {
        get value() {
            return transportStoreState.value;
        },
        set: (next: typeof defaultTransportState | null) => {
            transportStoreState.value = next;
        },
    },
}));
vi.mock('../../../stores/tempoMapStore', () => ({
    tempoMapStore: { get value() { return tempoMapStoreState.value; } },
}));
vi.mock('../../../stores/timeSignatureMapStore', () => ({ timeSignatureMapStore: { value: { changes: [] } } }));
vi.mock('#/modules/Toaster/stores', () => ({ toasterStore: { value: null } }));
vi.mock('#/modules/Automation/stores', () => ({ modulationStore: { value: null }, automationStore: { value: null } }));
vi.mock('#/modules/Automation/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/useCases')>()),
    applyModulation: vi.fn(),
    applyModulationToEngine: vi.fn(),
    getAutomationValueAtBeat: vi.fn(() => null),
    isRecordingAutomation: vi.fn(() => false),
    startAutomationRecording: vi.fn(),
    stopAutomationRecording: vi.fn(),
}));
vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    collaborationAssetTransfer: { read: () => ({ isSessionActive: () => false, current: () => null }) },
    takeOwnsRecordingRoot: vi.fn(() => true),
    observeRecordingPassEntry: vi.fn(),
    getSynthParamsForTrack: () => ({}),
}));

type SourceRecord = {
    bufferId: string;
    startWhen: number;
    requestedAt: number;
    stops: Array<{ when: number; requestedAt: number }>;
};

const sourceRecords = vi.hoisted(() => [] as SourceRecord[]);
const buffers = vi.hoisted(() => new Map<string, AudioBuffer>());
const scheduleNoteSpy = vi.hoisted(() => vi.fn());
const stopAllScheduledSpy = vi.hoisted(() => vi.fn());

function createSource() {
    const record: SourceRecord = { bufferId: '', startWhen: 0, requestedAt: 0, stops: [] };
    let started = false;
    const source = {
        buffer: null as AudioBuffer | null,
        playbackRate: { value: 1 },
        fadeGainNode: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start(when: number) {
            started = true;
            record.bufferId = [...buffers].find(([, buffer]) => buffer === source.buffer)?.[0] ?? 'unknown';
            record.startWhen = when;
            record.requestedAt = ctxTime.now;
            sourceRecords.push(record);
        },
        stop(when = ctxTime.now) {
            if (started) {
                record.stops.push({ when: Math.max(when, ctxTime.now), requestedAt: ctxTime.now });
            }
        },
        onended: null,
    };
    return source;
}

const synthVoices = vi.hoisted(() => ({
    getDrumKitDefByIndex: () => null,
    scheduleDrumKitNote: vi.fn(),
    scheduleKitNote: vi.fn(),
    scheduleNote: scheduleNoteSpy,
    getSynthParamsFromDevices: vi.fn(() => ({})),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    builtinSynthVoice: { read: () => synthVoices },
    createNativeRecordingCaptureClock: () => ({ last: null, read: () => ({ carrier: 'browser' as const }) }),
    takesCarriedNativeNotes: vi.fn(() => false),
    getAudioContext: () => audioContextStub,
    getCurrentTime: () => ctxTime.now,
    scheduleClick: vi.fn(),
    getCompensationDelay: () => 0,
    getDefaultBendRangeSemitones: () => 48,
    getNoteExpressionDimensions: () => [],
    getDrumKitByIndex: () => null,
    ensureTrackStrip: () => trackStripStub,
    getTrackStrip: () => trackStripStub,
    AudioEngineToken: { setTransportInfo: vi.fn(), beginAudioPreviewIntent: () => ({ release: vi.fn() }) },
    readAudioEngine: () => ({ setTransportInfo: vi.fn(), beginAudioPreviewIntent: () => ({ release: vi.fn() }) }),
    repositionNativeLiveGraphSession: () => Promise.resolve(false),
    stopNativeLiveGraphSession: () => Promise.resolve(false),
    stopAllScheduled: stopAllScheduledSpy,
    scheduleAdjustmentLayers: vi.fn(),
    cancelTrackAutomationRamps: vi.fn(),
    refreshSidechainAlignment: vi.fn(),
    ensureBusStrip: vi.fn(),
    getEngineState: vi.fn(),
    createBufferSource: createSource,
    getCachedAudioBuffer: ({ bufferId }: { bufferId: string }) => buffers.get(bufferId) ?? null,
    readNativeEnginePlayheadSeconds: (): number | null => null,
    isDeviceCarriedByNativeSession: () => false,
    sendNativeLiveMidiControl: () => Promise.resolve(true),
    sendNativeLiveMidiNote: () => Promise.resolve(true),
}));

vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    isFaustInstrumentModule: () => false,
}));
vi.mock('#/modules/Yeast/useCases', () => ({
    hydrateYeastCrdtProjection: vi.fn(),
    processYeastMidi: vi.fn(),
    getYeastSchedulingLookahead: () => ({ earlyBeats: 0, lateBeats: 0 }),
}));

const settleGeneratedNotes = async () => {};
liveMidiProcessor.configure({ processBlock: processYeastMidi, readRackProcessors: () => [] });

type SchedulerWorkerHarness = { onmessage: ((event: { data: unknown }) => void) | null };
let workerHarness: SchedulerWorkerHarness | null = null;
let tickSequence = 0;

async function tickAt(audioTimeSeconds: number, options?: { expectStopped?: boolean }): Promise<void> {
    ctxTime.now = audioTimeSeconds;
    const receivedAtMs = performance.timeOrigin + performance.now();
    if (!workerHarness?.onmessage) {
        throw new Error('The real scheduler must have installed its worker callback');
    }
    workerHarness.onmessage({
        data: {
            type: 'tick',
            generation: schedulerSession.generation,
            sequence: ++tickSequence,
            scheduledAtMs: receivedAtMs - 2,
            sentAtMs: receivedAtMs,
        },
    });
    await vi.waitFor(
        () => {
            expect(schedulerSession.tickInFlight).toBe(false);
            if (!options?.expectStopped) {
                expect(playheadClockRef.audioTimeSeconds).toBe(audioTimeSeconds);
            }
            expect(loggedError).not.toHaveBeenCalled();
        },
        { interval: 1 }
    );
}

const createClipBase = (id: string, trackId: string, startBeat: number, endBeat: number) => ({
    id,
    trackId,
    name: id,
    startBeat,
    endBeat,
    fadeInBeats: 0,
    fadeOutBeats: 0,
    gain: 1,
    locked: false,
    muted: false,
});

function makeAudioClip(
    id: string,
    trackId: string,
    bufferId: string,
    startBeat: number,
    endBeat: number,
    followAction?: 'stop' | 'play_next'
) {
    return {
        ...createClipBase(id, trackId, startBeat, endBeat),
        type: 'audio' as const,
        audioBufferId: bufferId,
        audioOffsetSeconds: 0.375,
        color: '#abcdef',
        ...(followAction ? { followAction } : {}),
    };
}

function makeMidiClip(
    id: string,
    trackId: string,
    startBeat: number,
    endBeat: number,
    followAction?: 'stop' | 'play_next'
) {
    return {
        ...createClipBase(id, trackId, startBeat, endBeat),
        type: 'midi' as const,
        color: '#fedcba',
        ...(followAction ? { followAction } : {}),
    };
}

function startTransport(loopStart: number, loopEnd: number, tempo = 120) {
    transportStoreState.value = {
        ...defaultTransportState,
        isPlaying: true,
        tempo,
        playheadPosition: loopStart,
        isLooping: true,
        loopStart,
        loopEnd,
        metronomeEnabled: false,
    };
    const onStopRequested = vi.fn(() => {
        if (transportStoreState.value) {
            transportStoreState.value = { ...transportStoreState.value, isPlaying: false };
        }
        stopPlayheadScheduler();
    });
    schedulerSession.onStopRequested = onStopRequested;
    startPlayheadScheduler();
    return { onStopRequested };
}

beforeEach(() => {
    fillActionDispatchRegisteredPorts();
    vi.clearAllMocks();
    vi.mocked(processYeastMidi).mockImplementation(async (block) => [...block.events]);
    disposePlayheadScheduler();
    sourceRecords.length = 0;
    controllerEvents.length = 0;
    buffers.clear();
    trackStripStub.deviceNodes = [];
    ctxTime.now = ANCHOR_SECONDS;
    tickSequence = 0;
    workerHarness = null;
    tempoMapStoreState.value = { changes: [] };
    trackStoreState.value = { tracks: [] };
    midiStoreState.value = { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {}, probabilitySeed: 1 };
    metronomeSchedulingState.lastBeat = -1;
    metronomeSchedulingState.firedClickTimes.clear();
    playheadWrapCountRef.current = 0;
    notePanicParticipants.configure({ settleGeneratedNotes, voiceReleases: [] });
    vi.stubGlobal(
        'Worker',
        class {
            onmessage: ((event: { data: unknown }) => void) | null = null;
            constructor() {
                const readCallback = () => this.onmessage;
                workerHarness = {
                    get onmessage() {
                        return readCallback();
                    },
                };
            }
            postMessage = vi.fn();
            terminate = vi.fn();
            addEventListener = vi.fn();
            removeEventListener = vi.fn();
        }
    );
});

afterEach(() => {
    disposePlayheadScheduler();
    vi.unstubAllGlobals();
});

const seedAudioTrack = (id: string, clips: ReturnType<typeof makeAudioClip>[], bufferIds = ['buf-1']) => {
    for (const bufferId of bufferIds) {
        buffers.set(bufferId, { duration: 16, sampleRate: SAMPLE_RATE } as AudioBuffer);
    }
    const track = createTrack({ id, name: 'audio', kind: 'audio', withoutDefaultDevice: true });
    track.clips = clips;
    trackStoreState.value = { tracks: [track] };
    return track;
};

const seedMidiTrack = (
    clips: ReturnType<typeof makeMidiClip>[],
    notesByClipId: Record<string, unknown[]>,
    ccByClipId: Record<string, unknown[]> = {}
) => {
    const track = createTrack({ id: 'm1', name: 'midi', kind: 'midi', withoutDefaultDevice: true });
    track.devices = [{ id: 'piano', name: 'Grand Boule', type: 'grand-boule', category: 'instrument', enabled: true, params: {} }];
    trackStripStub.deviceNodes = [{ deviceId: 'piano', grandBouleControls }];
    track.clips = clips;
    midiStoreState.value = { notesByClipId, ccByClipId, pitchBendByClipId: {}, probabilitySeed: 1 };
    trackStoreState.value = { tracks: [track] };
    return track;
};

describe('playhead scheduler follow actions during early loop handover (#6369)', () => {
    it.each([0.25, 4])('stops on clip followAction=stop inside loop [0, %s)', async (loopEnd) => {
        const track = seedAudioTrack('t1', [makeAudioClip('c1', 't1', 'buf-1', 0, loopEnd)]);
        const { onStopRequested } = startTransport(0, loopEnd);
        await tickAt(10);
        const activeBeforeEdit = sourceRecords.filter((record) => record.bufferId === 'buf-1');
        const futureStartsBeforeEdit = activeBeforeEdit.filter((record) => record.startWhen > 10.05);
        if (loopEnd === 0.25) {
            expect(futureStartsBeforeEdit.length).toBeGreaterThan(0);
        } else {
            expect(activeBeforeEdit.length).toBeGreaterThan(0);
        }
        track.clips = [
            makeAudioClip('c1', 't1', 'buf-1', 0, 0.09, 'stop'),
            makeAudioClip('c2', 't1', 'buf-1', 0.15, 0.2),
        ];
        await tickAt(10.025);
        await tickAt(10.05, { expectStopped: true });
        expect(onStopRequested).toHaveBeenCalledOnce();
        expect(transportStoreState.value?.isPlaying).toBe(false);
        expect(schedulerSession.pendingSeam).toBeNull();
        const retired = loopEnd === 0.25 ? futureStartsBeforeEdit : activeBeforeEdit;
        for (const source of retired) {
            expect(source.stops.some((stop) => stop.requestedAt <= 10.05)).toBe(true);
        }
    });

    it.each([0.25, 4])('jumps on clip followAction=play_next inside loop [0, %s)', async (loopEnd) => {
        const track = seedAudioTrack('t1', [makeAudioClip('c1', 't1', 'buf-1', 0, loopEnd)], ['buf-1', 'buf-2']);
        startTransport(0, loopEnd);
        await tickAt(10);
        const futureStartsBeforeStop = sourceRecords.filter((record) => record.bufferId === 'buf-1');
        expect(futureStartsBeforeStop.length).toBeGreaterThan(0);
        track.clips = [
            makeAudioClip('c1', 't1', 'buf-1', 0, 0.09, 'play_next'),
            makeAudioClip('c2', 't1', 'buf-2', 0.15, 0.2),
        ];
        await tickAt(10.025);
        await tickAt(10.05);
        expect(playheadClockRef.beat).toBeCloseTo(0.15, 6);
        expect(playheadWrapCountRef.current).toBe(0);
        for (const source of futureStartsBeforeStop) {
            expect(source.stops.some((stop) => stop.when <= 10.05 && stop.requestedAt <= 10.05)).toBe(true);
        }
        const clip2Start = sourceRecords.find((record) => record.bufferId === 'buf-2' && record.requestedAt === 10.05);
        expect(clip2Start?.startWhen).toBeCloseTo(10.05, 6);
        if (loopEnd === 0.25) {
            expect(schedulerSession.pendingSeam?.seamAudioTime).toBeCloseTo(10.1, 6);
            expect(schedulerSession.pendingSeam?.anchorPosition).toBeCloseTo(0.15, 6);
        }
    });

    it('triggers dying-pass tail followAction=stop when crossing pendingSeam.seamAudioTime', async () => {
        const track = seedAudioTrack('t1', [makeAudioClip('c1', 't1', 'buf-1', 0, 0.25)]);
        const { onStopRequested } = startTransport(0, 0.25);
        await tickAt(10);
        await tickAt(10.1);
        track.clips = [makeAudioClip('c1', 't1', 'buf-1', 0, 0.22, 'stop')];
        await tickAt(10.13, { expectStopped: true });
        expect(onStopRequested).toHaveBeenCalledOnce();
        expect(transportStoreState.value?.isPlaying).toBe(false);
    });

    it('triggers dying-pass tail followAction=play_next when crossing pendingSeam.seamAudioTime', async () => {
        const track = seedAudioTrack('t1', [makeAudioClip('c1', 't1', 'buf-1', 0, 0.25)], ['buf-1', 'buf-2']);
        startTransport(0, 0.25);
        await tickAt(10);
        await tickAt(10.1);
        track.clips = [
            makeAudioClip('c1', 't1', 'buf-1', 0, 0.22, 'play_next'),
            makeAudioClip('c2', 't1', 'buf-2', 0.23, 0.25),
        ];
        await tickAt(10.13);
        expect(playheadClockRef.beat).toBeCloseTo(0.23, 6);
        expect(playheadWrapCountRef.current).toBe(1);
    });

    it('triggers incoming-pass followAction=play_next and increments wrap count when crossing seam', async () => {
        const track = seedAudioTrack('t1', [makeAudioClip('c1', 't1', 'buf-1', 0, 0.005)], ['buf-1', 'buf-2']);
        const { onStopRequested } = startTransport(0, 0.25);
        await tickAt(10);
        await tickAt(10.1);
        expect(onStopRequested).not.toHaveBeenCalled();
        track.clips = [
            makeAudioClip('c1', 't1', 'buf-1', 0, 0.005, 'play_next'),
            makeAudioClip('c2', 't1', 'buf-2', 0.15, 0.2),
        ];
        await tickAt(10.13);
        expect(playheadClockRef.beat).toBeCloseTo(0.15, 6);
        expect(playheadWrapCountRef.current).toBe(1);
    });

    it('does not spuriously trigger a clip ending at non-zero loopStart when crossing seam', async () => {
        seedAudioTrack('t1', [
            makeAudioClip('before', 't1', 'buf-1', 0, 4, 'stop'),
            makeAudioClip('inside', 't1', 'buf-1', 4, 4.25),
        ]);
        const { onStopRequested } = startTransport(4, 4.25);
        await tickAt(10);
        await tickAt(10.1);
        await tickAt(10.13);
        expect(onStopRequested).not.toHaveBeenCalled();
        expect(transportStoreState.value.isPlaying).toBe(true);
        expect(playheadWrapCountRef.current).toBe(1);
    });

    it('does not schedule MIDI notes past loopEnd and restores stored controllers on play_next jump', async () => {
        const track = seedMidiTrack(
            [makeMidiClip('mc1', 'm1', 0, 0.25)],
            {
                mc1: [
                    { id: 'n1', pitch: 60, startBeat: 0.02, duration: 0.05, velocity: 100, probability: 100 },
                    { id: 'n-after', pitch: 72, startBeat: 0.3, duration: 0.05, velocity: 100, probability: 100 },
                ],
            },
            { mc1: [{ id: 'cc1', controller: 64, value: 127, beat: 0.01 }] }
        );
        startTransport(0, 0.25);
        await tickAt(10);
        controllerEvents.length = 0;
        grandBouleControls.noteOn.mockClear();
        track.clips = [makeMidiClip('mc1', 'm1', 0, 0.09, 'play_next'), makeMidiClip('mc2', 'm1', 0.15, 0.4)];
        midiStoreState.value!.notesByClipId.mc2 = [
            { id: 'n-in-loop', pitch: 64, startBeat: 0.01, duration: 0.04, velocity: 100, probability: 100 },
            { id: 'n-past-loop', pitch: 76, startBeat: 0.13, duration: 0.05, velocity: 100, probability: 100 },
        ];
        await tickAt(10.025);
        await tickAt(10.05);
        expect(playheadClockRef.beat).toBeCloseTo(0.15, 6);
        const scheduledPitches = grandBouleControls.noteOn.mock.calls.map((call) => call[0]);
        expect(scheduledPitches).not.toContain(72);
        expect(scheduledPitches).not.toContain(76);
        expect(scheduledPitches).toContain(64);
        const discardIndex = controllerEvents.indexOf('discard');
        expect(discardIndex).toBeGreaterThanOrEqual(0);
        expect(
            controllerEvents.slice(discardIndex + 1).some((event) => event.startsWith('sustain:') && event.endsWith(':stored'))
        ).toBe(true);
    });

    it('preserves completedSeam across a mid-playback tempo edit crossing seamAudioTime', async () => {
        const track = seedAudioTrack('t1', [
            makeAudioClip('before', 't1', 'buf-1', 0, 4, 'stop'),
            makeAudioClip('inside', 't1', 'buf-1', 4, 4.25),
        ]);
        const { onStopRequested } = startTransport(4, 4.25);
        await tickAt(10);
        await tickAt(10.1);
        transportStoreState.value = { ...transportStoreState.value!, tempo: 125 };
        await tickAt(10.13);
        expect(onStopRequested).not.toHaveBeenCalled();
        expect(transportStoreState.value.isPlaying).toBe(true);

        track.clips = [
            makeAudioClip('before', 't1', 'buf-1', 0, 4, 'stop'),
            makeAudioClip('tail', 't1', 'buf-1', 4, 4.22, 'stop'),
        ];
        await tickAt(10.22);
        transportStoreState.value = { ...transportStoreState.value, tempo: 130 };
        await tickAt(10.25, { expectStopped: true });
        expect(onStopRequested).toHaveBeenCalledOnce();
    });

    it('refreshes currentTempo and lookAheadBeats on play_next jump across tempo change', async () => {
        tempoMapStoreState.value = {
            changes: [
                { id: 't0', beat: 0, tempo: 240, curve: 'instant' },
                { id: 't2', beat: 2, tempo: 60, curve: 'instant' },
            ],
        };
        seedMidiTrack(
            [makeMidiClip('mc1', 'm1', 0, 0.5, 'play_next'), makeMidiClip('mc2', 'm1', 3.7, 4.2)],
            {
                mc1: [{ id: 'n1', pitch: 60, startBeat: 0.05, duration: 0.05, velocity: 100, probability: 100 }],
                mc2: [
                    { id: 'n-in', pitch: 64, startBeat: 0.02, duration: 0.05, velocity: 100, probability: 100 },
                    { id: 'n-past', pitch: 76, startBeat: 0.35, duration: 0.05, velocity: 100, probability: 100 },
                ],
            }
        );
        startTransport(0, 4, 240);
        await tickAt(10);
        grandBouleControls.noteOn.mockClear();
        await tickAt(10.13);
        expect(playheadClockRef.beat).toBeCloseTo(3.7, 6);
        const pitches = grandBouleControls.noteOn.mock.calls.map((call) => call[0]);
        expect(pitches).not.toContain(76);
        expect(pitches).toContain(64);
    });
});
