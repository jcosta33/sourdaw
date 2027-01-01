import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { REDO_NOT_APPLIED, UNDO_CONFLICT } from '#/modules/Command/useCases';
import { readSecondsAtBeat, readTempoAtBeat } from '#/modules/Transport/stores';
import { projectAudioLoopPassSegments } from '#/utils/audioSourceTime';
import { MICRO_FADE_SECONDS } from '#/utils/clipFadeScheduleClamp';
import { resolveClipLoopOriginAdvance } from '#/utils/clipLoopOrigin';

import { createTake, createTakeLane, type TakeLane } from '../../../models/TakeLane';
import { normalizeTrack, type Clip, type Track } from '../../../models/Track';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { bounceSelection } from '../bounceSelection';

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

type PushUndoEntry = (label: string, undoFn: () => unknown, redoFn: () => unknown) => void;
type FixtureClock = NonNullable<Parameters<typeof readSecondsAtBeat>[0]['clock']>;

const mocks = vi.hoisted(() => {
    type TestTrackStore = {
        value: TrackStoreState | null;
        set: ReturnType<typeof vi.fn<(state: TrackStoreState) => void>>;
    };

    const tempoChanges: FixtureClock['changes'] = [];
    const trackStore: TestTrackStore = {
        value: null,
        set: vi.fn<(state: TrackStoreState) => void>(),
    };

    return {
        tempo: 60,
        tempoChanges,
        cacheAudioBuffer: vi.fn<(input: CacheAudioBufferInput) => string>(),
        pushUndoEntry: vi.fn<PushUndoEntry>(),
        renderTrackOffline: vi.fn<RenderTrackOffline>(),
        notifyUser: vi.fn<(message: string, level: string) => void>(),
        captureProjectRootIdentity: vi.fn(() => 'owner-fixture-root'),
        resolveEligibleClipWriteTarget: vi.fn((): { status: string; trackId?: string } => ({
            status: 'eligible',
            trackId: 'track-1',
        })),
        trackStore,
    };
});

// Owner-use-case fixture: storage/engine boundaries are doubles. The separate
// command integration keeps the real revision history, document and publication.
vi.mock('#/modules/AudioEngine/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/AudioEngine/useCases')>()),
    cacheAudioBuffer: mocks.cacheAudioBuffer,
    getAudioContext: () => ({ sampleRate: 48000 }),
    captureOfflineRenderProjectSource: () => ({
        tracks: mocks.trackStore.value,
        midi: midiMocks.state.value,
        transport: { tempo: mocks.tempo },
        tempoMap: { changes: mocks.tempoChanges },
        sidechainRoutes: [],
        takeLanes: null,
    }),
    captureOfflineRenderRuntimeInput: () => ({
        deviceLatencyMs: new Map(),
        calibrationByDevice: new Map(),
        loadedExternalInstanceIds: new Set(),
        externalPluginParameters: null,
    }),
}));
vi.mock('#/modules/CrdtDocument/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/CrdtDocument/useCases')>()),
    captureProjectRootIdentity: mocks.captureProjectRootIdentity,
    captureProjectRevision: () => 'owner-fixture-revision',
    settlePendingProjectWritesAndCaptureRevision: () => 'owner-fixture-revision',
    getCrdtDoc: () => ({
        tracks: mocks.trackStore.value,
        midi: midiMocks.state.value,
        transport: { tempo: mocks.tempo },
        tempoMap: { changes: mocks.tempoChanges },
    }),
    projectRevisionMatchesLiveWithinProjection: () => true,
}));
vi.mock('#/modules/Command/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
    pushUndoEntry: mocks.pushUndoEntry,
}));

vi.mock('../../../stores/trackStore', () => ({
    trackStore: mocks.trackStore,
}));

vi.mock('../renderOffline', () => ({
    renderTrackOffline: mocks.renderTrackOffline,
}));

vi.mock('../../../stores/resolveEligibleClipWriteTarget', () => ({
    resolveEligibleClipWriteTarget: mocks.resolveEligibleClipWriteTarget,
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));

const midiMocks = vi.hoisted(() => {
    const state: {
        value: {
            notesByClipId: Record<string, Array<Record<string, unknown>>>;
            ccByClipId: Record<string, Array<Record<string, unknown>>>;
            pitchBendByClipId: Record<string, Array<Record<string, unknown>>>;
        } | null;
    } = { value: null };

    function setValue(next: NonNullable<typeof state.value>): void {
        state.value = next;
    }

    return {
        state,
        splitMidiNotesAtBeat: vi.fn(
            (input: {
                sourceClipId: string;
                newClipId: string;
                splitBeat: number;
                discardBeforeBeat?: number;
                copiesLoopMaterial?: boolean;
            }) => {
                // Behavior-faithful partition: drop notes in
                // [discardBeforeBeat, splitBeat), re-base notes >= splitBeat
                // onto the new clip at -splitBeat, trim straddlers. A looping
                // source's fragment copies every row unchanged instead.
                const s = state.value;
                if (!s) {
                    return;
                }
                const source = s.notesByClipId[input.sourceClipId] ?? [];
                if (input.copiesLoopMaterial) {
                    setValue({
                        ...s,
                        notesByClipId: { ...s.notesByClipId, [input.newClipId]: source.map((note) => ({ ...note })) },
                    });
                    return;
                }
                const discardBefore = input.discardBeforeBeat ?? Number.NEGATIVE_INFINITY;
                const kept: Array<Record<string, unknown>> = [];
                const moved: Array<Record<string, unknown>> = [];
                for (const note of source) {
                    const start = note.startBeat as number;
                    if (start >= input.splitBeat) {
                        moved.push({ ...note, startBeat: start - input.splitBeat });
                    } else if (start < discardBefore) {
                        kept.push(note);
                    }
                }
                const notesByClipId = { ...s.notesByClipId, [input.sourceClipId]: kept };
                if (moved.length > 0) {
                    notesByClipId[input.newClipId] = moved;
                }
                setValue({ ...s, notesByClipId });
            }
        ),
    };
});

vi.mock('#/modules/MIDI/useCases', () => ({
    getMidiStoreState: () => midiMocks.state.value,
    removeMidiClipData: (clipIds: readonly string[]) => {
        const s = midiMocks.state.value;
        if (!s) {
            return;
        }
        const notesByClipId = { ...s.notesByClipId };
        const ccByClipId = { ...s.ccByClipId };
        const pitchBendByClipId = { ...s.pitchBendByClipId };
        for (const id of clipIds) {
            delete notesByClipId[id];
            delete ccByClipId[id];
            delete pitchBendByClipId[id];
        }
        midiMocks.state.value = { ...s, notesByClipId, ccByClipId, pitchBendByClipId };
    },
    restoreMidiClipData: (input: {
        clipId: string;
        notesSnapshot: readonly unknown[] | null;
        controlChangeSnapshot: readonly unknown[] | null;
        pitchBendSnapshot: readonly unknown[] | null;
    }) => {
        const s = midiMocks.state.value;
        if (!s) {
            return;
        }
        if (input.notesSnapshot === null && input.controlChangeSnapshot === null && input.pitchBendSnapshot === null) {
            return;
        }
        const notesByClipId = { ...s.notesByClipId };
        const ccByClipId = { ...s.ccByClipId };
        const pitchBendByClipId = { ...s.pitchBendByClipId };
        if (input.notesSnapshot !== null) {
            notesByClipId[input.clipId] = [...input.notesSnapshot] as Array<Record<string, unknown>>;
        }
        if (input.controlChangeSnapshot !== null) {
            ccByClipId[input.clipId] = [...input.controlChangeSnapshot] as Array<Record<string, unknown>>;
        }
        if (input.pitchBendSnapshot !== null) {
            pitchBendByClipId[input.clipId] = [...input.pitchBendSnapshot] as Array<Record<string, unknown>>;
        }
        midiMocks.state.value = { ...s, notesByClipId, ccByClipId, pitchBendByClipId };
    },
    snapshotMidiClipData: (
        state: {
            notesByClipId: Record<string, Array<Record<string, unknown>>>;
            ccByClipId: Record<string, Array<Record<string, unknown>>>;
            pitchBendByClipId: Record<string, Array<Record<string, unknown>>>;
        },
        clipId: string
    ) => ({
        notes: {
            present: Object.hasOwn(state.notesByClipId, clipId),
            value: structuredClone(state.notesByClipId[clipId] ?? []),
        },
        controlChanges: {
            present: Object.hasOwn(state.ccByClipId, clipId),
            value: structuredClone(state.ccByClipId[clipId] ?? []),
        },
        pitchBends: {
            present: Object.hasOwn(state.pitchBendByClipId, clipId),
            value: structuredClone(state.pitchBendByClipId[clipId] ?? []),
        },
    }),
    splitMidiNotesAtBeat: midiMocks.splitMidiNotesAtBeat,
}));

function createTestAudioBuffer(): AudioBuffer {
    const channelData = new Float32Array(128);

    return {
        copyFromChannel: (destination, _channelNumber, bufferOffset = 0) => {
            destination.set(channelData.subarray(bufferOffset, bufferOffset + destination.length));
        },
        copyToChannel: (source, _channelNumber, bufferOffset = 0) => {
            channelData.set(source, bufferOffset);
        },
        duration: 1,
        getChannelData: () => channelData,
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

function takeLaneWithSelection(selected: boolean): TakeLane {
    const lane = createTakeLane('track-1');
    lane.takes = [
        { ...createTake('clip-a', 'Selected take', 2, 6), id: 'take-selected', selected },
        { ...createTake('clip-a', 'Other take', 0, 2), id: 'take-other', selected: false },
    ];
    return lane;
}

function setTrackStoreState(state: TrackStoreState): void {
    mocks.trackStore.value = state;
}

function getFirstUndoEntry(): [string, () => unknown, () => unknown] {
    const call = mocks.pushUndoEntry.mock.calls[0];
    if (!call) {
        throw new Error('Expected an undo entry to be pushed');
    }

    return [call[0], call[1], call[2]];
}

describe('bounceSelection', () => {
    it('splits partially-overlapping clips at the selection edges and cleans removed MIDI data (regression: ledger M-031)', async () => {
        // Left-crossing clip [0,4), fully-inside [4,6), right-crossing [6,10)
        // with the selection at [2,8). Pre-fix, the crossing clips were
        // deleted wholesale and the inside clip's MIDI orphaned.
        const leftCrossing = createAudioClip({ id: 'left-crossing', startBeat: 0, endBeat: 4, type: 'midi' });
        const fullyInside = createAudioClip({ id: 'fully-inside', startBeat: 4, endBeat: 6, type: 'midi' });
        const rightCrossing = createAudioClip({ id: 'right-crossing', startBeat: 6, endBeat: 10, type: 'midi' });
        const track: Track = normalizeTrack({
            id: 'track-1',
            name: 'Track 1',
            kind: 'midi',
            muted: false,
            clips: [leftCrossing, fullyInside, rightCrossing],
        } as unknown as Track);
        mocks.trackStore.value = { tracks: [track], selectedTrackId: 'track-1', ghostClips: [] };
        mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

        const result = await bounceSelection('track-1', 2, 8);

        expect(result).toBe(true);
        const written = mocks.trackStore.set.mock.calls.at(-1)?.[0];
        if (!written) {
            throw new Error('expected trackStore.set');
        }
        const clips = written.tracks[0]!.clips;
        const byId = new Map(clips.map((clip) => [clip.id, clip]));

        // Left part survives with its original id, trimmed to the edge.
        expect(byId.get('left-crossing')?.endBeat).toBe(2);
        // The inside clip is gone (replaced by the bounce), its MIDI cleaned.
        expect(byId.has('fully-inside')).toBe(false);
        expect(midiMocks.state.value?.notesByClipId['fully-inside']).toBeUndefined();
        // The right part survives on a fresh id at the selection end.
        const rightParts = clips.filter((clip) => clip.startBeat === 8 && clip.id !== 'fully-inside');
        const keptRight = rightParts.find((clip) => clip.id.startsWith('clip-bsel-'));
        expect(keptRight?.endBeat).toBe(10);
        expect(keptRight?.midiOffsetBeats).toBe(0);
        // Bounced clip occupies the selection.
        expect(clips.some((clip) => clip.type === 'audio' && clip.startBeat === 2 && clip.endBeat === 8)).toBe(true);
        // Notes partitioned at media beats with in-selection notes discarded.
        expect(midiMocks.splitMidiNotesAtBeat).toHaveBeenCalledTimes(2);
        expect(midiMocks.splitMidiNotesAtBeat).toHaveBeenCalledWith(
            expect.objectContaining({ sourceClipId: 'right-crossing', splitBeat: 2, discardBeforeBeat: 2 })
        );
    });

    it('undo reinstates pre-bounce notes and redo reapplies the partition (regression: PR #621 review)', async () => {
        // A right-crossing MIDI clip [6,10) over selection [2,8): one note
        // inside the selection (media 0.5) and one outside (media 3).
        midiMocks.state.value = {
            notesByClipId: {
                'right-crossing': [
                    { id: 'n-in', pitch: 60, startBeat: 0.5, duration: 0.5, velocity: 100 },
                    { id: 'n-out', pitch: 64, startBeat: 3, duration: 0.5, velocity: 100 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        };
        const rightCrossing = createAudioClip({ id: 'right-crossing', startBeat: 6, endBeat: 10, type: 'midi' });
        const track: Track = normalizeTrack({
            id: 'track-1',
            name: 'Track 1',
            kind: 'midi',
            muted: false,
            clips: [rightCrossing],
        } as unknown as Track);
        mocks.trackStore.value = { tracks: [track], selectedTrackId: 'track-1', ghostClips: [] };
        mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

        const result = await bounceSelection('track-1', 2, 8);
        expect(result).toBe(true);

        // Post-bounce: the source entry is gone; the kept right part holds
        // the outside note re-based to media 1 on a fresh id.
        expect(midiMocks.state.value?.notesByClipId['right-crossing']).toBeUndefined();
        const postEntries = Object.entries(midiMocks.state.value?.notesByClipId ?? {});
        const [, keptNotes] = postEntries.find(([id]) => id.startsWith('clip-bsel-')) ?? [];
        expect(keptNotes).toMatchObject([{ id: 'n-out', startBeat: 1 }]);

        const undoCallback = mocks.pushUndoEntry.mock.calls[0]?.[1];
        const redoCallback = mocks.pushUndoEntry.mock.calls[0]?.[2];
        if (!undoCallback || !redoCallback) {
            throw new Error('expected an undo entry');
        }

        // Undo: both original notes return under the source id with their
        // identities intact; the generated right-part entry disappears.
        undoCallback();
        expect(midiMocks.state.value?.notesByClipId['right-crossing']).toEqual([
            { id: 'n-in', pitch: 60, startBeat: 0.5, duration: 0.5, velocity: 100 },
            { id: 'n-out', pitch: 64, startBeat: 3, duration: 0.5, velocity: 100 },
        ]);
        expect(Object.keys(midiMocks.state.value?.notesByClipId ?? {}).some((id) => id.startsWith('clip-bsel-'))).toBe(
            false
        );

        // Redo: the post-bounce partition returns exactly.
        redoCallback();
        expect(midiMocks.state.value?.notesByClipId['right-crossing']).toBeUndefined();
        const redoEntries = Object.entries(midiMocks.state.value?.notesByClipId ?? {});
        const [, redoNotes] = redoEntries.find(([id]) => id.startsWith('clip-bsel-')) ?? [];
        expect(redoNotes).toMatchObject([{ id: 'n-out', startBeat: 1 }]);
    });

    it('captures and restores control-change and pitch-bend snapshots alongside notes', async () => {
        // The midi snapshot must freeze cc/pitch-bend when present (truthy
        // branches in captureMidiClipData), and undo must reinstate them.
        midiMocks.state.value = {
            notesByClipId: {
                'right-crossing': [{ id: 'n-in', pitch: 60, startBeat: 0.5, duration: 0.5, velocity: 100 }],
            },
            ccByClipId: { 'right-crossing': [{ id: 'cc-1', controller: 1, value: 64, beat: 0, channel: 0 }] },
            pitchBendByClipId: { 'right-crossing': [{ id: 'pb-1', value: 128, beat: 0, channel: 0 }] },
        };
        const rightCrossing = createAudioClip({ id: 'right-crossing', startBeat: 6, endBeat: 10, type: 'midi' });
        const track: Track = normalizeTrack({
            id: 'track-1',
            name: 'Track 1',
            kind: 'midi',
            muted: false,
            clips: [rightCrossing],
        } as unknown as Track);
        mocks.trackStore.value = { tracks: [track], selectedTrackId: 'track-1', ghostClips: [] };
        mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

        const result = await bounceSelection('track-1', 2, 8);
        expect(result).toBe(true);

        // Undo reinstates the frozen cc and pitch-bend alongside the notes.
        const undoCallback = mocks.pushUndoEntry.mock.calls[0]?.[1];
        if (!undoCallback) {
            throw new Error('expected an undo entry');
        }
        undoCallback();

        expect(midiMocks.state.value?.ccByClipId['right-crossing']).toEqual([
            { id: 'cc-1', controller: 1, value: 64, beat: 0, channel: 0 },
        ]);
        expect(midiMocks.state.value?.pitchBendByClipId['right-crossing']).toEqual([
            { id: 'pb-1', value: 128, beat: 0, channel: 0 },
        ]);
    });

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.captureProjectRootIdentity.mockReturnValue('owner-fixture-root');
        mocks.tempo = 60;
        mocks.tempoChanges = [];
        vi.useFakeTimers();
        vi.setSystemTime(1234567890);
        vi.spyOn(crypto, 'randomUUID').mockReturnValue('11111111-1111-4111-8111-111111111111');

        mocks.trackStore.set.mockImplementation((state) => {
            mocks.trackStore.value = state;
        });
        mocks.cacheAudioBuffer.mockImplementation((input) => input.bufferId ?? 'generated-buffer-id');
        midiMocks.state.value = { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} };
    });

    afterEach(() => {
        takeLaneStore.set({ lanes: [] });
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('should clip the selected range, cache the render, and preserve undo snapshots', async () => {
        const renderedBuffer = createTestAudioBuffer();
        const beforeClip = createAudioClip({ id: 'clip-before', startBeat: 0, endBeat: 1 });
        const selectedClip = createAudioClip({ id: 'clip-selected', startBeat: 2, endBeat: 6 });
        const afterClip = createAudioClip({ id: 'clip-after', startBeat: 9, endBeat: 10 });
        const sourceTrack = createAudioTrack({
            clips: [beforeClip, selectedClip, afterClip],
        });

        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(renderedBuffer);

        const didWrite = await bounceSelection('track-1', 2, 6);

        const expectedBufferId = 'bounce-sel-track-1-11111111-1111-4111-8111-111111111111';
        expect(mocks.renderTrackOffline).toHaveBeenCalledWith(
            expect.objectContaining({
                clips: [beforeClip, selectedClip, afterClip],
            }),
            2,
            6,
            // The selection bounce now watches what the render scheduled, so it
            // can refuse to delete the MIDI in exchange for a silent clip.
            // The bounced clip is placed at the selection start, so the print is put back on the timeline.
            {
                onScheduled: expect.any(Function),
                onRenderedEdge: expect.any(Function),
                targetMixer: 'keepLive',
                includeInserts: false,
                includeSends: false,
                includeAutomation: true,
                cropPrintedLatency: true,
            }
        );
        expect(mocks.cacheAudioBuffer).toHaveBeenCalledWith({ buffer: renderedBuffer, bufferId: expectedBufferId });

        const bouncedTrack = mocks.trackStore.value?.tracks[0];
        expect(bouncedTrack?.clips).toEqual([
            beforeClip,
            afterClip,
            expect.objectContaining({
                id: 'bounced-sel-11111111-1111-4111-8111-111111111111',
                trackId: 'track-1',
                name: 'Guitar (selection bounce)',
                startBeat: 2,
                endBeat: 6,
                audioBufferId: expectedBufferId,
            }),
        ]);

        const [label, undo, redo] = getFirstUndoEntry();
        expect(label).toBe('Bounce Selection');

        undo();
        expect(mocks.trackStore.value?.tracks).toEqual([sourceTrack]);

        redo();
        expect(mocks.trackStore.value?.tracks[0]?.clips).toEqual(bouncedTrack?.clips);
        expect(didWrite).toBe(true);
    });

    it('reports no-write when offline rendering rejects a dormant VCA selection', async () => {
        const sourceTrack = createAudioTrack();
        Object.defineProperty(sourceTrack, 'kind', { value: 'vca' });
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(null);

        const didWrite = await bounceSelection('track-1', 0, 4);

        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(crypto.randomUUID).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        expect(mocks.trackStore.set).not.toHaveBeenCalled();
        expect(didWrite).toBe(false);
    });

    it('discards a completed render when the destination disappears while rendering', async () => {
        const renderedBuffer = createTestAudioBuffer();
        const sourceTrack = createAudioTrack();
        let finishRender = (_buffer: AudioBuffer | null): void => {
            throw new Error('Expected the render promise to be controlled by the test');
        };
        const pendingRender = new Promise<AudioBuffer | null>((resolve) => {
            finishRender = resolve;
        });
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockReturnValue(pendingRender);

        const pendingBounce = bounceSelection('track-1', 0, 4);
        expect(mocks.renderTrackOffline).toHaveBeenCalledTimes(1);
        setTrackStoreState({ tracks: [], selectedTrackId: null });
        finishRender(renderedBuffer);

        const didWrite = await pendingBounce;

        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(crypto.randomUUID).not.toHaveBeenCalled();
        expect(mocks.trackStore.set).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        expect(didWrite).toBe(false);
    });

    it('reports no-write when the track store has not loaded', async () => {
        mocks.trackStore.value = null;

        const didWrite = await bounceSelection('track-1', 0, 4);

        expect(mocks.renderTrackOffline).not.toHaveBeenCalled();
        expect(didWrite).toBe(false);
    });

    it('reports no-write when the target track does not exist', async () => {
        setTrackStoreState({ tracks: [], selectedTrackId: null });

        const didWrite = await bounceSelection('missing-track', 0, 4);

        expect(mocks.renderTrackOffline).not.toHaveBeenCalled();
        expect(didWrite).toBe(false);
    });

    it('refuses a routed MIDI source before rendering or writing', async () => {
        const sourceTrack = createAudioTrack({ kind: 'midi', midiOutputTrackId: 'destination' });
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

        const didWrite = await bounceSelection('track-1', 0, 4);

        expect(mocks.renderTrackOffline).not.toHaveBeenCalled();
        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('Clear its MIDI routing'), 'warning');
        expect(didWrite).toBe(false);
    });

    it('refuses a routed MIDI destination before rendering or writing', async () => {
        const destinationTrack = createAudioTrack({ kind: 'midi' });
        const sourceTrack = createAudioTrack({
            id: 'source-track',
            name: 'Routed source',
            kind: 'midi',
            midiOutputTrackId: 'track-1',
        });
        setTrackStoreState({ tracks: [destinationTrack, sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

        const didWrite = await bounceSelection('track-1', 0, 4);

        expect(mocks.renderTrackOffline).not.toHaveBeenCalled();
        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('Clear its MIDI routing'), 'warning');
        expect(didWrite).toBe(false);
    });

    it('reports no-write when no clips fall inside the selection range', async () => {
        // Clip sits entirely outside [2,6) → clipsInRange is empty.
        const outsideClip = createAudioClip({ id: 'clip-outside', startBeat: 8, endBeat: 12 });
        const sourceTrack = createAudioTrack({ clips: [outsideClip] });
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });

        const didWrite = await bounceSelection('track-1', 2, 6);

        expect(mocks.renderTrackOffline).not.toHaveBeenCalled();
        expect(didWrite).toBe(false);
    });

    it('reports no-write when the offline render returns no buffer', async () => {
        const selectedClip = createAudioClip({ id: 'clip-selected', startBeat: 2, endBeat: 6 });
        const sourceTrack = createAudioTrack({ clips: [selectedClip] });
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(null);

        const didWrite = await bounceSelection('track-1', 2, 6);

        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        expect(didWrite).toBe(false);
    });

    // This is the most destructive of the bake paths — it removes MIDI data
    // outright — so a render that refuses over a device it cannot include has to
    // reach the user before anything is written, not vanish as an unhandled
    // rejection behind the selection command.
    it('surfaces a refused render to the user and writes nothing', async () => {
        const selectedClip = createAudioClip({ id: 'clip-selected', startBeat: 2, endBeat: 6 });
        const sourceTrack = createAudioTrack({ clips: [selectedClip] });
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockRejectedValue(
            Object.assign(new Error('Track "Guitar" hosts the plugin "Analog EQ" (external-plugin)'), {
                _tag: 'Export',
            })
        );

        const didWrite = await bounceSelection('track-1', 2, 6);

        expect(didWrite).toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Track "Guitar" hosts the plugin "Analog EQ" (external-plugin)',
            'error'
        );
        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.trackStore.set).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
    });

    it('keeps both outside parts when a clip spans the entire selection', async () => {
        // A single clip [0,10) over selection [2,8): kept as a left part [0,2)
        // and a right part [8,10), with the bounce filling [2,8).
        const spanningClip = createAudioClip({ id: 'clip-span', startBeat: 0, endBeat: 10 });
        const sourceTrack = createAudioTrack({ clips: [spanningClip] });
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

        const didWrite = await bounceSelection('track-1', 2, 8);

        expect(didWrite).toBe(true);
        const written = mocks.trackStore.set.mock.calls.at(-1)?.[0];
        if (!written) {
            throw new Error('expected trackStore.set');
        }
        const clips = written.tracks[0]!.clips;
        // left part keeps the original id, trimmed to the left edge
        const left = clips.find((c) => c.id === 'clip-span');
        expect(left?.startBeat).toBe(0);
        expect(left?.endBeat).toBe(2);
        // right part on a fresh id at the selection end
        const right = clips.find((c) => c.id.startsWith('clip-bsel-') && c.startBeat === 8);
        expect(right?.endBeat).toBe(10);
        // bounce fills the selection
        expect(clips.some((c) => c.type === 'audio' && c.startBeat === 2 && c.endBeat === 8)).toBe(true);
    });

    it('partitions MIDI notes when a midi clip spans the entire selection', async () => {
        // A midi clip [0,10) over selection [2,8): the spanning branch must
        // register a split op so the in-selection notes move to the right part.
        midiMocks.state.value = {
            notesByClipId: {
                'clip-span-midi': [
                    { id: 'n-in', pitch: 60, startBeat: 5, duration: 0.5, velocity: 100 },
                    { id: 'n-out', pitch: 64, startBeat: 9, duration: 0.5, velocity: 100 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        };
        const spanningMidi = createAudioClip({ id: 'clip-span-midi', startBeat: 0, endBeat: 10, type: 'midi' });
        const track = normalizeTrack({
            id: 'track-1',
            name: 'Midi',
            kind: 'midi',
            clips: [spanningMidi],
        } as unknown as Track);
        setTrackStoreState({ tracks: [track], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

        await bounceSelection('track-1', 2, 8);

        // The spanning midi clip triggers exactly one split op for the right part.
        expect(midiMocks.splitMidiNotesAtBeat).toHaveBeenCalledTimes(1);
        const splitCall = midiMocks.splitMidiNotesAtBeat.mock.calls[0]?.[0];
        expect(splitCall?.sourceClipId).toBe('clip-span-midi');
        expect(splitCall?.newClipId.startsWith('clip-bsel-')).toBe(true);
    });

    describe.each(['audio', 'midi'] as const)('fades of the pieces kept from a %s clip', (type) => {
        async function bounceFadedClip(
            clip: Pick<Clip, 'startBeat' | 'endBeat' | 'fadeInBeats' | 'fadeOutBeats'>,
            selection: { startBeat: number; endBeat: number }
        ) {
            const source = createAudioClip({ ...clip, id: 'faded', type });
            setTrackStoreState({
                tracks: [createAudioTrack({ kind: type, clips: [source] })],
                selectedTrackId: 'track-1',
            });
            mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

            expect(await bounceSelection('track-1', selection.startBeat, selection.endBeat)).toBe(true);

            return mocks.trackStore.value!.tracks[0]!.clips.map(
                ({ startBeat, endBeat, fadeInBeats, fadeOutBeats }) => ({
                    startBeat,
                    endBeat,
                    fadeInBeats,
                    fadeOutBeats,
                })
            );
        }

        it('removes both fades at the cuts when the selection is inside the clip', async () => {
            const clips = await bounceFadedClip(
                { startBeat: 0, endBeat: 10, fadeInBeats: 1.5, fadeOutBeats: 2.5 },
                { startBeat: 3, endBeat: 7 }
            );

            expect(clips).toEqual([
                { startBeat: 0, endBeat: 3, fadeInBeats: 1.5, fadeOutBeats: 0 },
                { startBeat: 7, endBeat: 10, fadeInBeats: 0, fadeOutBeats: 2.5 },
                { startBeat: 3, endBeat: 7, fadeInBeats: 0, fadeOutBeats: 0 },
            ]);
        });

        it('removes the fade-out of the piece kept left of the selection', async () => {
            const clips = await bounceFadedClip(
                { startBeat: 0, endBeat: 10, fadeInBeats: 1.5, fadeOutBeats: 2.5 },
                { startBeat: 6, endBeat: 12 }
            );

            expect(clips).toEqual([
                { startBeat: 0, endBeat: 6, fadeInBeats: 1.5, fadeOutBeats: 0 },
                { startBeat: 6, endBeat: 12, fadeInBeats: 0, fadeOutBeats: 0 },
            ]);
        });

        it('removes the fade-in of the piece kept right of the selection', async () => {
            const clips = await bounceFadedClip(
                { startBeat: 4, endBeat: 14, fadeInBeats: 1.5, fadeOutBeats: 2.5 },
                { startBeat: 2, endBeat: 7 }
            );

            expect(clips).toEqual([
                { startBeat: 7, endBeat: 14, fadeInBeats: 0, fadeOutBeats: 2.5 },
                { startBeat: 2, endBeat: 7, fadeInBeats: 0, fadeOutBeats: 0 },
            ]);
        });

        it('slices audio outer fades to the cut edge and keeps MIDI outer fades at full length', async () => {
            const clips = await bounceFadedClip(
                { startBeat: 0, endBeat: 10, fadeInBeats: 4, fadeOutBeats: 3 },
                { startBeat: 2, endBeat: 8 }
            );
            const expected = {
                audio: [
                    { startBeat: 0, endBeat: 2, fadeInBeats: 2, fadeOutBeats: 0 },
                    { startBeat: 8, endBeat: 10, fadeInBeats: 0, fadeOutBeats: 2 },
                    { startBeat: 2, endBeat: 8, fadeInBeats: 0, fadeOutBeats: 0 },
                ],
                midi: [
                    { startBeat: 0, endBeat: 2, fadeInBeats: 4, fadeOutBeats: 0 },
                    { startBeat: 8, endBeat: 10, fadeInBeats: 0, fadeOutBeats: 3 },
                    { startBeat: 2, endBeat: 8, fadeInBeats: 0, fadeOutBeats: 0 },
                ],
            };

            expect(clips).toEqual(expected[type]);
        });

        it('keeps no piece and no fade when the selection covers the whole clip', async () => {
            const clips = await bounceFadedClip(
                { startBeat: 2, endBeat: 8, fadeInBeats: 1.5, fadeOutBeats: 2.5 },
                { startBeat: 2, endBeat: 8 }
            );

            expect(clips).toEqual([{ startBeat: 2, endBeat: 8, fadeInBeats: 0, fadeOutBeats: 0 }]);
        });
    });

    function keptFragment(): Clip {
        const written = mocks.trackStore.set.mock.calls.at(-1)?.[0];
        if (!written) {
            throw new Error('expected trackStore.set');
        }
        const fragment = written.tracks[0]!.clips.find(
            (clip: Clip) => clip.id.startsWith('clip-bsel-') && !clip.id.startsWith('clip-bsel-discard')
        );
        if (!fragment) {
            throw new Error('expected the kept right fragment');
        }
        return fragment;
    }

    /**
     * The geometry every audio loop reader recovers per pass
     * (`scheduleAudioClips`, `projectOfflineAudioClipPlaybacks`): the region
     * the clip was looped with, `audioOffsetBeats - (startBeat -
     * loopOriginBeat)`, and the phase the pass enters it at,
     * `advance % loopLength`.
     */
    function regionOf(clip: Clip): { region: number; entry: number } {
        const advance = resolveClipLoopOriginAdvance({
            startBeat: clip.startBeat,
            loopOriginBeat: clip.loopOriginBeat,
            loopEnabled: clip.loopEnabled ?? false,
        });
        return {
            region: (clip.audioOffsetBeats ?? 0) - advance,
            entry: ((advance % 4) + 4) % 4,
        };
    }

    it('a spanning looped MIDI fragment keeps the source basis and every row of its loop', async () => {
        // Looped [0,10), L=4, anchored at 0: window [0,4). Bounce selection
        // [2,8) leaves the left half [0,2) and a right fragment [8,10).
        midiMocks.state.value = {
            notesByClipId: {
                'clip-span-midi': [
                    { id: 'n-left', pitch: 60, startBeat: 1, duration: 0.5, velocity: 100 },
                    { id: 'n-in', pitch: 62, startBeat: 3, duration: 0.5, velocity: 100 },
                    { id: 'n-right', pitch: 64, startBeat: 9, duration: 0.5, velocity: 100 },
                    { id: 'n-tail', pitch: 65, startBeat: 13, duration: 0.5, velocity: 100 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        };
        const spanningMidi = createAudioClip({
            id: 'clip-span-midi',
            startBeat: 0,
            endBeat: 10,
            type: 'midi',
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 0,
        });
        const track = normalizeTrack({
            id: 'track-1',
            name: 'Midi',
            kind: 'midi',
            clips: [spanningMidi],
        } as unknown as Track);
        setTrackStoreState({ tracks: [track], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

        const result = await bounceSelection('track-1', 2, 8);
        expect(result).toBe(true);

        const fragment = keptFragment();
        expect(fragment.startBeat).toBe(8);
        // The looping source's basis carries: the content offset advances to
        // the selection end, the anchor and the loop length stay the source's,
        // and the fragment holds every row of the loop, so it plays the
        // source's passes from beat 8 on. The re-based restamp (#5495) entered
        // the loop at its head instead, a phase shift for any cut off the loop
        // grid. The dedicated specs score the same derivation end-to-end
        // (selectedTimeRangeDeletionLoopOrigin.spec.ts).
        expect(fragment.midiOffsetBeats).toBe(8);
        expect(fragment.loopOriginBeat).toBe(0);
        expect(fragment.loopLength).toBe(4);
        expect(midiMocks.splitMidiNotesAtBeat).toHaveBeenCalledWith(
            expect.objectContaining({ sourceClipId: 'clip-span-midi', copiesLoopMaterial: true })
        );
        expect(midiMocks.state.value?.notesByClipId[fragment.id]?.map((note) => note.id)).toEqual([
            'n-left',
            'n-in',
            'n-right',
            'n-tail',
        ]);
    });

    it('a right-edge looped MIDI fragment keeps the source basis', async () => {
        // Looped [4,10), L=4, anchored at 4: window [0,4) covering timeline
        // [4,8). Selection [4,6) bounces the head; the fragment [6,10) keeps
        // the rest.
        midiMocks.state.value = {
            notesByClipId: {
                'clip-edge': [
                    { id: 'n-a', pitch: 60, startBeat: 2.5, duration: 0.5, velocity: 100 },
                    { id: 'n-b', pitch: 62, startBeat: 3.5, duration: 0.5, velocity: 100 },
                    { id: 'n-c', pitch: 64, startBeat: 6.5, duration: 0.5, velocity: 100 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        };
        const edgeMidi = createAudioClip({
            id: 'clip-edge',
            startBeat: 4,
            endBeat: 10,
            type: 'midi',
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 4,
        });
        const track = normalizeTrack({
            id: 'track-1',
            name: 'Midi',
            kind: 'midi',
            clips: [edgeMidi],
        } as unknown as Track);
        setTrackStoreState({ tracks: [track], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

        const result = await bounceSelection('track-1', 4, 6);
        expect(result).toBe(true);

        const fragment = keptFragment();
        expect(fragment.startBeat).toBe(6);
        // The source's basis carries: content offset 2 at the selection end,
        // the anchor at 4, so the fragment enters the loop at phase 2 where
        // the source played it.
        expect(fragment.midiOffsetBeats).toBe(2);
        expect(fragment.loopOriginBeat).toBe(4);
        expect(fragment.loopLength).toBe(4);
    });

    it('a spanning looped audio fragment carries its anchor and keeps the source region', async () => {
        // Audio clip [0,10) anchored at 0, region [0,4). Bounce selection
        // [2,8) advances the right fragment's offset to 8 — the content the
        // source played at the selection end — with its head at 8, the same
        // preserved media basis the split's audio fragment keeps: the anchor
        // carries, the advance grows by the consumed span, and region
        // 8 − 8 = 0 at entry phase 0 is the source's own. The type-blind
        // restamp would have read offset 8 outright.
        const spanningAudio = createAudioClip({
            id: 'clip-span-audio',
            startBeat: 0,
            endBeat: 10,
            audioOffsetBeats: 0,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 0,
        });
        setTrackStoreState({ tracks: [createAudioTrack({ clips: [spanningAudio] })], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

        const result = await bounceSelection('track-1', 2, 8);
        expect(result).toBe(true);

        const fragment = keptFragment();
        expect(fragment.startBeat).toBe(8);
        expect(fragment.audioOffsetBeats).toBe(8);
        expect(fragment.loopOriginBeat).toBe(0);
        expect(regionOf(fragment)).toEqual({ region: 0, entry: 0 });
    });

    function sourceAt(clip: Clip, beat: number): number | undefined {
        const clock: FixtureClock = { tempo: mocks.tempo, changes: mocks.tempoChanges };
        return projectAudioLoopPassSegments({
            clip,
            loopLengthBeats: clip.loopLength ?? clip.endBeat - clip.startBeat,
            iterationStartBeat: beat,
            iterationEndBeat: beat + 0.25,
            stretchRatio: clip.stretchMode && clip.stretchMode !== 'off' ? (clip.stretchRatio ?? 1) : 1,
            tempoAtClipStart: readTempoAtBeat({
                beat: clip.startBeat,
                clock,
            }),
            secondsAtBeat: (position) => readSecondsAtBeat({ beat: position, clock }),
        })[0]?.sourceStartSeconds;
    }

    it.each([2, 0])('preserves canonical looping audio outside a bounce beginning at beat %s', async (startBeat) => {
        const source = createAudioClip({
            id: 'canonical-loop',
            startBeat: 0,
            endBeat: 10,
            audioOffsetSeconds: 1,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 0,
        });
        const untouched = createAudioClip({ id: 'outside', startBeat: 12, endBeat: 14, audioOffsetSeconds: 5 });
        const before = createAudioTrack({ clips: [source, untouched] });
        setTrackStoreState({ tracks: [before], selectedTrackId: 'track-1' });
        const rendered = createTestAudioBuffer();
        const pcmBefore = rendered.getChannelData(0).slice();
        mocks.renderTrackOffline.mockResolvedValue(rendered);

        expect(await bounceSelection('track-1', startBeat, 6)).toBe(true);
        const after = mocks.trackStore.value!;
        const right = after.tracks[0]!.clips.find((clip) => clip.startBeat === 6)!;
        expect(right).toBeDefined();
        expect([6, 7.5, 8, 9].map((beat) => sourceAt(right, beat))).toEqual([3, 4.5, 1, 2]);
        expect(after.tracks[0]!.clips.find((clip) => clip.id === 'outside')).toEqual(untouched);
        if (startBeat > 0) {
            const left = after.tracks[0]!.clips.find((clip) => clip.id === source.id)!;
            expect(left.endBeat).toBe(startBeat);
            expect(sourceAt(left, 0)).toBe(1);
        }
        expect(rendered.getChannelData(0)).toEqual(pcmBefore);
        const [, undo, redo] = getFirstUndoEntry();
        undo();
        expect(mocks.trackStore.value?.tracks).toEqual([before]);
        redo();
        expect(mocks.trackStore.value?.tracks).toEqual(after.tracks);
    });

    it.each([2, 0])(
        'preserves the right source at consumed rate0.5 across tempo changes, selection start%s',
        async (startBeat) => {
            mocks.tempo = 120;
            mocks.tempoChanges = [
                { id: 'fixture-initial-tempo', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'fixture-slow-tempo', beat: 4, tempo: 60, curve: 'instant' },
            ];
            const clip = createAudioClip({
                id: 'stretched-loop',
                startBeat: 0,
                endBeat: 10,
                audioOffsetSeconds: 1,
                loopEnabled: true,
                loopLength: 4,
                loopOriginBeat: 0,
                stretchMode: 'repitch',
                stretchRatio: 0.5,
            });
            setTrackStoreState({ tracks: [createAudioTrack({ clips: [clip] })], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());
            expect(await bounceSelection('track-1', startBeat, 6)).toBe(true);
            const right = mocks.trackStore.value!.tracks[0]!.clips.find((row) => row.startBeat === 6)!;
            expect([6, 7.5, 8, 9].map((beat) => sourceAt(right, beat))).toEqual([2, 2.75, 1, 1.5]);
            expect(right).toMatchObject({
                stretchMode: 'repitch',
                stretchRatio: 0.5,
                loopLength: 4,
                loopOriginBeat: 0,
            });
        }
    );

    it.each([4, 8])(
        'preserves the implicit audio left period%s through outside PCM, extension and callback replay',
        async (period) => {
            const clip = createAudioClip({
                id: 'implicit-loop',
                startBeat: 0,
                endBeat: period,
                audioOffsetSeconds: 0,
                loopEnabled: true,
            });
            const before = createAudioTrack({ clips: [clip] });
            setTrackStoreState({ tracks: [before], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());
            expect(await bounceSelection('track-1', 2, 6)).toBe(true);
            const left = mocks.trackStore.value!.tracks[0]!.clips.find((row) => row.id === clip.id)!;
            const pcm = Float32Array.from({ length: 384000 }, (_, frame) => frame / 384000);
            const frameAt = (row: Clip, beat: number) => Math.round(sourceAt(row, beat)! * 48000);
            const after = structuredClone(mocks.trackStore.value!.tracks);
            expect({
                period: left.loopLength,
                outsidePcm: [0.5, 1.5].map((beat) => pcm[frameAt(left, beat)]),
                extendedSource: sourceAt({ ...left, endBeat: period + 1 }, period + 0.5),
            }).toEqual({ period, outsidePcm: [0.5, 1.5].map((beat) => pcm[frameAt(clip, beat)]), extendedSource: 0.5 });
            const [, undo, redo] = getFirstUndoEntry();
            undo();
            expect(mocks.trackStore.value?.tracks).toEqual([before]);
            expect(Object.hasOwn(mocks.trackStore.value!.tracks[0]!.clips[0]!, 'loopLength')).toBe(false);
            redo();
            expect(mocks.trackStore.value?.tracks).toEqual(after);
        }
    );

    function holdRender() {
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<AudioBuffer | null>();
        mocks.renderTrackOffline.mockImplementation(() => {
            entered.resolve();
            return release.promise;
        });
        return { entered: entered.promise, release: release.resolve };
    }

    it('refuses a held render after the sampled source changes on the same track and clip ids', async () => {
        const source = createAudioClip({ id: 'same-clip', startBeat: 2, endBeat: 6, audioOffsetSeconds: 1 });
        const track = createAudioTrack({ clips: [source] });
        setTrackStoreState({ tracks: [track], selectedTrackId: 'track-1' });
        const gate = holdRender();
        const pending = bounceSelection('track-1', 2, 6);
        await gate.entered;
        const edited = { ...source, audioOffsetSeconds: 3, audioBufferId: 'replacement-buffer' };
        const latest = { tracks: [{ ...track, clips: [edited] }], selectedTrackId: 'track-1' };
        setTrackStoreState(latest);
        gate.release(createTestAudioBuffer());

        expect(await pending).toBe(false);
        expect(mocks.trackStore.value).toEqual(latest);
        expect(mocks.trackStore.set).not.toHaveBeenCalled();
        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
    });

    it('retains unrelated peer and selection changes while admitting an unchanged sampled source', async () => {
        const source = createAudioClip({ id: 'same-clip', startBeat: 2, endBeat: 6, audioOffsetSeconds: 1 });
        const track = createAudioTrack({ clips: [source] });
        const peer = createAudioTrack({ id: 'peer', name: 'before', clips: [] });
        setTrackStoreState({ tracks: [track, peer], selectedTrackId: 'track-1' });
        const gate = holdRender();
        const pending = bounceSelection('track-1', 2, 6);
        await gate.entered;
        const changedPeer = { ...peer, name: 'peer edit', gain: 0.4 };
        setTrackStoreState({ tracks: [track, changedPeer], selectedTrackId: 'peer' });
        gate.release(createTestAudioBuffer());

        expect(await pending).toBe(true);
        expect(mocks.trackStore.value?.tracks[1]).toEqual(changedPeer);
        expect(mocks.trackStore.value?.selectedTrackId).toBe('peer');
        expect(mocks.pushUndoEntry).toHaveBeenCalledTimes(1);
    });

    it('reports no-write when the track store is torn down after a successful render', async () => {
        const selectedClip = createAudioClip({ id: 'clip-selected', startBeat: 2, endBeat: 6 });
        const sourceTrack = createAudioTrack({ clips: [selectedClip] });
        let finishRender = (_buffer: AudioBuffer | null): void => {
            throw new Error('Expected the render promise to be controlled by the test');
        };
        const pendingRender = new Promise<AudioBuffer | null>((resolve) => {
            finishRender = resolve;
        });
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockReturnValue(pendingRender);

        const pendingBounce = bounceSelection('track-1', 2, 6);
        // Store torn down while the render is in flight (freshState null path).
        mocks.trackStore.value = null;
        finishRender(createTestAudioBuffer());

        const didWrite = await pendingBounce;

        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        expect(didWrite).toBe(false);
    });

    it('reports no-write when the destination track index cannot be resolved after render', async () => {
        const selectedClip = createAudioClip({ id: 'clip-selected', startBeat: 2, endBeat: 6 });
        const sourceTrack = createAudioTrack({ clips: [selectedClip] });
        let finishRender = (_buffer: AudioBuffer | null): void => {
            throw new Error('Expected the render promise to be controlled by the test');
        };
        const pendingRender = new Promise<AudioBuffer | null>((resolve) => {
            finishRender = resolve;
        });
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockReturnValue(pendingRender);

        const pendingBounce = bounceSelection('track-1', 2, 6);
        // The eligible target resolves to track-1, but the track vanishes from
        // the store during the render → findIndex returns -1.
        setTrackStoreState({ tracks: [], selectedTrackId: null });
        finishRender(createTestAudioBuffer());

        const didWrite = await pendingBounce;

        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        expect(didWrite).toBe(false);
    });

    it('discards a completed render when the clip-write target is no longer eligible', async () => {
        const selectedClip = createAudioClip({ id: 'clip-selected', startBeat: 2, endBeat: 6 });
        const sourceTrack = createAudioTrack({ clips: [selectedClip] });
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());
        mocks.resolveEligibleClipWriteTarget.mockReturnValueOnce({ status: 'ineligible' });

        const didWrite = await bounceSelection('track-1', 2, 6);

        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        expect(didWrite).toBe(false);
    });

    it('trims an audio clip crossing the left edge without producing a midi discard id', async () => {
        const leftCrossing = createAudioClip({
            id: 'left-audio',
            startBeat: 0,
            endBeat: 6,
            type: 'audio',
            audioOffsetBeats: 1,
        });
        const inside = createAudioClip({ id: 'inside', startBeat: 3, endBeat: 5, type: 'audio' });
        const track: Track = normalizeTrack({
            id: 'track-1',
            name: 'Track 1',
            kind: 'audio',
            muted: false,
            clips: [leftCrossing, inside],
        } as unknown as Track);
        setTrackStoreState({ tracks: [track], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

        const result = await bounceSelection('track-1', 2, 6);

        expect(result).toBe(true);
        const written = mocks.trackStore.set.mock.calls.at(-1)?.[0];
        const clips = written!.tracks[0]!.clips;
        // Audio left-edge clip is trimmed, no split/discard id generated.
        expect(clips.find((clip) => clip.id === 'left-audio')).toMatchObject({ startBeat: 0, endBeat: 2 });
        expect(clips.find((clip) => clip.id.startsWith('clip-bsel-discard'))).toBeUndefined();
        expect(midiMocks.splitMidiNotesAtBeat).not.toHaveBeenCalled();
    });

    it('keeps the right part of an audio clip crossing the right edge without midi partitioning', async () => {
        const rightCrossing = createAudioClip({
            id: 'right-audio',
            startBeat: 4,
            endBeat: 10,
            type: 'audio',
            audioOffsetBeats: 2,
        });
        const inside = createAudioClip({ id: 'inside', startBeat: 2, endBeat: 4, type: 'audio' });
        const track: Track = normalizeTrack({
            id: 'track-1',
            name: 'Track 1',
            kind: 'audio',
            muted: false,
            clips: [inside, rightCrossing],
        } as unknown as Track);
        setTrackStoreState({ tracks: [track], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

        const result = await bounceSelection('track-1', 2, 6);

        expect(result).toBe(true);
        const written = mocks.trackStore.set.mock.calls.at(-1)?.[0];
        const clips = written!.tracks[0]!.clips;
        // Right part kept on a fresh id at the selection end, audio offset rebased.
        const keptRight = clips.find((clip) => clip.id.startsWith('clip-bsel-'));
        expect(keptRight).toMatchObject({ startBeat: 6, endBeat: 10, midiOffsetBeats: 0 });
        expect(keptRight?.audioOffsetBeats).toBe(2 + (6 - 4));
        expect(midiMocks.splitMidiNotesAtBeat).not.toHaveBeenCalled();
    });

    it('undo and redo are no-ops on the project tracks when the store is cleared first', async () => {
        const selectedClip = createAudioClip({ id: 'clip-selected', startBeat: 2, endBeat: 6 });
        const sourceTrack = createAudioTrack({ clips: [selectedClip] });
        setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
        mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

        await bounceSelection('track-1', 2, 6);

        const [, undo, redo] = getFirstUndoEntry();
        // Tear the store down so both undo and redo guards short-circuit on the tracks write.
        mocks.trackStore.value = null;
        expect(() => undo()).not.toThrow();
        expect(() => redo()).not.toThrow();
        expect(mocks.trackStore.value).toBeNull();
    });

    describe('identity-scoped Undo/Redo (#6308)', () => {
        it('preserves unrelated track renames, same-track clip additions/edits, and unrelated MIDI across Undo and Redo', async () => {
            const outsideClip = createAudioClip({ id: 'outside', startBeat: 0, endBeat: 1 });
            const selectedClip = createAudioClip({ id: 'selected-midi', startBeat: 2, endBeat: 6, type: 'midi' });
            const unrelatedMidi = createAudioClip({ id: 'unrelated-midi', startBeat: 8, endBeat: 10, type: 'midi' });
            const track1 = createAudioTrack({
                kind: 'midi',
                clips: [outsideClip, selectedClip, unrelatedMidi],
            });
            const peerTrack = createAudioTrack({ id: 'peer', name: 'Peer', clips: [] });
            setTrackStoreState({ tracks: [track1, peerTrack], selectedTrackId: 'track-1' });
            midiMocks.state.value = {
                notesByClipId: {
                    'selected-midi': [{ id: 'n-sel', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }],
                    'unrelated-midi': [{ id: 'n-unrel', pitch: 67, startBeat: 0, duration: 1, velocity: 90 }],
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            };
            mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

            expect(await bounceSelection('track-1', 2, 6)).toBe(true);

            const [, undo, redo] = getFirstUndoEntry();
            const postBounceState = mocks.trackStore.value!;
            const addedClip = createAudioClip({ id: 'later-clip', startBeat: 12, endBeat: 14 });
            const editedOutside = { ...outsideClip, color: 'peer-blue' };

            setTrackStoreState({
                ...postBounceState,
                tracks: [
                    {
                        ...postBounceState.tracks[0]!,
                        name: 'Renamed Source',
                        clips: postBounceState.tracks[0]!.clips.map((clip) =>
                            clip.id === 'outside' ? editedOutside : clip
                        ).concat(addedClip),
                    },
                    { ...postBounceState.tracks[1]!, name: 'Renamed Peer' },
                ],
            });
            midiMocks.state.value = {
                ...midiMocks.state.value,
                notesByClipId: {
                    ...midiMocks.state.value.notesByClipId,
                    'unrelated-midi': [{ id: 'n-unrel-2', pitch: 72, startBeat: 0.5, duration: 0.5, velocity: 110 }],
                },
            };

            undo();

            expect(mocks.trackStore.value?.tracks[0]?.name).toBe('Renamed Source');
            expect(mocks.trackStore.value?.tracks[1]?.name).toBe('Renamed Peer');
            expect(mocks.trackStore.value?.tracks[0]?.clips.map((c) => c.id)).toEqual([
                'outside',
                'selected-midi',
                'unrelated-midi',
                'later-clip',
            ]);
            expect(mocks.trackStore.value?.tracks[0]?.clips[0]?.color).toBe('peer-blue');
            expect(midiMocks.state.value?.notesByClipId['selected-midi']).toEqual([
                { id: 'n-sel', pitch: 60, startBeat: 0, duration: 1, velocity: 100 },
            ]);
            expect(midiMocks.state.value?.notesByClipId['unrelated-midi']).toEqual([
                { id: 'n-unrel-2', pitch: 72, startBeat: 0.5, duration: 0.5, velocity: 110 },
            ]);

            expect(redo()).toBeUndefined();

            expect(mocks.trackStore.value?.tracks[0]?.name).toBe('Renamed Source');
            expect(mocks.trackStore.value?.tracks[1]?.name).toBe('Renamed Peer');
            expect(mocks.trackStore.value?.tracks[0]?.clips.map((c) => c.id)).toEqual([
                'outside',
                'unrelated-midi',
                'bounced-sel-11111111-1111-4111-8111-111111111111',
                'later-clip',
            ]);
            expect(mocks.trackStore.value?.tracks[0]?.clips[0]?.color).toBe('peer-blue');
            expect(midiMocks.state.value?.notesByClipId['selected-midi']).toBeUndefined();
            expect(midiMocks.state.value?.notesByClipId['unrelated-midi']).toEqual([
                { id: 'n-unrel-2', pitch: 72, startBeat: 0.5, duration: 0.5, velocity: 110 },
            ]);
        });

        it('refuses Undo on owned-clip divergence and refuses Undo/Redo on changed project root identity', async () => {
            const selectedClip = createAudioClip({ id: 'clip-selected', startBeat: 2, endBeat: 6 });
            setTrackStoreState({ tracks: [createAudioTrack({ clips: [selectedClip] })], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

            expect(await bounceSelection('track-1', 2, 6)).toBe(true);
            const [, undo, redo] = getFirstUndoEntry();

            // 1) Owned-clip divergence refuses Undo without mutating state
            const divergedState = {
                ...mocks.trackStore.value!,
                tracks: [
                    {
                        ...mocks.trackStore.value!.tracks[0]!,
                        clips: mocks.trackStore.value!.tracks[0]!.clips.map((clip) => ({
                            ...clip,
                            gain: 0.5,
                        })),
                    },
                ],
            };
            setTrackStoreState(divergedState);
            mocks.trackStore.set.mockClear();

            expect(undo()).toBe(UNDO_CONFLICT);

            expect(mocks.trackStore.set).not.toHaveBeenCalled();
            expect(mocks.trackStore.value).toEqual(divergedState);
            expect(mocks.notifyUser).not.toHaveBeenCalled();

            // 2) Root identity mismatch refuses Undo
            mocks.notifyUser.mockClear();
            setTrackStoreState({
                ...mocks.trackStore.value!,
                tracks: [
                    {
                        ...mocks.trackStore.value!.tracks[0]!,
                        clips: mocks.trackStore.value!.tracks[0]!.clips.map((clip) => ({
                            ...clip,
                            gain: 1,
                        })),
                    },
                ],
            });
            mocks.captureProjectRootIdentity.mockReturnValue('replacement-root');
            expect(undo()).toBe(UNDO_CONFLICT);
            expect(mocks.trackStore.set).not.toHaveBeenCalled();
            expect(mocks.notifyUser).not.toHaveBeenCalled();

            // 3) Clean Undo, then root identity mismatch refuses Redo with REDO_NOT_APPLIED
            mocks.notifyUser.mockClear();
            mocks.captureProjectRootIdentity.mockReturnValue('owner-fixture-root');
            expect(undo()).toBeUndefined();
            expect(mocks.trackStore.value?.tracks[0]?.clips).toEqual([selectedClip]);

            mocks.trackStore.set.mockClear();
            mocks.captureProjectRootIdentity.mockReturnValue('replacement-root');
            expect(redo()).toBe(REDO_NOT_APPLIED);
            expect(mocks.trackStore.set).not.toHaveBeenCalled();
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'Cannot redo "Bounce Selection": project state has changed',
                'warning'
            );
        });

        it('refuses Undo and Redo via live MIDI store snapshot checks when trackObjectId is null', async () => {
            const spanningMidi = createAudioClip({ id: 'span-midi', startBeat: 1, endBeat: 8, type: 'midi' });
            setTrackStoreState({
                tracks: [createAudioTrack({ kind: 'midi', clips: [spanningMidi] })],
                selectedTrackId: 'track-1',
            });
            midiMocks.state.value = {
                notesByClipId: {
                    'span-midi': [
                        { id: 'n-left', pitch: 60, startBeat: 0.25, duration: 0.5, velocity: 100 },
                        { id: 'n-mid', pitch: 62, startBeat: 2.5, duration: 0.5, velocity: 100 },
                        { id: 'n-right', pitch: 64, startBeat: 5.5, duration: 0.5, velocity: 100 },
                    ],
                },
                ccByClipId: {
                    'span-midi': [{ id: 'cc-1', controller: 1, value: 64, beat: 0.5, channel: 0 }],
                },
                pitchBendByClipId: {
                    'span-midi': [{ id: 'pb-1', value: 128, beat: 0.5, channel: 0 }],
                },
            };
            mocks.renderTrackOffline.mockResolvedValue(createTestAudioBuffer());

            expect(await bounceSelection('track-1', 2, 6)).toBe(true);

            const [, undo, redo] = getFirstUndoEntry();
            const postBounceMidi = structuredClone(midiMocks.state.value);
            const rightClipId = mocks.trackStore.value!.tracks[0]!.clips.find((clip) =>
                clip.id.startsWith('clip-bsel-')
            )!.id;

            // 1) Mutate owned MIDI notes/CC/pitch-bend before Undo -> UNDO_CONFLICT
            mocks.trackStore.set.mockClear();
            midiMocks.state.value = {
                ...postBounceMidi,
                notesByClipId: {
                    ...postBounceMidi.notesByClipId,
                    'span-midi': [{ id: 'n-edited', pitch: 72, startBeat: 0.25, duration: 0.5, velocity: 110 }],
                },
            };
            expect(undo()).toBe(UNDO_CONFLICT);
            expect(mocks.trackStore.set).not.toHaveBeenCalled();

            midiMocks.state.value = {
                ...postBounceMidi,
                ccByClipId: {
                    ...postBounceMidi.ccByClipId,
                    'span-midi': [{ id: 'cc-edited', controller: 11, value: 99, beat: 0.5, channel: 0 }],
                },
            };
            expect(undo()).toBe(UNDO_CONFLICT);
            expect(mocks.trackStore.set).not.toHaveBeenCalled();

            midiMocks.state.value = {
                ...postBounceMidi,
                pitchBendByClipId: {
                    ...postBounceMidi.pitchBendByClipId,
                    'span-midi': [{ id: 'pb-edited', value: 512, beat: 0.5, channel: 0 }],
                },
            };
            expect(undo()).toBe(UNDO_CONFLICT);
            expect(mocks.trackStore.set).not.toHaveBeenCalled();

            // 2) Clean Undo, then resurrect generated MIDI clip data before Redo -> REDO_NOT_APPLIED
            midiMocks.state.value = structuredClone(postBounceMidi);
            expect(undo()).toBeUndefined();
            const cleanPreBounceMidi = structuredClone(midiMocks.state.value);

            mocks.trackStore.set.mockClear();
            mocks.notifyUser.mockClear();
            midiMocks.state.value = {
                ...cleanPreBounceMidi,
                notesByClipId: {
                    ...cleanPreBounceMidi.notesByClipId,
                    [rightClipId]: [{ id: 'n-resurrected', pitch: 65, startBeat: 0, duration: 0.5, velocity: 100 }],
                },
            };
            expect(redo()).toBe(REDO_NOT_APPLIED);
            expect(mocks.trackStore.set).not.toHaveBeenCalled();
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'Cannot redo "Bounce Selection": project state has changed',
                'warning'
            );
        });

        it('wires onRenderedEdge into bouncedClip micro-fade flags and clears cut-edge flags on kept fragments', async () => {
            const spanning = createAudioClip({
                id: 'span-1',
                startBeat: 0,
                endBeat: 10,
                skipMicroFadeIn: true,
                skipMicroFadeOut: true,
            });
            const sourceTrack = createAudioTrack({ clips: [spanning] });
            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockImplementationOnce(async (_track, _start, _end, options) => {
                const opts = options as {
                    onRenderedEdge?: (edge: { hasPreEdgeSound: boolean; preEdgeMatchesMicroFadeOut: boolean }) => void;
                };
                opts.onRenderedEdge?.({ hasPreEdgeSound: true, preEdgeMatchesMicroFadeOut: false });
                const data = Float32Array.from([0.5, 0.5, 0.5, 0.5]);
                return {
                    sampleRate: 48000,
                    length: data.length,
                    duration: data.length / 48000,
                    numberOfChannels: 1,
                    getChannelData: () => data,
                } as unknown as AudioBuffer;
            });

            expect(await bounceSelection('track-1', 2, 6)).toBe(true);
            const clips = mocks.trackStore.value?.tracks[0]?.clips ?? [];
            const left = clips.find((clip) => clip.id === 'span-1');
            const right = clips.find((clip) => clip.name.endsWith('(R)'));
            const bounced = clips.find((clip) => clip.id.startsWith('bounced-sel-'));
            expect(left?.skipMicroFadeIn).toBe(true);
            expect(Object.hasOwn(left!, 'skipMicroFadeOut')).toBe(false);
            expect(Object.hasOwn(right!, 'skipMicroFadeIn')).toBe(false);
            expect(right?.skipMicroFadeOut).toBe(true);
            expect(Object.hasOwn(bounced!, 'skipMicroFadeIn')).toBe(false);
            expect(Object.hasOwn(bounced!, 'skipMicroFadeOut')).toBe(false);
        });

        it('slices partial fade endpoints onto kept left and right fragments when consolidating inside fades', async () => {
            const spanning = createAudioClip({
                id: 'span-fade',
                startBeat: 0,
                endBeat: 10,
                fadeInBeats: 4,
                fadeOutBeats: 4,
            });
            const sourceTrack = createAudioTrack({ clips: [spanning] });
            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockImplementationOnce(async () => {
                const data = Float32Array.from([0.5, 0.5, 0.5, 0.5]);
                return {
                    sampleRate: 48000,
                    length: data.length,
                    duration: data.length / 48000,
                    numberOfChannels: 1,
                    getChannelData: () => data,
                } as unknown as AudioBuffer;
            });

            expect(await bounceSelection('track-1', 2, 8)).toBe(true);
            const clips = mocks.trackStore.value?.tracks[0]?.clips ?? [];
            const left = clips.find((clip) => clip.id === 'span-fade');
            const right = clips.find((clip) => clip.name.endsWith('(R)'));
            expect(left?.fadeInBeats).toBeCloseTo(2, 10);
            expect(left?.fadeInEndGain).toBeCloseTo(0.5, 10);
            expect(left?.fadeOutBeats).toBe(0);
            expect(right?.fadeInBeats).toBe(0);
            expect(right?.fadeOutBeats).toBeCloseTo(2, 10);
            expect(right?.fadeOutStartGain).toBeCloseTo(0.5, 10);
        });

        it('suppresses the selection bounce right-edge micro-fade when a selected take ends at the selection end', async () => {
            const sourceTrack = createAudioTrack({
                clips: [createAudioClip({ id: 'clip-a', startBeat: 0, endBeat: 8 })],
            });
            takeLaneStore.set({ lanes: [takeLaneWithSelection(true)] });
            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockImplementationOnce(async (_track, _start, _end, options) => {
                const opts = options as {
                    onRenderedEdge?: (edge: { hasPreEdgeSound: boolean; preEdgeMatchesMicroFadeOut: boolean }) => void;
                };
                opts.onRenderedEdge?.({ hasPreEdgeSound: true, preEdgeMatchesMicroFadeOut: false });
                return createFadedEndAudioBuffer();
            });

            expect(await bounceSelection('track-1', 2, 6)).toBe(true);

            const bounced = mocks.trackStore.value?.tracks[0]?.clips.find((clip) => clip.id.startsWith('bounced-sel-'));
            expect(bounced?.skipMicroFadeOut).toBe(true);
            expect(Object.hasOwn(bounced!, 'skipMicroFadeIn')).toBe(false);
        });

        it('omits the selection bounce edge flags when no take is selected', async () => {
            const sourceTrack = createAudioTrack({
                clips: [createAudioClip({ id: 'clip-a', startBeat: 0, endBeat: 8 })],
            });
            takeLaneStore.set({ lanes: [takeLaneWithSelection(false)] });
            setTrackStoreState({ tracks: [sourceTrack], selectedTrackId: 'track-1' });
            mocks.renderTrackOffline.mockImplementationOnce(async (_track, _start, _end, options) => {
                const opts = options as {
                    onRenderedEdge?: (edge: { hasPreEdgeSound: boolean; preEdgeMatchesMicroFadeOut: boolean }) => void;
                };
                opts.onRenderedEdge?.({ hasPreEdgeSound: true, preEdgeMatchesMicroFadeOut: false });
                return createFadedEndAudioBuffer();
            });

            expect(await bounceSelection('track-1', 2, 6)).toBe(true);

            const bounced = mocks.trackStore.value?.tracks[0]?.clips.find((clip) => clip.id.startsWith('bounced-sel-'));
            expect(bounced).toBeDefined();
            expect(Object.hasOwn(bounced!, 'skipMicroFadeIn')).toBe(false);
            expect(Object.hasOwn(bounced!, 'skipMicroFadeOut')).toBe(false);
        });
    });
});
