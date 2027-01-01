import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { MICRO_FADE_SECONDS } from '#/utils/clipFadeScheduleClamp';

import { createTake, createTakeLane, type TakeLane } from '../../../models/TakeLane';
import { normalizeTrack, type Clip, type Track } from '../../../models/Track';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { bounceTrack, type BounceOptions } from '../bounceTrack';

import type { TrackStoreState } from '../../../stores/trackStore';

type CacheAudioBufferInput = {
    buffer: AudioBuffer;
    bufferId?: string;
};

type RenderTrackOffline = (
    track: Track,
    startBeat: number,
    endBeat: number,
    options?: unknown
) => Promise<AudioBuffer | null>;

type PushUndoEntry = (
    label: string,
    undoFn: () => void,
    redoFn: () => void,
    metadata?: { restoresBufferIds?: string[] }
) => void;

type TestTransportStore = {
    value: { tempo: number } | null;
};

type TestTrackStore = {
    value: TrackStoreState | null;
    set: ReturnType<typeof vi.fn<(state: TrackStoreState) => void>>;
};

/** Only the fields the lane filter reads; the full lane model is Automation's. */
type LaneFixture = {
    id: string;
    trackId: string;
    clipId?: string;
    parameterId: string;
};

const mocks = vi.hoisted(() => {
    const trackStore: TestTrackStore = {
        value: null,
        set: vi.fn<(state: TrackStoreState) => void>(),
    };
    const transportStore: TestTransportStore = {
        value: { tempo: 120 },
    };

    return {
        cacheAudioBuffer: vi.fn<(input: CacheAudioBufferInput) => string>(),
        pushUndoEntry: vi.fn<PushUndoEntry>(),
        renderTrackOffline: vi.fn<RenderTrackOffline>(),
        notifyUser: vi.fn<(message: string, level: string) => void>(),
        readSecondsAtBeat: vi.fn<(input: { beat: number }) => number>(),
        readBeatAtSamples: vi.fn<(input: { samples: number; sampleRate: number }) => number>(),
        getAutomationLanes: vi.fn<() => LaneFixture[]>(),
        removeAutomationLane: vi.fn<(laneId: string) => void>(),
        restoreAutomationLanes: vi.fn<(lanes: unknown[]) => void>(),
        trackStore,
        transportStore,
    };
});

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    cacheAudioBuffer: mocks.cacheAudioBuffer,
    getAudioContext: () => ({ sampleRate: 48000 }),
}));

vi.mock('#/modules/Automation/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/useCases')>()),
    getAutomationLanes: mocks.getAutomationLanes,
    removeAutomationLane: mocks.removeAutomationLane,
    restoreAutomationLanes: mocks.restoreAutomationLanes,
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
    pushUndoEntry: mocks.pushUndoEntry,
}));

vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
    DEFAULT_TEMPO_BPM: 120,
    transportStore: mocks.transportStore,
    readSecondsAtBeat: mocks.readSecondsAtBeat,
    readBeatAtSamples: mocks.readBeatAtSamples,
}));

vi.mock('../../../stores/trackStore', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../stores/trackStore')>()),
    trackStore: mocks.trackStore,
}));

vi.mock('../renderOffline', () => ({
    renderTrackOffline: mocks.renderTrackOffline,
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));

function createTestAudioBuffer(): AudioBuffer {
    const channelData = new Float32Array(128);

    return {
        copyFromChannel: vi.fn((destination: Float32Array, _channelNumber: number, bufferOffset = 0) => {
            destination.set(channelData.subarray(bufferOffset, bufferOffset + destination.length));
        }),
        copyToChannel: vi.fn((source: Float32Array, _channelNumber: number, bufferOffset = 0) => {
            channelData.set(source, bufferOffset);
        }),
        duration: 1,
        getChannelData: vi.fn(() => channelData),
        length: channelData.length,
        numberOfChannels: 2,
        sampleRate: 48000,
    };
}

function createFadedEndAudioBuffer(): AudioBuffer {
    const sampleRate = 48000;
    const length = 2000;
    const fadeFrames = Math.max(1, Math.floor(sampleRate * MICRO_FADE_SECONDS));
    const channel = Float32Array.from({ length }, (_, index) => {
        const framesLeft = length - index;
        return framesLeft <= fadeFrames ? framesLeft / fadeFrames : 1;
    });

    return {
        sampleRate,
        length,
        duration: length / sampleRate,
        numberOfChannels: 1,
        getChannelData: () => channel,
    } as unknown as AudioBuffer;
}

function createAudioClip(overrides: Partial<Clip>): Clip {
    return {
        id: 'clip-1',
        trackId: 'track-1',
        name: 'Audio Clip',
        startBeat: 0,
        endBeat: 4,
        type: 'audio',
        audioBufferId: 'source-buffer-1',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '',
        locked: false,
        muted: false,
        ...overrides,
    };
}

function createAudioTrack(overrides: Partial<Track> = {}): Track {
    return normalizeTrack({
        id: 'track-1',
        name: 'Guitar',
        kind: 'audio',
        clips: [createAudioClip({})],
        ...overrides,
    });
}

function takeLaneWithSpanningTake(selected: boolean): TakeLane {
    const lane = createTakeLane('track-1');
    lane.takes = [
        {
            ...createTake('clip-a', 'Spanning take', 0, 8),
            id: 'take-span',
            selected,
            sourceOffsetBeats: 0,
            passAnchorSeconds: 0,
            passDepthSeconds: 0,
            passSourceEndSeconds: 1,
        },
        { ...createTake('clip-b', 'Other take', 0, 8), id: 'take-other', selected: false },
    ];
    return lane;
}

function setTrackStoreState(state: TrackStoreState): void {
    mocks.trackStore.value = state;
}

function getFirstUndoEntry(): [string, () => void, () => void] {
    const call = mocks.pushUndoEntry.mock.calls[0];
    if (!call) {
        throw new Error('Expected an undo entry to be pushed');
    }

    return [call[0], call[1], call[2]];
}

describe('bounceTrack', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        vi.useFakeTimers();
        vi.setSystemTime(1234567890);
        vi.spyOn(crypto, 'randomUUID').mockReturnValue('11111111-1111-4111-8111-111111111111');

        mocks.trackStore.set.mockImplementation((state) => {
            mocks.trackStore.value = state;
        });
        mocks.transportStore.value = { tempo: 120 };
        mocks.cacheAudioBuffer.mockImplementation((input) => input.bufferId ?? 'generated-buffer-id');
        // Flat 120 BPM in both directions: one beat is half a second.
        mocks.readSecondsAtBeat.mockImplementation(({ beat }) => beat * 0.5);
        mocks.readBeatAtSamples.mockImplementation((input) => input.samples / (0.5 * input.sampleRate));
        mocks.getAutomationLanes.mockImplementation(() => []);
    });

    afterEach(() => {
        takeLaneStore.set({ lanes: [] });
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('should cache full-track bounce through the AudioEngine use case and preserve undo snapshots', async () => {
        const renderedBuffer = createTestAudioBuffer();
        const sourceClip = createAudioClip({ id: 'clip-source', startBeat: 2, endBeat: 8 });
        const sourceTrack = createAudioTrack({
            clips: [sourceClip],
            devices: [{ id: 'device-1', name: 'EQ', type: 'eq', bypassed: false, parameterValues: {} }],
        });
        const options: BounceOptions = {
            includeInserts: true,
            includeSends: false,
            includeAutomation: true,
            normalization: 'protection',
            tailHandling: 'off',
            destination: 'replace',
        };

        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(renderedBuffer);

        const didWrite = await bounceTrack('track-1', options);

        const expectedBufferId = 'bounce-track-1-1234567890';
        expect(mocks.renderTrackOffline).toHaveBeenCalledWith(sourceTrack, 2, 8, {
            onScheduled: expect.any(Function),
            onRenderedEdge: expect.any(Function),
            onWarning: expect.any(Function),
            includeInserts: true,
            includeSends: false,
            includeAutomation: true,
            normalization: 'protection',
            autoTail: false,
            // The clip is placed at the region start, so the print is put back on the timeline.
            cropPrintedLatency: true,
        });
        expect(mocks.cacheAudioBuffer).toHaveBeenCalledWith({ buffer: renderedBuffer, bufferId: expectedBufferId });

        const bouncedTrack = mocks.trackStore.value?.tracks[0];
        const bouncedClip = bouncedTrack?.clips[0];
        expect(bouncedClip).toEqual(
            expect.objectContaining({
                id: 'bounced-clip-11111111-1111-4111-8111-111111111111',
                trackId: 'track-1',
                name: 'Guitar (bounced)',
                startBeat: 2,
                endBeat: 8,
                audioBufferId: expectedBufferId,
            })
        );
        expect(bouncedTrack?.devices).toEqual([]);

        const [label, undo, redo] = getFirstUndoEntry();
        expect(label).toBe('Bounce Track');

        undo();
        expect(mocks.trackStore.value?.tracks).toEqual([sourceTrack]);

        redo();
        expect(mocks.trackStore.value?.tracks[0]?.clips[0]).toEqual(bouncedClip);
        expect(didWrite).toBe(true);
    });

    it('files no callback undo entry when the caller owns the undo unit, but still writes the bounce', async () => {
        const renderedBuffer = createTestAudioBuffer();
        const sourceTrack = createAudioTrack({ clips: [createAudioClip({ id: 'clip-source' })] });
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(renderedBuffer);

        const didWrite = await bounceTrack('track-1', {
            includeInserts: true,
            includeSends: false,
            includeAutomation: true,
            normalization: 'protection',
            tailHandling: 'off',
            destination: 'replace',
            recordUndoEntry: false,
        });

        // The suppression is only about history: the project write still has to land, or
        // the caller's own inverse would be guarding a post-state that never happened.
        expect(didWrite).toBe(true);
        expect(mocks.trackStore.value?.tracks[0]?.clips[0]?.audioBufferId).toBe('bounce-track-1-1234567890');
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
    });

    it('rejects dormant VCA bounce before render, cache, IDs, history, or project work', async () => {
        const sourceTrack = createAudioTrack();
        Object.defineProperty(sourceTrack, 'kind', { value: 'vca' });
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });

        const didWrite = await bounceTrack('track-1', {
            includeInserts: true,
            includeSends: true,
            includeAutomation: true,
            normalization: 'off',
            tailHandling: 'off',
            destination: 'replace',
        });

        expect(mocks.renderTrackOffline).not.toHaveBeenCalled();
        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(crypto.randomUUID).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        expect(mocks.trackStore.set).not.toHaveBeenCalled();
        expect(didWrite).toBe(false);
    });

    it('returns false when the track store has not loaded', async () => {
        mocks.trackStore.value = null;

        const didWrite = await bounceTrack('track-1', {
            includeInserts: false,
            includeSends: false,
            includeAutomation: false,
            normalization: 'off',
            tailHandling: 'off',
            destination: 'replace',
        });

        expect(didWrite).toBe(false);
        expect(mocks.renderTrackOffline).not.toHaveBeenCalled();
    });

    it('returns false when the track is missing or has no clips', async () => {
        const sourceTrack = createAudioTrack({ clips: [] });
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });

        const didWrite = await bounceTrack('track-1', {
            includeInserts: false,
            includeSends: false,
            includeAutomation: false,
            normalization: 'off',
            tailHandling: 'off',
            destination: 'replace',
        });

        expect(didWrite).toBe(false);
        expect(mocks.renderTrackOffline).not.toHaveBeenCalled();
    });

    it('refuses a routed MIDI source before render, cache, history, or project work', async () => {
        const sourceTrack = createAudioTrack({ kind: 'midi', midiOutputTrackId: 'track-2' });
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

        const didWrite = await bounceTrack('track-1', {
            includeInserts: true,
            includeSends: true,
            includeAutomation: true,
            normalization: 'off',
            tailHandling: 'off',
            destination: 'replace',
        });

        expect(mocks.renderTrackOffline).not.toHaveBeenCalled();
        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        expect(mocks.trackStore.set).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('Clear its MIDI routing'), 'warning');
        expect(didWrite).toBe(false);
    });

    it('refuses a routed MIDI destination before render, cache, history, or project work', async () => {
        const destinationTrack = createAudioTrack({ kind: 'midi' });
        const sourceTrack = createAudioTrack({
            id: 'source-track',
            name: 'Routed source',
            kind: 'midi',
            midiOutputTrackId: 'track-1',
        });
        setTrackStoreState({ tracks: [destinationTrack, sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

        const didWrite = await bounceTrack('track-1', {
            includeInserts: true,
            includeSends: true,
            includeAutomation: true,
            normalization: 'off',
            tailHandling: 'off',
            destination: 'replace',
        });

        expect(mocks.renderTrackOffline).not.toHaveBeenCalled();
        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        expect(mocks.trackStore.set).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('Clear its MIDI routing'), 'warning');
        expect(didWrite).toBe(false);
    });

    it('returns false when offline render produces no buffer', async () => {
        const sourceTrack = createAudioTrack();
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(null);

        const didWrite = await bounceTrack('track-1', {
            includeInserts: false,
            includeSends: false,
            includeAutomation: false,
            normalization: 'off',
            tailHandling: 'off',
            destination: 'replace',
        });

        expect(didWrite).toBe(false);
        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.trackStore.set).not.toHaveBeenCalled();
    });

    // The render refuses rather than hand back a buffer missing a device the
    // session is sounding — a hosted plugin the engine holds, an unrenderable
    // catalog device. Bounce is fired as `void bounceTrack(...)` from the track
    // menu, so before this the rejection reached no one and the command looked
    // like it had simply done nothing.
    it('surfaces a refused render to the user and writes nothing', async () => {
        const sourceTrack = createAudioTrack();
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockRejectedValue(
            Object.assign(new Error('Track "Guitar" hosts the plugin "Analog EQ" (external-plugin)'), {
                _tag: 'Export',
            })
        );

        const didWrite = await bounceTrack('track-1', {
            includeInserts: false,
            includeSends: false,
            includeAutomation: false,
            normalization: 'off',
            tailHandling: 'off',
            destination: 'replace',
        });

        expect(didWrite).toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Track "Guitar" hosts the plugin "Analog EQ" (external-plugin)',
            'error'
        );
        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.trackStore.set).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
    });

    it('adds a fixed 5-second tail when tailHandling is manual', async () => {
        const renderedBuffer = createTestAudioBuffer();
        const sourceClip = createAudioClip({ startBeat: 0, endBeat: 4 });
        const sourceTrack = createAudioTrack({ clips: [sourceClip] });
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(renderedBuffer);
        mocks.transportStore.value = { tempo: 120 };

        await bounceTrack('track-1', {
            includeInserts: true,
            includeSends: false,
            includeAutomation: false,
            normalization: 'off',
            tailHandling: 'manual',
            destination: 'replace',
        });

        // 5s at 120bpm = 10 beats → endBeat 4 + 10 = 14
        expect(mocks.renderTrackOffline).toHaveBeenCalledWith(sourceTrack, 0, 14, expect.objectContaining({}));
    });

    it('falls back to 120bpm for the tail when transport has no tempo', async () => {
        const renderedBuffer = createTestAudioBuffer();
        const sourceTrack = createAudioTrack({ clips: [createAudioClip({ startBeat: 0, endBeat: 4 })] });
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(renderedBuffer);
        mocks.transportStore.value = null;

        await bounceTrack('track-1', {
            includeInserts: true,
            includeSends: false,
            includeAutomation: false,
            normalization: 'off',
            tailHandling: 'manual',
            destination: 'replace',
        });

        // null tempo → 120bpm → same 10-beat tail
        expect(mocks.renderTrackOffline).toHaveBeenCalledWith(sourceTrack, 0, 14, expect.objectContaining({}));
    });

    it('creates a new audio track with the bounced clip when destination is new-track', async () => {
        const renderedBuffer = createTestAudioBuffer();
        const sourceClip = createAudioClip({ startBeat: 0, endBeat: 4 });
        const sourceTrack = createAudioTrack({
            clips: [sourceClip],
            devices: [{ id: 'd1', name: 'EQ', type: 'eq', bypassed: false, parameterValues: {} }],
            sends: [{ busId: 'bus', level: 1, preFader: false }],
        });
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(renderedBuffer);

        const didWrite = await bounceTrack('track-1', {
            includeInserts: false,
            includeSends: true,
            includeAutomation: false,
            normalization: 'off',
            tailHandling: 'off',
            destination: 'new-track',
        });

        expect(didWrite).toBe(true);
        // two tracks now: original + new bounced track inserted right after source
        const tracks = mocks.trackStore.value?.tracks ?? [];
        expect(tracks).toHaveLength(2);
        const newTrack = tracks[1];
        expect(tracks[0]?.clips[0]?.muted).toBe(true);
        expect(tracks[0]?.muted).toBe(false);
        expect(newTrack?.muted).toBe(false);
        expect(newTrack?.clips[0]?.muted).toBe(false);
        expect(newTrack?.kind).toBe('audio');
        expect(newTrack?.name).toBe('Guitar (bounce)');
        expect(newTrack?.clips[0]?.audioBufferId).toBe('bounce-track-1-1234567890');
        // includeInserts false → keep devices; includeSends true → clear sends
        expect(newTrack?.devices).toEqual(sourceTrack.devices);
        expect(newTrack?.sends).toEqual([]);
        expect(newTrack?.alternatives).toHaveLength(1);
    });

    it('mutes source clips on new-track bounce in one undo step while preserving already-muted clips and sibling tracks', async () => {
        const renderedBuffer = createTestAudioBuffer();
        const unmutedClip = createAudioClip({ id: 'clip-unmuted', startBeat: 0, endBeat: 4, muted: false });
        const alreadyMutedClip = createAudioClip({ id: 'clip-already-muted', startBeat: 4, endBeat: 8, muted: true });
        const secondUnmutedClip = createAudioClip({ id: 'clip-unmuted-2', startBeat: 8, endBeat: 12, muted: false });
        const sourceTrack = createAudioTrack({
            id: 'track-1',
            clips: [unmutedClip, alreadyMutedClip, secondUnmutedClip],
        });
        const siblingTrack = createAudioTrack({
            id: 'track-2',
            clips: [createAudioClip({ id: 'clip-sibling', trackId: 'track-2' })],
        });
        setTrackStoreState({ tracks: [sourceTrack, siblingTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(renderedBuffer);

        const didWrite = await bounceTrack('track-1', {
            includeInserts: false,
            includeSends: false,
            includeAutomation: false,
            normalization: 'off',
            tailHandling: 'off',
            destination: 'new-track',
        });

        expect(didWrite).toBe(true);
        expect(mocks.pushUndoEntry).toHaveBeenCalledTimes(1);

        const tracks = mocks.trackStore.value?.tracks ?? [];
        expect(tracks).toHaveLength(3);
        expect(tracks[0]?.muted).toBe(false);
        expect(tracks[0]?.clips.find((clip) => clip.id === 'clip-unmuted')?.muted).toBe(true);
        expect(tracks[0]?.clips.find((clip) => clip.id === 'clip-already-muted')?.muted).toBe(true);
        expect(tracks[0]?.clips.find((clip) => clip.id === 'clip-unmuted-2')?.muted).toBe(true);
        expect(tracks[1]?.muted).toBe(false);
        expect(tracks[1]?.clips[0]?.muted).toBe(false);
        expect(tracks[2]).toBe(siblingTrack);

        const [, undo, redo] = getFirstUndoEntry();
        undo();
        const undoneTracks = mocks.trackStore.value?.tracks ?? [];
        expect(undoneTracks).toHaveLength(2);
        expect(undoneTracks[0]?.clips.find((clip) => clip.id === 'clip-unmuted')?.muted).toBe(false);
        expect(undoneTracks[0]?.clips.find((clip) => clip.id === 'clip-already-muted')?.muted).toBe(true);
        expect(undoneTracks[0]?.clips.find((clip) => clip.id === 'clip-unmuted-2')?.muted).toBe(false);
        expect(undoneTracks[1]?.id).toBe('track-2');

        redo();
        const redoneTracks = mocks.trackStore.value?.tracks ?? [];
        expect(redoneTracks).toHaveLength(3);
        expect(redoneTracks[0]?.clips.find((clip) => clip.id === 'clip-unmuted')?.muted).toBe(true);
        expect(redoneTracks[0]?.clips.find((clip) => clip.id === 'clip-already-muted')?.muted).toBe(true);
        expect(redoneTracks[0]?.clips.find((clip) => clip.id === 'clip-unmuted-2')?.muted).toBe(true);
    });

    it('leaves source clips unmuted and pushes no undo entry when new-track bounce fails or is cancelled', async () => {
        const sourceTrack = createAudioTrack({
            clips: [createAudioClip({ id: 'clip-1', muted: false })],
        });
        const baseOptions: BounceOptions = {
            includeInserts: false,
            includeSends: false,
            includeAutomation: false,
            normalization: 'off',
            tailHandling: 'off',
            destination: 'new-track',
        };

        // Render rejects
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockRejectedValueOnce(new Error('Render failed'));
        expect(await bounceTrack('track-1', baseOptions)).toBe(false);
        expect(mocks.trackStore.value?.tracks[0]?.clips[0]?.muted).toBe(false);
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();

        // Render returns null
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValueOnce(null);
        expect(await bounceTrack('track-1', baseOptions)).toBe(false);
        expect(mocks.trackStore.value?.tracks[0]?.clips[0]?.muted).toBe(false);
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();

        // Pre-aborted signal
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        const preAborted = new AbortController();
        preAborted.abort();
        expect(await bounceTrack('track-1', { ...baseOptions, signal: preAborted.signal })).toBe(false);
        expect(mocks.trackStore.value?.tracks[0]?.clips[0]?.muted).toBe(false);
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
    });

    it('preserves track.muted when bouncing an already-muted track to a new track while muting its source clips', async () => {
        const sourceTrack = createAudioTrack({
            muted: true,
            clips: [createAudioClip({ id: 'clip-1', muted: false })],
        });
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

        const didWrite = await bounceTrack('track-1', {
            includeInserts: false,
            includeSends: false,
            includeAutomation: false,
            normalization: 'off',
            tailHandling: 'off',
            destination: 'new-track',
        });

        expect(didWrite).toBe(true);
        const tracks = mocks.trackStore.value?.tracks ?? [];
        expect(tracks).toHaveLength(2);
        expect(tracks[0]?.muted).toBe(true);
        expect(tracks[0]?.clips[0]?.muted).toBe(true);
        expect(tracks[1]?.muted).toBe(true);
        expect(tracks[1]?.clips[0]?.muted).toBe(false);
    });

    it('preserves devices and sends on the new track when neither inserts nor sends are included', async () => {
        const renderedBuffer = createTestAudioBuffer();
        const devices = [{ id: 'd1', name: 'EQ', type: 'eq', bypassed: false, parameterValues: {} }];
        const sends = [{ busId: 'bus', level: 1, preFader: false }];
        const sourceTrack = createAudioTrack({ clips: [createAudioClip({})], devices, sends });
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(renderedBuffer);

        await bounceTrack('track-1', {
            includeInserts: false,
            includeSends: false,
            includeAutomation: false,
            normalization: 'off',
            tailHandling: 'off',
            destination: 'new-track',
        });

        const newTrack = mocks.trackStore.value?.tracks[1];
        expect(newTrack?.devices).toEqual(devices);
        expect(newTrack?.sends).toEqual(sends);
    });

    it('keeps the original devices on replace when inserts are not included', async () => {
        const renderedBuffer = createTestAudioBuffer();
        const devices = [{ id: 'd1', name: 'EQ', type: 'eq', bypassed: false, parameterValues: {} }];
        const sourceTrack = createAudioTrack({ clips: [createAudioClip({})], devices });
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(renderedBuffer);

        await bounceTrack('track-1', {
            includeInserts: false,
            includeSends: false,
            includeAutomation: false,
            normalization: 'off',
            tailHandling: 'off',
            destination: 'replace',
        });

        const replaced = mocks.trackStore.value?.tracks[0];
        expect(replaced?.devices).toEqual(devices);
    });

    it('leaves sibling tracks untouched when replacing only the target track', async () => {
        const renderedBuffer = createTestAudioBuffer();
        const targetClip = createAudioClip({ id: 'clip-target', startBeat: 0, endBeat: 4 });
        const targetTrack = createAudioTrack({ id: 'track-1', clips: [targetClip] });
        const siblingTrack = createAudioTrack({
            id: 'track-2',
            clips: [createAudioClip({ id: 'clip-sibling', trackId: 'track-2' })],
        });
        setTrackStoreState({ tracks: [targetTrack, siblingTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(renderedBuffer);

        await bounceTrack('track-1', {
            includeInserts: true,
            includeSends: false,
            includeAutomation: false,
            normalization: 'off',
            tailHandling: 'off',
            destination: 'replace',
        });

        const tracks = mocks.trackStore.value?.tracks ?? [];
        expect(tracks).toHaveLength(2);
        // Sibling is passed through by identity — same reference, untouched.
        expect(tracks[1]).toBe(siblingTrack);
    });

    it('clears inserts on the new track when includeInserts is true', async () => {
        const renderedBuffer = createTestAudioBuffer();
        const devices = [{ id: 'd1', name: 'EQ', type: 'eq', bypassed: false, parameterValues: {} }];
        const sourceTrack = createAudioTrack({ clips: [createAudioClip({})], devices });
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(renderedBuffer);

        await bounceTrack('track-1', {
            includeInserts: true,
            includeSends: false,
            includeAutomation: false,
            normalization: 'off',
            tailHandling: 'off',
            destination: 'new-track',
        });

        const newTrack = mocks.trackStore.value?.tracks[1];
        expect(newTrack?.devices).toEqual([]);
    });

    it('returns false when the store is cleared between render and commit', async () => {
        const renderedBuffer = createTestAudioBuffer();
        const sourceTrack = createAudioTrack();
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(renderedBuffer);
        // Simulate the store being torn down during the async render gap
        mocks.renderTrackOffline.mockImplementation(async () => {
            mocks.trackStore.value = null;
            return renderedBuffer;
        });

        const didWrite = await bounceTrack('track-1', {
            includeInserts: false,
            includeSends: false,
            includeAutomation: false,
            normalization: 'off',
            tailHandling: 'off',
            destination: 'replace',
        });

        expect(didWrite).toBe(false);
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
    });

    it('forwards options.signal as abortSignal, gates onWarning on current project, and short-circuits if pre-aborted', async () => {
        const sourceTrack = createAudioTrack();
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        const preAborted = new AbortController();
        preAborted.abort();

        const preResult = await bounceTrack('track-1', {
            includeInserts: false,
            includeSends: false,
            includeAutomation: false,
            normalization: 'off',
            tailHandling: 'off',
            destination: 'replace',
            signal: preAborted.signal,
        });
        expect(preResult).toBe(false);
        expect(mocks.renderTrackOffline).not.toHaveBeenCalled();

        const controller = new AbortController();
        mocks.renderTrackOffline.mockImplementationOnce(async (_track, _start, _end, opts) => {
            const renderOpts = opts as { abortSignal?: AbortSignal; onWarning?: (message: string) => void };
            expect(renderOpts.abortSignal).toBe(controller.signal);
            renderOpts.onWarning?.('Active warning');
            controller.abort();
            renderOpts.onWarning?.('Suppressed warning after abort');
            return createTestAudioBuffer();
        });

        const didWrite = await bounceTrack('track-1', {
            includeInserts: false,
            includeSends: false,
            includeAutomation: false,
            normalization: 'off',
            tailHandling: 'off',
            destination: 'replace',
            signal: controller.signal,
        });
        expect(didWrite).toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledWith('Active warning', 'warning');
        expect(mocks.notifyUser).not.toHaveBeenCalledWith('Suppressed warning after abort', 'warning');
    });

    it('renders the union span of multiple clips and applies it to a single bounced clip', async () => {
        const renderedBuffer = createTestAudioBuffer();
        // Order the clips so the first sets both the min start and max end; the
        // second clip establishes neither a new min nor a new max.
        const wide = createAudioClip({ id: 'wide', startBeat: 0, endBeat: 10 });
        const inner = createAudioClip({ id: 'inner', startBeat: 4, endBeat: 6 });
        const sourceTrack = createAudioTrack({ clips: [wide, inner] });
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(renderedBuffer);

        await bounceTrack('track-1', {
            includeInserts: false,
            includeSends: false,
            includeAutomation: false,
            normalization: 'off',
            tailHandling: 'off',
            destination: 'replace',
        });

        // The bounce spans the union [0, 10] of both clips.
        expect(mocks.renderTrackOffline).toHaveBeenCalledWith(sourceTrack, 0, 10, expect.any(Object));
        const bouncedTrack = mocks.trackStore.value?.tracks[0];
        expect(bouncedTrack?.clips[0]).toEqual(expect.objectContaining({ startBeat: 0, endBeat: 10 }));
    });

    it('undo is a no-op when the store is cleared before the undo runs', async () => {
        const renderedBuffer = createTestAudioBuffer();
        const sourceTrack = createAudioTrack();
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(renderedBuffer);

        await bounceTrack('track-1', {
            includeInserts: false,
            includeSends: false,
            includeAutomation: false,
            normalization: 'off',
            tailHandling: 'off',
            destination: 'replace',
        });

        const [, undo, redo] = getFirstUndoEntry();
        // Tear the store down so both undo and redo hit their guard and become no-ops.
        mocks.trackStore.value = null;
        expect(() => undo()).not.toThrow();
        expect(() => redo()).not.toThrow();
        expect(mocks.trackStore.value).toBeNull();
    });

    describe('auto-tail clip span (#3691)', () => {
        /** Five seconds of captured decay at the harness sample rate. */
        function createDecayBuffer(): AudioBuffer {
            const buffer = createTestAudioBuffer();
            return { ...buffer, length: 5 * 48000, duration: 5 };
        }

        it('spans the bounced clip across the captured decay an auto-tail render holds', async () => {
            const sourceTrack = createAudioTrack({ clips: [createAudioClip({ startBeat: 0, endBeat: 4 })] });
            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockResolvedValue(createDecayBuffer());

            await bounceTrack('track-1', {
                includeInserts: true,
                includeSends: false,
                includeAutomation: false,
                normalization: 'off',
                tailHandling: 'auto',
                destination: 'replace',
            });

            // Beats 0-4 are 2 seconds of music; the buffer holds 5 seconds, which
            // is beat 10 at 120 BPM. Writing 4 would leave the decay unplayed.
            expect(mocks.renderTrackOffline).toHaveBeenCalledWith(
                sourceTrack,
                0,
                4,
                expect.objectContaining({ autoTail: true })
            );
            expect(mocks.trackStore.value?.tracks[0]?.clips[0]).toEqual(
                expect.objectContaining({ startBeat: 0, endBeat: 10 })
            );
        });

        it('keeps the musical end when tail handling is off even if the buffer runs longer', async () => {
            const sourceTrack = createAudioTrack({ clips: [createAudioClip({ startBeat: 0, endBeat: 4 })] });
            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockResolvedValue(createDecayBuffer());

            await bounceTrack('track-1', {
                includeInserts: true,
                includeSends: false,
                includeAutomation: false,
                normalization: 'off',
                tailHandling: 'off',
                destination: 'replace',
            });

            expect(mocks.trackStore.value?.tracks[0]?.clips[0]).toEqual(
                expect.objectContaining({ startBeat: 0, endBeat: 4 })
            );
        });

        it('keeps the manual tail endpoint instead of deriving one from the buffer', async () => {
            const sourceTrack = createAudioTrack({ clips: [createAudioClip({ startBeat: 0, endBeat: 4 })] });
            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockResolvedValue(createDecayBuffer());

            await bounceTrack('track-1', {
                includeInserts: true,
                includeSends: false,
                includeAutomation: false,
                normalization: 'off',
                tailHandling: 'manual',
                destination: 'replace',
            });

            // The 5-second manual tail is already expressed in beats (4 + 10).
            expect(mocks.trackStore.value?.tracks[0]?.clips[0]).toEqual(
                expect.objectContaining({ startBeat: 0, endBeat: 14 })
            );
        });
    });

    describe('committed fader and pan (#3689)', () => {
        function createMixerTrack(): Track {
            return createAudioTrack({ gain: 0.5, pan: -25, clips: [createAudioClip({})] });
        }

        it('commits the baked fader and pan to unity on replace when automation is included', async () => {
            const sourceTrack = createMixerTrack();
            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

            await bounceTrack('track-1', {
                includeInserts: true,
                includeSends: false,
                includeAutomation: true,
                normalization: 'off',
                tailHandling: 'off',
                destination: 'replace',
            });

            // The samples already carry the mixer moves; replaying them through
            // the retained 0.5 fader would audition 0.25.
            const replaced = mocks.trackStore.value?.tracks[0];
            expect(replaced?.gain).toBe(1);
            expect(replaced?.pan).toBe(0);
        });

        it('commits the baked fader and pan to unity on the new track', async () => {
            const sourceTrack = createMixerTrack();
            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

            await bounceTrack('track-1', {
                includeInserts: true,
                includeSends: false,
                includeAutomation: true,
                normalization: 'off',
                tailHandling: 'off',
                destination: 'new-track',
            });

            const newTrack = mocks.trackStore.value?.tracks[1];
            expect(newTrack?.gain).toBe(1);
            expect(newTrack?.pan).toBe(0);
            // The original keeps its fader: it still plays its own (unbaked) clips.
            expect(mocks.trackStore.value?.tracks[0]?.gain).toBe(0.5);
        });

        it('retains the source fader and pan when the bounce does not include automation', async () => {
            const sourceTrack = createMixerTrack();
            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

            await bounceTrack('track-1', {
                includeInserts: true,
                includeSends: false,
                includeAutomation: false,
                normalization: 'off',
                tailHandling: 'off',
                destination: 'replace',
            });

            // Without automation the print is made at a neutral fader, so the
            // destination still owes the track's own values to replay.
            const replaced = mocks.trackStore.value?.tracks[0];
            expect(replaced?.gain).toBe(0.5);
            expect(replaced?.pan).toBe(-25);
        });

        it('commits the baked fader, pan, and mixer automation when the caller owns the undo unit', async () => {
            const gainLane: LaneFixture = { id: 'lane-gain', trackId: 'track-1', parameterId: 'gain' };
            const panLane: LaneFixture = { id: 'lane-pan', trackId: 'track-1', parameterId: 'pan' };
            const deviceLane: LaneFixture = { id: 'lane-device', trackId: 'track-1', parameterId: 'drive' };
            const clipLane: LaneFixture = {
                id: 'lane-clip',
                trackId: 'track-1',
                clipId: 'clip-1',
                parameterId: 'gain',
            };
            const otherTrackLane: LaneFixture = { id: 'lane-other', trackId: 'track-2', parameterId: 'gain' };
            mocks.getAutomationLanes.mockImplementation(() => [
                gainLane,
                panLane,
                deviceLane,
                clipLane,
                otherTrackLane,
            ]);
            const sourceTrack = createMixerTrack();
            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

            // consolidateAllTracks carries gain, pan, and retired mixer automation
            // lanes inside its track-clip-state inverse, so deferred-undo bounces
            // commit mixer state into the track just like standalone bounces (#9013).
            await bounceTrack('track-1', {
                includeInserts: true,
                includeSends: false,
                includeAutomation: true,
                normalization: 'off',
                tailHandling: 'off',
                destination: 'replace',
                recordUndoEntry: false,
            });

            const replaced = mocks.trackStore.value?.tracks[0];
            expect(replaced?.gain).toBe(1);
            expect(replaced?.pan).toBe(0);
            expect(mocks.removeAutomationLane.mock.calls.map((call) => call[0])).toEqual(['lane-gain', 'lane-pan']);
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        });

        it('retires the committed gain/pan lanes, restores them on undo, retires them again on redo', async () => {
            const gainLane: LaneFixture = { id: 'lane-gain', trackId: 'track-1', parameterId: 'gain' };
            const panLane: LaneFixture = { id: 'lane-pan', trackId: 'track-1', parameterId: 'pan' };
            const deviceLane: LaneFixture = { id: 'lane-device', trackId: 'track-1', parameterId: 'drive' };
            const clipLane: LaneFixture = {
                id: 'lane-clip',
                trackId: 'track-1',
                clipId: 'clip-1',
                parameterId: 'gain',
            };
            const otherTrackLane: LaneFixture = { id: 'lane-other', trackId: 'track-2', parameterId: 'gain' };
            mocks.getAutomationLanes.mockImplementation(() => [
                gainLane,
                panLane,
                deviceLane,
                clipLane,
                otherTrackLane,
            ]);
            const sourceTrack = createAudioTrack({ gain: 0.5, clips: [createAudioClip({})] });
            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

            await bounceTrack('track-1', {
                includeInserts: true,
                includeSends: false,
                includeAutomation: true,
                normalization: 'off',
                tailHandling: 'off',
                destination: 'replace',
            });

            // Only the target's track-level mixer lanes were baked into the
            // samples; device, clip-scoped and foreign lanes stay.
            expect(mocks.removeAutomationLane.mock.calls.map((call) => call[0])).toEqual(['lane-gain', 'lane-pan']);

            const [, undo, redo] = getFirstUndoEntry();
            undo();
            expect(mocks.restoreAutomationLanes).toHaveBeenCalledWith([gainLane, panLane]);
            redo();
            expect(mocks.removeAutomationLane.mock.calls.map((call) => call[0])).toEqual([
                'lane-gain',
                'lane-pan',
                'lane-gain',
                'lane-pan',
            ]);
        });

        it('retires no automation lanes when the destination is a new track', async () => {
            const gainLane: LaneFixture = { id: 'lane-gain', trackId: 'track-1', parameterId: 'gain' };
            mocks.getAutomationLanes.mockImplementation(() => [gainLane]);
            const sourceTrack = createAudioTrack({ gain: 0.5, clips: [createAudioClip({})] });
            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

            await bounceTrack('track-1', {
                includeInserts: true,
                includeSends: false,
                includeAutomation: true,
                normalization: 'off',
                tailHandling: 'off',
                destination: 'new-track',
            });

            // The new track has a fresh id, so the lanes do not follow it and
            // cannot double-apply.
            expect(mocks.removeAutomationLane).not.toHaveBeenCalled();
        });

        it('keeps fader, pan, sends, and mixer automation live on replace when an unbaked pre-fader send is present (#9015)', async () => {
            const gainLane: LaneFixture = { id: 'lane-gain', trackId: 'track-1', parameterId: 'gain' };
            const panLane: LaneFixture = { id: 'lane-pan', trackId: 'track-1', parameterId: 'pan' };
            mocks.getAutomationLanes.mockImplementation(() => [gainLane, panLane]);
            const sends = [{ busId: 'return-bus', level: 0.75, preFader: true }];
            const sourceTrack = createAudioTrack({
                gain: 0.5,
                pan: -25,
                clips: [createAudioClip({})],
                sends,
            });
            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

            await bounceTrack('track-1', {
                includeInserts: true,
                includeSends: false,
                includeAutomation: true,
                normalization: 'off',
                tailHandling: 'off',
                destination: 'replace',
            });

            expect(mocks.renderTrackOffline).toHaveBeenCalledWith(
                sourceTrack,
                0,
                4,
                expect.objectContaining({ targetMixer: 'keepLive' })
            );
            const replaced = mocks.trackStore.value?.tracks[0];
            expect(replaced?.gain).toBe(0.5);
            expect(replaced?.pan).toBe(-25);
            expect(replaced?.sends).toEqual(sends);
            expect(mocks.removeAutomationLane).not.toHaveBeenCalled();
        });

        it('treats a silent bounce with gain 0 and an unbaked pre-fader send as a silent bake (#9015)', async () => {
            const sourceTrack = createAudioTrack({
                gain: 0,
                pan: 0,
                clips: [createAudioClip({})],
                sends: [{ busId: 'return-bus', level: 0.75, preFader: true }],
            });
            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockImplementationOnce(async (_track, _start, _end, options) => {
                const opts = options as {
                    onScheduled?: (tally: {
                        scheduledNotes: number;
                        scheduledBuffers: string[];
                        withheldDeviceTypes: string[];
                    }) => void;
                };
                opts.onScheduled?.({ scheduledNotes: 1, scheduledBuffers: [], withheldDeviceTypes: [] });
                return createTestAudioBuffer();
            });

            const didWrite = await bounceTrack('track-1', {
                includeInserts: true,
                includeSends: false,
                includeAutomation: true,
                normalization: 'off',
                tailHandling: 'off',
                destination: 'replace',
            });

            // Because the unbaked pre-fader send forces keepLive (bakedFaderGain: 1),
            // track.gain === 0 must not suppress silent-bake detection.
            expect(didWrite).toBe(false);
            expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('silent'), 'error');
        });

        it('keeps fader, pan, sends, and clones mixer automation onto new track when an unbaked pre-fader send is present (#9015)', async () => {
            const fullLane = (id: string, trackId: string, parameterId: string, clipId?: string) => {
                const lane: LaneFixture & {
                    parameterName: string;
                    points: Array<{ beat: number; value: number; curve: 'linear'; tension: number }>;
                    objects: never[];
                    visible: boolean;
                    enabled: boolean;
                    collapsed: boolean;
                    minValue: number;
                    maxValue: number;
                } = {
                    id,
                    trackId,
                    parameterId,
                    parameterName: parameterId,
                    points: [{ beat: 0, value: 0.5, curve: 'linear', tension: 0 }],
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    minValue: 0,
                    maxValue: 1,
                };
                if (clipId !== undefined) {
                    lane.clipId = clipId;
                }
                return lane;
            };
            const sourceLanes = [
                fullLane('lane-gain', 'track-1', 'gain'),
                fullLane('lane-pan', 'track-1', 'pan'),
                fullLane('lane-device', 'track-1', 'drive'),
                fullLane('lane-clip', 'track-1', 'gain', 'clip-1'),
                fullLane('lane-other', 'track-2', 'gain'),
            ];
            automationStore.set({ lanes: [] });
            mocks.getAutomationLanes.mockImplementation(() => {
                const storedLanes = automationStore.value?.lanes ?? [];
                return [...sourceLanes, ...storedLanes];
            });
            const sends = [{ busId: 'return-bus', level: 0.75, preFader: true }];
            const sourceTrack = createAudioTrack({
                gain: 0.5,
                pan: -25,
                clips: [createAudioClip({})],
                sends,
            });
            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

            await bounceTrack('track-1', {
                includeInserts: true,
                includeSends: false,
                includeAutomation: true,
                normalization: 'off',
                tailHandling: 'off',
                destination: 'new-track',
            });

            expect(mocks.renderTrackOffline).toHaveBeenCalledWith(
                sourceTrack,
                0,
                4,
                expect.objectContaining({ targetMixer: 'keepLive' })
            );
            const newTrack = mocks.trackStore.value?.tracks[1];
            expect(newTrack?.gain).toBe(0.5);
            expect(newTrack?.pan).toBe(-25);
            expect(newTrack?.sends).toEqual(sends);

            const clonedLanes = (automationStore.value?.lanes ?? []).filter((lane) => lane.trackId === newTrack?.id);
            expect(clonedLanes).toHaveLength(2);
            expect(clonedLanes.map((lane) => lane.parameterId)).toEqual(['gain', 'pan']);
            expect(clonedLanes.every((lane) => lane.clipId === undefined)).toBe(true);
            expect(clonedLanes.every((lane) => lane.id !== 'lane-gain' && lane.id !== 'lane-pan')).toBe(true);

            const clonedIds = clonedLanes.map((lane) => lane.id);
            const [, undo, redo] = getFirstUndoEntry();
            undo();
            expect(mocks.removeAutomationLane.mock.calls.map((call) => call[0])).toEqual(clonedIds);
            redo();
            expect(mocks.restoreAutomationLanes).toHaveBeenCalledWith(clonedLanes);
        });

        it('still bakes and commits fader and pan on replace with a post-fader send when includeSends is false (#9015)', async () => {
            const sourceTrack = createAudioTrack({
                gain: 0.5,
                pan: -25,
                clips: [createAudioClip({})],
                sends: [{ busId: 'return-bus', level: 0.5, preFader: false }],
            });
            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

            await bounceTrack('track-1', {
                includeInserts: true,
                includeSends: false,
                includeAutomation: true,
                normalization: 'off',
                tailHandling: 'off',
                destination: 'replace',
            });

            const renderOptions = mocks.renderTrackOffline.mock.calls[0]?.[3] as { targetMixer?: string } | undefined;
            expect(renderOptions?.targetMixer).not.toBe('keepLive');
            const replaced = mocks.trackStore.value?.tracks[0];
            expect(replaced?.gain).toBe(1);
            expect(replaced?.pan).toBe(0);
        });

        it('still bakes, commits fader and pan, and clears sends on replace with a pre-fader send when includeSends is true (#9015)', async () => {
            const sourceTrack = createAudioTrack({
                gain: 0.5,
                pan: -25,
                clips: [createAudioClip({})],
                sends: [{ busId: 'return-bus', level: 0.75, preFader: true }],
            });
            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

            await bounceTrack('track-1', {
                includeInserts: true,
                includeSends: true,
                includeAutomation: true,
                normalization: 'off',
                tailHandling: 'off',
                destination: 'replace',
            });

            const renderOptions = mocks.renderTrackOffline.mock.calls[0]?.[3] as { targetMixer?: string } | undefined;
            expect(renderOptions?.targetMixer).not.toBe('keepLive');
            const replaced = mocks.trackStore.value?.tracks[0];
            expect(replaced?.gain).toBe(1);
            expect(replaced?.pan).toBe(0);
            expect(replaced?.sends).toEqual([]);
        });

        it('retains fader/pan and clones mixer automation onto new track when includeAutomation is false (#9015)', async () => {
            const fullLane = (id: string, trackId: string, parameterId: string, clipId?: string) => {
                const lane: LaneFixture & {
                    parameterName: string;
                    points: Array<{ beat: number; value: number; curve: 'linear'; tension: number }>;
                    objects: never[];
                    visible: boolean;
                    enabled: boolean;
                    collapsed: boolean;
                    minValue: number;
                    maxValue: number;
                } = {
                    id,
                    trackId,
                    parameterId,
                    parameterName: parameterId,
                    points: [{ beat: 0, value: 0.5, curve: 'linear', tension: 0 }],
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    minValue: 0,
                    maxValue: 1,
                };
                if (clipId !== undefined) {
                    lane.clipId = clipId;
                }
                return lane;
            };
            const sourceLanes = [
                fullLane('lane-gain', 'track-1', 'gain'),
                fullLane('lane-pan', 'track-1', 'pan'),
                fullLane('lane-device', 'track-1', 'drive'),
                fullLane('lane-clip', 'track-1', 'gain', 'clip-1'),
                fullLane('lane-other', 'track-2', 'gain'),
            ];
            automationStore.set({ lanes: [] });
            mocks.getAutomationLanes.mockImplementation(() => {
                const storedLanes = automationStore.value?.lanes ?? [];
                return [...sourceLanes, ...storedLanes];
            });
            const sourceTrack = createAudioTrack({
                gain: 0.5,
                pan: -25,
                clips: [createAudioClip({})],
            });
            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

            await bounceTrack('track-1', {
                includeInserts: true,
                includeSends: false,
                includeAutomation: false,
                normalization: 'off',
                tailHandling: 'off',
                destination: 'new-track',
            });

            const newTrack = mocks.trackStore.value?.tracks[1];
            expect(newTrack?.gain).toBe(0.5);
            expect(newTrack?.pan).toBe(-25);

            const clonedLanes = (automationStore.value?.lanes ?? []).filter((lane) => lane.trackId === newTrack?.id);
            expect(clonedLanes).toHaveLength(2);
            expect(clonedLanes.map((lane) => lane.parameterId)).toEqual(['gain', 'pan']);
            expect(clonedLanes.every((lane) => lane.clipId === undefined)).toBe(true);
            expect(clonedLanes.every((lane) => lane.id !== 'lane-gain' && lane.id !== 'lane-pan')).toBe(true);

            const clonedIds = clonedLanes.map((lane) => lane.id);
            const [, undo, redo] = getFirstUndoEntry();
            undo();
            expect(mocks.removeAutomationLane.mock.calls.map((call) => call[0])).toEqual(clonedIds);
            redo();
            expect(mocks.restoreAutomationLanes).toHaveBeenCalledWith(clonedLanes);
        });

        it('clears the replaced track sends when the bounce captured the returns', async () => {
            const sourceTrack = createAudioTrack({
                clips: [createAudioClip({})],
                sends: [{ busId: 'return-bus', level: 1, preFader: false }],
            });
            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

            await bounceTrack('track-1', {
                includeInserts: false,
                includeSends: true,
                includeAutomation: false,
                normalization: 'off',
                tailHandling: 'off',
                destination: 'replace',
            });

            // The wet is baked into the clip now; the retained send would feed
            // the return a second time.
            expect(mocks.trackStore.value?.tracks[0]?.sends).toEqual([]);
        });

        it('suppresses error notification when renderTrackOffline rejects after AbortSignal cancels the bounce', async () => {
            const sourceTrack = createAudioTrack({ clips: [createAudioClip({})] });
            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            const controller = new AbortController();
            mocks.renderTrackOffline.mockImplementationOnce(async () => {
                controller.abort();
                throw new Error('Offline render failed after cancel');
            });

            const didWrite = await bounceTrack('track-1', {
                includeInserts: true,
                includeSends: false,
                includeAutomation: true,
                normalization: 'off',
                tailHandling: 'off',
                destination: 'replace',
                signal: controller.signal,
            });

            expect(didWrite).toBe(false);
            expect(mocks.notifyUser).not.toHaveBeenCalled();
        });

        it('wires onRenderedEdge into bouncedClip skipMicroFadeIn when frame 0 is non-silent', async () => {
            const sourceTrack = createAudioTrack({
                clips: [createAudioClip({ id: 'c1', startBeat: 2, endBeat: 8 })],
            });
            const makeBuffer = () => {
                const data = Float32Array.from([0.5, 0.5, 0.5, 0]);
                return {
                    sampleRate: 48000,
                    length: data.length,
                    duration: data.length / 48000,
                    numberOfChannels: 1,
                    getChannelData: () => data,
                } as unknown as AudioBuffer;
            };
            const bounceOptions = {
                includeInserts: true,
                includeSends: false,
                includeAutomation: true,
                normalization: 'off' as const,
                tailHandling: 'off' as const,
                destination: 'replace' as const,
            };

            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockImplementationOnce(async (_track, _start, _end, options) => {
                const opts = options as {
                    onRenderedEdge?: (edge: { hasPreEdgeSound: boolean; preEdgeMatchesMicroFadeOut: boolean }) => void;
                };
                opts.onRenderedEdge?.({ hasPreEdgeSound: true, preEdgeMatchesMicroFadeOut: false });
                return makeBuffer();
            });
            expect(await bounceTrack('track-1', bounceOptions)).toBe(true);
            const withPreEdge = mocks.trackStore.value?.tracks[0]?.clips[0];
            expect(Object.hasOwn(withPreEdge!, 'skipMicroFadeIn')).toBe(false);
            expect(withPreEdge?.skipMicroFadeOut).toBe(true);

            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockImplementationOnce(async (_track, _start, _end, options) => {
                const opts = options as {
                    onRenderedEdge?: (edge: { hasPreEdgeSound: boolean; preEdgeMatchesMicroFadeOut: boolean }) => void;
                };
                opts.onRenderedEdge?.({ hasPreEdgeSound: false, preEdgeMatchesMicroFadeOut: false });
                return makeBuffer();
            });
            expect(await bounceTrack('track-1', bounceOptions)).toBe(true);
            const withoutPreEdge = mocks.trackStore.value?.tracks[0]?.clips[0];
            expect(withoutPreEdge?.skipMicroFadeIn).toBe(true);
            expect(withoutPreEdge?.skipMicroFadeOut).toBe(true);
        });

        it('omits the right-edge skip flag when the effective take programme ends before the bounce end', async () => {
            const sourceTrack = createAudioTrack({
                clips: [
                    createAudioClip({ id: 'clip-a', startBeat: 0, endBeat: 8 }),
                    createAudioClip({ id: 'clip-b', startBeat: 0, endBeat: 8 }),
                ],
            });
            // The selected take's [0,8] region masks clip-b, while its placed pass ends at
            // beat 2, so the effective programme ends before the bounce end. Raw clips
            // would still end at the bounce end, so this observes the comped programme.
            takeLaneStore.set({ lanes: [takeLaneWithSpanningTake(true)] });
            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockImplementationOnce(async (_track, _start, _end, options) => {
                const opts = options as {
                    onRenderedEdge?: (edge: { hasPreEdgeSound: boolean; preEdgeMatchesMicroFadeOut: boolean }) => void;
                };
                opts.onRenderedEdge?.({ hasPreEdgeSound: true, preEdgeMatchesMicroFadeOut: false });
                return createFadedEndAudioBuffer();
            });
            const bounceOptions = {
                includeInserts: true,
                includeSends: false,
                includeAutomation: true,
                normalization: 'off' as const,
                tailHandling: 'off' as const,
                destination: 'replace' as const,
            };

            expect(await bounceTrack('track-1', bounceOptions)).toBe(true);

            const bounced = mocks.trackStore.value?.tracks[0]?.clips.find((clip) =>
                clip.id.startsWith('bounced-clip-')
            );
            expect(bounced).toBeDefined();
            expect(Object.hasOwn(bounced!, 'skipMicroFadeOut')).toBe(false);
            expect(Object.hasOwn(bounced!, 'skipMicroFadeIn')).toBe(false);
        });

        it('keeps the right-edge skip flag when no take is selected', async () => {
            const sourceTrack = createAudioTrack({
                clips: [
                    createAudioClip({ id: 'clip-a', startBeat: 0, endBeat: 4 }),
                    createAudioClip({ id: 'clip-b', startBeat: 0, endBeat: 8 }),
                ],
            });
            takeLaneStore.set({ lanes: [takeLaneWithSpanningTake(false)] });
            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockImplementationOnce(async (_track, _start, _end, options) => {
                const opts = options as {
                    onRenderedEdge?: (edge: { hasPreEdgeSound: boolean; preEdgeMatchesMicroFadeOut: boolean }) => void;
                };
                opts.onRenderedEdge?.({ hasPreEdgeSound: true, preEdgeMatchesMicroFadeOut: false });
                return createFadedEndAudioBuffer();
            });
            const bounceOptions = {
                includeInserts: true,
                includeSends: false,
                includeAutomation: true,
                normalization: 'off' as const,
                tailHandling: 'off' as const,
                destination: 'replace' as const,
            };

            expect(await bounceTrack('track-1', bounceOptions)).toBe(true);

            const bounced = mocks.trackStore.value?.tracks[0]?.clips.find((clip) =>
                clip.id.startsWith('bounced-clip-')
            );
            expect(bounced?.skipMicroFadeOut).toBe(true);
            expect(Object.hasOwn(bounced!, 'skipMicroFadeIn')).toBe(false);
        });
    });
});
