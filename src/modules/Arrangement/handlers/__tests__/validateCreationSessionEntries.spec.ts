import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';

const mocks = vi.hoisted(() => ({
    addClip: vi.fn<(input: { id?: string }) => unknown>(),
    addTrack: vi.fn<(input: { id?: string }) => unknown>(),
    getTrackStoreState: vi.fn<() => { tracks: { id: string }[] } | null>(() => ({ tracks: [] })),
    serializeMidiStateForClips: vi.fn(() => '{"notesByClipId":{}}'),
}));

vi.mock('../../useCases/addTrack', () => ({ addTrack: mocks.addTrack }));
vi.mock('../../useCases/getTrackStoreState', () => ({ getTrackStoreState: mocks.getTrackStoreState }));
vi.mock('../../useCases/clip/addClip', () => ({ addClip: mocks.addClip }));
vi.mock('#/modules/MIDI/useCases', () => ({ serializeMidiStateForClips: mocks.serializeMidiStateForClips }));

import { handleAddClip } from '../clip/handleAddClip';
import { handleAddTrack } from '../track/handleAddTrack';
import {
    isAddClipSessionEntry,
    isAddTrackSessionEntry,
    isDrawClipSessionEntry,
    isDuplicateClipAtSessionEntry,
    isMoveClipsSessionEntry,
} from '../validateCreationSessionEntries';

type PayloadMutation = (payload: Record<string, unknown>) => void;

/**
 * Builds the entry the real handler emits: describe writes the inverse and the replay action, and
 * execute finalizes the guard those carry. A fixture written by hand would stop tracking the
 * handlers, which is exactly what this validator exists to agree with.
 */
async function buildAddTrackEntry(): Promise<HandlerSessionActionEntry> {
    const action: Parameters<typeof handleAddTrack.describe>[0] = {
        type: 'addTrack',
        payload: { name: 'Bass', kind: 'audio' },
    };
    const described = handleAddTrack.describe(action);
    const trackId = action.payload.id;
    if (trackId === undefined) {
        throw new Error('Expected describe to prepare a track id');
    }
    mocks.addTrack.mockReturnValue({ id: trackId, name: 'Bass', kind: 'audio' });
    await handleAddTrack.execute(action);

    return { action, inverseAction: described.inverseAction ?? null, redoAction: described.redoAction };
}

async function buildAddClipEntry(): Promise<HandlerSessionActionEntry> {
    const action: Parameters<typeof handleAddClip.describe>[0] = {
        type: 'addClip',
        payload: { trackId: 'track-1', name: 'Verse', startBeat: 0, endBeat: 4, type: 'midi' },
    };
    const described = handleAddClip.describe(action);
    if (described.redoAction?.type !== 'addClip' || typeof described.redoAction.payload.id !== 'string') {
        throw new Error('Expected describe to materialize a replay clip id');
    }
    const clipId = described.redoAction.payload.id;
    mocks.addClip.mockReturnValue({ id: clipId, trackId: 'track-1', name: 'Verse', type: 'midi' });
    await handleAddClip.execute(action);

    return { action, inverseAction: described.inverseAction ?? null, redoAction: described.redoAction };
}

function withRedoPayload(entry: HandlerSessionActionEntry, mutate: PayloadMutation): HandlerSessionActionEntry {
    const next = structuredClone(entry);
    if (next.redoAction?.type !== 'addClip') {
        throw new Error('Expected an addClip replay action');
    }
    mutate(next.redoAction.payload);
    return next;
}

function withClipGuard(entry: HandlerSessionActionEntry, mutate: PayloadMutation): HandlerSessionActionEntry {
    const next = structuredClone(entry);
    const guard =
        next.inverseAction?.type === 'discardDuplicatedClip'
            ? next.inverseAction.payload.generatedMidiStateGuard
            : undefined;
    if (!guard) {
        throw new Error('Expected a guarded discardDuplicatedClip inverse');
    }
    mutate(guard);
    return next;
}

function withTrackGuard(entry: HandlerSessionActionEntry, mutate: PayloadMutation): HandlerSessionActionEntry {
    const next = structuredClone(entry);
    if (next.inverseAction?.type !== 'discardCreatedTrack' || !next.inverseAction.payload.generatedMidiStateGuard) {
        throw new Error('Expected a guarded discardCreatedTrack inverse');
    }
    mutate(next.inverseAction.payload.generatedMidiStateGuard);
    return next;
}

describe('isAddTrackSessionEntry', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });
    });

    it('accepts the entry handleAddTrack describes and executes', async () => {
        expect(isAddTrackSessionEntry(await buildAddTrackEntry())).toBe(true);
    });

    it('rejects an inverse naming a different track than the one the action created', async () => {
        const entry = structuredClone(await buildAddTrackEntry());
        if (entry.inverseAction?.type !== 'discardCreatedTrack') {
            throw new Error('Expected a discardCreatedTrack inverse');
        }
        entry.inverseAction.payload.trackId = 'track-elsewhere';

        expect(isAddTrackSessionEntry(entry)).toBe(false);
    });

    it('rejects a replay action, because addTrack replays through its own creation instead', async () => {
        const entry = await buildAddTrackEntry();

        expect(isAddTrackSessionEntry({ ...entry, redoAction: entry.action })).toBe(false);
    });

    it.each([
        [
            'an entity guard captured before execute finalized it',
            (guard: Record<string, unknown>) => {
                guard.entityJson = '';
            },
        ],
        [
            'an entity guard describing a different track',
            (guard: Record<string, unknown>) => {
                guard.entityJson = JSON.stringify({ id: 'track-elsewhere' });
            },
        ],
        [
            'a guard carrying an unknown key',
            (guard: Record<string, unknown>) => {
                guard.notesJson = '{}';
            },
        ],
        [
            'a guard missing its MIDI projection',
            (guard: Record<string, unknown>) => {
                delete guard.midiByClipIdJson;
            },
        ],
    ])('rejects %s', async (_description, mutate) => {
        expect(isAddTrackSessionEntry(withTrackGuard(await buildAddTrackEntry(), mutate))).toBe(false);
    });
});

describe('isAddClipSessionEntry', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });
    });

    it('accepts the entry handleAddClip describes and executes', async () => {
        expect(isAddClipSessionEntry(await buildAddClipEntry())).toBe(true);
    });

    it('rejects a replay action naming a different clip than the inverse discards', async () => {
        // Replay and compensation must name one clip: a divergent id would replay the creation onto
        // a clip the inverse never removes, leaving the session undo pointing at the wrong entity.
        const entry = withRedoPayload(await buildAddClipEntry(), (payload) => {
            payload.id = 'clip-elsewhere';
        });

        expect(isAddClipSessionEntry(entry)).toBe(false);
    });

    it('rejects a replay payload carrying a key the action never asked for', async () => {
        const entry = withRedoPayload(await buildAddClipEntry(), (payload) => {
            payload.muted = true;
        });

        expect(isAddClipSessionEntry(entry)).toBe(false);
    });

    it('rejects a replay payload missing a key the action asked for', async () => {
        const entry = withRedoPayload(await buildAddClipEntry(), (payload) => {
            delete payload.endBeat;
        });

        expect(isAddClipSessionEntry(entry)).toBe(false);
    });

    it.each([
        [
            'an entity guard captured before execute finalized it',
            (guard: Record<string, unknown>) => {
                guard.entityJson = '';
            },
        ],
        [
            'an entity guard describing a different clip',
            (guard: Record<string, unknown>) => {
                guard.entityJson = JSON.stringify({ id: 'clip-elsewhere' });
            },
        ],
        [
            'a guard carrying an unknown key',
            (guard: Record<string, unknown>) => {
                guard.notesJson = '{}';
            },
        ],
        [
            'a guard whose MIDI projection is not a record',
            (guard: Record<string, unknown>) => {
                guard.midiByClipIdJson = '[]';
            },
        ],
    ])('rejects %s', async (_description, mutate) => {
        expect(isAddClipSessionEntry(withClipGuard(await buildAddClipEntry(), mutate))).toBe(false);
    });
});

describe('isDuplicateClipAtSessionEntry', () => {
    const duplicateEntry = (inversePayload: Record<string, unknown>): HandlerSessionActionEntry => ({
        action: {
            type: 'duplicateClipAt',
            payload: { clipId: 'clip-1', targetClipId: 'copy', destinationTrackId: 'track-1', startBeat: 8 },
        },
        inverseAction: { type: 'discardDuplicatedClip', payload: { clipId: 'copy', ...inversePayload } },
    });

    it('accepts an entry whose inverse pins the copy with a guard', () => {
        expect(
            isDuplicateClipAtSessionEntry(
                duplicateEntry({
                    generatedMidiStateGuard: {
                        entityJson: '{"id":"copy"}',
                        midiByClipIdJson: '{}',
                        clipSatellitesJson: '[]',
                        clipAutomationLanesJson: '[]',
                    },
                })
            )
        ).toBe(true);
    });

    it('still accepts an entry saved before the inverse carried a guard', () => {
        expect(isDuplicateClipAtSessionEntry(duplicateEntry({}))).toBe(true);
    });

    it('rejects an inverse naming a clip other than the copy', () => {
        expect(isDuplicateClipAtSessionEntry(duplicateEntry({ clipId: 'other' }))).toBe(false);
    });
});

function withRawExpectedPlacements(entry: HandlerSessionActionEntry, value: unknown): HandlerSessionActionEntry {
    if (entry.inverseAction && 'payload' in entry.inverseAction && entry.inverseAction.payload) {
        Reflect.set(entry.inverseAction.payload, 'expectedPlacements', value);
    }
    return entry;
}

describe('isMoveClipsSessionEntry', () => {
    type ExpectedMovePlacements = Extract<AppAction, { type: 'restoreClipMoves' }>['payload']['expectedPlacements'];

    const validEntry = (expectedPlacements?: ExpectedMovePlacements): HandlerSessionActionEntry => {
        const payload: Extract<AppAction, { type: 'restoreClipMoves' }>['payload'] = {
            movedClips: [{ clipId: 'c1', trackId: 't1', startBeat: 0 }],
            neighborShifts: [],
        };
        if (expectedPlacements !== undefined) {
            payload.expectedPlacements = expectedPlacements;
        }
        return {
            action: {
                type: 'moveClips',
                payload: { moves: [{ clipId: 'c1', trackId: 't2', startBeat: 6 }], ripple: false },
            },
            inverseAction: {
                type: 'restoreClipMoves',
                payload,
            },
            redoAction: {
                type: 'restoreClipMoves',
                payload: {
                    movedClips: [{ clipId: 'c1', trackId: 't2', startBeat: 6 }],
                    neighborShifts: [],
                    expectedPlacements: [{ clipId: 'c1', trackId: 't1', startBeat: 0, endBeat: 4 }],
                },
            },
        };
    };

    function withRedoField(
        entry: HandlerSessionActionEntry,
        field: string,
        value: unknown
    ): HandlerSessionActionEntry {
        const next = structuredClone(entry);
        if (next.redoAction?.type !== 'restoreClipMoves') {
            throw new Error('Expected a restoreClipMoves redo');
        }
        Reflect.set(next.redoAction.payload, field, value);
        return next;
    }

    function withInverseField(
        entry: HandlerSessionActionEntry,
        field: string,
        value: unknown
    ): HandlerSessionActionEntry {
        const next = structuredClone(entry);
        if (next.inverseAction?.type !== 'restoreClipMoves') {
            throw new Error('Expected a restoreClipMoves inverse');
        }
        Reflect.set(next.inverseAction.payload, field, value);
        return next;
    }

    it('accepts valid expectedPlacements and rejects invalid placement entries', () => {
        expect(isMoveClipsSessionEntry(validEntry([{ clipId: 'c1', trackId: 't2', startBeat: 6, endBeat: 10 }]))).toBe(
            true
        );
        expect(isMoveClipsSessionEntry(validEntry(undefined))).toBe(false);
        expect(isMoveClipsSessionEntry(withRawExpectedPlacements(validEntry(), 'not-an-array'))).toBe(false);
        expect(isMoveClipsSessionEntry(validEntry([{ clipId: '', trackId: 't2', startBeat: 6, endBeat: 10 }]))).toBe(
            false
        );
        expect(isMoveClipsSessionEntry(validEntry([{ clipId: 'c1', trackId: 't2', startBeat: -1, endBeat: 4 }]))).toBe(
            false
        );
        expect(isMoveClipsSessionEntry(validEntry([{ clipId: 'c1', trackId: 't2', startBeat: 6, endBeat: 6 }]))).toBe(
            false
        );
        expect(isMoveClipsSessionEntry(validEntry([]))).toBe(false);

        const emptyMovedEntry = validEntry([{ clipId: 'c1', trackId: 't2', startBeat: 6, endBeat: 10 }]);
        if (emptyMovedEntry.inverseAction?.type !== 'restoreClipMoves') {
            throw new Error('Expected restoreClipMoves inverse');
        }
        emptyMovedEntry.inverseAction.payload.movedClips = [];
        expect(isMoveClipsSessionEntry(emptyMovedEntry)).toBe(false);

        const withNeighborEntry = (placements: ExpectedMovePlacements): HandlerSessionActionEntry => ({
            action: {
                type: 'moveClips',
                payload: { moves: [{ clipId: 'c1', trackId: 't1', startBeat: 6 }], ripple: true },
            },
            inverseAction: {
                type: 'restoreClipMoves',
                payload: {
                    movedClips: [{ clipId: 'c1', trackId: 't1', startBeat: 0 }],
                    neighborShifts: [{ clipId: 'c9', origStartBeat: 4, origEndBeat: 8 }],
                    expectedPlacements: placements,
                },
            },
            redoAction: {
                type: 'restoreClipMoves',
                payload: {
                    movedClips: [{ clipId: 'c1', trackId: 't1', startBeat: 6 }],
                    neighborShifts: [{ clipId: 'c9', origStartBeat: 10, origEndBeat: 14 }],
                    expectedPlacements: [
                        { clipId: 'c1', trackId: 't1', startBeat: 0, endBeat: 4 },
                        { clipId: 'c9', trackId: 't1', startBeat: 4, endBeat: 8 },
                    ],
                },
            },
        });
        expect(
            isMoveClipsSessionEntry(
                withNeighborEntry([
                    { clipId: 'c1', trackId: 't1', startBeat: 6, endBeat: 10 },
                    { clipId: 'c9', trackId: 't1', startBeat: 10, endBeat: 14 },
                ])
            )
        ).toBe(true);
        expect(
            isMoveClipsSessionEntry(withNeighborEntry([{ clipId: 'c1', trackId: 't1', startBeat: 6, endBeat: 10 }]))
        ).toBe(false);
        expect(
            isMoveClipsSessionEntry(
                withNeighborEntry([
                    { clipId: 'c1', trackId: 't1', startBeat: 6, endBeat: 10 },
                    { clipId: 'c1', trackId: 't1', startBeat: 6, endBeat: 10 },
                    { clipId: 'c9', trackId: 't1', startBeat: 10, endBeat: 14 },
                ])
            )
        ).toBe(false);
        expect(
            isMoveClipsSessionEntry(
                withNeighborEntry([
                    { clipId: 'c1', trackId: 't1', startBeat: 6, endBeat: 10 },
                    { clipId: 'c9', trackId: 't1', startBeat: 10, endBeat: 14 },
                    { clipId: 'c-extra', trackId: 't1', startBeat: 14, endBeat: 18 },
                ])
            )
        ).toBe(false);
    });

    it('rejects a missing redo or a redo of the wrong action type', () => {
        const valid = validEntry([{ clipId: 'c1', trackId: 't2', startBeat: 6, endBeat: 10 }]);
        expect(isMoveClipsSessionEntry(valid)).toBe(true);

        const missingRedo = structuredClone(valid);
        missingRedo.redoAction = undefined;
        expect(isMoveClipsSessionEntry(missingRedo)).toBe(false);

        const wrongType = structuredClone(valid);
        wrongType.redoAction = {
            type: 'moveClips',
            payload: { moves: [{ clipId: 'c1', trackId: 't2', startBeat: 6 }], ripple: false },
        };
        expect(isMoveClipsSessionEntry(wrongType)).toBe(false);
    });

    it('rejects a redo whose expected placements or targets disagree with the inverse', () => {
        const valid = validEntry([{ clipId: 'c1', trackId: 't2', startBeat: 6, endBeat: 10 }]);
        expect(isMoveClipsSessionEntry(valid)).toBe(true);

        expect(isMoveClipsSessionEntry(withRedoField(valid, 'expectedPlacements', undefined))).toBe(false);
        expect(isMoveClipsSessionEntry(withRedoField(valid, 'expectedPlacements', []))).toBe(false);
        expect(
            isMoveClipsSessionEntry(
                withRedoField(valid, 'expectedPlacements', [
                    { clipId: 'c1', trackId: 't2', startBeat: 6, endBeat: 10 },
                ])
            )
        ).toBe(false);
        expect(
            isMoveClipsSessionEntry(
                withRedoField(valid, 'movedClips', [{ clipId: 'c1', trackId: 't1', startBeat: 0 }])
            )
        ).toBe(false);
        expect(
            isMoveClipsSessionEntry(
                withRedoField(valid, 'movedClips', [{ clipId: 'c-other', trackId: 't2', startBeat: 6 }])
            )
        ).toBe(false);
        expect(
            isMoveClipsSessionEntry(
                withRedoField(valid, 'neighborShifts', [{ clipId: 'c1', origStartBeat: 0, origEndBeat: 4 }])
            )
        ).toBe(false);
    });

    it('rejects duplicate or overlapping targets in both replay payloads', () => {
        const validNeighbor: HandlerSessionActionEntry = {
            action: {
                type: 'moveClips',
                payload: { moves: [{ clipId: 'c1', trackId: 't1', startBeat: 6 }], ripple: true },
            },
            inverseAction: {
                type: 'restoreClipMoves',
                payload: {
                    movedClips: [{ clipId: 'c1', trackId: 't1', startBeat: 0 }],
                    neighborShifts: [{ clipId: 'c9', origStartBeat: 4, origEndBeat: 8 }],
                    expectedPlacements: [
                        { clipId: 'c1', trackId: 't1', startBeat: 6, endBeat: 10 },
                        { clipId: 'c9', trackId: 't1', startBeat: 10, endBeat: 14 },
                    ],
                },
            },
            redoAction: {
                type: 'restoreClipMoves',
                payload: {
                    movedClips: [{ clipId: 'c1', trackId: 't1', startBeat: 6 }],
                    neighborShifts: [{ clipId: 'c9', origStartBeat: 10, origEndBeat: 14 }],
                    expectedPlacements: [
                        { clipId: 'c1', trackId: 't1', startBeat: 0, endBeat: 4 },
                        { clipId: 'c9', trackId: 't1', startBeat: 4, endBeat: 8 },
                    ],
                },
            },
        };
        expect(isMoveClipsSessionEntry(validNeighbor)).toBe(true);

        expect(
            isMoveClipsSessionEntry(
                withInverseField(validNeighbor, 'movedClips', [
                    { clipId: 'c1', trackId: 't1', startBeat: 0 },
                    { clipId: 'c1', trackId: 't1', startBeat: 0 },
                ])
            )
        ).toBe(false);
        expect(
            isMoveClipsSessionEntry(
                withInverseField(validNeighbor, 'neighborShifts', [
                    { clipId: 'c9', origStartBeat: 4, origEndBeat: 8 },
                    { clipId: 'c9', origStartBeat: 4, origEndBeat: 8 },
                ])
            )
        ).toBe(false);
        expect(
            isMoveClipsSessionEntry(
                withInverseField(validNeighbor, 'neighborShifts', [
                    { clipId: 'c1', origStartBeat: 0, origEndBeat: 4 },
                    { clipId: 'c9', origStartBeat: 4, origEndBeat: 8 },
                ])
            )
        ).toBe(false);
        expect(
            isMoveClipsSessionEntry(
                withRedoField(validNeighbor, 'movedClips', [
                    { clipId: 'c1', trackId: 't1', startBeat: 6 },
                    { clipId: 'c1', trackId: 't1', startBeat: 6 },
                ])
            )
        ).toBe(false);
        expect(
            isMoveClipsSessionEntry(
                withRedoField(validNeighbor, 'neighborShifts', [
                    { clipId: 'c9', origStartBeat: 10, origEndBeat: 14 },
                    { clipId: 'c9', origStartBeat: 10, origEndBeat: 14 },
                ])
            )
        ).toBe(false);
    });
});

describe('isDrawClipSessionEntry', () => {
    type ExpectedDrawPlacements = Extract<AppAction, { type: 'discardDrawnClip' }>['payload']['expectedPlacements'];

    const validDrawEntry = (expectedPlacements?: ExpectedDrawPlacements): HandlerSessionActionEntry => {
        const inversePayload: Extract<AppAction, { type: 'discardDrawnClip' }>['payload'] = {
            clipId: 'c-drawn',
            trackId: 't1',
            ripplePlan: { shiftedClips: [{ clipId: 'c9', origStartBeat: 5, origEndBeat: 9 }] },
        };
        if (expectedPlacements !== undefined) {
            inversePayload.expectedPlacements = expectedPlacements;
        }
        return {
            action: {
                type: 'drawClip',
                payload: {
                    id: 'c-drawn',
                    trackId: 't1',
                    startBeat: 2,
                    endBeat: 5,
                    name: 'Drawn',
                    type: 'audio',
                    ripple: true,
                },
            },
            inverseAction: {
                type: 'discardDrawnClip',
                payload: inversePayload,
            },
            redoAction: {
                type: 'restoreDrawnClip',
                payload: {
                    clipId: 'c-drawn',
                    trackId: 't1',
                    startBeat: 2,
                    endBeat: 5,
                    name: 'Drawn',
                    type: 'audio',
                    ripplePlan: { shiftedClips: [{ clipId: 'c9', origStartBeat: 5, origEndBeat: 9 }] },
                },
            },
        };
    };

    it('accepts matching expectedPlacements and rejects mismatched or malformed ones', () => {
        expect(
            isDrawClipSessionEntry(
                validDrawEntry([
                    { clipId: 'c-drawn', trackId: 't1', startBeat: 2, endBeat: 5 },
                    { clipId: 'c9', trackId: 't1', startBeat: 8, endBeat: 12 },
                ])
            )
        ).toBe(true);
        expect(isDrawClipSessionEntry(validDrawEntry(undefined))).toBe(false);
        expect(
            isDrawClipSessionEntry(
                validDrawEntry([
                    { clipId: 'c-drawn', trackId: 't1', startBeat: 2, endBeat: 5 },
                    { clipId: 'c9', trackId: 't1', startBeat: 9, endBeat: 12 },
                ])
            )
        ).toBe(false);
        expect(isDrawClipSessionEntry(withRawExpectedPlacements(validDrawEntry(), 'bad'))).toBe(false);
    });
});
