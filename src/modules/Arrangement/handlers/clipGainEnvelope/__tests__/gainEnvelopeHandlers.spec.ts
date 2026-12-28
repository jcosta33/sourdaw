import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: vi.fn(() => null),
}));

vi.mock('../../../stores/gainEnvelopeStore', () => ({
    getEnvelope: vi.fn(),
    setEnvelope: vi.fn(),
    removeEnvelope: vi.fn(),
}));

vi.mock('../../../useCases/clipGainEnvelope/toggleClipGainEnvelope', () => ({
    toggleClipGainEnvelope: vi.fn(),
}));

vi.mock('../../../useCases/clipGainEnvelope/addGainEnvelopePoint', () => ({
    addGainEnvelopePoint: vi.fn(),
}));

vi.mock('../../../useCases/clipGainEnvelope/removeGainEnvelopePoint', () => ({
    removeGainEnvelopePoint: vi.fn(),
}));

vi.mock('../../../useCases/clipGainEnvelope/resetClipGainEnvelope', () => ({
    resetClipGainEnvelope: vi.fn(),
}));

import { type AppAction } from '#/utils/handlerContract';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { getEnvelope, removeEnvelope, setEnvelope } from '../../../stores/gainEnvelopeStore';
import { defaultTrackState, trackStore } from '../../../stores/trackStore';
import { addGainEnvelopePoint } from '../../../useCases/clipGainEnvelope/addGainEnvelopePoint';
import { removeGainEnvelopePoint } from '../../../useCases/clipGainEnvelope/removeGainEnvelopePoint';
import { resetClipGainEnvelope } from '../../../useCases/clipGainEnvelope/resetClipGainEnvelope';
import { toggleClipGainEnvelope } from '../../../useCases/clipGainEnvelope/toggleClipGainEnvelope';
import { getTrackStoreState } from '../../../useCases/getTrackStoreState';
import { handleAddGainEnvelopePoint } from '../handleAddGainEnvelopePoint';
import { handleRemoveGainEnvelopePoint } from '../handleRemoveGainEnvelopePoint';
import { handleResetClipGainEnvelope } from '../handleResetClipGainEnvelope';
import { handleSetClipGainEnvelope } from '../handleSetClipGainEnvelope';
import { handleToggleClipGainEnvelope } from '../handleToggleClipGainEnvelope';

const mockedGetEnvelope = vi.mocked(getEnvelope);
const mockedGetTrackStoreState = vi.mocked(getTrackStoreState);

beforeEach(() => {
    vi.clearAllMocks();
    mockedGetTrackStoreState.mockReturnValue(null);
});

afterEach(() => {
    trackStore.set(structuredClone(defaultTrackState));
});

const priorEnvelope = {
    clipId: 'clip-vox',
    enabled: true,
    points: [
        { id: 'p1', beatOffset: 0, gainDb: 0 },
        { id: 'p2', beatOffset: 4, gainDb: -9 },
    ],
};

describe('handleToggleClipGainEnvelope', () => {
    it('conflicts instead of toggling blind when the pre-toggle value diverged', () => {
        mockedGetEnvelope.mockReturnValue({ ...priorEnvelope, enabled: true });
        const result = handleToggleClipGainEnvelope.execute({
            type: 'toggleClipGainEnvelope',
            payload: { clipId: 'clip-vox', expectedEnabled: false },
        });
        expect(result).toEqual({ status: 'conflict' });
        expect(toggleClipGainEnvelope).not.toHaveBeenCalled();
    });

    it('toggles when the pre-toggle value matches', async () => {
        mockedGetEnvelope.mockReturnValue({ ...priorEnvelope, enabled: true });
        await handleToggleClipGainEnvelope.execute({
            type: 'toggleClipGainEnvelope',
            payload: { clipId: 'clip-vox', expectedEnabled: true },
        });
        expect(toggleClipGainEnvelope).toHaveBeenCalledWith('clip-vox');
    });

    it('conflicts instead of resurrecting a deleted envelope when no envelope exists yet and expectedEnabled is true', () => {
        mockedGetEnvelope.mockReturnValue(undefined);
        const result = handleToggleClipGainEnvelope.execute({
            type: 'toggleClipGainEnvelope',
            payload: { clipId: 'clip-vox', expectedEnabled: true },
        });
        expect(result).toEqual({ status: 'conflict' });
        expect(toggleClipGainEnvelope).not.toHaveBeenCalled();
    });

    it('conflicts when no envelope exists yet and expectedEnabled is false', () => {
        mockedGetEnvelope.mockReturnValue(undefined);
        const result = handleToggleClipGainEnvelope.execute({
            type: 'toggleClipGainEnvelope',
            payload: { clipId: 'clip-vox', expectedEnabled: false },
        });
        expect(result).toEqual({ status: 'conflict' });
        expect(toggleClipGainEnvelope).not.toHaveBeenCalled();
    });

    it('inverts with a guarded flip back onto the captured state', () => {
        mockedGetEnvelope.mockReturnValue({ ...priorEnvelope, enabled: false });
        const { inverseAction } = handleToggleClipGainEnvelope.describe({
            type: 'toggleClipGainEnvelope',
            payload: { clipId: 'clip-vox', expectedEnabled: false },
        });
        expect(inverseAction).toEqual({
            type: 'toggleClipGainEnvelope',
            payload: { clipId: 'clip-vox', expectedEnabled: true },
        });
    });

    it('inverts a first-toggle that created the envelope by removing it', () => {
        mockedGetEnvelope.mockReturnValue(undefined);
        const { inverseAction } = handleToggleClipGainEnvelope.describe({
            type: 'toggleClipGainEnvelope',
            payload: { clipId: 'clip-vox' },
        });
        expect(inverseAction).toEqual({
            type: 'setClipGainEnvelope',
            payload: {
                clipId: 'clip-vox',
                envelope: null,
                expectedEnvelope: {
                    clipId: 'clip-vox',
                    enabled: false,
                    points: [{ id: expect.stringMatching(/^gep-/), beatOffset: 0, gainDb: 0 }],
                },
            },
        });
    });
});

describe('handleAddGainEnvelopePoint', () => {
    it('executes with a minted point id the inverse removes', async () => {
        mockedGetEnvelope.mockReturnValue(priorEnvelope);
        const action: Extract<AppAction, { type: 'addGainEnvelopePoint' }> = {
            type: 'addGainEnvelopePoint',
            payload: { clipId: 'clip-vox', beatOffset: 2, gainDb: -3 },
        };
        await handleAddGainEnvelopePoint.execute(action);
        const [, , , pointId] = vi.mocked(addGainEnvelopePoint).mock.calls[0]!;
        expect(pointId).toMatch(/^gep-/);
        expect(action.payload.pointId).toBe(pointId);
        const { inverseAction, redoAction } = handleAddGainEnvelopePoint.describe(action);
        expect(inverseAction).toEqual({
            type: 'removeGainEnvelopePoint',
            payload: {
                clipId: 'clip-vox',
                pointId,
                expectedPoint: { id: pointId, beatOffset: 2, gainDb: -3 },
            },
        });
        const expectedRedoEnvelope = {
            clipId: 'clip-vox',
            enabled: true,
            points: [
                { id: 'p1', beatOffset: 0, gainDb: 0 },
                { id: pointId, beatOffset: 2, gainDb: -3 },
                { id: 'p2', beatOffset: 4, gainDb: -9 },
            ],
        };
        expect(redoAction).toEqual({
            type: 'setClipGainEnvelope',
            payload: {
                clipId: 'clip-vox',
                envelope: expectedRedoEnvelope,
                expectedEnvelope: priorEnvelope,
            },
        });
        if (redoAction?.type !== 'setClipGainEnvelope') {
            throw new Error('Expected setClipGainEnvelope redoAction');
        }
        mockedGetTrackStoreState.mockReturnValue({ tracks: [], selectedTrackId: null, ghostClips: [] });
        mockedGetEnvelope.mockReturnValue(undefined);
        expect(handleSetClipGainEnvelope.execute(redoAction)).toEqual({ status: 'conflict' });
        expect(setEnvelope).not.toHaveBeenCalled();
    });

    it('restores the whole prior envelope when the add created it on an empty clip', () => {
        mockedGetEnvelope.mockReturnValue(undefined);
        const { inverseAction } = handleAddGainEnvelopePoint.describe({
            type: 'addGainEnvelopePoint',
            payload: { clipId: 'clip-vox', beatOffset: 2, gainDb: -3, pointId: 'gep-x' },
        });
        expect(inverseAction).toEqual({
            type: 'setClipGainEnvelope',
            payload: {
                clipId: 'clip-vox',
                envelope: null,
                expectedEnvelope: {
                    clipId: 'clip-vox',
                    enabled: true,
                    points: [
                        { id: expect.stringMatching(/^gep-/), beatOffset: 0, gainDb: 0 },
                        { id: 'gep-x', beatOffset: 2, gainDb: -3 },
                    ],
                },
            },
        });
    });
});

describe('handleRemoveGainEnvelopePoint', () => {
    it('executes the removal through the use case', async () => {
        await handleRemoveGainEnvelopePoint.execute({
            type: 'removeGainEnvelopePoint',
            payload: { clipId: 'clip-vox', pointId: 'p2' },
        });
        expect(removeGainEnvelopePoint).toHaveBeenCalledWith('clip-vox', 'p2');
    });

    it('restores the whole prior envelope — exact even through the zero-point substitution', () => {
        mockedGetEnvelope.mockReturnValue(priorEnvelope);
        const { inverseAction } = handleRemoveGainEnvelopePoint.describe({
            type: 'removeGainEnvelopePoint',
            payload: { clipId: 'clip-vox', pointId: 'p2' },
        });
        expect(inverseAction).toEqual({
            type: 'setClipGainEnvelope',
            payload: {
                clipId: 'clip-vox',
                envelope: priorEnvelope,
                expectedEnvelope: {
                    clipId: 'clip-vox',
                    enabled: true,
                    points: [{ id: 'p1', beatOffset: 0, gainDb: 0 }],
                },
            },
        });
    });

    it('carries no inverse when the point is not there', () => {
        mockedGetEnvelope.mockReturnValue(priorEnvelope);
        const { inverseAction } = handleRemoveGainEnvelopePoint.describe({
            type: 'removeGainEnvelopePoint',
            payload: { clipId: 'clip-vox', pointId: 'gone' },
        });
        expect(inverseAction).toBeFalsy();
    });
});

describe('handleResetClipGainEnvelope', () => {
    it('executes the reset and inverts onto the whole prior envelope', async () => {
        mockedGetEnvelope.mockReturnValue(priorEnvelope);
        await handleResetClipGainEnvelope.execute({ type: 'resetClipGainEnvelope', payload: { clipId: 'clip-vox' } });
        expect(resetClipGainEnvelope).toHaveBeenCalledWith('clip-vox');
        const { inverseAction } = handleResetClipGainEnvelope.describe({
            type: 'resetClipGainEnvelope',
            payload: { clipId: 'clip-vox' },
        });
        expect(inverseAction).toEqual({
            type: 'setClipGainEnvelope',
            payload: {
                clipId: 'clip-vox',
                envelope: priorEnvelope,
                expectedEnvelope: {
                    clipId: 'clip-vox',
                    enabled: true,
                    points: [{ id: expect.stringMatching(/^gep-/), beatOffset: 0, gainDb: 0 }],
                },
            },
        });
    });

    it('inverts a reset of an envelope-less clip by removing the created envelope', () => {
        mockedGetEnvelope.mockReturnValue(undefined);
        const { inverseAction } = handleResetClipGainEnvelope.describe({
            type: 'resetClipGainEnvelope',
            payload: { clipId: 'clip-vox' },
        });
        expect(inverseAction).toEqual({
            type: 'setClipGainEnvelope',
            payload: {
                clipId: 'clip-vox',
                envelope: null,
                expectedEnvelope: {
                    clipId: 'clip-vox',
                    enabled: true,
                    points: [{ id: expect.stringMatching(/^gep-/), beatOffset: 0, gainDb: 0 }],
                },
            },
        });
    });
});

describe('handleSetClipGainEnvelope', () => {
    it('stores a thawed copy of the snapshot envelope', async () => {
        await handleSetClipGainEnvelope.execute({
            type: 'setClipGainEnvelope',
            payload: { clipId: 'clip-vox', envelope: priorEnvelope },
        });
        expect(setEnvelope).toHaveBeenCalledWith('clip-vox', priorEnvelope);
        expect(vi.mocked(setEnvelope).mock.calls[0]![1]).not.toBe(priorEnvelope);
    });

    it('removes the envelope for a null payload', () => {
        mockedGetEnvelope.mockReturnValue(priorEnvelope);
        const result = handleSetClipGainEnvelope.execute({
            type: 'setClipGainEnvelope',
            payload: { clipId: 'clip-vox', envelope: null },
        });
        expect(removeEnvelope).toHaveBeenCalledWith('clip-vox');
        expect(result).toBeUndefined();
    });

    it('inverts onto whatever the clip carried before', () => {
        mockedGetEnvelope.mockReturnValue(priorEnvelope);
        const { inverseAction } = handleSetClipGainEnvelope.describe({
            type: 'setClipGainEnvelope',
            payload: { clipId: 'clip-vox', envelope: null },
        });
        expect(inverseAction).toEqual({
            type: 'setClipGainEnvelope',
            payload: { clipId: 'clip-vox', envelope: priorEnvelope, expectedEnvelope: null },
        });
    });

    function expectSetEnvelopeInverse(action: AppAction | null | undefined) {
        if (action?.type !== 'setClipGainEnvelope') {
            throw new Error('Expected setClipGainEnvelope inverse');
        }
        return action;
    }

    function expectRemovePointInverse(action: AppAction | null | undefined) {
        if (action?.type !== 'removeGainEnvelopePoint') {
            throw new Error('Expected removeGainEnvelopePoint inverse');
        }
        return action;
    }

    it('refuses undo of setClipGainEnvelope, addGainEnvelopePoint, removeGainEnvelopePoint, resetClipGainEnvelope, and toggleClipGainEnvelope when live envelope diverged', () => {
        const collaboratorEnvelope = {
            clipId: 'clip-vox',
            enabled: false,
            points: [{ id: 'p-collab', beatOffset: 1, gainDb: 3 }],
        };

        // 1. setClipGainEnvelope undo refuses when live state diverges from what forward write left.
        mockedGetEnvelope.mockReturnValue(priorEnvelope);
        const setDesc = handleSetClipGainEnvelope.describe({
            type: 'setClipGainEnvelope',
            payload: { clipId: 'clip-vox', envelope: null },
        });
        mockedGetEnvelope.mockReturnValue(collaboratorEnvelope);
        expect(handleSetClipGainEnvelope.execute(expectSetEnvelopeInverse(setDesc.inverseAction))).toEqual({
            status: 'conflict',
        });
        expect(setEnvelope).not.toHaveBeenCalled();

        // 2. addGainEnvelopePoint (existing envelope) undo refuses when collaborator modified the added point.
        mockedGetEnvelope.mockReturnValue(priorEnvelope);
        const addDesc = handleAddGainEnvelopePoint.describe({
            type: 'addGainEnvelopePoint',
            payload: { clipId: 'clip-vox', beatOffset: 2, gainDb: -3, pointId: 'gep-added' },
        });
        mockedGetEnvelope.mockReturnValue({
            ...priorEnvelope,
            points: [...priorEnvelope.points, { id: 'gep-added', beatOffset: 2, gainDb: 6 }],
        });
        expect(handleRemoveGainEnvelopePoint.execute(expectRemovePointInverse(addDesc.inverseAction))).toEqual({
            status: 'conflict',
        });
        expect(removeGainEnvelopePoint).not.toHaveBeenCalled();

        // 3. removeGainEnvelopePoint undo refuses when collaborator modified the envelope.
        mockedGetEnvelope.mockReturnValue(priorEnvelope);
        const removeDesc = handleRemoveGainEnvelopePoint.describe({
            type: 'removeGainEnvelopePoint',
            payload: { clipId: 'clip-vox', pointId: 'p2' },
        });
        mockedGetEnvelope.mockReturnValue(collaboratorEnvelope);
        expect(handleSetClipGainEnvelope.execute(expectSetEnvelopeInverse(removeDesc.inverseAction))).toEqual({
            status: 'conflict',
        });
        expect(setEnvelope).not.toHaveBeenCalled();

        // 4. resetClipGainEnvelope undo refuses when collaborator modified the envelope.
        mockedGetEnvelope.mockReturnValue(priorEnvelope);
        const resetDesc = handleResetClipGainEnvelope.describe({
            type: 'resetClipGainEnvelope',
            payload: { clipId: 'clip-vox' },
        });
        mockedGetEnvelope.mockReturnValue(collaboratorEnvelope);
        expect(handleSetClipGainEnvelope.execute(expectSetEnvelopeInverse(resetDesc.inverseAction))).toEqual({
            status: 'conflict',
        });
        expect(setEnvelope).not.toHaveBeenCalled();

        // 5. toggleClipGainEnvelope (first toggle creating envelope) undo refuses when collaborator modified the envelope.
        mockedGetEnvelope.mockReturnValue(undefined);
        const toggleDesc = handleToggleClipGainEnvelope.describe({
            type: 'toggleClipGainEnvelope',
            payload: { clipId: 'clip-vox' },
        });
        mockedGetEnvelope.mockReturnValue(collaboratorEnvelope);
        expect(handleSetClipGainEnvelope.execute(expectSetEnvelopeInverse(toggleDesc.inverseAction))).toEqual({
            status: 'conflict',
        });
        expect(removeEnvelope).not.toHaveBeenCalled();
    });

    it('conflicts without writing orphaned envelopes when a guarded replay targets a deleted clip', () => {
        mockedGetTrackStoreState.mockReturnValue({ tracks: [], selectedTrackId: null, ghostClips: [] });
        mockedGetEnvelope.mockReturnValue(undefined);

        expect(
            handleSetClipGainEnvelope.execute({
                type: 'setClipGainEnvelope',
                payload: { clipId: 'clip-deleted', envelope: priorEnvelope, expectedEnvelope: null },
            })
        ).toEqual({ status: 'conflict' });
        expect(setEnvelope).not.toHaveBeenCalled();

        expect(
            handleRemoveGainEnvelopePoint.execute({
                type: 'removeGainEnvelopePoint',
                payload: {
                    clipId: 'clip-deleted',
                    pointId: 'p2',
                    expectedPoint: { id: 'p2', beatOffset: 4, gainDb: -9 },
                },
            })
        ).toEqual({ status: 'conflict' });
        expect(removeGainEnvelopePoint).not.toHaveBeenCalled();

        expect(
            handleToggleClipGainEnvelope.execute({
                type: 'toggleClipGainEnvelope',
                payload: { clipId: 'clip-deleted', expectedEnabled: false },
            })
        ).toEqual({ status: 'conflict' });
        expect(toggleClipGainEnvelope).not.toHaveBeenCalled();
    });

    describe('guarded replays on a live audio clip in the real track store', () => {
        beforeEach(() => {
            trackStore.set({
                ...defaultTrackState,
                tracks: [
                    {
                        ...TrackDummy.create({ id: 'track-1' }),
                        clips: [ClipDummy.create({ id: 'clip-vox', trackId: 'track-1', type: 'audio' })],
                    },
                ],
                selectedTrackId: 'track-1',
            });
            mockedGetTrackStoreState.mockImplementation(() => trackStore.value);
            mockedGetEnvelope.mockReturnValue(priorEnvelope);
        });

        it('accepts the guarded set replay', () => {
            expect(
                handleSetClipGainEnvelope.execute({
                    type: 'setClipGainEnvelope',
                    payload: { clipId: 'clip-vox', envelope: priorEnvelope, expectedEnvelope: priorEnvelope },
                })
            ).toBeUndefined();
            expect(setEnvelope).toHaveBeenCalledWith('clip-vox', priorEnvelope);
        });

        it('accepts the guarded remove-point replay', () => {
            expect(
                handleRemoveGainEnvelopePoint.execute({
                    type: 'removeGainEnvelopePoint',
                    payload: {
                        clipId: 'clip-vox',
                        pointId: 'p2',
                        expectedPoint: { id: 'p2', beatOffset: 4, gainDb: -9 },
                    },
                })
            ).toBeUndefined();
            expect(removeGainEnvelopePoint).toHaveBeenCalledWith('clip-vox', 'p2');
        });

        it('accepts the guarded toggle replay', () => {
            expect(
                handleToggleClipGainEnvelope.execute({
                    type: 'toggleClipGainEnvelope',
                    payload: { clipId: 'clip-vox', expectedEnabled: true },
                })
            ).toBeUndefined();
            expect(toggleClipGainEnvelope).toHaveBeenCalledWith('clip-vox');
        });
    });

    describe('guarded replays against a deleted clip with an orphan envelope', () => {
        beforeEach(() => {
            mockedGetTrackStoreState.mockReturnValue({ tracks: [], selectedTrackId: null, ghostClips: [] });
            mockedGetEnvelope.mockReturnValue(priorEnvelope);
        });

        it('conflicts the guarded set replay via preflight', () => {
            expect(
                handleSetClipGainEnvelope.execute({
                    type: 'setClipGainEnvelope',
                    payload: { clipId: 'clip-deleted', envelope: null, expectedEnvelope: priorEnvelope },
                })
            ).toEqual({ status: 'conflict' });
            expect(removeEnvelope).not.toHaveBeenCalled();
        });

        it('conflicts the guarded remove-point replay via preflight', () => {
            expect(
                handleRemoveGainEnvelopePoint.execute({
                    type: 'removeGainEnvelopePoint',
                    payload: {
                        clipId: 'clip-deleted',
                        pointId: 'p2',
                        expectedPoint: { id: 'p2', beatOffset: 4, gainDb: -9 },
                    },
                })
            ).toEqual({ status: 'conflict' });
            expect(removeGainEnvelopePoint).not.toHaveBeenCalled();
        });

        it('conflicts the guarded toggle replay via preflight', () => {
            expect(
                handleToggleClipGainEnvelope.execute({
                    type: 'toggleClipGainEnvelope',
                    payload: { clipId: 'clip-deleted', expectedEnabled: true },
                })
            ).toEqual({ status: 'conflict' });
            expect(toggleClipGainEnvelope).not.toHaveBeenCalled();
        });
    });

    it('rejects unguarded pre-PR gain envelope session entries and accepts newly described guarded entries', () => {
        expect(handleSetClipGainEnvelope.validateSessionEntry).toBeDefined();
        expect(handleRemoveGainEnvelopePoint.validateSessionEntry).toBeDefined();
        expect(handleResetClipGainEnvelope.validateSessionEntry).toBeDefined();
        expect(handleToggleClipGainEnvelope.validateSessionEntry).toBeDefined();
        expect(handleAddGainEnvelopePoint.validateSessionEntry).toBeDefined();

        // Pre-PR unguarded entries (no expected* and no redoAction) are rejected
        expect(
            handleSetClipGainEnvelope.validateSessionEntry?.({
                action: { type: 'setClipGainEnvelope', payload: { clipId: 'clip-vox', envelope: null } },
                inverseAction: {
                    type: 'setClipGainEnvelope',
                    payload: { clipId: 'clip-vox', envelope: priorEnvelope },
                },
            })
        ).toBe(false);
        expect(
            handleRemoveGainEnvelopePoint.validateSessionEntry?.({
                action: { type: 'removeGainEnvelopePoint', payload: { clipId: 'clip-vox', pointId: 'p2' } },
                inverseAction: {
                    type: 'setClipGainEnvelope',
                    payload: { clipId: 'clip-vox', envelope: priorEnvelope },
                },
            })
        ).toBe(false);
        expect(
            handleResetClipGainEnvelope.validateSessionEntry?.({
                action: { type: 'resetClipGainEnvelope', payload: { clipId: 'clip-vox' } },
                inverseAction: {
                    type: 'setClipGainEnvelope',
                    payload: { clipId: 'clip-vox', envelope: priorEnvelope },
                },
            })
        ).toBe(false);
        expect(
            handleToggleClipGainEnvelope.validateSessionEntry?.({
                action: { type: 'toggleClipGainEnvelope', payload: { clipId: 'clip-vox' } },
                inverseAction: { type: 'toggleClipGainEnvelope', payload: { clipId: 'clip-vox' } },
            })
        ).toBe(false);
        expect(
            handleAddGainEnvelopePoint.validateSessionEntry?.({
                action: {
                    type: 'addGainEnvelopePoint',
                    payload: { clipId: 'clip-vox', beatOffset: 2, gainDb: -3, pointId: 'gep-1' },
                },
                inverseAction: { type: 'removeGainEnvelopePoint', payload: { clipId: 'clip-vox', pointId: 'gep-1' } },
            })
        ).toBe(false);

        // Guarded entries emitted by describe() are accepted across all 5 handlers
        mockedGetEnvelope.mockReturnValue(priorEnvelope);

        const setAction = { type: 'setClipGainEnvelope' as const, payload: { clipId: 'clip-vox', envelope: null } };
        const setDesc = handleSetClipGainEnvelope.describe(setAction);
        expect(
            handleSetClipGainEnvelope.validateSessionEntry?.({
                action: setAction,
                inverseAction: setDesc.inverseAction ?? null,
                redoAction: setDesc.redoAction,
            })
        ).toBe(true);

        const rmAction = { type: 'removeGainEnvelopePoint' as const, payload: { clipId: 'clip-vox', pointId: 'p2' } };
        const rmDesc = handleRemoveGainEnvelopePoint.describe(rmAction);
        expect(
            handleRemoveGainEnvelopePoint.validateSessionEntry?.({
                action: rmAction,
                inverseAction: rmDesc.inverseAction ?? null,
                redoAction: rmDesc.redoAction,
            })
        ).toBe(true);

        const resetAction = { type: 'resetClipGainEnvelope' as const, payload: { clipId: 'clip-vox' } };
        const resetDesc = handleResetClipGainEnvelope.describe(resetAction);
        expect(
            handleResetClipGainEnvelope.validateSessionEntry?.({
                action: resetAction,
                inverseAction: resetDesc.inverseAction ?? null,
                redoAction: resetDesc.redoAction,
            })
        ).toBe(true);

        const toggleAction = { type: 'toggleClipGainEnvelope' as const, payload: { clipId: 'clip-vox' } };
        const toggleExistingDesc = handleToggleClipGainEnvelope.describe(toggleAction);
        expect(
            handleToggleClipGainEnvelope.validateSessionEntry?.({
                action: toggleAction,
                inverseAction: toggleExistingDesc.inverseAction ?? null,
                redoAction: toggleExistingDesc.redoAction,
            })
        ).toBe(true);

        const addNonEmptyAction = {
            type: 'addGainEnvelopePoint' as const,
            payload: { clipId: 'clip-vox', beatOffset: 2, gainDb: -3, pointId: 'gep-1' },
        };
        const addNonEmptyDesc = handleAddGainEnvelopePoint.describe(addNonEmptyAction);
        expect(
            handleAddGainEnvelopePoint.validateSessionEntry?.({
                action: addNonEmptyAction,
                inverseAction: addNonEmptyDesc.inverseAction ?? null,
                redoAction: addNonEmptyDesc.redoAction,
            })
        ).toBe(true);

        mockedGetEnvelope.mockReturnValue(undefined);
        const toggleCreatedDesc = handleToggleClipGainEnvelope.describe(toggleAction);
        expect(
            handleToggleClipGainEnvelope.validateSessionEntry?.({
                action: toggleAction,
                inverseAction: toggleCreatedDesc.inverseAction ?? null,
                redoAction: toggleCreatedDesc.redoAction,
            })
        ).toBe(true);

        const addCreatedDesc = handleAddGainEnvelopePoint.describe(addNonEmptyAction);
        expect(
            handleAddGainEnvelopePoint.validateSessionEntry?.({
                action: addNonEmptyAction,
                inverseAction: addCreatedDesc.inverseAction ?? null,
                redoAction: addCreatedDesc.redoAction,
            })
        ).toBe(true);
    });

    it('rejects guarded entries whose inner envelope clipId names another clip', () => {
        mockedGetEnvelope.mockReturnValue(priorEnvelope);

        const setAction = {
            type: 'setClipGainEnvelope' as const,
            payload: {
                clipId: 'clip-vox',
                envelope: { ...priorEnvelope, enabled: false },
                expectedEnvelope: priorEnvelope,
            },
        };
        const setDesc = handleSetClipGainEnvelope.describe(setAction);
        if (
            setDesc.inverseAction?.type !== 'setClipGainEnvelope' ||
            setDesc.redoAction?.type !== 'setClipGainEnvelope'
        ) {
            throw new Error('Expected a guarded setClipGainEnvelope replay pair');
        }
        const setEntry = {
            action: setAction,
            inverseAction: setDesc.inverseAction,
            redoAction: setDesc.redoAction,
        };
        expect(handleSetClipGainEnvelope.validateSessionEntry?.(setEntry)).toBe(true);

        const wrongInverseEnvelope = structuredClone(setEntry);
        wrongInverseEnvelope.inverseAction.payload.envelope = {
            ...wrongInverseEnvelope.inverseAction.payload.envelope!,
            clipId: 'clip-other',
        };
        wrongInverseEnvelope.redoAction.payload.expectedEnvelope = {
            ...wrongInverseEnvelope.redoAction.payload.expectedEnvelope!,
            clipId: 'clip-other',
        };
        expect(handleSetClipGainEnvelope.validateSessionEntry?.(wrongInverseEnvelope)).toBe(false);

        const wrongExpectedEnvelope = structuredClone(setEntry);
        const wrongEnvelope = { ...wrongExpectedEnvelope.action.payload.envelope, clipId: 'clip-other' };
        wrongExpectedEnvelope.action.payload.envelope = wrongEnvelope;
        wrongExpectedEnvelope.redoAction.payload.envelope = structuredClone(wrongEnvelope);
        wrongExpectedEnvelope.inverseAction.payload.expectedEnvelope = structuredClone(wrongEnvelope);
        expect(handleSetClipGainEnvelope.validateSessionEntry?.(wrongExpectedEnvelope)).toBe(false);

        const wrongActionExpectedEnvelope = structuredClone(setEntry);
        wrongActionExpectedEnvelope.action.payload.expectedEnvelope = {
            ...wrongActionExpectedEnvelope.action.payload.expectedEnvelope,
            clipId: 'clip-other',
        };
        expect(handleSetClipGainEnvelope.validateSessionEntry?.(wrongActionExpectedEnvelope)).toBe(false);

        const addAction = {
            type: 'addGainEnvelopePoint' as const,
            payload: { clipId: 'clip-vox', beatOffset: 2, gainDb: -3, pointId: 'gep-1' },
        };
        const addDesc = handleAddGainEnvelopePoint.describe(addAction);
        if (
            addDesc.inverseAction?.type !== 'removeGainEnvelopePoint' ||
            addDesc.redoAction?.type !== 'setClipGainEnvelope'
        ) {
            throw new Error('Expected a non-empty addGainEnvelopePoint replay pair');
        }
        const addEntry = {
            action: addAction,
            inverseAction: addDesc.inverseAction,
            redoAction: addDesc.redoAction,
        };
        expect(handleAddGainEnvelopePoint.validateSessionEntry?.(addEntry)).toBe(true);

        const wrongAddEnvelope = structuredClone(addEntry);
        wrongAddEnvelope.redoAction.payload.envelope = {
            ...wrongAddEnvelope.redoAction.payload.envelope!,
            clipId: 'clip-other',
        };
        expect(handleAddGainEnvelopePoint.validateSessionEntry?.(wrongAddEnvelope)).toBe(false);

        const wrongAddExpectedEnvelope = structuredClone(addEntry);
        wrongAddExpectedEnvelope.redoAction.payload.expectedEnvelope = {
            ...wrongAddExpectedEnvelope.redoAction.payload.expectedEnvelope!,
            clipId: 'clip-other',
        };
        expect(handleAddGainEnvelopePoint.validateSessionEntry?.(wrongAddExpectedEnvelope)).toBe(false);
    });

    it('rejects tampered addPoint expectations and redo envelopes while accepting and replaying the recorded pair', async () => {
        mockedGetEnvelope.mockReturnValue(priorEnvelope);
        const action = {
            type: 'addGainEnvelopePoint' as const,
            payload: { clipId: 'clip-vox', beatOffset: 2, gainDb: -3, pointId: 'gep-1' },
        };
        await handleAddGainEnvelopePoint.execute(action);
        const desc = handleAddGainEnvelopePoint.describe(action);
        const inverseAction = desc.inverseAction;
        const redoAction = desc.redoAction;
        if (inverseAction?.type !== 'removeGainEnvelopePoint' || redoAction?.type !== 'setClipGainEnvelope') {
            throw new Error('Expected a non-empty addGainEnvelopePoint replay pair');
        }
        const validEntry = {
            action,
            inverseAction,
            redoAction,
        };
        expect(handleAddGainEnvelopePoint.validateSessionEntry?.(validEntry)).toBe(true);

        const expectedPoint = validEntry.inverseAction.payload.expectedPoint;
        if (expectedPoint === undefined) {
            throw new Error('Expected the recorded added point');
        }
        expect(
            handleAddGainEnvelopePoint.validateSessionEntry?.({
                ...validEntry,
                inverseAction: {
                    ...validEntry.inverseAction,
                    payload: {
                        ...validEntry.inverseAction.payload,
                        expectedPoint: { ...expectedPoint, gainDb: expectedPoint.gainDb + 1 },
                    },
                },
            })
        ).toBe(false);
        expect(
            handleAddGainEnvelopePoint.validateSessionEntry?.({
                ...validEntry,
                inverseAction: {
                    ...validEntry.inverseAction,
                    payload: {
                        ...validEntry.inverseAction.payload,
                        expectedPoint: { ...expectedPoint, beatOffset: expectedPoint.beatOffset + 1 },
                    },
                },
            })
        ).toBe(false);

        const redo = validEntry.redoAction;
        const expectedEnvelope = redo.payload.expectedEnvelope;
        const envelope = redo.payload.envelope;
        if (expectedEnvelope === undefined || expectedEnvelope === null || envelope === null) {
            throw new Error('Expected guarded redo envelopes');
        }
        expect(
            handleAddGainEnvelopePoint.validateSessionEntry?.({
                ...validEntry,
                redoAction: {
                    ...redo,
                    payload: {
                        ...redo.payload,
                        expectedEnvelope: {
                            ...expectedEnvelope,
                            points: expectedEnvelope.points.map((point, index) =>
                                index === 0 ? { ...point, gainDb: point.gainDb - 1 } : point
                            ),
                        },
                    },
                },
            })
        ).toBe(false);
        expect(
            handleAddGainEnvelopePoint.validateSessionEntry?.({
                ...validEntry,
                redoAction: {
                    ...redo,
                    payload: {
                        ...redo.payload,
                        envelope: {
                            ...envelope,
                            points: envelope.points.map((point) =>
                                point.id === 'gep-1' ? { ...point, gainDb: point.gainDb + 1 } : point
                            ),
                        },
                    },
                },
            })
        ).toBe(false);
        expect(
            handleAddGainEnvelopePoint.validateSessionEntry?.({
                ...validEntry,
                redoAction: {
                    ...redo,
                    payload: {
                        ...redo.payload,
                        expectedEnvelope: {
                            ...expectedEnvelope,
                            points: [...expectedEnvelope.points, { id: 'gep-1', beatOffset: 1, gainDb: 0 }],
                        },
                    },
                },
            })
        ).toBe(false);
        expect(
            handleAddGainEnvelopePoint.validateSessionEntry?.({
                ...validEntry,
                redoAction: {
                    ...redo,
                    payload: {
                        ...redo.payload,
                        expectedEnvelope: { ...expectedEnvelope, points: [] },
                    },
                },
            })
        ).toBe(false);

        mockedGetEnvelope.mockReturnValue(priorEnvelope);
        expect(handleSetClipGainEnvelope.execute(redo)).toBeUndefined();
        expect(setEnvelope).toHaveBeenCalledWith('clip-vox', {
            clipId: 'clip-vox',
            enabled: true,
            points: [
                { id: 'p1', beatOffset: 0, gainDb: 0 },
                { id: 'gep-1', beatOffset: 2, gainDb: -3 },
                { id: 'p2', beatOffset: 4, gainDb: -9 },
            ],
        });
    });
});
