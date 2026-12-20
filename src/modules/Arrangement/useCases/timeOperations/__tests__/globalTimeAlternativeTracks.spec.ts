import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
    const trackState = { value: null as unknown };
    const markerState = {
        value: { markers: [], sections: [] } as unknown,
    };
    return {
        trackState,
        markerState,
        getTrackState: vi.fn(() => trackState.value),
        setTrackState: vi.fn<(state: unknown) => void>(),
    };
});

vi.mock('../../../repositories/track/getTrackState', () => ({
    getTrackState: mocks.getTrackState,
}));

vi.mock('../../../repositories/track/setTrackState', () => ({
    setTrackState: (state: unknown) => {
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
                mocks.markerState.value = state;
            },
        },
    };
});

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Clip, type Track } from '../../../models/Track';
import { executeGlobalTimeOperation } from '../executeGlobalTimeOperation';
import { setTimeOperationDependencies, type TimeOperationDependencies } from '../timeOperationDependencies';

type AutomationInput = Parameters<TimeOperationDependencies['prepareAutomationTimeOperation']>[0];
type MidiInput = Parameters<TimeOperationDependencies['prepareMidiGlobalTimeTransaction']>[0];
type TimelineMapInput = Parameters<TimeOperationDependencies['prepareTimelineMapTimeOperation']>[0];

function createHandle(name: string) {
    return {
        status: 'ready' as const,
        hasChanges: true,
        replayPlan: { version: 1 as const, notes: [] },
        inversePlan: {
            version: 1 as const,
            expected: { owner: name, state: 'next' },
            replacement: { owner: name, state: 'previous' },
        },
        apply: vi.fn(() => true),
        revert: vi.fn(() => true),
    };
}

function registerDependencies() {
    const prepareAutomationTimeOperation = vi.fn((_input: AutomationInput) => createHandle('automation'));
    const prepareTimelineMapTimeOperation = vi.fn((_input: TimelineMapInput) => createHandle('transport'));
    const prepareMidiGlobalTimeTransaction = vi.fn((_input: MidiInput) => createHandle('midi'));
    setTimeOperationDependencies({
        savedRestorePlanValidators: { automation: () => false, midi: () => false, timelineMap: () => false },
        prepareAutomationTimeOperation,
        prepareAutomationTimeStateRestore: vi.fn(() => createHandle('automation-restore')),
        prepareTimelineMapTimeOperation,
        prepareTimelineMapStateRestore: vi.fn(() => createHandle('transport-restore')),
        prepareMidiGlobalTimeTransaction,
        prepareMidiTimeStateRestore: vi.fn(() => createHandle('midi-restore')),
    });
    return { prepareAutomationTimeOperation, prepareMidiGlobalTimeTransaction };
}

function midiClip(id: string, startBeat: number, endBeat: number, overrides?: Partial<Clip>): Clip {
    return ClipDummy.create({
        id,
        trackId: 'track-1',
        type: 'midi',
        startBeat,
        endBeat,
        ...overrides,
    });
}

function alternativeTrack(input: { activeClips: Clip[]; inactiveClips: Clip[]; staleClips?: Clip[] }): Track {
    return TrackDummy.create({
        id: 'track-1',
        kind: 'midi',
        activeAlternativeId: 'alt-active',
        clips: input.activeClips,
        alternatives: [
            { id: 'alt-active', name: 'Active', clips: input.staleClips ?? [] },
            { id: 'alt-inactive', name: 'Inactive', clips: input.inactiveClips },
        ],
    });
}

function setTrack(track: Track): void {
    mocks.trackState.value = {
        tracks: [track],
        selectedTrackId: 'track-1',
        ghostClips: [],
    };
}

function nextTrack(): Track {
    const state = mocks.trackState.value as { tracks: Track[] };
    const track = state.tracks[0];
    if (!track) {
        throw new Error('Expected a transformed track');
    }
    return track;
}

function clipShapes(clips: readonly Clip[]) {
    return clips.map((clip) => ({
        id: clip.id,
        name: clip.name,
        startBeat: clip.startBeat,
        endBeat: clip.endBeat,
    }));
}

function applied(result: ReturnType<typeof executeGlobalTimeOperation>) {
    if (result.status !== 'applied') {
        throw new Error(`Expected applied operation, got ${result.status}`);
    }
    return result;
}

function identityTarget(
    result: ReturnType<typeof executeGlobalTimeOperation>,
    sourceClipId: string,
    role: 'insert-right' | 'delete-right' | 'delete-discard' | 'duplicate-copy'
): string {
    const plan = applied(result).replayPlan;
    const identity = plan.clips.find((clip) => clip.sourceClipId === sourceClipId && clip.role === role);
    if (!identity) {
        throw new Error(`Missing ${role} identity for ${sourceClipId}`);
    }
    return identity.targetClipId;
}

function staleSnapshotOf(track: Track): Clip[] {
    const active = track.alternatives.find((alternative) => alternative.id === track.activeAlternativeId);
    if (!active) {
        throw new Error('Expected the active alternative');
    }
    return active.clips;
}

describe('global time edits across track alternatives', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('rejects an inactive alternative whose clip does not belong to its track', () => {
        const track = alternativeTrack({
            activeClips: [],
            inactiveClips: [midiClip('inactive-foreign', 4, 6, { trackId: 'other-track' })],
        });
        setTrack(track);
        registerDependencies();

        const result = executeGlobalTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 2 },
        });

        expect(result).toEqual({
            status: 'rejected',
            hasChanges: false,
            replayPlan: null,
            inversePlan: null,
        });
        expect(mocks.setTrackState).not.toHaveBeenCalled();
    });

    it('rejects duplicate held clip ids between the active row and an inactive alternative', () => {
        const track = alternativeTrack({
            activeClips: [midiClip('shared-clip', 4, 6)],
            inactiveClips: [midiClip('shared-clip', 4, 6)],
        });
        setTrack(track);
        registerDependencies();

        const result = executeGlobalTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 2 },
        });

        expect(result.status).toBe('rejected');
        expect(mocks.setTrackState).not.toHaveBeenCalled();
    });

    it('rejects a track whose active alternative id names no alternative', () => {
        const track = alternativeTrack({ activeClips: [], inactiveClips: [] });
        setTrack({ ...track, activeAlternativeId: 'missing-alternative' });
        registerDependencies();

        const result = executeGlobalTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 2 },
        });

        expect(result.status).toBe('rejected');
        expect(mocks.setTrackState).not.toHaveBeenCalled();
    });

    it('deletes the same geometry from the inactive alternative and reserves its identities', () => {
        const stale = midiClip('active-stale', 0, 3);
        const active = [
            midiClip('active-inside', 5, 6),
            midiClip('active-after', 10, 12),
            midiClip('active-span', 2, 12, { name: 'Span' }),
            midiClip('active-tail', 6, 10),
        ];
        const inactive = [
            midiClip('inactive-inside', 5, 6),
            midiClip('inactive-after', 10, 12),
            midiClip('inactive-span', 2, 12, { name: 'Span' }),
            midiClip('inactive-tail', 6, 10),
        ];
        const track = alternativeTrack({ activeClips: active, inactiveClips: inactive, staleClips: [stale] });
        setTrack(track);
        const dependencies = registerDependencies();

        const result = executeGlobalTimeOperation({
            operation: { type: 'delete', startBeat: 4, endBeat: 8 },
        });

        const transformed = nextTrack();
        const activeSpanRight = identityTarget(result, 'active-span', 'delete-right');
        const inactiveSpanRight = identityTarget(result, 'inactive-span', 'delete-right');
        const activeTailRight = identityTarget(result, 'active-tail', 'delete-right');
        const inactiveTailRight = identityTarget(result, 'inactive-tail', 'delete-right');
        expect(clipShapes(transformed.clips)).toEqual([
            { id: 'active-after', name: 'Test Clip', startBeat: 6, endBeat: 8 },
            { id: 'active-span', name: 'Span (L)', startBeat: 2, endBeat: 4 },
            { id: activeSpanRight, name: 'Span (R)', startBeat: 4, endBeat: 8 },
            { id: activeTailRight, name: 'Test Clip', startBeat: 4, endBeat: 6 },
        ]);
        const inactiveAlternative = transformed.alternatives.find((alternative) => alternative.id === 'alt-inactive');
        expect(clipShapes(inactiveAlternative?.clips ?? [])).toEqual([
            { id: 'inactive-after', name: 'Test Clip', startBeat: 6, endBeat: 8 },
            { id: 'inactive-span', name: 'Span (L)', startBeat: 2, endBeat: 4 },
            { id: inactiveSpanRight, name: 'Span (R)', startBeat: 4, endBeat: 8 },
            { id: inactiveTailRight, name: 'Test Clip', startBeat: 4, endBeat: 6 },
        ]);
        expect(applied(result).replayPlan.clips.map((identity) => identity.sourceClipId)).toEqual([
            'active-span',
            'active-tail',
            'inactive-span',
            'inactive-tail',
        ]);
        expect(staleSnapshotOf(transformed)).toEqual([stale]);
        expect(staleSnapshotOf(transformed)).toBe(staleSnapshotOf(track));

        const automationInput = dependencies.prepareAutomationTimeOperation.mock.calls[0]?.[0];
        expect(automationInput?.owners).toEqual([
            {
                trackId: 'track-1',
                eligible: true,
                clipIds: [
                    'active-inside',
                    'active-after',
                    'active-span',
                    'active-tail',
                    'inactive-inside',
                    'inactive-after',
                    'inactive-span',
                    'inactive-tail',
                ],
            },
        ]);
        expect(automationInput?.removedClipIds).toEqual(['active-inside', 'inactive-inside']);
        expect(automationInput?.clipIdMigrations).toEqual([
            { sourceClipId: 'active-tail', targetClipId: activeTailRight },
            { sourceClipId: 'inactive-tail', targetClipId: inactiveTailRight },
        ]);
        const midiInput = dependencies.prepareMidiGlobalTimeTransaction.mock.calls[0]?.[0];
        expect(midiInput?.owners[0]?.clips.map((clip) => clip.clipId)).toEqual([
            'active-inside',
            'active-after',
            'active-span',
            'active-tail',
            'inactive-inside',
            'inactive-after',
            'inactive-span',
            'inactive-tail',
        ]);
        expect(midiInput?.operation).toMatchObject({
            removeClipIds: expect.arrayContaining(['active-inside', 'inactive-inside']),
            splits: expect.arrayContaining([
                expect.objectContaining({ sourceClipId: 'inactive-span', newClipId: inactiveSpanRight }),
                expect.objectContaining({ sourceClipId: 'inactive-tail', newClipId: inactiveTailRight }),
            ]),
        });
        expect(automationInput?.owners[0]?.clipIds).not.toContain('active-stale');
        expect(midiInput?.owners[0]?.clips.map((clip) => clip.clipId)).not.toContain('active-stale');
    });

    it('inserts across the inactive alternative and keeps its satellite owners', () => {
        const stale = midiClip('active-stale', 0, 3);
        const active = [
            midiClip('active-before', 0, 4),
            midiClip('active-cross', 4, 8),
            midiClip('active-after', 10, 12),
        ];
        const inactive = [
            midiClip('inactive-before', 0, 4),
            midiClip('inactive-cross', 4, 8),
            midiClip('inactive-after', 10, 12),
        ];
        const track = alternativeTrack({ activeClips: active, inactiveClips: inactive, staleClips: [stale] });
        setTrack(track);
        const dependencies = registerDependencies();

        const result = executeGlobalTimeOperation({
            operation: { type: 'insert', atBeat: 6, durationBeats: 2 },
        });

        const transformed = nextTrack();
        expect(clipShapes(transformed.clips)).toEqual([
            { id: 'active-before', name: 'Test Clip', startBeat: 0, endBeat: 4 },
            { id: 'active-cross', name: 'Test Clip', startBeat: 4, endBeat: 10 },
            { id: 'active-after', name: 'Test Clip', startBeat: 12, endBeat: 14 },
        ]);
        const inactiveAlternative = transformed.alternatives.find((alternative) => alternative.id === 'alt-inactive');
        expect(clipShapes(inactiveAlternative?.clips ?? [])).toEqual([
            { id: 'inactive-before', name: 'Test Clip', startBeat: 0, endBeat: 4 },
            { id: 'inactive-cross', name: 'Test Clip', startBeat: 4, endBeat: 10 },
            { id: 'inactive-after', name: 'Test Clip', startBeat: 12, endBeat: 14 },
        ]);
        expect(applied(result).replayPlan.clips).toEqual([]);
        expect(staleSnapshotOf(transformed)).toEqual([stale]);

        const automationInput = dependencies.prepareAutomationTimeOperation.mock.calls[0]?.[0];
        expect(automationInput?.owners[0]?.clipIds).toEqual([
            'active-before',
            'active-cross',
            'active-after',
            'inactive-before',
            'inactive-cross',
            'inactive-after',
        ]);
        expect(automationInput?.owners[0]?.clipIds).not.toContain('active-stale');
        const midiInput = dependencies.prepareMidiGlobalTimeTransaction.mock.calls[0]?.[0];
        expect(midiInput?.owners[0]?.clips).toEqual([
            { clipId: 'active-before', startBeat: 0, endBeat: 4 },
            { clipId: 'active-cross', startBeat: 4, endBeat: 8 },
            { clipId: 'active-after', startBeat: 10, endBeat: 12 },
            { clipId: 'inactive-before', startBeat: 0, endBeat: 4 },
            { clipId: 'inactive-cross', startBeat: 4, endBeat: 8 },
            { clipId: 'inactive-after', startBeat: 10, endBeat: 12 },
        ]);
    });

    it('duplicates and shifts the inactive alternative and shares its identities with MIDI', () => {
        const stale = midiClip('active-stale', 0, 3);
        const active = [midiClip('active-inside', 5, 7), midiClip('active-after', 10, 12)];
        const inactive = [midiClip('inactive-inside', 5, 7), midiClip('inactive-after', 10, 12)];
        const track = alternativeTrack({ activeClips: active, inactiveClips: inactive, staleClips: [stale] });
        setTrack(track);
        const dependencies = registerDependencies();

        const result = executeGlobalTimeOperation({
            operation: { type: 'duplicate', startBeat: 4, endBeat: 8 },
        });

        const transformed = nextTrack();
        const activeCopy = identityTarget(result, 'active-inside', 'duplicate-copy');
        const inactiveCopy = identityTarget(result, 'inactive-inside', 'duplicate-copy');
        expect(clipShapes(transformed.clips)).toEqual([
            { id: 'active-inside', name: 'Test Clip', startBeat: 5, endBeat: 7 },
            { id: 'active-after', name: 'Test Clip', startBeat: 14, endBeat: 16 },
            { id: activeCopy, name: 'Test Clip', startBeat: 9, endBeat: 11 },
        ]);
        const inactiveAlternative = transformed.alternatives.find((alternative) => alternative.id === 'alt-inactive');
        expect(clipShapes(inactiveAlternative?.clips ?? [])).toEqual([
            { id: 'inactive-inside', name: 'Test Clip', startBeat: 5, endBeat: 7 },
            { id: 'inactive-after', name: 'Test Clip', startBeat: 14, endBeat: 16 },
            { id: inactiveCopy, name: 'Test Clip', startBeat: 9, endBeat: 11 },
        ]);
        expect(applied(result).replayPlan.clips.map((identity) => identity.sourceClipId)).toEqual([
            'active-inside',
            'inactive-inside',
        ]);
        expect(staleSnapshotOf(transformed)).toEqual([stale]);

        const automationInput = dependencies.prepareAutomationTimeOperation.mock.calls[0]?.[0];
        expect(automationInput?.owners[0]?.clipIds).toEqual([
            'active-inside',
            'active-after',
            'inactive-inside',
            'inactive-after',
        ]);
        expect(automationInput?.owners[0]?.clipIds).not.toContain('active-stale');
        const midiInput = dependencies.prepareMidiGlobalTimeTransaction.mock.calls[0]?.[0];
        expect(midiInput?.owners[0]?.clips.map((clip) => clip.clipId)).toEqual([
            'active-inside',
            'active-after',
            'inactive-inside',
            'inactive-after',
        ]);
        expect(midiInput?.operation).toMatchObject({
            copies: expect.arrayContaining([
                { sourceClipId: 'active-inside', newClipId: activeCopy },
                { sourceClipId: 'inactive-inside', newClipId: inactiveCopy },
            ]),
        });
    });
});
