import { describe, it, expect, vi, beforeEach } from 'vitest';

import { handleDuplicateTrack } from '../duplicateTrack';

const mocks = vi.hoisted(() => ({
    captureTrackRemovalSnapshot: vi.fn(),
    duplicateTrack: vi.fn(),
    getTrackStoreState: vi.fn<() => { tracks: { id: string; name?: string; kind: string }[] } | null>(),
    serializeClipScopedAutomationLanes: vi.fn(),
}));

vi.mock('../../../useCases/duplicateTrack', () => ({
    duplicateTrack: mocks.duplicateTrack,
}));

vi.mock('../../../useCases/captureTrackRemovalSnapshot', () => ({
    captureTrackRemovalSnapshot: mocks.captureTrackRemovalSnapshot,
}));

vi.mock('../../../useCases/clip/serializeClipScopedAutomationLanes', () => ({
    serializeClipScopedAutomationLanes: mocks.serializeClipScopedAutomationLanes,
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

describe('handleDuplicateTrack', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', name: 'Source', kind: 'audio' }] });
        mocks.captureTrackRemovalSnapshot.mockImplementation((trackId: string) => ({ trackId, snapshot: 'copy' }));
    });

    it('honors an app-owned selection policy and finalizes the discard guard', async () => {
        const action: Parameters<typeof handleDuplicateTrack.describe>[0] = {
            type: 'duplicateTrack',
            payload: { trackId: 't1', select: false },
        };
        const described = handleDuplicateTrack.describe(action);
        const targetTrackId = action.payload.targetTrackId;
        if (!targetTrackId) {
            throw new Error('Expected describe to prepare a destination track id');
        }
        const createdDuplicate = { id: targetTrackId, name: 'Copy', kind: 'audio' };
        mocks.duplicateTrack.mockReturnValue(createdDuplicate);
        // The guard finalizes from the committed store track — the use case's
        // return value predates its own copy steps.
        const committedDuplicate = { id: targetTrackId, name: 'Copy', kind: 'audio', devices: [], clips: [] };
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', name: 'Source', kind: 'audio' }, committedDuplicate],
        });

        const result = await handleDuplicateTrack.execute(action);

        expect(result).toEqual({ status: 'written' });
        // Execute finalizes the guard embedded in the inverse from the
        // committed store shape; an unfinalized or stale entityJson would
        // make undo of a duplicate conflict-fail against
        // isGeneratedMidiStateCurrent.
        const inverse = described?.inverseAction;
        if (!inverse || inverse.type !== 'discardCreatedTrack') {
            throw new Error('Expected a discardCreatedTrack inverse');
        }
        expect(inverse.payload.generatedMidiStateGuard?.entityJson).toBe(JSON.stringify(committedDuplicate));
        // Redo restores this exact copy: duplicating again would re-mint every
        // device, clip and alternative id the guard names.
        expect(mocks.captureTrackRemovalSnapshot).toHaveBeenCalledWith(targetTrackId);
        expect(described?.redoAction).toEqual({
            type: 'restoreTracks',
            payload: { restores: [{ trackId: targetTrackId, snapshot: 'copy' }] },
        });

        expect(mocks.duplicateTrack).toHaveBeenCalledWith('t1', {
            select: false,
            targetTrackId,
        });
        expect(targetTrackId).toMatch(/^track-dup-/);
    });

    it('finalizes the inverse guard with the committed clips and their cloned automation lanes', async () => {
        const action: Parameters<typeof handleDuplicateTrack.describe>[0] = {
            type: 'duplicateTrack',
            payload: { trackId: 't1' },
        };
        const described = handleDuplicateTrack.describe(action);
        const targetTrackId = action.payload.targetTrackId;
        if (!targetTrackId) {
            throw new Error('Expected describe to prepare a destination track id');
        }
        // The duplication clones the source's clip-scoped automation lanes
        // onto the copies' new clip ids, so the finalized guard must capture
        // exactly those lanes — requiring absence would make the copy's own
        // undo conflict on what the duplication itself created.
        const committedDuplicate = {
            id: targetTrackId,
            name: 'Copy',
            kind: 'audio',
            devices: [],
            clips: [{ id: 'clip-copy' }],
        };
        mocks.duplicateTrack.mockReturnValue({ id: targetTrackId, name: 'Copy', kind: 'audio' });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', name: 'Source', kind: 'audio' }, committedDuplicate],
        });
        mocks.serializeClipScopedAutomationLanes.mockReturnValue('captured-lanes');

        await handleDuplicateTrack.execute(action);

        const inverse = described?.inverseAction;
        if (!inverse || inverse.type !== 'discardCreatedTrack') {
            throw new Error('Expected a discardCreatedTrack inverse');
        }
        expect(inverse.payload.generatedMidiStateGuard?.entityJson).toBe(JSON.stringify(committedDuplicate));
        expect(inverse.payload.generatedMidiStateGuard?.clipAutomationLanesJson).toBe('captured-lanes');
        expect(mocks.serializeClipScopedAutomationLanes).toHaveBeenCalledWith(['clip-copy']);
    });

    it('emits neither inverse nor redo when the committed copy cannot be captured', async () => {
        const action: Parameters<typeof handleDuplicateTrack.describe>[0] = {
            type: 'duplicateTrack',
            payload: { trackId: 't1' },
        };
        const described = handleDuplicateTrack.describe(action);
        const targetTrackId = action.payload.targetTrackId;
        if (!targetTrackId) {
            throw new Error('Expected describe to prepare a destination track id');
        }
        mocks.duplicateTrack.mockReturnValue({ id: targetTrackId, name: 'Copy', kind: 'audio' });
        const committedDuplicate = { id: targetTrackId, name: 'Copy', kind: 'audio', devices: [], clips: [] };
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', name: 'Source', kind: 'audio' }, committedDuplicate],
        });
        mocks.captureTrackRemovalSnapshot.mockReturnValue(null);

        await handleDuplicateTrack.execute(action);

        expect(described.inverseAction).toBeNull();
        expect(described.redoAction).toBeUndefined();
    });

    it('provides an inverse that removes the exact duplicate', () => {
        const action: Parameters<typeof handleDuplicateTrack.describe>[0] = {
            type: 'duplicateTrack',
            payload: { trackId: 't1' },
        };
        const desc = handleDuplicateTrack.describe(action);
        const targetTrackId = action.payload.targetTrackId;
        if (!targetTrackId) {
            throw new Error('Expected describe to prepare a destination track id');
        }

        expect(desc.label).toBe('Duplicate track');
        expect(desc.inverseAction).toEqual({
            type: 'discardCreatedTrack',
            payload: {
                trackId: targetTrackId,
                // The guard keeps the discard inverse reapply-safe inside
                // atomic batches; execute finalizes entityJson once the
                // duplicate lands.
                generatedMidiStateGuard: {
                    entityJson: '',
                    midiByClipIdJson: '{}',
                },
            },
        });
        expect(targetTrackId).toMatch(/^track-dup-/);
    });

    it('preserves the default selection behavior for ordinary commands', async () => {
        const action: Parameters<typeof handleDuplicateTrack.describe>[0] = {
            type: 'duplicateTrack',
            payload: { trackId: 't1' },
        };
        handleDuplicateTrack.describe(action);
        const targetTrackId = action.payload.targetTrackId;
        if (!targetTrackId) {
            throw new Error('Expected describe to prepare a destination track id');
        }
        mocks.duplicateTrack.mockReturnValue({ id: targetTrackId, name: 'Copy', kind: 'audio' });

        await handleDuplicateTrack.execute(action);

        expect(mocks.duplicateTrack).toHaveBeenCalledWith('t1', {
            targetTrackId,
        });
    });

    it('fails closed when the track store state is missing even with a validation context', () => {
        mocks.getTrackStoreState.mockReturnValue(null);
        const action = {
            type: 'duplicateTrack',
            payload: { trackId: 't1', targetTrackId: 'target-track' },
        } as const;

        expect(handleDuplicateTrack.describe(action, { actions: [action], actionIndex: 0 })?.inverseAction).toBeNull();
    });

    it('conflicts when the source is missing and no-ops only when the prepared target already exists', () => {
        const missingSource = {
            type: 'duplicateTrack',
            payload: { trackId: 'missing' },
        } as const;
        const collidingTarget = {
            type: 'duplicateTrack',
            payload: { trackId: 't1', targetTrackId: 'existing' },
        } as const;

        expect(handleDuplicateTrack.describe(missingSource).inverseAction).toBeNull();
        expect(handleDuplicateTrack.isNoop?.(missingSource)).toBe(false);
        expect(handleDuplicateTrack.execute(missingSource)).toEqual({ status: 'conflict' });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                { id: 't1', kind: 'audio' },
                { id: 'existing', kind: 'audio' },
            ],
        });
        expect(handleDuplicateTrack.describe(collidingTarget).inverseAction).toBeNull();
        expect(handleDuplicateTrack.isNoop?.(collidingTarget)).toBe(true);
    });

    it('rejects the singleton master track as a conflict', () => {
        const action = {
            type: 'duplicateTrack',
            payload: { trackId: 'master' },
        } as const;
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 'master', kind: 'master' }] });

        expect(handleDuplicateTrack.describe(action).inverseAction).toBeNull();
        expect(handleDuplicateTrack.isNoop?.(action)).toBe(false);
        expect(handleDuplicateTrack.execute(action)).toEqual({ status: 'conflict' });
    });

    it('is undoable', () => {
        expect(handleDuplicateTrack.undoable).toBe(true);
    });
});
