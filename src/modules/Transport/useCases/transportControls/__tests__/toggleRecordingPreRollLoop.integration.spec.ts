import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { takeLaneStore, trackStore, type Clip, type Track } from '#/modules/Arrangement/stores';
import {
    getArrangementHandlers,
    resolveClipsWithComping,
    stageRecordingTake,
    stopRecording,
} from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { getTempoAtBeat, secondsBetweenBeats, type TempoChange } from '../../../models/TempoMap';
import { defaultTransportState } from '../../../models/TransportState';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { tempoMapStore } from '../../../stores/tempoMapStore';
import { timeSignatureMapStore } from '../../../stores/timeSignatureMapStore';
import { transportStore } from '../../../stores/transportStore';
import { recordingLifecycle } from '../recordingLifecycle';
import { resolveRollStartBeat } from '../resolveRollStartBeat';
import { toggleRecording } from '../toggleRecording';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

type TestRecordingResult =
    | { kind: 'completed'; buffer: AudioBuffer; sampleZeroContextFrame: number; sampleRate: number }
    | { kind: 'failed'; reason: string };

type StartAudioRecording = (trackId: string, callback: (result: TestRecordingResult) => void) => Promise<boolean>;

function createTestAudioBuffer(numberOfChannels: number, length: number, sampleRate: number): AudioBuffer {
    const channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
    return {
        length,
        numberOfChannels,
        sampleRate,
        duration: length / sampleRate,
        getChannelData: (channel: number) => {
            const data = channels[channel];
            if (!data) {
                throw new RangeError(`Channel index ${channel} out of bounds`);
            }
            return data;
        },
        copyFromChannel: (destination: Float32Array, channelNumber: number, bufferOffset = 0) => {
            const data = channels[channelNumber];
            if (!data) {
                throw new RangeError(`Channel index ${channelNumber} out of bounds`);
            }
            destination.set(data.subarray(bufferOffset, bufferOffset + destination.length));
        },
        copyToChannel: (source: Float32Array, channelNumber: number, bufferOffset = 0) => {
            const data = channels[channelNumber];
            if (!data) {
                throw new RangeError(`Channel index ${channelNumber} out of bounds`);
            }
            data.set(source, bufferOffset);
        },
    };
}

/**
 * Build a real-shaped PCM capture buffer whose samples encode their exact
 * capture time in seconds (`originSeconds + frame / sampleRate`), making any
 * leftover pre-roll or mis-aligned offset immediately observable.
 */
function createMarkedCaptureBuffer(durationSeconds: number, originSeconds: number, sampleRate = 48_000): AudioBuffer {
    const length = Math.round(durationSeconds * sampleRate);
    const buffer = createTestAudioBuffer(1, length, sampleRate);
    const channel = buffer.getChannelData(0);
    for (let frame = 0; frame < length; frame++) {
        channel[frame] = originSeconds + frame / sampleRate;
    }
    return buffer;
}

const mocks = vi.hoisted(() => ({
    audioClock: {
        currentTime: 0,
        baseLatency: 0.02,
        outputLatency: 0,
        createBuffer: (numberOfChannels: number, length: number, sampleRate: number) =>
            createTestAudioBuffer(numberOfChannels, length, sampleRate),
    },
    cachedBuffers: new Map<string, AudioBuffer>(),
    cacheAudioBuffer: vi.fn<(entry: { buffer: AudioBuffer; bufferId: string }) => void>(),
    startAudioRecording: vi.fn<StartAudioRecording>(),
    startPlayback: vi.fn<(onRoll?: (contextSeconds: number, beat: number) => void) => Promise<void>>(async (onRoll) => {
        // This controlled roll starts immediately at the two-bar pre-roll head.
        onRoll?.(0, 4);
    }),
}));

// The capture and the roll are the hardware's; everything the take becomes —
// the recorder, the passes, the commit, the comp — is production code. The
// Arrangement handler graph imports this barrel too, so the real module is
// spread and only the recording collaborators are replaced.
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioContext: () => mocks.audioClock,
    cacheAudioBuffer: mocks.cacheAudioBuffer,
    startAudioRecording: mocks.startAudioRecording,
    stopAudioRecording: vi.fn(() => Promise.resolve()),
    prepareAudioRecording: vi.fn(() => Promise.resolve(true)),
    armPreparedAudioRecordingStart: vi.fn(() => true),
    releasePreparedAudioRecording: vi.fn(),
    getCompensationDelay: () => 0,
}));
vi.mock('../startPlayback', () => ({
    startPlayback: async (onRoll?: (contextSeconds: number, beat: number) => void) => {
        await mocks.startPlayback(onRoll);
        playheadClockRef.beat = resolveRollStartBeat(transportStore.value!, timeSignatureMapStore.value?.changes ?? []);
        playheadClockRef.audioTimeSeconds = mocks.audioClock.currentTime;
    },
}));
vi.mock('../../ensureTrackStrips', () => ({
    ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [], hostedEffectActivations: [] })),
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

const TRACK_ID = 'track-audio';
const RECORD_POINT_BEAT = 12;
const LOOP_START_BEAT = 8;
const LOOP_END_BEAT = 16;
const TEMPO_BPM = 120;
/** Two bars of 4/4 pre-roll before beat 12 roll in from beat 4; 20 ms of latency precedes that. */
const MEDIA_ORIGIN_SECONDS = secondsBetweenBeats([], 0, 4, TEMPO_BPM) - 0.02;

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

/** Field-identical replica of Arrangement's TrackDummy fixture, as other
 *  modules' specs keep their own copy rather than deep-importing a foreign
 *  `__tests__` helper. */
function armedAudioTrack(): Track {
    return {
        id: TRACK_ID,
        name: 'Audio',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: true,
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
    };
}

function recordedClip(): Clip {
    const clip = trackStore.value?.tracks[0]?.clips[0];
    if (!clip) {
        throw new Error('Expected the committed recording clip');
    }
    return clip;
}

function cachedBufferForRecordedClip(): AudioBuffer {
    const bufferId = recordedClip().audioBufferId;
    if (!bufferId) {
        throw new Error('Expected the committed recording clip to reference a cached buffer');
    }
    const buffer = mocks.cachedBuffers.get(bufferId);
    if (!buffer) {
        throw new Error(`Expected cached buffer ${bufferId}`);
    }
    return buffer;
}

/** The capture position the track sounds at timeline `beat`, or null where nothing plays. */
function soundingAt(beat: number): number | null {
    const fragment = resolveClipsWithComping(TRACK_ID, trackStore.value?.tracks[0]?.clips ?? []).find(
        (candidate) => candidate.startBeat <= beat && beat < candidate.endBeat
    );
    if (!fragment) {
        return null;
    }
    const position = beat - fragment.startBeat + (fragment.audioOffsetBeats ?? 0);
    return position < 0 ? null : position;
}

/**
 * Loop [8,16) recorded from beat 12 with two bars of pre-roll: the capture
 * opens at the roll start, the recorder opens the clip on the record point, and
 * the playhead scheduler stages one pass at each of two wraps exactly as it
 * mints them. The capture runs to beat 24.
 */
async function recordLoopWithPreRoll(): Promise<void> {
    toggleRecording();
    await vi.waitFor(() => expect(mocks.startPlayback).toHaveBeenCalledOnce());
    const provisional = recordedClip();
    expect(provisional.startBeat).toBe(RECORD_POINT_BEAT);
    for (const [name, sourceOffsetBeats] of [
        ['Take 2', 0],
        ['Take 3', 4],
    ] as const) {
        stageRecordingTake({
            trackId: TRACK_ID,
            clipId: provisional.id,
            name,
            startBeat: LOOP_START_BEAT,
            endBeat: LOOP_END_BEAT,
            sourceOffsetBeats,
        });
    }
    const finishCapture = mocks.startAudioRecording.mock.calls[0]?.[1];
    if (!finishCapture) {
        throw new Error('Expected the recording callback to be registered');
    }
    finishCapture({
        kind: 'completed',
        buffer: createMarkedCaptureBuffer(
            secondsBetweenBeats([], 0, 24, TEMPO_BPM) - MEDIA_ORIGIN_SECONDS,
            MEDIA_ORIGIN_SECONDS
        ),
        sampleZeroContextFrame: 0,
        sampleRate: 48_000,
    });
    await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
    flushAutomergeStorageWrites();
}

async function comp(takeName: string): Promise<void> {
    const take = takeLaneStore.value?.lanes[0]?.takes.find((candidate) => candidate.name === takeName);
    if (!take) {
        throw new Error(`Expected the ${takeName} pass`);
    }
    await executeAppAction({
        type: 'setCompRegion',
        payload: { trackId: TRACK_ID, takeId: take.id, startBeat: LOOP_START_BEAT, endBeat: LOOP_END_BEAT },
    });
    flushAutomergeStorageWrites();
}

function openRecordingProject(): void {
    fillAudioEngineToken();
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('pre-roll loop recording integration');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    clearHandlerRegistry();
    registerHandlerMap(getArrangementHandlers());
    clearUndoHistory();
    resetActionReplayAuthority();
    setActionHistoryMetadataPort(noActionHistoryMetadataPort);
    vi.clearAllMocks();
    mocks.audioClock.currentTime = 0;
    mocks.audioClock.baseLatency = 0.02;
    mocks.audioClock.outputLatency = 0;
    mocks.cachedBuffers.clear();
    mocks.cacheAudioBuffer.mockImplementation(({ bufferId, buffer }) => {
        mocks.cachedBuffers.set(bufferId, buffer);
    });
    mocks.startAudioRecording.mockResolvedValue(true);
    mocks.startPlayback.mockImplementation(async (onRoll) => {
        onRoll?.(
            mocks.audioClock.currentTime,
            resolveRollStartBeat(transportStore.value!, timeSignatureMapStore.value?.changes ?? [])
        );
    });
    tempoMapStore.set({ changes: [] });
    timeSignatureMapStore.set({ changes: [] });
    transportStore.set({
        ...defaultTransportState,
        tempo: TEMPO_BPM,
        playheadPosition: RECORD_POINT_BEAT,
        isLooping: true,
        loopStart: LOOP_START_BEAT,
        loopEnd: LOOP_END_BEAT,
        preRollEnabled: true,
        preRollBars: 2,
        countInEnabled: false,
    });
    trackStore.set({
        tracks: [armedAudioTrack()],
        selectedTrackId: TRACK_ID,
        ghostClips: [],
    });
    takeLaneStore.set({ lanes: [] });
    recordingLifecycle.cancelPendingRecordingStart();
    flushAutomergeStorageWrites();
}

function closeRecordingProject(): void {
    recordingLifecycle.cancelPendingRecordingStart();
    clearHandlerRegistry();
    clearUndoHistory();
    resetActionReplayAuthority();
    tempoMapStore.set({ changes: [] });
    transportStore.set(defaultTransportState);
    trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    takeLaneStore.set({ lanes: [] });
    flushAutomergeStorageWrites();
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
}

describe('a loop recording begun inside the loop with pre-roll', () => {
    beforeEach(openRecordingProject);
    afterEach(closeRecordingProject);

    it('opens the clip at the loop start with leading silence until the record point', async () => {
        await recordLoopWithPreRoll();

        expect(recordedClip().startBeat).toBe(LOOP_START_BEAT);
        expect(recordedClip().audioOffsetBeats).toBeCloseTo(-4, 9);
        expect(soundingAt(LOOP_START_BEAT)).toBeNull();
        expect(soundingAt(11.99)).toBeNull();
        const cached = cachedBufferForRecordedClip();
        expect(cached.getChannelData(0)[0]).toBeCloseTo(secondsBetweenBeats([], 0, RECORD_POINT_BEAT, TEMPO_BPM), 5);
    });

    it('lands the record-point downbeat on its beat', async () => {
        await recordLoopWithPreRoll();

        expect(soundingAt(RECORD_POINT_BEAT)).toBeCloseTo(0, 9);
        expect(soundingAt(20)).toBeCloseTo(8, 9);
    });

    it('plays pass 2 across the whole loop in time', async () => {
        await recordLoopWithPreRoll();
        const firstPass = takeLaneStore.value?.lanes[0]?.takes.find((candidate) => candidate.name === 'Take 2');
        const secondPass = takeLaneStore.value?.lanes[0]?.takes.find((candidate) => candidate.name === 'Take 3');
        expect(firstPass?.passDepthSeconds).toBeCloseTo(0, 9);
        expect(secondPass?.passDepthSeconds).toBeCloseTo(2, 9);

        await comp('Take 3');

        // Pass 2 was played over the second lap, beats 16–24 of the song (4–12 beats into the trimmed buffer).
        expect(soundingAt(LOOP_START_BEAT)).toBeCloseTo(4, 9);
        expect(soundingAt(RECORD_POINT_BEAT)).toBeCloseTo(8, 9);
        expect(soundingAt(15.5)).toBeCloseTo(11.5, 9);
    });

    it('plays pass 1 from the record-point downbeat only', async () => {
        await recordLoopWithPreRoll();
        await comp('Take 2');

        expect(soundingAt(LOOP_START_BEAT)).toBeNull();
        expect(soundingAt(RECORD_POINT_BEAT)).toBeCloseTo(0, 9);
    });

    it('trims pre-roll when pre-roll starts inside the loop (loop [0,16), record 12, pre-roll 1 bar)', async () => {
        transportStore.set({
            ...defaultTransportState,
            tempo: TEMPO_BPM,
            playheadPosition: 12,
            isLooping: true,
            loopStart: 0,
            loopEnd: 16,
            preRollEnabled: true,
            preRollBars: 1,
            countInEnabled: false,
        });

        toggleRecording();
        await vi.waitFor(() => expect(mocks.startPlayback).toHaveBeenCalledOnce());
        const provisional = recordedClip();
        expect(provisional.startBeat).toBe(12);
        for (const [name, sourceOffsetBeats] of [
            ['Take 2', 0],
            ['Take 3', 4],
        ] as const) {
            stageRecordingTake({
                trackId: TRACK_ID,
                clipId: provisional.id,
                name,
                startBeat: 0,
                endBeat: 16,
                sourceOffsetBeats,
            });
        }
        const finishCapture = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!finishCapture) {
            throw new Error('Expected the recording callback to be registered');
        }
        const originSeconds = secondsBetweenBeats([], 0, 8, TEMPO_BPM) - 0.02;
        finishCapture({
            kind: 'completed',
            buffer: createMarkedCaptureBuffer(secondsBetweenBeats([], 0, 24, TEMPO_BPM) - originSeconds, originSeconds),
            sampleZeroContextFrame: 0,
            sampleRate: 48_000,
        });
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        flushAutomergeStorageWrites();

        expect(recordedClip().startBeat).toBe(0);
        expect(recordedClip().audioOffsetBeats).toBeCloseTo(-12, 9);
        expect(soundingAt(0)).toBeNull();
        expect(soundingAt(8)).toBeNull();
        expect(soundingAt(11.99)).toBeNull();
        expect(soundingAt(12)).toBeCloseTo(0, 9);
        const cached = cachedBufferForRecordedClip();
        expect(cached.getChannelData(0)[0]).toBeCloseTo(secondsBetweenBeats([], 0, 12, TEMPO_BPM), 5);
    });

    it('keeps the original buffer untrimmed for a non-wrapped pre-roll take', async () => {
        transportStore.set({
            ...defaultTransportState,
            tempo: TEMPO_BPM,
            playheadPosition: RECORD_POINT_BEAT,
            isLooping: false,
            preRollEnabled: true,
            preRollBars: 2,
            countInEnabled: false,
        });

        toggleRecording();
        await vi.waitFor(() => expect(mocks.startPlayback).toHaveBeenCalledOnce());
        const finishCapture = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!finishCapture) {
            throw new Error('Expected the recording callback to be registered');
        }
        const original = createMarkedCaptureBuffer(8.02, MEDIA_ORIGIN_SECONDS);
        finishCapture({
            kind: 'completed',
            buffer: original,
            sampleZeroContextFrame: 0,
            sampleRate: 48_000,
        });
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        flushAutomergeStorageWrites();

        const cached = cachedBufferForRecordedClip();
        expect(cached).toBe(original);
        expect(cached.length).toBe(original.length);
        expect(cached.getChannelData(0)[0]).toBeCloseTo(MEDIA_ORIGIN_SECONDS, 5);
        expect(recordedClip().startBeat).toBe(RECORD_POINT_BEAT);
    });

    it('keeps the original buffer untrimmed for a loop take started at the loop start with pre-roll', async () => {
        transportStore.set({
            ...defaultTransportState,
            tempo: TEMPO_BPM,
            playheadPosition: LOOP_START_BEAT,
            isLooping: true,
            loopStart: LOOP_START_BEAT,
            loopEnd: LOOP_END_BEAT,
            preRollEnabled: true,
            preRollBars: 1,
            countInEnabled: false,
        });

        toggleRecording();
        await vi.waitFor(() => expect(mocks.startPlayback).toHaveBeenCalledOnce());
        const provisional = recordedClip();
        for (const [name, sourceOffsetBeats] of [
            ['Take 2', 0],
            ['Take 3', 8],
        ] as const) {
            stageRecordingTake({
                trackId: TRACK_ID,
                clipId: provisional.id,
                name,
                startBeat: LOOP_START_BEAT,
                endBeat: LOOP_END_BEAT,
                sourceOffsetBeats,
            });
        }
        const finishCapture = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!finishCapture) {
            throw new Error('Expected the recording callback to be registered');
        }
        const originSeconds = secondsBetweenBeats([], 0, 4, TEMPO_BPM) - 0.02;
        const original = createMarkedCaptureBuffer(12.02, originSeconds);
        finishCapture({
            kind: 'completed',
            buffer: original,
            sampleZeroContextFrame: 0,
            sampleRate: 48_000,
        });
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        flushAutomergeStorageWrites();

        const cached = cachedBufferForRecordedClip();
        expect(cached).toBe(original);
        expect(cached.length).toBe(original.length);
        expect(cached.getChannelData(0)[0]).toBeCloseTo(originSeconds, 5);
        expect(recordedClip().startBeat).toBe(LOOP_START_BEAT);
    });

    it('discards a wrapped pre-roll take shorter than its pre-roll with a warning', async () => {
        toggleRecording();
        await vi.waitFor(() => expect(mocks.startPlayback).toHaveBeenCalledOnce());
        const provisional = recordedClip();
        stageRecordingTake({
            trackId: TRACK_ID,
            clipId: provisional.id,
            name: 'Take 2',
            startBeat: LOOP_START_BEAT,
            endBeat: LOOP_END_BEAT,
            sourceOffsetBeats: 0,
        });
        const finishCapture = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!finishCapture) {
            throw new Error('Expected the recording callback to be registered');
        }
        // Pre-roll is 4.02 s; capture is only 1 s.
        finishCapture({
            kind: 'completed',
            buffer: createMarkedCaptureBuffer(1, MEDIA_ORIGIN_SECONDS),
            sampleZeroContextFrame: 0,
            sampleRate: 48_000,
        });
        await vi.waitFor(() =>
            expect(notifyUser).toHaveBeenCalledWith(
                'Recording discarded — the take was shorter than its pre-roll, so nothing audible was captured.',
                'warning'
            )
        );
        flushAutomergeStorageWrites();

        expect(trackStore.value?.tracks[0]?.clips).toHaveLength(0);
        expect(takeLaneStore.value?.lanes ?? []).toEqual([]);
        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(undoHistoryStore.value?.past).toHaveLength(0);
    });

    it('trims pre-roll from the cached buffer for loop [0,8) recorded from beat 4 with one bar of pre-roll (#9159)', async () => {
        transportStore.set({
            ...defaultTransportState,
            tempo: TEMPO_BPM,
            playheadPosition: 4,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
            preRollEnabled: true,
            preRollBars: 1,
            countInEnabled: false,
        });
        mocks.audioClock.baseLatency = 0;
        mocks.audioClock.outputLatency = 0;

        toggleRecording();
        await vi.waitFor(() => expect(mocks.startPlayback).toHaveBeenCalledOnce());
        const provisional = recordedClip();
        expect(provisional.startBeat).toBe(4);
        for (const [name, sourceOffsetBeats] of [
            ['Take 2', 0],
            ['Take 3', 4],
        ] as const) {
            stageRecordingTake({
                trackId: TRACK_ID,
                clipId: provisional.id,
                name,
                startBeat: 0,
                endBeat: 8,
                sourceOffsetBeats,
            });
        }
        const finishCapture = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!finishCapture) {
            throw new Error('Expected the recording callback to be registered');
        }
        // 1 bar pre-roll (beats 0..4 = 2 s) + pass 1 (beats 4..8 = 2 s) + pass 2 (beats 8..16 = 4 s).
        finishCapture({
            kind: 'completed',
            buffer: createMarkedCaptureBuffer(8, 0),
            sampleZeroContextFrame: 0,
            sampleRate: 48_000,
        });
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        flushAutomergeStorageWrites();

        expect(recordedClip().startBeat).toBe(0);
        expect(recordedClip().audioOffsetBeats).toBeCloseTo(-4, 9);
        expect(soundingAt(0)).toBeNull();
        expect(soundingAt(3.99)).toBeNull();
        expect(soundingAt(4)).toBeCloseTo(0, 9);
        const cached = cachedBufferForRecordedClip();
        expect(cached.getChannelData(0)[0]).toBeCloseTo(secondsBetweenBeats([], 0, 4, TEMPO_BPM), 5);

        await executeAppAction({
            type: 'setCompRegion',
            payload: {
                trackId: TRACK_ID,
                takeId: takeLaneStore.value!.lanes[0]!.takes.find((candidate) => candidate.name === 'Take 3')!.id,
                startBeat: 0,
                endBeat: 8,
            },
        });
        flushAutomergeStorageWrites();
        expect(soundingAt(0)).toBeCloseTo(4, 9);
        expect(soundingAt(2)).toBeCloseTo(6, 9);
        expect(soundingAt(3.5)).toBeCloseTo(7.5, 9);
    });

    it('keeps contextSeconds source origin and duration aligned through finalPass after trimming pre-roll', async () => {
        toggleRecording();
        await vi.waitFor(() => expect(mocks.startPlayback).toHaveBeenCalledOnce());
        const provisional = recordedClip();
        stageRecordingTake({
            trackId: TRACK_ID,
            clipId: provisional.id,
            name: 'Take 2',
            startBeat: LOOP_START_BEAT,
            endBeat: LOOP_END_BEAT,
            sourceOffsetBeats: 0,
            passEndContextSeconds: 6,
        });
        await stopRecording(9, { contextSeconds: 6.5, beatAtContextSeconds: (s) => 8 + (s - 6) * 2 }, true);
        const finishCapture = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!finishCapture) {
            throw new Error('Expected the recording callback to be registered');
        }
        // 4.02 s pre-roll + 2 s pass 1 (beats 12..16) + 0.5 s pass 2 (beats 8..9).
        finishCapture({
            kind: 'completed',
            buffer: createMarkedCaptureBuffer(6.52, MEDIA_ORIGIN_SECONDS),
            sampleZeroContextFrame: 0,
            sampleRate: 48_000,
        });
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        flushAutomergeStorageWrites();

        expect(recordedClip().startBeat).toBe(LOOP_START_BEAT);
        expect(recordedClip().endBeat).toBe(LOOP_END_BEAT);
        const take2 = takeLaneStore.value?.lanes[0]?.takes.find((candidate) => candidate.name === 'Take 2');
        const take1 = takeLaneStore.value?.lanes[0]?.takes.find((candidate) => candidate.name === 'Take 1');
        expect(take2?.passDepthSeconds).toBeCloseTo(0, 9);
        expect(take2?.passSourceEndSeconds).toBeCloseTo(2, 9);
        expect(take1?.startBeat).toBe(8);
        expect(take1?.endBeat).toBe(9);
        expect(take1?.passDepthSeconds).toBeCloseTo(2, 9);
        expect(take1?.passSourceEndSeconds).toBeCloseTo(2.5, 9);
    });

    it('does not trim pre-roll when the only planned loop-wrap take never sounded before stop', async () => {
        toggleRecording();
        await vi.waitFor(() => expect(mocks.startPlayback).toHaveBeenCalledOnce());
        const provisional = recordedClip();
        stageRecordingTake({
            trackId: TRACK_ID,
            clipId: provisional.id,
            name: 'Take 2',
            startBeat: LOOP_START_BEAT,
            endBeat: LOOP_END_BEAT,
            sourceOffsetBeats: 0,
            passEndContextSeconds: 6,
            plannedPassEnd: true,
        });
        await stopRecording(15.9, { contextSeconds: 5.95, beatAtContextSeconds: (s) => 12 + (s - 4) * 2 }, true);
        const finishCapture = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!finishCapture) {
            throw new Error('Expected the recording callback to be registered');
        }
        const original = createMarkedCaptureBuffer(5.97, MEDIA_ORIGIN_SECONDS);
        finishCapture({
            kind: 'completed',
            buffer: original,
            sampleZeroContextFrame: 0,
            sampleRate: 48_000,
        });
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        flushAutomergeStorageWrites();

        expect(cachedBufferForRecordedClip()).toBe(original);
        expect(recordedClip().startBeat).toBe(RECORD_POINT_BEAT);
    });

    it('uses the roll-time tempo map for pre-roll trimming after a mid-recording tempo edit', async () => {
        toggleRecording();
        await vi.waitFor(() => expect(mocks.startPlayback).toHaveBeenCalledOnce());
        const provisional = recordedClip();
        for (const [name, sourceOffsetBeats] of [
            ['Take 2', 0],
            ['Take 3', 4],
        ] as const) {
            stageRecordingTake({
                trackId: TRACK_ID,
                clipId: provisional.id,
                name,
                startBeat: LOOP_START_BEAT,
                endBeat: LOOP_END_BEAT,
                sourceOffsetBeats,
            });
        }
        // Slow the project down after onRoll captured 120 BPM.
        tempoMapStore.set({
            changes: [
                { id: 'tempo-0', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'tempo-4', beat: 4, tempo: 60, curve: 'instant' },
            ],
        });
        const finishCapture = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!finishCapture) {
            throw new Error('Expected the recording callback to be registered');
        }
        finishCapture({
            kind: 'completed',
            buffer: createMarkedCaptureBuffer(10.02, MEDIA_ORIGIN_SECONDS),
            sampleZeroContextFrame: 0,
            sampleRate: 48_000,
        });
        expect(vi.mocked(notifyUser).mock.calls.filter(([, level]) => level === 'warning')).toEqual([]);
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        flushAutomergeStorageWrites();

        const cached = cachedBufferForRecordedClip();
        // Trimmed by roll-time 4.02 s (not 8.02 s under completion-time 60 BPM).
        expect(cached.length).toBe(Math.round((10.02 - 4.02) * 48_000));
        expect(cached.getChannelData(0)[0]).toBeCloseTo(6, 5);
        // Post-trim originSeconds is re-anchored to completion-time beat 12 (10 s),
        // so the clip opens at beat 8 with 4 beats of leading silence (at 60 BPM).
        expect(recordedClip().startBeat).toBe(LOOP_START_BEAT);
        expect(recordedClip().audioOffsetBeats).toBeCloseTo(-4, 9);
        const tempoEditScenario: TempoChangeScenario = {
            recordPointBeat: RECORD_POINT_BEAT,
            loop: [LOOP_START_BEAT, LOOP_END_BEAT],
            preRollBars: 2,
            tempoChanges: [
                { id: 'tempo-0', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'tempo-4', beat: 4, tempo: 60, curve: 'instant' },
            ],
            passDepths: [0, 4],
            captureSeconds: 10.02,
        };
        expect(fileSecondsAt(tempoEditScenario, LOOP_START_BEAT)).toBeCloseTo(-4, 9);
        expect(fileSecondsAt(tempoEditScenario, RECORD_POINT_BEAT)).toBeCloseTo(0, 9);
    });

    it('uses the relocation tempo snapshot for both raw origin and pre-roll trim when adopted at sample zero', async () => {
        toggleRecording();
        await vi.waitFor(() => expect(mocks.startPlayback).toHaveBeenCalledOnce());
        const provisional = recordedClip();
        for (const [name, sourceOffsetBeats] of [
            ['Take 2', 0],
            ['Take 3', 4],
        ] as const) {
            stageRecordingTake({
                trackId: TRACK_ID,
                clipId: provisional.id,
                name,
                startBeat: LOOP_START_BEAT,
                endBeat: LOOP_END_BEAT,
                sourceOffsetBeats,
            });
        }
        const editedChanges: TempoChange[] = [
            { id: 'tempo-0', beat: 0, tempo: 120, curve: 'instant' },
            { id: 'tempo-4', beat: 4, tempo: 60, curve: 'instant' },
        ];
        // Adopt a tempo-edit relocation with effectiveFromContextSeconds = 0.05.
        recordingLifecycle.observeCaptureClock(4, 0, true, 0.05, 2, undefined, undefined, undefined, {
            changes: structuredClone(editedChanges),
            defaultTempo: TEMPO_BPM,
        });
        // Second tempo edit after sampleZero (before finishCapture): beat 12 becomes 12 s.
        const completionChanges: TempoChange[] = [
            { id: 'tempo-0', beat: 0, tempo: 120, curve: 'instant' },
            { id: 'tempo-4', beat: 4, tempo: 60, curve: 'instant' },
            { id: 'tempo-10', beat: 10, tempo: 30, curve: 'instant' },
        ];
        tempoMapStore.set({ changes: completionChanges });
        const finishCapture = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!finishCapture) {
            throw new Error('Expected the recording callback to be registered');
        }
        // rawOriginSeconds = 2 + 0.05 - 0 - 0.02 = 2.03; originRecordPointSeconds = 10; trim = 7.97 s.
        finishCapture({
            kind: 'completed',
            buffer: createMarkedCaptureBuffer(14, 2.03),
            sampleZeroContextFrame: Math.round(0.05 * 48_000),
            sampleRate: 48_000,
        });
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        flushAutomergeStorageWrites();

        const cached = cachedBufferForRecordedClip();
        expect(cached.length).toBe(Math.round((14 - 7.97) * 48_000));
        expect(cached.getChannelData(0)[0]).toBeCloseTo(10, 5);
        expect(recordedClip().startBeat).toBe(LOOP_START_BEAT);
        // Re-anchored to completion-time beat 12 (12 s); beat 8 is 6 s -> -6 s -> -6 beats at 60 BPM.
        expect(recordedClip().audioOffsetBeats).toBeCloseTo(-6, 9);
        const scenario: TempoChangeScenario = {
            recordPointBeat: RECORD_POINT_BEAT,
            loop: [LOOP_START_BEAT, LOOP_END_BEAT],
            preRollBars: 2,
            tempoChanges: completionChanges,
            passDepths: [0, 4],
            captureSeconds: 14,
        };
        expect(fileSecondsAt(scenario, LOOP_START_BEAT)).toBeCloseTo(-6, 9);
        expect(fileSecondsAt(scenario, RECORD_POINT_BEAT)).toBeCloseTo(0, 9);
    });

    it('preserves a browser tempo-edit snapshot when a later discontinuity lands past sample zero minus latency', async () => {
        toggleRecording();
        await vi.waitFor(() => expect(mocks.startPlayback).toHaveBeenCalledOnce());
        const provisional = recordedClip();
        for (const [name, sourceOffsetBeats] of [
            ['Take 2', 0],
            ['Take 3', 4],
        ] as const) {
            stageRecordingTake({
                trackId: TRACK_ID,
                clipId: provisional.id,
                name,
                startBeat: LOOP_START_BEAT,
                endBeat: LOOP_END_BEAT,
                sourceOffsetBeats,
            });
        }
        const editedChanges: TempoChange[] = [
            { id: 'tempo-0', beat: 0, tempo: 120, curve: 'instant' },
            { id: 'tempo-4', beat: 4, tempo: 60, curve: 'instant' },
        ];
        tempoMapStore.set({ changes: editedChanges });
        // Tempo edit at 0.5 s IS effective at sampleZero = 1.01 s; wrap at 1.00 s has effective time 1.02 s > 1.01 s.
        recordingLifecycle.observeCaptureClock(4, 0.5, true, 0.5, 2, undefined, undefined, undefined, {
            changes: structuredClone(editedChanges),
            defaultTempo: TEMPO_BPM,
        });
        recordingLifecycle.observeCaptureClock(LOOP_START_BEAT, 1, true, undefined, 4);
        const finishCapture = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!finishCapture) {
            throw new Error('Expected the recording callback to be registered');
        }
        // Surviving tempo-edit snapshot: rawOriginSeconds = 2 + 1.01 - 0.5 - 0.02 = 2.49; recordPoint = 10; trim = 7.51 s.
        const original = createMarkedCaptureBuffer(12, 2.49);
        finishCapture({
            kind: 'completed',
            buffer: original,
            sampleZeroContextFrame: Math.round(1.01 * 48_000),
            sampleRate: 48_000,
        });
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        flushAutomergeStorageWrites();

        const cached = cachedBufferForRecordedClip();
        expect(cached).not.toBe(original);
        expect(cached.length).toBe(Math.round((12 - 7.51) * 48_000));
        expect(cached.getChannelData(0)[0]).toBeCloseTo(10, 5);
    });

    it('still trims pre-roll when a browser discontinuity lands after sample zero minus latency', async () => {
        toggleRecording();
        await vi.waitFor(() => expect(mocks.startPlayback).toHaveBeenCalledOnce());
        const provisional = recordedClip();
        for (const [name, sourceOffsetBeats] of [
            ['Take 2', 0],
            ['Take 3', 4],
        ] as const) {
            stageRecordingTake({
                trackId: TRACK_ID,
                clipId: provisional.id,
                name,
                startBeat: LOOP_START_BEAT,
                endBeat: LOOP_END_BEAT,
                sourceOffsetBeats,
            });
        }
        // Discontinuity at 1.00 s; latency 0.02 s; sampleZero at 1.01 s -> cutoff = 0.99 < 1.00 (effective = 1.02 > 1.01).
        recordingLifecycle.observeCaptureClock(LOOP_START_BEAT, 1, true, undefined, 4);
        const finishCapture = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!finishCapture) {
            throw new Error('Expected the recording callback to be registered');
        }
        // Post-wrap relocation at 1.00 s is NOT adopted: rawOriginSeconds = 2 - 0.02 + 1.01 = 2.99 (not 3.99); trim = 3.01 s.
        const original = createMarkedCaptureBuffer(10, 2.99);
        finishCapture({
            kind: 'completed',
            buffer: original,
            sampleZeroContextFrame: Math.round(1.01 * 48_000),
            sampleRate: 48_000,
        });
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        flushAutomergeStorageWrites();

        const cached = cachedBufferForRecordedClip();
        expect(cached).not.toBe(original);
        expect(cached.length).toBe(Math.round((10 - (6 - 2.99)) * 48_000));
        expect(cached.getChannelData(0)[0]).toBeCloseTo(6, 5);
    });

    it('does not let a later browser discontinuity hide an earlier one before sample zero', async () => {
        toggleRecording();
        await vi.waitFor(() => expect(mocks.startPlayback).toHaveBeenCalledOnce());
        const provisional = recordedClip();
        for (const [name, sourceOffsetBeats] of [
            ['Take 2', 0],
            ['Take 3', 4],
        ] as const) {
            stageRecordingTake({
                trackId: TRACK_ID,
                clipId: provisional.id,
                name,
                startBeat: LOOP_START_BEAT,
                endBeat: LOOP_END_BEAT,
                sourceOffsetBeats,
            });
        }
        // Wrap 1 at 2.0 s is <= cutoff (2.48 s); wrap 2 at 10.0 s is > cutoff.
        recordingLifecycle.observeCaptureClock(LOOP_START_BEAT, 2, true, undefined, 4);
        recordingLifecycle.observeCaptureClock(LOOP_START_BEAT, 10, true, undefined, 4);
        const finishCapture = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!finishCapture) {
            throw new Error('Expected the recording callback to be registered');
        }
        // Duration 16 s stays past startBeat (12) even relative to the later wrap-2 anchor (10 s).
        const original = createMarkedCaptureBuffer(16, 4);
        finishCapture({
            kind: 'completed',
            buffer: original,
            sampleZeroContextFrame: Math.round(2.5 * 48_000),
            sampleRate: 48_000,
        });
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        flushAutomergeStorageWrites();

        expect(cachedBufferForRecordedClip()).toBe(original);
        expect(cachedBufferForRecordedClip().length).toBe(original.length);
    });

    it('clamps finalPass end to trimmed captureBuffer.duration when capture ends short of stop receipt', async () => {
        toggleRecording();
        await vi.waitFor(() => expect(mocks.startPlayback).toHaveBeenCalledOnce());
        const provisional = recordedClip();
        stageRecordingTake({
            trackId: TRACK_ID,
            clipId: provisional.id,
            name: 'Take 2',
            startBeat: LOOP_START_BEAT,
            endBeat: LOOP_END_BEAT,
            sourceOffsetBeats: 0,
            passEndContextSeconds: 6,
        });
        await stopRecording(9, { contextSeconds: 6.5, beatAtContextSeconds: (s) => 8 + (s - 6) * 2 }, true);
        const finishCapture = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!finishCapture) {
            throw new Error('Expected the recording callback to be registered');
        }
        // 4.02 s pre-roll + 2.3 s captured audio -> availableEnd = 4.0 + 2.3 = 6.3 (< 6.5 receipt).
        finishCapture({
            kind: 'completed',
            buffer: createMarkedCaptureBuffer(6.32, MEDIA_ORIGIN_SECONDS),
            sampleZeroContextFrame: 0,
            sampleRate: 48_000,
        });
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        flushAutomergeStorageWrites();

        const take1 = takeLaneStore.value?.lanes[0]?.takes.find((candidate) => candidate.name === 'Take 1');
        expect(take1?.startBeat).toBe(8);
        expect(take1?.endBeat).toBeCloseTo(8.6, 9);
        expect(take1?.passDepthSeconds).toBeCloseTo(2, 9);
        expect(take1?.passSourceEndSeconds).toBeCloseTo(2.3, 9);
    });

    it('does not trim pass-2 audio when sample zero arrives after a browser loop wrap', async () => {
        toggleRecording();
        await vi.waitFor(() => expect(mocks.startPlayback).toHaveBeenCalledOnce());
        const provisional = recordedClip();
        for (const [name, sourceOffsetBeats] of [
            ['Take 2', 0],
            ['Take 3', 4],
        ] as const) {
            stageRecordingTake({
                trackId: TRACK_ID,
                clipId: provisional.id,
                name,
                startBeat: LOOP_START_BEAT,
                endBeat: LOOP_END_BEAT,
                sourceOffsetBeats,
            });
        }
        // Sound a browser loop wrap at 6.0 s before sample zero arrives at 6.02 s.
        recordingLifecycle.observeCaptureClock(LOOP_START_BEAT, 6, true, undefined, 4);
        const finishCapture = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!finishCapture) {
            throw new Error('Expected the recording callback to be registered');
        }
        // Pass-2 capture starting at beat 8 (4 s) after the wrap at 6.0 s.
        const original = createMarkedCaptureBuffer(4, 4);
        finishCapture({
            kind: 'completed',
            buffer: original,
            sampleZeroContextFrame: Math.round(6.02 * 48_000),
            sampleRate: 48_000,
        });
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        flushAutomergeStorageWrites();

        expect(cachedBufferForRecordedClip()).toBe(original);
        expect(cachedBufferForRecordedClip().length).toBe(original.length);
    });
});

type TempoChangeScenario = {
    recordPointBeat: number;
    loop: readonly [startBeat: number, endBeat: number];
    preRollBars: number;
    tempoChanges: TempoChange[];
    /** How deep into the media the scheduler mints each pass, in unwrapped beats from the record point. */
    passDepths: readonly number[];
    captureSeconds: number;
};

function songSecondsAt(scenario: TempoChangeScenario, beat: number): number {
    return secondsBetweenBeats(scenario.tempoChanges, 0, beat, TEMPO_BPM);
}

/**
 * Record a loop across a tempo change exactly as in production: the transport
 * rolls from its pre-roll start (or the record point), the recorder opens the
 * clip, the scheduler stages a pass at each of two wraps, and the capture's
 * terminal commits it.
 */
async function recordLoopAcrossTempoChange(scenario: TempoChangeScenario): Promise<void> {
    const [loopStartBeat, loopEndBeat] = scenario.loop;
    tempoMapStore.set({ changes: scenario.tempoChanges });
    transportStore.set({
        ...defaultTransportState,
        tempo: TEMPO_BPM,
        playheadPosition: scenario.recordPointBeat,
        isLooping: true,
        loopStart: loopStartBeat,
        loopEnd: loopEndBeat,
        preRollEnabled: scenario.preRollBars > 0,
        preRollBars: scenario.preRollBars,
        countInEnabled: false,
    });
    toggleRecording();
    await vi.waitFor(() => expect(mocks.startPlayback).toHaveBeenCalledOnce());
    const provisional = recordedClip();
    for (const [index, sourceOffsetBeats] of scenario.passDepths.entries()) {
        stageRecordingTake({
            trackId: TRACK_ID,
            clipId: provisional.id,
            name: `Take ${index + 2}`,
            startBeat: loopStartBeat,
            endBeat: loopEndBeat,
            sourceOffsetBeats,
        });
    }
    const finishCapture = mocks.startAudioRecording.mock.calls[0]?.[1];
    if (!finishCapture) {
        throw new Error('Expected the recording callback to be registered');
    }
    finishCapture({
        kind: 'completed',
        buffer: createMarkedCaptureBuffer(
            scenario.captureSeconds,
            songSecondsAt(
                scenario,
                scenario.recordPointBeat - (scenario.preRollBars > 0 ? scenario.preRollBars * 4 : 0)
            ) - 0.02
        ),
        sampleZeroContextFrame: 0,
        sampleRate: 48_000,
    });
    await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
    flushAutomergeStorageWrites();
}

async function compLoop(
    scenario: TempoChangeScenario,
    takeName: string,
    region: readonly [startBeat: number, endBeat: number] = scenario.loop
): Promise<void> {
    const take = takeLaneStore.value?.lanes[0]?.takes.find((candidate) => candidate.name === takeName);
    if (!take) {
        throw new Error(`Expected the ${takeName} pass`);
    }
    await executeAppAction({
        type: 'setCompRegion',
        payload: { trackId: TRACK_ID, takeId: take.id, startBeat: region[0], endBeat: region[1] },
    });
    flushAutomergeStorageWrites();
}

/**
 * Seconds into the capture the track sounds at timeline `beat`, or null where
 * nothing plays. A reader enters a fragment's file at its offset converted at
 * the tempo of the fragment's first beat, then plays on in real time.
 */
function fileSecondsAt(scenario: TempoChangeScenario, beat: number): number | null {
    const fragment = resolveClipsWithComping(TRACK_ID, trackStore.value?.tracks[0]?.clips ?? []).find(
        (candidate) => candidate.startBeat <= beat && beat < candidate.endBeat
    );
    if (!fragment) {
        return null;
    }
    const entrySeconds =
        ((fragment.audioOffsetBeats ?? 0) * 60) / getTempoAtBeat(scenario.tempoChanges, fragment.startBeat, TEMPO_BPM);
    return entrySeconds + songSecondsAt(scenario, beat) - songSecondsAt(scenario, fragment.startBeat);
}

describe('a loop recording across a tempo change', () => {
    beforeEach(openRecordingProject);
    afterEach(closeRecordingProject);

    describe('run up from the drop to 60 BPM at beat 12, with one bar of pre-roll, into loop [16,24)', () => {
        const scenario: TempoChangeScenario = {
            recordPointBeat: 12,
            loop: [16, 24],
            preRollBars: 1,
            tempoChanges: [
                { id: 'tempo-0', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'tempo-12', beat: 12, tempo: 60, curve: 'instant' },
            ],
            // Pass 1 after the 4-beat run-up, pass 2 a loop later.
            passDepths: [4, 12],
            // Beats 8–12 at 120 BPM, then the run-up and two 8 s laps at 60 BPM.
            captureSeconds: 2 + 4 + 16 + 0.02,
        };
        /** The roll starts at beat 8, 4 s into the song; 20 ms of latency precede it. */
        const mediaOriginSeconds = 4 - 0.02;
        /** What lap `lap` of the loop captured on its beat `beat`, in seconds into the file. */
        const capturedOnLap = (beat: number, lap: number) =>
            songSecondsAt(scenario, beat) + lap * 8 - mediaOriginSeconds;

        it('plays pass 1 across the whole loop from what was captured there', async () => {
            await recordLoopAcrossTempoChange(scenario);
            await compLoop(scenario, 'Take 2');

            expect(fileSecondsAt(scenario, 16)).toBeCloseTo(capturedOnLap(16, 0), 9);
            expect(fileSecondsAt(scenario, 17)).toBeCloseTo(capturedOnLap(17, 0), 9);
            expect(fileSecondsAt(scenario, 23.5)).toBeCloseTo(capturedOnLap(23.5, 0), 9);
        });

        it('plays pass 2 across the whole loop from what was captured a lap later', async () => {
            await recordLoopAcrossTempoChange(scenario);
            await compLoop(scenario, 'Take 3');

            expect(fileSecondsAt(scenario, 16)).toBeCloseTo(capturedOnLap(16, 1), 9);
            expect(fileSecondsAt(scenario, 17)).toBeCloseTo(capturedOnLap(17, 1), 9);
            expect(fileSecondsAt(scenario, 23.5)).toBeCloseTo(capturedOnLap(23.5, 1), 9);
        });
    });

    describe('begun at beat 12 inside loop [8,16), the tempo dropping to 60 BPM at beat 10, no pre-roll', () => {
        const scenario: TempoChangeScenario = {
            recordPointBeat: 12,
            loop: [8, 16],
            preRollBars: 0,
            tempoChanges: [
                { id: 'tempo-0', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'tempo-10', beat: 10, tempo: 60, curve: 'instant' },
            ],
            // Pass 1 from the record point, pass 2 after its 4-beat lap, pass 3
            // a whole loop after that.
            passDepths: [0, 4, 12],
            // The short first lap (4 s) and three 7 s laps.
            captureSeconds: 4 + 21 + 0.02,
        };
        /** Beat 12 sounds 7 s into the song; 20 ms of latency precede the record point. */
        const mediaOriginSeconds = 7 - 0.02;
        /** One lap of [8,16): 1 s at 120 BPM, then 6 s at 60 BPM. */
        const lapSeconds = 7;
        const capturedOnLap = (beat: number, lap: number) =>
            songSecondsAt(scenario, beat) + lap * lapSeconds - mediaOriginSeconds;

        it('opens the clip at the loop start, entering the file where beat 8 sits before the capture', async () => {
            await recordLoopAcrossTempoChange(scenario);

            expect(recordedClip().startBeat).toBe(8);
            // Uncomped, the clip plays its own media: leading silence, then
            // the record point's downbeat on its beat.
            expect(fileSecondsAt(scenario, 8)).toBeCloseTo(capturedOnLap(8, 0), 9);
            expect(fileSecondsAt(scenario, 12)).toBeCloseTo(capturedOnLap(12, 0), 9);
        });

        it('plays pass 1 from the record point on its beat', async () => {
            await recordLoopAcrossTempoChange(scenario);
            await compLoop(scenario, 'Take 2');

            expect(fileSecondsAt(scenario, 11.5)).toBeNull();
            expect(fileSecondsAt(scenario, 12)).toBeCloseTo(capturedOnLap(12, 0), 9);
            expect(fileSecondsAt(scenario, 15)).toBeCloseTo(capturedOnLap(15, 0), 9);
        });

        it('plays pass 2 across the whole loop from what was captured a lap later', async () => {
            await recordLoopAcrossTempoChange(scenario);
            await compLoop(scenario, 'Take 3');

            expect(fileSecondsAt(scenario, 8)).toBeCloseTo(capturedOnLap(8, 1), 9);
            expect(fileSecondsAt(scenario, 12)).toBeCloseTo(capturedOnLap(12, 1), 9);
            expect(fileSecondsAt(scenario, 15.5)).toBeCloseTo(capturedOnLap(15.5, 1), 9);
        });

        it('plays pass 3 from what was captured two laps later, the whole loop walked through the tempo change', async () => {
            await recordLoopAcrossTempoChange(scenario);
            await compLoop(scenario, 'Take 4');

            expect(fileSecondsAt(scenario, 8)).toBeCloseTo(capturedOnLap(8, 2), 9);
            expect(fileSecondsAt(scenario, 12)).toBeCloseTo(capturedOnLap(12, 2), 9);
        });

        it('fills the clip after a comp ending past the tempo change from what was captured there', async () => {
            await recordLoopAcrossTempoChange(scenario);
            await compLoop(scenario, 'Take 3', [8, 12]);

            // The clip shows through from beat 12, entering its own media there.
            expect(fileSecondsAt(scenario, 12)).toBeCloseTo(capturedOnLap(12, 0), 9);
            expect(fileSecondsAt(scenario, 14)).toBeCloseTo(capturedOnLap(14, 0), 9);
        });

        it('enters a pass comped from after the tempo change at what was captured there', async () => {
            await recordLoopAcrossTempoChange(scenario);
            await compLoop(scenario, 'Take 3', [12, 16]);

            expect(fileSecondsAt(scenario, 12)).toBeCloseTo(capturedOnLap(12, 1), 9);
            expect(fileSecondsAt(scenario, 15)).toBeCloseTo(capturedOnLap(15, 1), 9);
        });

        // The uncomped clip can read the continuous file, but selecting pass 1
        // owns only its captured [.02, 4.02) seconds after either content edit.
        it.each([
            {
                name: 'its content slipped a beat later into the media',
                insidePassBeats: [11.5, 12, 14, 15, 15.499],
                beforePassBeat: 11.499,
                passEndBeat: 15.5,
                beyondPassBeat: 15.75,
                edit: (clipId: string): AppAction => ({
                    type: 'slipClipContent',
                    payload: { clipId, clipType: 'audio', offset: -5.96 + 1 },
                }),
            },
            {
                name: 'the clip moved two beats earlier',
                insidePassBeats: [11, 11.5, 12, 14, 14.999],
                beforePassBeat: 10.999,
                passEndBeat: 15,
                beyondPassBeat: 15.5,
                edit: (clipId: string): AppAction => ({
                    type: 'moveClip',
                    payload: { clipId, trackId: TRACK_ID, startBeat: 6 },
                }),
            },
        ])(
            'plays pass 1 with the clip’s own content once $name',
            async ({ edit, insidePassBeats, beforePassBeat, passEndBeat, beyondPassBeat }) => {
                await recordLoopAcrossTempoChange(scenario);
                const firstPass = takeLaneStore.value?.lanes[0]?.takes.find((take) => take.name === 'Take 2');
                expect(firstPass?.passDepthSeconds).toBeCloseTo(0.02, 9);
                expect(firstPass?.passSourceEndSeconds).toBeCloseTo(4.02, 9);

                await executeAppAction(edit(recordedClip().id));
                flushAutomergeStorageWrites();
                const uncomped = insidePassBeats.map((beat) => fileSecondsAt(scenario, beat));
                expect(uncomped[0]).toBeCloseTo(0.02, 9);
                // The full file contains later laps; it still reads through the
                // selected pass's exclusive source ending when no comp is active.
                expect(fileSecondsAt(scenario, passEndBeat)).toBeCloseTo(4.02, 9);
                expect(fileSecondsAt(scenario, beyondPassBeat)).toBeGreaterThan(4.02);

                await compLoop(scenario, 'Take 2');

                for (const [index, beat] of insidePassBeats.entries()) {
                    const content = uncomped[index]!;
                    expect(content).toBeGreaterThan(0);
                    expect(content).toBeLessThan(4.02);
                    expect(fileSecondsAt(scenario, beat)).toBeCloseTo(content, 9);
                }
                expect(fileSecondsAt(scenario, beforePassBeat)).toBeNull();
                expect(fileSecondsAt(scenario, passEndBeat)).toBeNull();
                expect(fileSecondsAt(scenario, beyondPassBeat)).toBeNull();
            }
        );
    });

    describe('begun at the start of loop [8,16), the tempo dropping to 60 BPM at beat 12, no pre-roll', () => {
        const scenario: TempoChangeScenario = {
            recordPointBeat: 8,
            loop: [8, 16],
            preRollBars: 0,
            tempoChanges: [
                { id: 'tempo-0', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'tempo-12', beat: 12, tempo: 60, curve: 'instant' },
            ],
            // Pass 1 from the loop start, pass 2 a whole loop later.
            passDepths: [0, 8],
            // Two 6 s laps and part of a third.
            captureSeconds: 12 + 2 + 0.02,
        };
        /** Beat 8 sounds 4 s into the song; 20 ms of latency precede the record point. */
        const mediaOriginSeconds = 4 - 0.02;
        /** One lap of [8,16): 2 s at 120 BPM, then 4 s at 60 BPM. */
        const lapSeconds = 6;
        const capturedOnLap = (beat: number, lap: number) =>
            songSecondsAt(scenario, beat) + lap * lapSeconds - mediaOriginSeconds;

        it('enters pass 2 comped from after the tempo change at what was captured there', async () => {
            await recordLoopAcrossTempoChange(scenario);
            await compLoop(scenario, 'Take 3', [13, 16]);

            expect(fileSecondsAt(scenario, 13)).toBeCloseTo(capturedOnLap(13, 1), 9);
            expect(fileSecondsAt(scenario, 15.5)).toBeCloseTo(capturedOnLap(15.5, 1), 9);
        });
    });

    describe('begun at beat 12 inside loop [8,16), with two bars of pre-roll across a drop to 60 BPM at beat 10', () => {
        const scenario: TempoChangeScenario = {
            recordPointBeat: 12,
            loop: [8, 16],
            preRollBars: 2,
            tempoChanges: [
                { id: 'tempo-0', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'tempo-10', beat: 10, tempo: 60, curve: 'instant' },
            ],
            // Pass 1 from beat 12 (4 s at 60 BPM), pass 2 a whole 7 s lap from beat 8.
            passDepths: [0, 4],
            // Pre-roll from beat 4 (3 s at 120 BPM + 2 s at 60 BPM = 5 s) + latency (0.02 s) + pass 1 (4 s) + pass 2 (7 s).
            captureSeconds: 5.02 + 4 + 7,
        };

        it('trims pre-roll to the beat-12 downbeat and keeps pass 1 and pass 2 aligned', async () => {
            await recordLoopAcrossTempoChange(scenario);

            expect(recordedClip().startBeat).toBe(8);
            expect(recordedClip().audioOffsetBeats).toBeCloseTo(-6, 9);
            expect(fileSecondsAt(scenario, 8)).toBeCloseTo(-3, 9);
            expect(fileSecondsAt(scenario, 12)).toBeCloseTo(0, 9);
            expect(cachedBufferForRecordedClip().getChannelData(0)[0]).toBeCloseTo(7, 5);

            const firstPass = takeLaneStore.value?.lanes[0]?.takes.find((candidate) => candidate.name === 'Take 2');
            const secondPass = takeLaneStore.value?.lanes[0]?.takes.find((candidate) => candidate.name === 'Take 3');
            expect(firstPass?.passDepthSeconds).toBeCloseTo(0, 9);
            expect(secondPass?.passDepthSeconds).toBeCloseTo(4, 9);

            await compLoop(scenario, 'Take 3');
            expect(fileSecondsAt(scenario, 8)).toBeCloseTo(4, 9);
            expect(fileSecondsAt(scenario, 12)).toBeCloseTo(7, 9);
            expect(fileSecondsAt(scenario, 15.5)).toBeCloseTo(10.5, 9);
        });
    });
});
