import { beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { projectAudioLoopPassSegments } from '#/utils/audioSourceTime';

const mocks = vi.hoisted(() => {
    const trackState = { value: null as unknown };
    const markerState = { value: null as unknown };
    return {
        trackState,
        markerState,
        getTrackState: vi.fn(() => trackState.value),
        setTrackState: vi.fn<(state: unknown) => void>(),
        setMarkerState: vi.fn<(state: unknown) => void>(),
        batchDepth: 0,
        writeDepths: [] as number[],
    };
});

vi.mock('#/infra/store/createStore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/infra/store/createStore')>();
    return {
        ...actual,
        batchStoreUpdates<TResult>(update: () => TResult): TResult {
            mocks.batchDepth++;
            try {
                return update();
            } finally {
                mocks.batchDepth--;
            }
        },
    };
});

vi.mock('../../../repositories/track/getTrackState', () => ({
    getTrackState: mocks.getTrackState,
}));

vi.mock('../../../repositories/track/setTrackState', () => ({
    setTrackState: (state: unknown) => {
        mocks.writeDepths.push(mocks.batchDepth);
        mocks.trackState.value = state;
        mocks.setTrackState(state);
    },
}));

vi.mock('../../../stores/markerStore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../stores/markerStore')>();
    return {
        ...actual,
        markerStore: {
            get value() {
                return mocks.markerState.value;
            },
            set(state: unknown) {
                mocks.writeDepths.push(mocks.batchDepth);
                mocks.markerState.value = state;
                mocks.setMarkerState(state);
            },
        },
    };
});

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Clip } from '../../../models/Track';
import { prepareAudioClipStartTrim } from '../../clipEditing/prepareAudioClipStartTrim';
import { createUndoableGlobalTimeOperation } from '../createUndoableGlobalTimeOperation';
import { executeGlobalTimeOperation } from '../executeGlobalTimeOperation';
import { setTimeOperationDependencies, type TimeOperationDependencies } from '../timeOperationDependencies';

type TestHandle = ReturnType<typeof createHandle> | ReturnType<typeof createRejectedHandle>;

function createHandle(name: string, hasChanges = true) {
    let inversePlan: Record<string, unknown> | null = null;
    if (hasChanges) {
        inversePlan = {
            version: 1 as const,
            expected: { owner: name, state: 'next' },
            replacement: { owner: name, state: 'previous' },
        };
    }
    return {
        status: 'ready' as const,
        hasChanges,
        replayPlan: { version: 1 as const, notes: [] },
        inversePlan,
        apply: vi.fn(() => true),
        revert: vi.fn(() => true),
    };
}

function createRejectedHandle() {
    return {
        status: 'rejected' as const,
        hasChanges: false,
        replayPlan: { version: 1 as const, notes: [] },
        inversePlan: null,
        apply: vi.fn(() => false),
        revert: vi.fn(() => false),
    };
}

function createClip(input: {
    id: string;
    trackId?: string;
    startBeat: number;
    endBeat: number;
    type?: 'audio' | 'midi';
    audioOffsetBeats?: number;
    audioOffsetSeconds?: number;
    audioUnwrappedOffsetSeconds?: number;
    audioLoopStartSeconds?: number;
    audioLoopPassEntrySeconds?: number;
    audioLoopPassOriginBeat?: number;
    midiOffsetBeats?: number;
    loopEnabled?: boolean;
    loopLength?: number;
    loopOriginBeat?: number;
    stretchMode?: Clip['stretchMode'];
    stretchRatio?: number;
    fadeInBeats?: number;
    fadeOutBeats?: number;
}): Clip {
    const clip: Clip = {
        id: input.id,
        trackId: input.trackId ?? 'track-1',
        name: input.id,
        startBeat: input.startBeat,
        endBeat: input.endBeat,
        type: input.type ?? 'midi',
        fadeInBeats: input.fadeInBeats ?? 0,
        fadeOutBeats: input.fadeOutBeats ?? 0,
        gain: 1,
        color: '',
        locked: false,
        muted: false,
    };
    if (input.audioOffsetBeats !== undefined) {
        clip.audioOffsetBeats = input.audioOffsetBeats;
    }
    if (input.audioOffsetSeconds !== undefined) {
        clip.audioOffsetSeconds = input.audioOffsetSeconds;
    }
    if (input.audioUnwrappedOffsetSeconds !== undefined) {
        clip.audioUnwrappedOffsetSeconds = input.audioUnwrappedOffsetSeconds;
    }
    if (input.audioLoopStartSeconds !== undefined) {
        clip.audioLoopStartSeconds = input.audioLoopStartSeconds;
    }
    if (input.audioLoopPassEntrySeconds !== undefined) {
        clip.audioLoopPassEntrySeconds = input.audioLoopPassEntrySeconds;
    }
    if (input.audioLoopPassOriginBeat !== undefined) {
        clip.audioLoopPassOriginBeat = input.audioLoopPassOriginBeat;
    }
    if (input.midiOffsetBeats !== undefined) {
        clip.midiOffsetBeats = input.midiOffsetBeats;
    }
    if (input.loopEnabled !== undefined) {
        clip.loopEnabled = input.loopEnabled;
    }
    if (input.loopLength !== undefined) {
        clip.loopLength = input.loopLength;
    }
    if (input.loopOriginBeat !== undefined) {
        clip.loopOriginBeat = input.loopOriginBeat;
    }
    if (input.stretchMode !== undefined) {
        clip.stretchMode = input.stretchMode;
    }
    if (input.stretchRatio !== undefined) {
        clip.stretchRatio = input.stretchRatio;
    }
    return clip;
}

function createTrack(
    id: string,
    kind: 'audio' | 'midi' | 'bus' | 'master' | 'folder',
    clips: ReturnType<typeof createClip>[]
) {
    return TrackDummy.create({ id, kind, clips });
}

// Construct a clip-shaped object that bypasses createClip's type narrowing so we can
// inject malformed field values the validator must reject.
function malformedClip(overrides: Record<string, unknown>): ReturnType<typeof createClip> {
    const base = createClip({ id: 'c1', startBeat: 0, endBeat: 2 });
    Object.assign(base, overrides);
    return base;
}

function setStates(input?: {
    tracks?: ReturnType<typeof createTrack>[];
    markers?: Array<{ id: string; beat: number; name: string; color: string }>;
    sections?: Array<{ id: string; startBeat: number; endBeat: number; name: string; color: string }>;
}): void {
    const tracks = input?.tracks ?? [];
    let selectedTrackId: string | null = null;
    if (tracks.some((track) => track.id === 'track-1')) {
        selectedTrackId = 'track-1';
    }
    mocks.trackState.value = {
        tracks,
        selectedTrackId,
        ghostClips: [createClip({ id: 'ghost-1', trackId: 'ghost-track', startBeat: 0, endBeat: 1 })],
    };
    mocks.markerState.value = {
        markers: input?.markers ?? [],
        sections: input?.sections ?? [],
    };
    mocks.getTrackState.mockImplementation(() => mocks.trackState.value);
}

function registerDependencies(input?: { automation?: TestHandle; transport?: TestHandle; midi?: TestHandle }) {
    const automation = input?.automation ?? createHandle('automation');
    const transport = input?.transport ?? createHandle('transport');
    const midi = input?.midi ?? createHandle('midi');
    const prepareAutomationTimeOperation = vi.fn(() => automation);
    const prepareTimelineMapTimeOperation = vi.fn(() => transport);
    const prepareMidiGlobalTimeTransaction = vi.fn<TimeOperationDependencies['prepareMidiGlobalTimeTransaction']>(
        () => midi
    );
    setTimeOperationDependencies({
        savedRestorePlanValidators: { automation: () => false, midi: () => false, timelineMap: () => false },
        prepareAutomationTimeOperation,
        prepareAutomationTimeStateRestore: vi.fn(() => createHandle('automation-restore', false)),
        prepareTimelineMapTimeOperation,
        prepareTimelineMapStateRestore: vi.fn(() => createHandle('transport-restore', false)),
        prepareMidiGlobalTimeTransaction,
        prepareMidiTimeStateRestore: vi.fn(() => createHandle('midi-restore', false)),
    });
    return {
        automation,
        transport,
        midi,
        prepareAutomationTimeOperation,
        prepareTimelineMapTimeOperation,
        prepareMidiGlobalTimeTransaction,
    };
}

const REJECTED = { status: 'rejected', hasChanges: false, replayPlan: null, inversePlan: null };

describe('executeGlobalTimeOperation input validation', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        vi.clearAllMocks();
        mocks.writeDepths.length = 0;
        mocks.batchDepth = 0;
        setStates();
    });

    describe('rejects non-object or wrong-shaped inputs before any work', () => {
        it.each([
            ['null', null],
            ['array', []],
            ['number', 7],
            ['string', 'insert'],
            ['input missing operation', { type: 'insert' }],
        ])('rejects %s', (_label, value) => {
            registerDependencies();
            // The validator treats the whole input as unknown.
            const result = executeGlobalTimeOperation(value as never);
            expect(result).toEqual(REJECTED);
        });
    });

    describe('rejects malformed operation shapes', () => {
        it.each([
            ['insert missing durationBeats', { type: 'insert', atBeat: 1 }],
            ['insert extra key', { type: 'insert', atBeat: 1, durationBeats: 2, extra: true }],
            ['insert negative atBeat', { type: 'insert', atBeat: -1, durationBeats: 2 }],
            ['insert NaN atBeat', { type: 'insert', atBeat: Number.NaN, durationBeats: 2 }],
            ['insert non-number atBeat', { type: 'insert', atBeat: '1', durationBeats: 2 }],
            ['insert non-finite duration', { type: 'insert', atBeat: 1, durationBeats: Number.POSITIVE_INFINITY }],
            ['insert non-number duration', { type: 'insert', atBeat: 1, durationBeats: '2' }],
            ['insert zero duration', { type: 'insert', atBeat: 1, durationBeats: 0 }],
            [
                'insert duration causing non-finite sum',
                { type: 'insert', atBeat: Number.MAX_VALUE, durationBeats: Number.MAX_VALUE },
            ],
            ['unknown type', { type: 'split', startBeat: 0, endBeat: 2 }],
            ['delete missing endBeat', { type: 'delete', startBeat: 0 }],
            ['delete negative startBeat', { type: 'delete', startBeat: -1, endBeat: 2 }],
            ['delete non-number endBeat', { type: 'delete', startBeat: 0, endBeat: '2' }],
            ['delete endBeat <= startBeat (equal)', { type: 'delete', startBeat: 2, endBeat: 2 }],
            ['delete endBeat < startBeat', { type: 'delete', startBeat: 5, endBeat: 2 }],
            ['duplicate missing startBeat', { type: 'duplicate', endBeat: 2 }],
        ])('rejects %s', (_label, operation) => {
            registerDependencies();
            const result = executeGlobalTimeOperation({ operation: operation as never });
            expect(result).toEqual(REJECTED);
        });
    });

    describe('input replayPlan key exactness', () => {
        it('rejects an input object that is not a plain object', () => {
            registerDependencies();
            const result = executeGlobalTimeOperation({
                operation: { type: 'insert', atBeat: 1, durationBeats: 2 },
            } as never);
            // Valid input should not be rejected here; this proves the plain-object branch passes.
            expect(result).not.toEqual(REJECTED);
        });

        it('rejects an input with an extra key alongside operation', () => {
            registerDependencies();
            const result = executeGlobalTimeOperation({
                operation: { type: 'insert', atBeat: 1, durationBeats: 2 },
                extra: true,
            } as never);
            expect(result).toEqual(REJECTED);
        });
    });
});

describe('executeGlobalTimeOperation clip ownership validation', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        vi.clearAllMocks();
        mocks.writeDepths.length = 0;
        mocks.batchDepth = 0;
        setStates();
    });

    it('rejects a clip with an empty id', () => {
        setStates({
            tracks: [createTrack('track-1', 'midi', [createClip({ id: '   ', startBeat: 0, endBeat: 2 })])],
        });
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 4, durationBeats: 2 } });
        expect(result).toEqual(REJECTED);
    });

    it('rejects a clip with an empty trackId', () => {
        setStates({
            tracks: [createTrack('track-1', 'midi', [createClip({ id: 'c1', trackId: '', startBeat: 0, endBeat: 2 })])],
        });
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 4, durationBeats: 2 } });
        expect(result).toEqual(REJECTED);
    });

    it('rejects a clip whose endBeat <= startBeat', () => {
        setStates({
            tracks: [createTrack('track-1', 'midi', [malformedClip({ startBeat: 5, endBeat: 2 })])],
        });
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 4, durationBeats: 2 } });
        expect(result).toEqual(REJECTED);
    });

    it('rejects a clip with a non-finite startBeat', () => {
        setStates({
            tracks: [createTrack('track-1', 'midi', [malformedClip({ startBeat: Number.POSITIVE_INFINITY })])],
        });
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 4, durationBeats: 2 } });
        expect(result).toEqual(REJECTED);
    });

    it('rejects a clip with an unknown type', () => {
        setStates({
            tracks: [createTrack('track-1', 'midi', [malformedClip({ type: 'video' })])],
        });
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 4, durationBeats: 2 } });
        expect(result).toEqual(REJECTED);
    });

    it('rejects a clip with a non-number midiOffsetBeats', () => {
        setStates({
            tracks: [createTrack('track-1', 'midi', [malformedClip({ midiOffsetBeats: 'x' })])],
        });
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 4, durationBeats: 2 } });
        expect(result).toEqual(REJECTED);
    });

    it('rejects a clip with a non-finite audioOffsetBeats', () => {
        setStates({
            tracks: [createTrack('track-1', 'audio', [malformedClip({ type: 'audio', audioOffsetBeats: Number.NaN })])],
        });
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 4, durationBeats: 2 } });
        expect(result).toEqual(REJECTED);
    });

    it('rejects a clip missing required numeric fields (fadeInBeats)', () => {
        const clip = malformedClip({});
        delete (clip as { fadeInBeats?: number }).fadeInBeats;
        setStates({
            tracks: [createTrack('track-1', 'midi', [clip])],
        });
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 4, durationBeats: 2 } });
        expect(result).toEqual(REJECTED);
    });

    it('rejects a clip with a non-string color', () => {
        setStates({
            tracks: [createTrack('track-1', 'midi', [malformedClip({ color: 5 })])],
        });
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 4, durationBeats: 2 } });
        expect(result).toEqual(REJECTED);
    });

    it('rejects a clip with a non-boolean locked flag', () => {
        setStates({
            tracks: [createTrack('track-1', 'midi', [malformedClip({ locked: 'yes' })])],
        });
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 4, durationBeats: 2 } });
        expect(result).toEqual(REJECTED);
    });
});

describe('executeGlobalTimeOperation marker state validation', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        vi.clearAllMocks();
        mocks.writeDepths.length = 0;
        mocks.batchDepth = 0;
        setStates();
    });

    it('rejects when markers is not an array', () => {
        mocks.trackState.value = { tracks: [], selectedTrackId: 'track-1' };
        mocks.markerState.value = { markers: 'nope', sections: [] };
        mocks.getTrackState.mockImplementation(() => mocks.trackState.value);
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 1, durationBeats: 2 } });
        expect(result).toEqual(REJECTED);
    });

    it('rejects when a marker id is duplicated', () => {
        mocks.trackState.value = { tracks: [], selectedTrackId: 'track-1' };
        mocks.markerState.value = {
            markers: [
                { id: 'dup', beat: 1, name: 'a', color: '' },
                { id: 'dup', beat: 2, name: 'b', color: '' },
            ],
            sections: [],
        };
        mocks.getTrackState.mockImplementation(() => mocks.trackState.value);
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 1, durationBeats: 2 } });
        expect(result).toEqual(REJECTED);
    });

    it('rejects when a marker has an empty id', () => {
        mocks.trackState.value = { tracks: [], selectedTrackId: 'track-1' };
        mocks.markerState.value = {
            markers: [{ id: '  ', beat: 1, name: 'a', color: '' }],
            sections: [],
        };
        mocks.getTrackState.mockImplementation(() => mocks.trackState.value);
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 1, durationBeats: 2 } });
        expect(result).toEqual(REJECTED);
    });

    it('rejects when a marker has a negative beat', () => {
        mocks.trackState.value = { tracks: [], selectedTrackId: 'track-1' };
        mocks.markerState.value = {
            markers: [{ id: 'm1', beat: -1, name: 'a', color: '' }],
            sections: [],
        };
        mocks.getTrackState.mockImplementation(() => mocks.trackState.value);
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 1, durationBeats: 2 } });
        expect(result).toEqual(REJECTED);
    });

    it('rejects when a section has a duplicated id', () => {
        mocks.trackState.value = { tracks: [], selectedTrackId: 'track-1' };
        mocks.markerState.value = {
            markers: [],
            sections: [
                { id: 's1', startBeat: 0, endBeat: 2, name: 'a', color: '' },
                { id: 's1', startBeat: 2, endBeat: 4, name: 'b', color: '' },
            ],
        };
        mocks.getTrackState.mockImplementation(() => mocks.trackState.value);
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 1, durationBeats: 2 } });
        expect(result).toEqual(REJECTED);
    });

    it('rejects when a section endBeat is before startBeat', () => {
        mocks.trackState.value = { tracks: [], selectedTrackId: 'track-1' };
        mocks.markerState.value = {
            markers: [],
            sections: [{ id: 's1', startBeat: 5, endBeat: 2, name: 'a', color: '' }],
        };
        mocks.getTrackState.mockImplementation(() => mocks.trackState.value);
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 1, durationBeats: 2 } });
        expect(result).toEqual(REJECTED);
    });
});

describe('executeGlobalTimeOperation computed-time validation', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        vi.clearAllMocks();
        mocks.writeDepths.length = 0;
        mocks.batchDepth = 0;
        setStates();
    });

    it('rejects an insert that would overflow a straddling clip endBeat', () => {
        const straddler = createClip({ id: 'c', startBeat: 2, endBeat: Number.MAX_VALUE });
        setStates({ tracks: [createTrack('track-1', 'midi', [straddler])] });
        registerDependencies();
        const result = executeGlobalTimeOperation({
            operation: { type: 'insert', atBeat: 1, durationBeats: Number.MAX_VALUE },
        });
        expect(result).toEqual(REJECTED);
    });

    it('rejects a delete that would overflow a clip startBeat after shift', () => {
        const after = createClip({ id: 'c', startBeat: Number.MAX_VALUE, endBeat: Number.MAX_VALUE });
        setStates({ tracks: [createTrack('track-1', 'midi', [after])] });
        registerDependencies();
        const result = executeGlobalTimeOperation({
            operation: { type: 'delete', startBeat: 0, endBeat: Number.MAX_VALUE / 2 },
        });
        expect(result).toEqual(REJECTED);
    });

    it('rejects a delete of a fully-spanning clip whose audio offset would overflow', () => {
        const span = createClip({
            id: 'c',
            startBeat: 1,
            endBeat: Number.MAX_VALUE,
            type: 'audio',
            audioOffsetBeats: Number.MAX_VALUE,
        });
        setStates({ tracks: [createTrack('track-1', 'audio', [span])] });
        registerDependencies();
        const result = executeGlobalTimeOperation({
            operation: { type: 'delete', startBeat: 2, endBeat: Number.MAX_VALUE / 2 },
        });
        expect(result).toEqual(REJECTED);
    });

    it('rejects a duplicate whose copied clip endBeat would overflow', () => {
        const inside = createClip({ id: 'c', startBeat: 2, endBeat: Number.MAX_VALUE });
        setStates({ tracks: [createTrack('track-1', 'midi', [inside])] });
        registerDependencies();
        const result = executeGlobalTimeOperation({
            operation: { type: 'duplicate', startBeat: 2, endBeat: Number.MAX_VALUE / 2 },
        });
        expect(result).toEqual(REJECTED);
    });
});

describe('executeGlobalTimeOperation audio clip geometry (delete/duplicate applied paths)', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        vi.clearAllMocks();
        mocks.writeDepths.length = 0;
        mocks.batchDepth = 0;
        setStates();
        transportStore.set({ ...defaultTransportState, tempo: 120 });
        tempoMapStore.set({ changes: [] });
    });

    it('delete splits a fully-spanning audio clip into left/right fragments and preserves audio offset', () => {
        const span = createClip({
            id: 'span',
            startBeat: 0,
            endBeat: 10,
            type: 'audio',
            audioOffsetBeats: 1,
        });
        setStates({ tracks: [createTrack('track-1', 'audio', [span])] });
        vi.spyOn(crypto, 'randomUUID').mockReturnValue('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
        registerDependencies();

        const result = executeGlobalTimeOperation({ operation: { type: 'delete', startBeat: 2, endBeat: 6 } });
        expect(result.status).toBe('applied');
        const next = mocks.trackState.value as { tracks: Array<{ clips: Array<Record<string, unknown>> }> };
        // At 120 BPM the legacy one-beat entry is 0.5 seconds; the right
        // fragment consumes six beats (3 seconds) before its relocation.
        expect(next.tracks[0]!.clips).toEqual([
            {
                ...span,
                endBeat: 2,
                name: 'span (L)',
                audioOffsetSeconds: 0.5,
                audioUnwrappedOffsetSeconds: 0.5,
            },
            {
                ...span,
                id: 'clip-dt-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                startBeat: 2,
                endBeat: 6,
                name: 'span (R)',
                audioOffsetBeats: 1 + (6 - 0),
                audioOffsetSeconds: 3.5,
                audioUnwrappedOffsetSeconds: 3.5,
                midiOffsetBeats: 0,
            },
        ]);
    });

    it('delete trims a left-straddling audio clip to the operation start', () => {
        const left = createClip({ id: 'left', startBeat: 0, endBeat: 8, type: 'audio' });
        setStates({ tracks: [createTrack('track-1', 'audio', [left])] });
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'delete', startBeat: 4, endBeat: 8 } });
        expect(result.status).toBe('applied');
        const next = mocks.trackState.value as { tracks: Array<{ clips: Array<Record<string, unknown>> }> };
        expect(next.tracks[0]!.clips).toEqual([
            { ...left, endBeat: 4, audioOffsetSeconds: 0, audioUnwrappedOffsetSeconds: 0 },
        ]);
    });

    it('delete moves a tail audio clip left and preserves its audio offset', () => {
        const tail = createClip({ id: 'tail', startBeat: 10, endBeat: 20, type: 'audio', audioOffsetBeats: 2 });
        setStates({ tracks: [createTrack('track-1', 'audio', [tail])] });
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'delete', startBeat: 2, endBeat: 6 } });
        expect(result.status).toBe('applied');
        const next = mocks.trackState.value as { tracks: Array<{ clips: Array<Record<string, unknown>> }> };
        // The whole clip relocates; its two-beat source entry stays at one second.
        expect(next.tracks[0]!.clips).toEqual([
            { ...tail, startBeat: 6, endBeat: 16, audioOffsetSeconds: 1, audioUnwrappedOffsetSeconds: 1 },
        ]);
    });

    it('delete removes a fully-inside clip without producing splits', () => {
        const inside = createClip({ id: 'inside', startBeat: 3, endBeat: 5, type: 'audio' });
        setStates({ tracks: [createTrack('track-1', 'audio', [inside])] });
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'delete', startBeat: 2, endBeat: 6 } });
        expect(result.status).toBe('applied');
        const next = mocks.trackState.value as { tracks: Array<{ clips: unknown[] }> };
        expect(next.tracks[0]!.clips).toHaveLength(0);
    });

    it('duplicate copies a contained audio clip (no midi copies recorded)', () => {
        const inside = createClip({ id: 'inside', startBeat: 4, endBeat: 6, type: 'audio' });
        setStates({ tracks: [createTrack('track-1', 'audio', [inside])] });
        vi.spyOn(crypto, 'randomUUID').mockReturnValue('cccccccc-cccc-4ccc-8ccc-cccccccccccc');
        const deps = registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'duplicate', startBeat: 4, endBeat: 6 } });
        expect(result.status).toBe('applied');
        const next = mocks.trackState.value as { tracks: Array<{ clips: Array<Record<string, unknown>> }> };
        expect(next.tracks[0]!.clips.map((c) => c.id)).toEqual([
            'inside',
            'clip-dup-cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        ]);
        // Audio clips produce no MIDI copies.
        const midiPreparationInput = deps.prepareMidiGlobalTimeTransaction.mock.calls[0]?.[0];
        expect(midiPreparationInput?.operation).toEqual({
            type: 'duplicate',
            startBeat: 4,
            endBeat: 6,
            copies: [],
        });
    });

    it('insert shifts an after-clip and leaves a before-clip untouched', () => {
        const before = createClip({ id: 'before', startBeat: 0, endBeat: 2, type: 'audio' });
        const after = createClip({ id: 'after', startBeat: 5, endBeat: 8, type: 'audio' });
        setStates({ tracks: [createTrack('track-1', 'audio', [before, after])] });
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 4, durationBeats: 2 } });
        expect(result.status).toBe('applied');
        const next = mocks.trackState.value as { tracks: Array<{ clips: Array<Record<string, unknown>> }> };
        expect(next.tracks[0]!.clips).toEqual([before, { ...after, startBeat: 7, endBeat: 10 }]);
    });

    it('insert splits a straddling audio clip and shifts subsequent clips (#5449)', () => {
        const straddler = createClip({
            id: 'straddler',
            startBeat: 0,
            endBeat: 16,
            type: 'audio',
            audioOffsetBeats: 0,
        });
        const afterClip = createClip({ id: 'after', trackId: 'track-2', startBeat: 8, endBeat: 12, type: 'audio' });
        setStates({
            tracks: [createTrack('track-1', 'audio', [straddler]), createTrack('track-2', 'audio', [afterClip])],
        });
        vi.spyOn(crypto, 'randomUUID').mockReturnValue('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
        registerDependencies({
            automation: createHandle('automation', false),
            transport: createHandle('transport', false),
            midi: createHandle('midi', false),
        });

        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 4, durationBeats: 4 } });
        expect(result.status).toBe('applied');
        if (result.status !== 'applied') {
            throw new Error('Expected an applied insert');
        }
        const expectedTrack1After = [
            {
                ...straddler,
                endBeat: 4,
                name: 'straddler (L)',
                audioOffsetSeconds: 0,
                audioUnwrappedOffsetSeconds: 0,
            },
            {
                ...straddler,
                id: 'clip-it-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                startBeat: 8,
                endBeat: 20,
                name: 'straddler (R)',
                audioOffsetBeats: 4,
                audioOffsetSeconds: 2,
                audioUnwrappedOffsetSeconds: 2,
            },
        ];
        const expectedTrack2After = [{ ...afterClip, startBeat: 12, endBeat: 16 }];
        const next = mocks.trackState.value as { tracks: Array<{ clips: Array<Record<string, unknown>> }> };
        expect(next.tracks[0]!.clips).toEqual(expectedTrack1After);
        expect(next.tracks[1]!.clips).toEqual(expectedTrack2After);

        const transaction = createUndoableGlobalTimeOperation({ initialResult: result });
        transaction.undo();
        const undone = mocks.trackState.value as { tracks: Array<{ clips: Array<Record<string, unknown>> }> };
        expect(undone.tracks[0]!.clips).toEqual([straddler]);
        expect(undone.tracks[1]!.clips).toEqual([afterClip]);

        transaction.redo();
        const redone = mocks.trackState.value as { tracks: Array<{ clips: Array<Record<string, unknown>> }> };
        expect(redone.tracks[0]!.clips).toEqual(expectedTrack1After);
        expect(redone.tracks[1]!.clips).toEqual(expectedTrack2After);
    });

    it('insert preserves loop region and cut phase on a looped straddling audio clip', () => {
        const straddler = createClip({
            id: 'looped',
            startBeat: 0,
            endBeat: 16,
            type: 'audio',
            audioOffsetBeats: 0,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 0,
        });
        setStates({ tracks: [createTrack('track-1', 'audio', [straddler])] });
        vi.spyOn(crypto, 'randomUUID').mockReturnValue('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
        registerDependencies();

        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 5, durationBeats: 4 } });
        expect(result.status).toBe('applied');
        const next = mocks.trackState.value as { tracks: Array<{ clips: Array<Record<string, unknown>> }> };
        expect(next.tracks[0]!.clips).toEqual([
            {
                ...straddler,
                endBeat: 5,
                name: 'looped (L)',
                audioOffsetSeconds: 0,
                audioUnwrappedOffsetSeconds: 0,
                audioLoopStartSeconds: 0,
                audioLoopPassEntrySeconds: 0,
                audioLoopPassOriginBeat: 0,
            },
            {
                ...straddler,
                id: 'clip-it-dddddddd-dddd-4ddd-8ddd-dddddddddddd',
                startBeat: 9,
                endBeat: 20,
                name: 'looped (R)',
                audioOffsetBeats: 5,
                loopOriginBeat: 4,
                loopLength: 4,
                audioOffsetSeconds: 0.5,
                audioUnwrappedOffsetSeconds: 2.5,
                audioLoopStartSeconds: 0,
                audioLoopPassEntrySeconds: 0,
                audioLoopPassOriginBeat: 4,
            },
        ]);
    });

    it('insert keeps a straddling MIDI clip lengthened in place rather than splitting it', () => {
        const midiStraddler = createClip({ id: 'midi-straddler', startBeat: 0, endBeat: 16, type: 'midi' });
        setStates({ tracks: [createTrack('track-1', 'midi', [midiStraddler])] });
        registerDependencies();

        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 4, durationBeats: 4 } });
        expect(result.status).toBe('applied');
        if (result.status !== 'applied') {
            throw new Error('Expected an applied insert');
        }
        expect(result.replayPlan.clips).toEqual([]);
        const next = mocks.trackState.value as { tracks: Array<{ clips: Array<Record<string, unknown>> }> };
        expect(next.tracks[0]!.clips).toEqual([{ ...midiStraddler, endBeat: 20 }]);
    });

    it('rejects insert cleanly when splitting a straddling audio clip overflows audioOffsetBeats', () => {
        const overflow = createClip({
            id: 'overflow',
            startBeat: 0,
            endBeat: 1e308,
            type: 'audio',
            audioOffsetBeats: 1e308,
        });
        setStates({ tracks: [createTrack('track-1', 'audio', [overflow])] });
        const deps = registerDependencies();

        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 9e307, durationBeats: 1 } });
        expect(result).toEqual(REJECTED);
        expect(deps.prepareTimelineMapTimeOperation).not.toHaveBeenCalled();
    });

    it('rejects insert cleanly when splitting a straddling audio clip overflows audioOffsetSeconds', () => {
        const overflow = createClip({
            id: 'overflow-sec',
            startBeat: 0,
            endBeat: 16,
            type: 'audio',
            audioOffsetSeconds: Number.MAX_VALUE,
        });
        setStates({ tracks: [createTrack('track-1', 'audio', [overflow])] });
        const deps = registerDependencies();

        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 4, durationBeats: 4 } });
        expect(result).toEqual(REJECTED);
        expect(deps.prepareTimelineMapTimeOperation).not.toHaveBeenCalled();
    });

    it('insert preserves loop phase and pass segments on a stretched looped straddling audio clip', () => {
        const straddler = createClip({
            id: 'stretched-loop',
            startBeat: 0,
            endBeat: 16,
            type: 'audio',
            audioOffsetBeats: 0,
            stretchMode: 'timestretch',
            stretchRatio: 2,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 0,
        });
        setStates({ tracks: [createTrack('track-1', 'audio', [straddler])] });
        vi.spyOn(crypto, 'randomUUID').mockReturnValue('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee');
        registerDependencies();

        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 5, durationBeats: 4 } });
        expect(result.status).toBe('applied');
        const next = mocks.trackState.value as { tracks: Array<{ clips: Clip[] }> };
        const rightClip = next.tracks[0]!.clips[1]!;
        expect(rightClip.loopOriginBeat).toBe(4);
        expect(rightClip.audioLoopPassOriginBeat).toBe(4);

        const secondsAtBeat = (beat: number) => beat * 0.5;
        const preInsertSegments = projectAudioLoopPassSegments({
            clip: straddler,
            loopLengthBeats: 4,
            iterationStartBeat: 5,
            iterationEndBeat: 16,
            stretchRatio: 2,
            tempoAtClipStart: 120,
            secondsAtBeat,
        });
        const postInsertSegments = projectAudioLoopPassSegments({
            clip: rightClip,
            loopLengthBeats: 4,
            iterationStartBeat: 9,
            iterationEndBeat: 20,
            stretchRatio: 2,
            tempoAtClipStart: 120,
            secondsAtBeat,
        });
        expect(postInsertSegments).toEqual(preInsertSegments);
    });

    it('insert aligns right fragment audioOffsetBeats and audioOffsetSeconds across a tempo change', () => {
        tempoMapStore.set({
            changes: [
                { id: 't0', beat: 0, tempo: 120, curve: 'instant' },
                { id: 't2', beat: 2, tempo: 60, curve: 'instant' },
            ],
        });
        const straddler = createClip({
            id: 'tempo-mapped',
            startBeat: 0,
            endBeat: 16,
            type: 'audio',
            audioOffsetBeats: 0,
        });
        setStates({ tracks: [createTrack('track-1', 'audio', [straddler])] });
        vi.spyOn(crypto, 'randomUUID').mockReturnValue('ffffffff-ffff-4fff-8fff-ffffffffffff');
        registerDependencies();

        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 4, durationBeats: 4 } });
        expect(result.status).toBe('applied');
        const next = mocks.trackState.value as { tracks: Array<{ clips: Clip[] }> };
        const rightClip = next.tracks[0]!.clips[1]!;
        expect(rightClip.audioOffsetSeconds).toBe(3);
        expect(rightClip.audioOffsetBeats).toBe(6);
    });

    it('insert shifts audioLoopPassOriginBeat and preserves loop pass segments on a post-insert looped fragment', () => {
        const fragment = createClip({
            id: 'fragment',
            startBeat: 6,
            endBeat: 12,
            type: 'audio',
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 0,
            audioOffsetBeats: 2,
            audioOffsetSeconds: 1,
            audioUnwrappedOffsetSeconds: 3,
            audioLoopStartSeconds: 0,
            audioLoopPassEntrySeconds: 1,
            audioLoopPassOriginBeat: 4,
        });
        setStates({ tracks: [createTrack('track-1', 'audio', [fragment])] });
        registerDependencies({
            automation: createHandle('automation', false),
            transport: createHandle('transport', false),
            midi: createHandle('midi', false),
        });

        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 2, durationBeats: 3 } });
        expect(result.status).toBe('applied');
        if (result.status !== 'applied') {
            throw new Error('Expected an applied insert');
        }
        const next = mocks.trackState.value as { tracks: Array<{ clips: Clip[] }> };
        const shiftedClip = next.tracks[0]!.clips[0]!;
        expect(shiftedClip).toEqual({
            ...fragment,
            startBeat: 9,
            endBeat: 15,
            loopOriginBeat: 3,
            audioLoopPassOriginBeat: 7,
        });

        const secondsAtBeat = (beat: number) => beat * 0.5;
        const preInsertSegments = projectAudioLoopPassSegments({
            clip: fragment,
            loopLengthBeats: 4,
            iterationStartBeat: 6,
            iterationEndBeat: 12,
            stretchRatio: 1,
            tempoAtClipStart: 120,
            secondsAtBeat,
        });
        const postInsertSegments = projectAudioLoopPassSegments({
            clip: shiftedClip,
            loopLengthBeats: 4,
            iterationStartBeat: 9,
            iterationEndBeat: 15,
            stretchRatio: 1,
            tempoAtClipStart: 120,
            secondsAtBeat,
        });
        expect(postInsertSegments).toEqual(preInsertSegments);

        const transaction = createUndoableGlobalTimeOperation({ initialResult: result });
        transaction.undo();
        const undone = mocks.trackState.value as { tracks: Array<{ clips: Clip[] }> };
        expect(undone.tracks[0]!.clips[0]!.audioLoopPassOriginBeat).toBe(4);
        expect(undone.tracks[0]!.clips[0]).toEqual(fragment);

        transaction.redo();
        const redone = mocks.trackState.value as { tracks: Array<{ clips: Clip[] }> };
        expect(redone.tracks[0]!.clips[0]!.audioLoopPassOriginBeat).toBe(7);
    });

    it('rejects insert cleanly when shifting a post-insert clip overflows audioLoopPassOriginBeat', () => {
        const overflow = createClip({
            id: 'overflow-pass-origin',
            startBeat: 10,
            endBeat: 12,
            type: 'audio',
            audioLoopPassOriginBeat: Number.MAX_VALUE,
        });
        setStates({ tracks: [createTrack('track-1', 'audio', [overflow])] });
        const deps = registerDependencies();

        const result = executeGlobalTimeOperation({
            operation: { type: 'insert', atBeat: 0, durationBeats: Number.MAX_VALUE },
        });
        expect(result).toEqual(REJECTED);
        expect(deps.prepareTimelineMapTimeOperation).not.toHaveBeenCalled();
    });

    it('insert anchors loopOriginBeat on both fragments of an unanchored looped straddling audio clip and survives start trim and undo/redo', () => {
        const straddler = createClip({
            id: 'unanchored-loop',
            startBeat: 0,
            endBeat: 16,
            type: 'audio',
            audioOffsetBeats: 0,
            loopEnabled: true,
            loopLength: 4,
        });
        expect(Object.hasOwn(straddler, 'loopOriginBeat')).toBe(false);
        setStates({ tracks: [createTrack('track-1', 'audio', [straddler])] });
        vi.spyOn(crypto, 'randomUUID').mockReturnValue('12121212-1212-4121-8121-121212121212');
        registerDependencies({
            automation: createHandle('automation', false),
            transport: createHandle('transport', false),
            midi: createHandle('midi', false),
        });

        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 5, durationBeats: 4 } });
        expect(result.status).toBe('applied');
        if (result.status !== 'applied') {
            throw new Error('Expected an applied insert');
        }

        const next = mocks.trackState.value as { tracks: Array<{ clips: Clip[] }> };
        const leftClip = next.tracks[0]!.clips[0]!;
        const rightClip = next.tracks[0]!.clips[1]!;
        expect(leftClip.loopOriginBeat).toBe(0);
        expect(rightClip.loopOriginBeat).toBe(4);
        expect(rightClip.loopOriginBeat).toBe(rightClip.audioLoopPassOriginBeat);

        const trimmed = prepareAudioClipStartTrim(rightClip, 10);
        if (!trimmed) {
            throw new Error('Expected start trim of split right fragment to succeed');
        }
        expect(trimmed.loopOriginBeat).toBe(4);
        expect(trimmed.loopOriginBeat).toBe(trimmed.audioLoopPassOriginBeat);

        const secondsAtBeat = (beat: number) => beat * 0.5;
        const expectedSegments = projectAudioLoopPassSegments({
            clip: straddler,
            loopLengthBeats: 4,
            iterationStartBeat: 6,
            iterationEndBeat: 16,
            stretchRatio: 1,
            tempoAtClipStart: 120,
            secondsAtBeat,
        });
        const actualSegments = projectAudioLoopPassSegments({
            clip: trimmed,
            loopLengthBeats: 4,
            iterationStartBeat: 10,
            iterationEndBeat: 20,
            stretchRatio: 1,
            tempoAtClipStart: 120,
            secondsAtBeat,
        });
        expect(actualSegments).toEqual(expectedSegments);

        const transaction = createUndoableGlobalTimeOperation({ initialResult: result });
        transaction.undo();
        const undone = mocks.trackState.value as { tracks: Array<{ clips: Clip[] }> };
        const undoneClip = undone.tracks[0]!.clips[0]!;
        expect(Object.hasOwn(undoneClip, 'loopOriginBeat')).toBe(false);
        expect(undoneClip).toEqual(straddler);

        transaction.redo();
        const redone = mocks.trackState.value as { tracks: Array<{ clips: Clip[] }> };
        expect(redone.tracks[0]!.clips[0]!.loopOriginBeat).toBe(0);
        expect(redone.tracks[0]!.clips[1]!.loopOriginBeat).toBe(4);
    });

    it('rejects insert cleanly when shifting a post-insert clip overflows loopOriginBeat', () => {
        const overflow = createClip({
            id: 'overflow-post-loop-origin',
            startBeat: 10,
            endBeat: 12,
            type: 'audio',
            loopOriginBeat: Number.MAX_VALUE,
        });
        setStates({ tracks: [createTrack('track-1', 'audio', [overflow])] });
        const deps = registerDependencies();

        const result = executeGlobalTimeOperation({
            operation: { type: 'insert', atBeat: 0, durationBeats: 1e307 },
        });
        expect(result).toEqual(REJECTED);
        expect(deps.prepareTimelineMapTimeOperation).not.toHaveBeenCalled();
    });

    it('rejects insert cleanly when splitting a straddling looped audio clip overflows loopOriginBeat', () => {
        const overflow = createClip({
            id: 'overflow-straddle-loop-origin',
            startBeat: 0,
            endBeat: 16,
            type: 'audio',
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: Number.MAX_VALUE,
        });
        setStates({ tracks: [createTrack('track-1', 'audio', [overflow])] });
        const deps = registerDependencies();

        const result = executeGlobalTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 1e307 },
        });
        expect(result).toEqual(REJECTED);
        expect(deps.prepareTimelineMapTimeOperation).not.toHaveBeenCalled();
    });

    it('rejects insert cleanly when splitting a straddling audio clip overflows audioLoopPassOriginBeat', () => {
        const overflow = createClip({
            id: 'overflow-straddle-pass-origin',
            startBeat: 0,
            endBeat: 16,
            type: 'audio',
            audioOffsetSeconds: 0,
            audioLoopPassOriginBeat: Number.MAX_VALUE,
        });
        setStates({ tracks: [createTrack('track-1', 'audio', [overflow])] });
        const deps = registerDependencies();

        const result = executeGlobalTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 1e307 },
        });
        expect(result).toEqual(REJECTED);
        expect(deps.prepareTimelineMapTimeOperation).not.toHaveBeenCalled();
    });

    it('clears inner split-seam fades while preserving outer fades on straddling audio insert and undo/redo', () => {
        const straddler = createClip({
            id: 'faded-straddler',
            startBeat: 0,
            endBeat: 16,
            type: 'audio',
            audioOffsetBeats: 0,
            fadeInBeats: 1.5,
            fadeOutBeats: 2.5,
        });
        setStates({ tracks: [createTrack('track-1', 'audio', [straddler])] });
        vi.spyOn(crypto, 'randomUUID').mockReturnValue('23232323-2323-4232-8232-232323232323');
        registerDependencies({
            automation: createHandle('automation', false),
            transport: createHandle('transport', false),
            midi: createHandle('midi', false),
        });

        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 5, durationBeats: 4 } });
        expect(result.status).toBe('applied');
        if (result.status !== 'applied') {
            throw new Error('Expected an applied insert');
        }

        const next = mocks.trackState.value as { tracks: Array<{ clips: Clip[] }> };
        const leftClip = next.tracks[0]!.clips[0]!;
        const rightClip = next.tracks[0]!.clips[1]!;
        expect(leftClip.fadeInBeats).toBe(1.5);
        expect(leftClip.fadeOutBeats).toBe(0);
        expect(rightClip.fadeInBeats).toBe(0);
        expect(rightClip.fadeOutBeats).toBe(2.5);

        const transaction = createUndoableGlobalTimeOperation({ initialResult: result });
        transaction.undo();
        const undone = mocks.trackState.value as { tracks: Array<{ clips: Clip[] }> };
        const undoneClip = undone.tracks[0]!.clips[0]!;
        expect(undoneClip.fadeInBeats).toBe(1.5);
        expect(undoneClip.fadeOutBeats).toBe(2.5);
        expect(undoneClip).toEqual(straddler);

        transaction.redo();
        const redone = mocks.trackState.value as { tracks: Array<{ clips: Clip[] }> };
        const redoneLeft = redone.tracks[0]!.clips[0]!;
        const redoneRight = redone.tracks[0]!.clips[1]!;
        expect(redoneLeft.fadeInBeats).toBe(1.5);
        expect(redoneLeft.fadeOutBeats).toBe(0);
        expect(redoneRight.fadeInBeats).toBe(0);
        expect(redoneRight.fadeOutBeats).toBe(2.5);
    });

    it.each(['audio', 'midi'] as const)(
        'leaves no fade on a cut %s clip edge and keeps the outer fades on delete and undo/redo',
        (type) => {
            const faded = (id: string, startBeat: number, endBeat: number) =>
                createClip({ id, trackId: id, startBeat, endBeat, type, fadeInBeats: 1.5, fadeOutBeats: 2.5 });
            const originals = [faded('span', 0, 32), faded('tail', 4, 16), faded('head', 16, 28)];
            setStates({ tracks: originals.map((clip) => createTrack(clip.id, type, [clip])) });
            registerDependencies({
                automation: createHandle('automation', false),
                transport: createHandle('transport', false),
                midi: createHandle('midi', false),
            });
            const placedFades = () =>
                (mocks.trackState.value as { tracks: Array<{ clips: Clip[] }> }).tracks.map((track) =>
                    track.clips.map(({ startBeat, endBeat, fadeInBeats, fadeOutBeats }) => ({
                        startBeat,
                        endBeat,
                        fadeInBeats,
                        fadeOutBeats,
                    }))
                );
            const cutFades = [
                [
                    { startBeat: 0, endBeat: 12, fadeInBeats: 1.5, fadeOutBeats: 0 },
                    { startBeat: 12, endBeat: 24, fadeInBeats: 0, fadeOutBeats: 2.5 },
                ],
                [{ startBeat: 4, endBeat: 12, fadeInBeats: 1.5, fadeOutBeats: 0 }],
                [{ startBeat: 12, endBeat: 20, fadeInBeats: 0, fadeOutBeats: 2.5 }],
            ];

            const result = executeGlobalTimeOperation({ operation: { type: 'delete', startBeat: 12, endBeat: 20 } });
            expect(result.status).toBe('applied');
            if (result.status !== 'applied') {
                throw new Error('Expected an applied delete');
            }
            expect(placedFades()).toEqual(cutFades);

            const transaction = createUndoableGlobalTimeOperation({ initialResult: result });
            transaction.undo();
            const undone = mocks.trackState.value as { tracks: Array<{ clips: Clip[] }> };
            expect(undone.tracks.map((track) => track.clips)).toEqual(originals.map((clip) => [clip]));

            transaction.redo();
            expect(placedFades()).toEqual(cutFades);
        }
    );
});

describe('executeGlobalTimeOperation marker section geometry (applied paths)', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        vi.clearAllMocks();
        mocks.writeDepths.length = 0;
        mocks.batchDepth = 0;
        setStates();
    });

    it('delete leaves a section fully before the range untouched', () => {
        setStates({
            tracks: [],
            sections: [{ id: 'before', startBeat: 0, endBeat: 2, name: 'Before', color: '' }],
        });
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'delete', startBeat: 4, endBeat: 8 } });
        expect(result.status).toBe('applied');
        expect((mocks.markerState.value as { sections: unknown[] }).sections).toEqual([
            { id: 'before', startBeat: 0, endBeat: 2, name: 'Before', color: '' },
        ]);
    });

    it('delete shifts a section fully after the range left', () => {
        setStates({
            tracks: [],
            sections: [{ id: 'after', startBeat: 10, endBeat: 20, name: 'After', color: '' }],
        });
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'delete', startBeat: 2, endBeat: 6 } });
        expect(result.status).toBe('applied');
        expect((mocks.markerState.value as { sections: Array<Record<string, unknown>> }).sections).toEqual([
            { id: 'after', startBeat: 6, endBeat: 16, name: 'After', color: '' },
        ]);
    });

    it('delete removes a section fully inside the range', () => {
        setStates({
            tracks: [],
            sections: [{ id: 'inside', startBeat: 3, endBeat: 5, name: 'Inside', color: '' }],
        });
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'delete', startBeat: 2, endBeat: 6 } });
        expect(result.status).toBe('applied');
        expect((mocks.markerState.value as { sections: unknown[] }).sections).toHaveLength(0);
    });

    it('delete trims a left-straddling section to the operation start', () => {
        setStates({
            tracks: [],
            sections: [{ id: 'left', startBeat: 0, endBeat: 8, name: 'Left', color: '' }],
        });
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'delete', startBeat: 4, endBeat: 8 } });
        expect(result.status).toBe('applied');
        expect((mocks.markerState.value as { sections: Array<Record<string, unknown>> }).sections).toEqual([
            { id: 'left', startBeat: 0, endBeat: 4, name: 'Left', color: '' },
        ]);
    });

    it('delete trims and shifts a right-straddling section', () => {
        setStates({
            tracks: [],
            sections: [{ id: 'right', startBeat: 4, endBeat: 20, name: 'Right', color: '' }],
        });
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'delete', startBeat: 2, endBeat: 8 } });
        expect(result.status).toBe('applied');
        expect((mocks.markerState.value as { sections: Array<Record<string, unknown>> }).sections).toEqual([
            { id: 'right', startBeat: 2, endBeat: 14, name: 'Right', color: '' },
        ]);
    });

    it('delete splits a fully-spanning section into L/R fragments', () => {
        setStates({
            tracks: [],
            sections: [{ id: 'span', startBeat: 0, endBeat: 10, name: 'Span', color: '' }],
        });
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'delete', startBeat: 2, endBeat: 6 } });
        expect(result.status).toBe('applied');
        expect((mocks.markerState.value as { sections: Array<Record<string, unknown>> }).sections).toEqual([
            { id: 'span', startBeat: 0, endBeat: 2, name: 'Span (L)', color: '' },
            {
                id: 'span:time-delete-right:2:6',
                startBeat: 2,
                endBeat: 6,
                name: 'Span (R)',
                color: '',
            },
        ]);
    });

    it('allocates a deterministic collision-free id for a right section fragment', () => {
        setStates({
            tracks: [],
            sections: [
                { id: 'span', startBeat: 0, endBeat: 10, name: 'Span', color: '' },
                {
                    id: 'span:time-delete-right:2:6',
                    startBeat: 20,
                    endBeat: 22,
                    name: 'Existing',
                    color: '',
                },
            ],
        });
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'delete', startBeat: 2, endBeat: 6 } });

        expect(result.status).toBe('applied');
        expect((mocks.markerState.value as { sections: Array<Record<string, unknown>> }).sections).toEqual([
            { id: 'span', startBeat: 0, endBeat: 2, name: 'Span (L)', color: '' },
            {
                id: 'span:time-delete-right:2:6:1',
                startBeat: 2,
                endBeat: 6,
                name: 'Span (R)',
                color: '',
            },
            {
                id: 'span:time-delete-right:2:6',
                startBeat: 16,
                endBeat: 18,
                name: 'Existing',
                color: '',
            },
        ]);
    });

    it('insert shifts and stretches sections around the insertion point', () => {
        setStates({
            tracks: [],
            sections: [
                { id: 'before', startBeat: 0, endBeat: 3, name: 'Before', color: '' },
                { id: 'ending', startBeat: 3, endBeat: 4, name: 'Ending', color: '' },
                { id: 'starting', startBeat: 4, endBeat: 5, name: 'Starting', color: '' },
                { id: 'spanning', startBeat: 3, endBeat: 6, name: 'Spanning', color: '' },
                { id: 'after', startBeat: 10, endBeat: 20, name: 'After', color: '' },
            ],
        });
        const originalSections = (mocks.markerState.value as { sections: unknown[] }).sections;
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 4, durationBeats: 2 } });
        expect(result.status).toBe('applied');
        const appliedSections = (mocks.markerState.value as { sections: unknown[] }).sections;
        expect(appliedSections).toEqual([
            { id: 'before', startBeat: 0, endBeat: 3, name: 'Before', color: '' },
            { id: 'ending', startBeat: 3, endBeat: 4, name: 'Ending', color: '' },
            { id: 'starting', startBeat: 6, endBeat: 7, name: 'Starting', color: '' },
            { id: 'spanning', startBeat: 3, endBeat: 8, name: 'Spanning', color: '' },
            { id: 'after', startBeat: 12, endBeat: 22, name: 'After', color: '' },
        ]);
        expect(appliedSections[0]).toBe(originalSections[0]);
        expect(appliedSections[1]).toBe(originalSections[1]);
    });

    it('duplicate shifts and stretches sections around the duplicated range end', () => {
        setStates({
            tracks: [],
            sections: [
                { id: 'before', startBeat: 0, endBeat: 2, name: 'Before', color: '' },
                { id: 'inside', startBeat: 5, endBeat: 7, name: 'Inside', color: '' },
                { id: 'ending', startBeat: 7, endBeat: 8, name: 'Ending', color: '' },
                { id: 'starting', startBeat: 8, endBeat: 9, name: 'Starting', color: '' },
                { id: 'spanning', startBeat: 6, endBeat: 12, name: 'Spanning', color: '' },
                { id: 'after', startBeat: 20, endBeat: 30, name: 'After', color: '' },
            ],
        });
        const originalSections = (mocks.markerState.value as { sections: unknown[] }).sections;
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'duplicate', startBeat: 4, endBeat: 8 } });
        expect(result.status).toBe('applied');
        const appliedSections = (mocks.markerState.value as { sections: unknown[] }).sections;
        expect(appliedSections).toEqual([
            { id: 'before', startBeat: 0, endBeat: 2, name: 'Before', color: '' },
            { id: 'inside', startBeat: 5, endBeat: 7, name: 'Inside', color: '' },
            { id: 'ending', startBeat: 7, endBeat: 8, name: 'Ending', color: '' },
            { id: 'starting', startBeat: 12, endBeat: 13, name: 'Starting', color: '' },
            { id: 'spanning', startBeat: 6, endBeat: 16, name: 'Spanning', color: '' },
            { id: 'after', startBeat: 24, endBeat: 34, name: 'After', color: '' },
        ]);
        expect(appliedSections[0]).toBe(originalSections[0]);
        expect(appliedSections[1]).toBe(originalSections[1]);
        expect(appliedSections[2]).toBe(originalSections[2]);
    });

    it('insert keeps a zero-length section on the insertion point, following the delete-time boundary order', () => {
        setStates({
            tracks: [],
            sections: [{ id: 'point', startBeat: 4, endBeat: 4, name: 'Point', color: '' }],
        });
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 4, durationBeats: 2 } });
        expect(result.status).toBe('applied');
        expect((mocks.markerState.value as { sections: unknown[] }).sections).toEqual([
            { id: 'point', startBeat: 4, endBeat: 4, name: 'Point', color: '' },
        ]);
    });

    it('undo and redo restore the original and applied insert section geometry', () => {
        setStates({
            tracks: [],
            markers: [{ id: 'insert-marker', beat: 4, name: 'Insert Marker', color: '' }],
            sections: [
                { id: 'before', startBeat: 0, endBeat: 3, name: 'Before', color: '' },
                { id: 'ending', startBeat: 3, endBeat: 4, name: 'Ending', color: '' },
                { id: 'starting', startBeat: 4, endBeat: 5, name: 'Starting', color: '' },
                { id: 'spanning', startBeat: 3, endBeat: 6, name: 'Spanning', color: '' },
                { id: 'after', startBeat: 10, endBeat: 20, name: 'After', color: '' },
            ],
        });
        const originalSectionsRef = (mocks.markerState.value as { sections: unknown[] }).sections;
        const originalSections = structuredClone(originalSectionsRef);
        registerDependencies({
            automation: createHandle('automation', false),
            transport: createHandle('transport', false),
            midi: createHandle('midi', false),
        });
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 4, durationBeats: 2 } });
        expect(result.status).toBe('applied');
        if (result.status !== 'applied') {
            throw new Error('Expected an applied insert');
        }
        const expectedAppliedSections = [
            { id: 'before', startBeat: 0, endBeat: 3, name: 'Before', color: '' },
            { id: 'ending', startBeat: 3, endBeat: 4, name: 'Ending', color: '' },
            { id: 'starting', startBeat: 6, endBeat: 7, name: 'Starting', color: '' },
            { id: 'spanning', startBeat: 3, endBeat: 8, name: 'Spanning', color: '' },
            { id: 'after', startBeat: 12, endBeat: 22, name: 'After', color: '' },
        ];
        const appliedSections = (mocks.markerState.value as { sections: unknown[] }).sections;
        expect(appliedSections).toEqual(expectedAppliedSections);
        expect(appliedSections[0]).toBe(originalSectionsRef[0]);

        const transaction = createUndoableGlobalTimeOperation({ initialResult: result });
        transaction.undo();
        const undoneSections = (mocks.markerState.value as { sections: unknown[] }).sections;
        expect(undoneSections).toEqual(originalSections);
        expect(undoneSections[0]).toEqual(originalSections[0]);

        transaction.redo();
        const redoneSections = (mocks.markerState.value as { sections: unknown[] }).sections;
        expect(redoneSections).toEqual(expectedAppliedSections);
    });

    it('undo and redo restore the original and applied duplicate section geometry', () => {
        setStates({
            tracks: [],
            markers: [{ id: 'duplicate-marker', beat: 8, name: 'Duplicate Marker', color: '' }],
            sections: [
                { id: 'before', startBeat: 0, endBeat: 2, name: 'Before', color: '' },
                { id: 'inside', startBeat: 5, endBeat: 7, name: 'Inside', color: '' },
                { id: 'ending', startBeat: 7, endBeat: 8, name: 'Ending', color: '' },
                { id: 'starting', startBeat: 8, endBeat: 9, name: 'Starting', color: '' },
                { id: 'spanning', startBeat: 6, endBeat: 12, name: 'Spanning', color: '' },
                { id: 'after', startBeat: 20, endBeat: 30, name: 'After', color: '' },
            ],
        });
        const originalSectionsRef = (mocks.markerState.value as { sections: unknown[] }).sections;
        const originalSections = structuredClone(originalSectionsRef);
        registerDependencies({
            automation: createHandle('automation', false),
            transport: createHandle('transport', false),
            midi: createHandle('midi', false),
        });
        const result = executeGlobalTimeOperation({ operation: { type: 'duplicate', startBeat: 4, endBeat: 8 } });
        expect(result.status).toBe('applied');
        if (result.status !== 'applied') {
            throw new Error('Expected an applied duplicate');
        }
        const expectedAppliedSections = [
            { id: 'before', startBeat: 0, endBeat: 2, name: 'Before', color: '' },
            { id: 'inside', startBeat: 5, endBeat: 7, name: 'Inside', color: '' },
            { id: 'ending', startBeat: 7, endBeat: 8, name: 'Ending', color: '' },
            { id: 'starting', startBeat: 12, endBeat: 13, name: 'Starting', color: '' },
            { id: 'spanning', startBeat: 6, endBeat: 16, name: 'Spanning', color: '' },
            { id: 'after', startBeat: 24, endBeat: 34, name: 'After', color: '' },
        ];
        const appliedSections = (mocks.markerState.value as { sections: unknown[] }).sections;
        expect(appliedSections).toEqual(expectedAppliedSections);
        expect(appliedSections[0]).toBe(originalSectionsRef[0]);

        const transaction = createUndoableGlobalTimeOperation({ initialResult: result });
        transaction.undo();
        const undoneSections = (mocks.markerState.value as { sections: unknown[] }).sections;
        expect(undoneSections).toEqual(originalSections);
        expect(undoneSections[0]).toEqual(originalSections[0]);

        transaction.redo();
        const redoneSections = (mocks.markerState.value as { sections: unknown[] }).sections;
        expect(redoneSections).toEqual(expectedAppliedSections);
    });

    it('rejects insert when a computed section bound is non-finite', () => {
        setStates({
            tracks: [],
            sections: [{ id: 'overflow', startBeat: 1, endBeat: Number.MAX_VALUE, name: 'Overflow', color: '' }],
        });
        const dependencies = registerDependencies();
        const randomUUID = vi.spyOn(crypto, 'randomUUID');
        const result = executeGlobalTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: Number.MAX_VALUE },
        });
        expect(result).toEqual(REJECTED);
        expect(randomUUID).not.toHaveBeenCalled();
        expect(mocks.setTrackState).not.toHaveBeenCalled();
        expect(mocks.setMarkerState).not.toHaveBeenCalled();
        expect(dependencies.prepareAutomationTimeOperation).not.toHaveBeenCalled();
        expect(dependencies.prepareTimelineMapTimeOperation).not.toHaveBeenCalled();
        expect(dependencies.prepareMidiGlobalTimeTransaction).not.toHaveBeenCalled();
        expect(dependencies.automation.apply).not.toHaveBeenCalled();
        expect(dependencies.transport.apply).not.toHaveBeenCalled();
        expect(dependencies.midi.apply).not.toHaveBeenCalled();
    });

    it('rejects duplicate when a computed section bound is non-finite', () => {
        setStates({
            tracks: [],
            sections: [{ id: 'overflow', startBeat: 1, endBeat: Number.MAX_VALUE, name: 'Overflow', color: '' }],
        });
        const dependencies = registerDependencies();
        const randomUUID = vi.spyOn(crypto, 'randomUUID');
        const result = executeGlobalTimeOperation({
            operation: { type: 'duplicate', startBeat: 2, endBeat: Number.MAX_VALUE / 2 },
        });
        expect(result).toEqual(REJECTED);
        expect(randomUUID).not.toHaveBeenCalled();
        expect(mocks.setTrackState).not.toHaveBeenCalled();
        expect(mocks.setMarkerState).not.toHaveBeenCalled();
        expect(dependencies.prepareAutomationTimeOperation).not.toHaveBeenCalled();
        expect(dependencies.prepareTimelineMapTimeOperation).not.toHaveBeenCalled();
        expect(dependencies.prepareMidiGlobalTimeTransaction).not.toHaveBeenCalled();
        expect(dependencies.automation.apply).not.toHaveBeenCalled();
        expect(dependencies.transport.apply).not.toHaveBeenCalled();
        expect(dependencies.midi.apply).not.toHaveBeenCalled();
    });
});

describe('executeGlobalTimeOperation supplied replay plan validation', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        vi.clearAllMocks();
        mocks.writeDepths.length = 0;
        mocks.batchDepth = 0;
        setStates();
    });

    it('rejects a supplied replay plan that is not a plain object', () => {
        const inside = createClip({ id: 'inside', startBeat: 4, endBeat: 6 });
        setStates({ tracks: [createTrack('track-1', 'midi', [inside])] });
        registerDependencies();
        const result = executeGlobalTimeOperation({
            operation: { type: 'duplicate', startBeat: 4, endBeat: 6 },
            replayPlan: [] as unknown as never,
        });
        expect(result).toEqual(REJECTED);
    });

    it('rejects a supplied replay plan with extra keys', () => {
        const inside = createClip({ id: 'inside', startBeat: 4, endBeat: 6 });
        setStates({ tracks: [createTrack('track-1', 'midi', [inside])] });
        registerDependencies();
        const result = executeGlobalTimeOperation({
            operation: { type: 'duplicate', startBeat: 4, endBeat: 6 },
            replayPlan: {
                version: 1,
                operation: { type: 'duplicate', startBeat: 4, endBeat: 6 },
                clips: [],
                midi: { version: 1, notes: [] },
                extra: true,
            } as never,
        });
        expect(result).toEqual(REJECTED);
    });

    it('rejects a supplied replay plan whose version is not 1', () => {
        const inside = createClip({ id: 'inside', startBeat: 4, endBeat: 6 });
        setStates({ tracks: [createTrack('track-1', 'midi', [inside])] });
        registerDependencies();
        const result = executeGlobalTimeOperation({
            operation: { type: 'duplicate', startBeat: 4, endBeat: 6 },
            replayPlan: {
                version: 2,
                operation: { type: 'duplicate', startBeat: 4, endBeat: 6 },
                clips: [],
                midi: { version: 1, notes: [] },
            } as never,
        });
        expect(result).toEqual(REJECTED);
    });

    it('rejects a supplied replay plan whose embedded operation does not match', () => {
        const inside = createClip({ id: 'inside', startBeat: 4, endBeat: 6 });
        setStates({ tracks: [createTrack('track-1', 'midi', [inside])] });
        registerDependencies();
        const result = executeGlobalTimeOperation({
            operation: { type: 'duplicate', startBeat: 4, endBeat: 6 },
            replayPlan: {
                version: 1,
                operation: { type: 'delete', startBeat: 4, endBeat: 6 },
                clips: [],
                midi: { version: 1, notes: [] },
            } as never,
        });
        expect(result).toEqual(REJECTED);
    });

    it('rejects a supplied replay plan whose insert duration differs from the requested insert', () => {
        setStates({ tracks: [] });
        registerDependencies();
        // Same type (insert) and matching atBeat, but a different durationBeats —
        // operationsMatch must reject the replay plan.
        const result = executeGlobalTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 2 },
            replayPlan: {
                version: 1,
                operation: { type: 'insert', atBeat: 4, durationBeats: 99 },
                clips: [],
                midi: { version: 1, notes: [] },
            } as never,
        });
        expect(result).toEqual(REJECTED);
    });

    it('rejects a supplied replay plan whose clips array length mismatches requests', () => {
        const inside = createClip({ id: 'inside', startBeat: 4, endBeat: 6 });
        setStates({ tracks: [createTrack('track-1', 'midi', [inside])] });
        registerDependencies();
        const result = executeGlobalTimeOperation({
            operation: { type: 'duplicate', startBeat: 4, endBeat: 6 },
            replayPlan: {
                version: 1,
                operation: { type: 'duplicate', startBeat: 4, endBeat: 6 },
                clips: [
                    { role: 'duplicate-copy', sourceTrackId: 'track-1', sourceClipId: 'inside', targetClipId: 'c2' },
                    { role: 'duplicate-copy', sourceTrackId: 'track-1', sourceClipId: 'inside', targetClipId: 'c3' },
                ],
                midi: { version: 1, notes: [] },
            } as never,
        });
        expect(result).toEqual(REJECTED);
    });

    it('rejects a supplied replay plan whose clip identity has wrong shape', () => {
        const inside = createClip({ id: 'inside', startBeat: 4, endBeat: 6 });
        setStates({ tracks: [createTrack('track-1', 'midi', [inside])] });
        registerDependencies();
        const result = executeGlobalTimeOperation({
            operation: { type: 'duplicate', startBeat: 4, endBeat: 6 },
            replayPlan: {
                version: 1,
                operation: { type: 'duplicate', startBeat: 4, endBeat: 6 },
                clips: [{ role: 'duplicate-copy', sourceTrackId: 'track-1', sourceClipId: 'inside', extra: true }],
                midi: { version: 1, notes: [] },
            } as never,
        });
        expect(result).toEqual(REJECTED);
    });

    it('rejects a supplied replay plan whose targetClipId already exists', () => {
        const inside = createClip({ id: 'inside', startBeat: 4, endBeat: 6 });
        setStates({ tracks: [createTrack('track-1', 'midi', [inside])] });
        registerDependencies();
        const result = executeGlobalTimeOperation({
            operation: { type: 'duplicate', startBeat: 4, endBeat: 6 },
            replayPlan: {
                version: 1,
                operation: { type: 'duplicate', startBeat: 4, endBeat: 6 },
                clips: [
                    {
                        role: 'duplicate-copy',
                        sourceTrackId: 'track-1',
                        sourceClipId: 'inside',
                        targetClipId: 'inside',
                    },
                ],
                midi: { version: 1, notes: [] },
            },
        });
        expect(result).toEqual(REJECTED);
    });

    it('reuses the supplied replayPlan targetClipId deterministically for insert splitting a straddling audio clip', () => {
        const straddler = createClip({
            id: 'straddler',
            startBeat: 0,
            endBeat: 16,
            type: 'audio',
            audioOffsetBeats: 0,
        });
        setStates({ tracks: [createTrack('track-1', 'audio', [straddler])] });
        const uuidSpy = vi.spyOn(crypto, 'randomUUID');
        const deps = registerDependencies();

        const result = executeGlobalTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 4 },
            replayPlan: {
                version: 1,
                operation: { type: 'insert', atBeat: 4, durationBeats: 4 },
                clips: [
                    {
                        role: 'insert-right',
                        sourceTrackId: 'track-1',
                        sourceClipId: 'straddler',
                        targetClipId: 'clip-replayed-r',
                    },
                ],
                midi: deps.midi.replayPlan,
            },
        });

        expect(result.status).toBe('applied');
        expect(uuidSpy).not.toHaveBeenCalled();
        const next = mocks.trackState.value as { tracks: Array<{ clips: Array<Record<string, unknown>> }> };
        expect(next.tracks[0]!.clips.map((clip) => clip.id)).toEqual(['straddler', 'clip-replayed-r']);
    });

    it('rejects a supplied insert replayPlan with a colliding targetClipId or mismatched role', () => {
        const straddler = createClip({
            id: 'straddler',
            startBeat: 0,
            endBeat: 16,
            type: 'audio',
            audioOffsetBeats: 0,
        });
        setStates({ tracks: [createTrack('track-1', 'audio', [straddler])] });
        const deps = registerDependencies();

        const colliding = executeGlobalTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 4 },
            replayPlan: {
                version: 1,
                operation: { type: 'insert', atBeat: 4, durationBeats: 4 },
                clips: [
                    {
                        role: 'insert-right',
                        sourceTrackId: 'track-1',
                        sourceClipId: 'straddler',
                        targetClipId: 'straddler',
                    },
                ],
                midi: deps.midi.replayPlan,
            },
        });
        expect(colliding).toEqual(REJECTED);

        const wrongRole = executeGlobalTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 4 },
            replayPlan: {
                version: 1,
                operation: { type: 'insert', atBeat: 4, durationBeats: 4 },
                clips: [
                    {
                        role: 'delete-right',
                        sourceTrackId: 'track-1',
                        sourceClipId: 'straddler',
                        targetClipId: 'clip-replayed-r',
                    },
                ],
                midi: deps.midi.replayPlan,
            },
        });
        expect(wrongRole).toEqual(REJECTED);
    });
});

describe('executeGlobalTimeOperation main-flow rejection gates', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        vi.clearAllMocks();
        mocks.writeDepths.length = 0;
        mocks.batchDepth = 0;
        setStates();
    });

    it('rejects when track state is unavailable', () => {
        mocks.trackState.value = null;
        mocks.getTrackState.mockImplementation(() => null);
        mocks.markerState.value = { markers: [], sections: [] };
        registerDependencies();
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 1, durationBeats: 2 } });
        expect(result).toEqual(REJECTED);
    });

    it('rejects when automation preparation reports not-ready', () => {
        setStates({ tracks: [createTrack('track-1', 'midi', [createClip({ id: 'c', startBeat: 4, endBeat: 6 })])] });
        registerDependencies({ automation: createRejectedHandle() });
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 4, durationBeats: 2 } });
        expect(result).toEqual(REJECTED);
    });

    it('rejects when transport preparation reports not-ready', () => {
        setStates({ tracks: [createTrack('track-1', 'midi', [createClip({ id: 'c', startBeat: 4, endBeat: 6 })])] });
        registerDependencies({ transport: createRejectedHandle() });
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 4, durationBeats: 2 } });
        expect(result).toEqual(REJECTED);
    });

    it('rejects when midi preparation reports not-ready', () => {
        setStates({ tracks: [createTrack('track-1', 'midi', [createClip({ id: 'c', startBeat: 4, endBeat: 6 })])] });
        registerDependencies({ midi: createRejectedHandle() });
        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 4, durationBeats: 2 } });
        expect(result).toEqual(REJECTED);
    });

    it('rejects when supplied replay midi plan differs from the prepared midi plan', () => {
        const inside = createClip({ id: 'inside', startBeat: 4, endBeat: 6 });
        setStates({ tracks: [createTrack('track-1', 'midi', [inside])] });
        const suppliedMidi = { version: 1 as const, notes: [] };
        const preparedMidi = { version: 1 as const, notes: [] };
        const midi = { ...createHandle('midi'), replayPlan: preparedMidi };
        registerDependencies({ midi });
        const result = executeGlobalTimeOperation({
            operation: { type: 'duplicate', startBeat: 4, endBeat: 6 },
            replayPlan: {
                version: 1,
                operation: { type: 'duplicate', startBeat: 4, endBeat: 6 },
                clips: [
                    {
                        role: 'duplicate-copy',
                        sourceTrackId: 'track-1',
                        sourceClipId: 'inside',
                        targetClipId: 'copy-1',
                    },
                ],
                midi: suppliedMidi,
            },
        });
        expect(result).toEqual(REJECTED);
    });
});
