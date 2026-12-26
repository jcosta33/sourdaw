import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
    addTrack: vi.fn(),
    captureProjectRootIdentity: vi.fn<() => string>(),
    getCrdtDoc: vi.fn<() => { tracks: { tracks: object[] } } | undefined>(),
    projectTrackToLiveStrip: vi.fn(),
    getTrackStoreState:
        vi.fn<() => { tracks: { id: string; name?: string; kind?: string; devices?: { type: string }[] }[] } | null>(),
}));

vi.mock('../../../useCases/addTrack', () => ({ addTrack: mocks.addTrack }));
vi.mock('../../../useCases/getTrackStoreState', () => ({ getTrackStoreState: mocks.getTrackStoreState }));

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    captureProjectRootIdentity: mocks.captureProjectRootIdentity,
    getCrdtDoc: mocks.getCrdtDoc,
}));
vi.mock('../../../useCases/projectTrackToLiveStrip', () => ({
    projectTrackToLiveStrip: mocks.projectTrackToLiveStrip,
}));

import { handleAddTrack } from '../handleAddTrack';

const padTrack = {
    id: 'track-pad',
    kind: 'midi',
    name: 'Pad',
    parentId: 'track-folder',
    outputId: 'track-folder',
    devices: [],
};
const toasterFolder = {
    id: 'track-folder',
    name: 'Kit',
    kind: 'folder',
    devices: [{ id: 'device-toaster', name: 'Toaster', type: 'toaster', parameterValues: {}, bypassed: false }],
};
const padAction = {
    type: 'addTrack',
    payload: { id: padTrack.id, kind: 'midi', name: padTrack.name, parentId: padTrack.parentId },
} as const;

async function executeRoutedPadAdd() {
    mocks.getTrackStoreState.mockReturnValue({ tracks: [toasterFolder] });
    mocks.addTrack.mockImplementation(() => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [toasterFolder, padTrack] });
        return padTrack;
    });
    const result = await handleAddTrack.execute(structuredClone(padAction));
    expect(result?.status).toBe('written');
    if (!result?.afterCommit || !result.afterAmbiguousCommit) {
        throw new Error('Expected both deferred pad strip effects');
    }
    return result;
}

describe('handleAddTrack', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });
        mocks.captureProjectRootIdentity.mockReturnValue('original-root');
        mocks.getCrdtDoc.mockReturnValue(undefined);
    });

    it('is undoable', () => {
        expect(handleAddTrack.undoable).toBe(true);
    });

    it('honors an app-owned selection policy and finalizes the discard guard', async () => {
        const action: Parameters<typeof handleAddTrack.describe>[0] = {
            type: 'addTrack',
            payload: { name: 'Bass', kind: 'audio', select: false },
        };
        const described = handleAddTrack.describe(action);
        const trackId = action.payload.id;
        if (!trackId) {
            throw new Error('Expected describe to prepare a track id');
        }
        const createdTrack = { id: trackId, name: 'Bass', kind: 'audio' };
        mocks.addTrack.mockReturnValue(createdTrack);

        const result = await handleAddTrack.execute(action);

        expect(result).toEqual({ status: 'written' });
        // Execute finalizes the guard embedded in the inverse: an
        // unfinalized entityJson would make undo of addTrack conflict-fail
        // against isGeneratedMidiStateCurrent.
        const inverse = described?.inverseAction;
        if (!inverse || inverse.type !== 'discardCreatedTrack') {
            throw new Error('Expected a discardCreatedTrack inverse');
        }
        expect(inverse.payload.generatedMidiStateGuard?.entityJson).toBe(JSON.stringify(createdTrack));

        expect(mocks.addTrack).toHaveBeenCalledTimes(1);
        expect(mocks.addTrack).toHaveBeenCalledWith({
            id: trackId,
            name: 'Bass',
            kind: 'audio',
            select: false,
            color: action.payload.color,
            initialAlternativeId: action.payload.initialAlternativeId,
        });
        expect(trackId).toMatch(/^track-ai-/);
    });

    it('projects the pad only after its own track and Toaster folder commit', async () => {
        const result = await executeRoutedPadAdd();
        expect(mocks.projectTrackToLiveStrip).not.toHaveBeenCalled();
        mocks.getCrdtDoc.mockReturnValue({ tracks: { tracks: [toasterFolder, padTrack] } });
        mocks.projectTrackToLiveStrip.mockReturnValue({ acceptance: 'accepted', application: 'applied' });

        await result.afterCommit();

        expect(mocks.projectTrackToLiveStrip).toHaveBeenCalledExactlyOnceWith({ trackId: padTrack.id });
    });

    it.each([
        { reason: 'no committed root', document: undefined, currentRoot: 'original-root' },
        {
            reason: 'the pad was removed',
            document: { tracks: { tracks: [toasterFolder] } },
            currentRoot: 'original-root',
        },
        {
            reason: 'the folder no longer hosts a Toaster',
            document: { tracks: { tracks: [{ ...toasterFolder, devices: [] }, padTrack] } },
            currentRoot: 'original-root',
        },
        {
            reason: 'the root changed',
            document: { tracks: { tracks: [toasterFolder, padTrack] } },
            currentRoot: 'different-root',
        },
    ])('skips ambiguous commit projection when $reason', async ({ document, currentRoot }) => {
        const result = await executeRoutedPadAdd();
        mocks.getCrdtDoc.mockReturnValue(document);
        mocks.captureProjectRootIdentity.mockReturnValue(currentRoot);

        await result.afterAmbiguousCommit();

        expect(mocks.projectTrackToLiveStrip).not.toHaveBeenCalled();
    });

    it('keeps ordinary folder-child creation free of audio graph effects', async () => {
        const folder = { id: toasterFolder.id, kind: 'folder', name: 'Folder', devices: [] };
        mocks.getTrackStoreState.mockReturnValue({ tracks: [folder] });
        mocks.addTrack.mockImplementation(() => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: [folder, padTrack] });
            return padTrack;
        });

        expect(await handleAddTrack.execute(structuredClone(padAction))).toEqual({ status: 'written' });
        expect(mocks.projectTrackToLiveStrip).not.toHaveBeenCalled();
    });

    it('reports a rejected pad strip as a pending runtime effect', async () => {
        const result = await executeRoutedPadAdd();
        mocks.getCrdtDoc.mockReturnValue({ tracks: { tracks: [toasterFolder, padTrack] } });
        const outcome = { acceptance: 'rejected', application: 'not-applied', reason: 'Parent strip unavailable' };
        mocks.projectTrackToLiveStrip.mockReturnValue(outcome);

        const failure = {
            outcome,
            pendingEffect: {
                kind: 'runtime-graph',
                reason: outcome.reason,
                remediation: 'retry',
                state: 'pending',
            },
        };
        expect(result.afterCommit).toThrow(expect.objectContaining(failure));
        expect(result.afterAmbiguousCommit).toThrow(expect.objectContaining(failure));
        expect(mocks.projectTrackToLiveStrip).toHaveBeenCalledOnce();
    });

    it('preserves the default selection behavior for ordinary commands', async () => {
        const action: Parameters<typeof handleAddTrack.describe>[0] = {
            type: 'addTrack',
            payload: { name: 'Guitar', kind: 'audio' },
        };
        handleAddTrack.describe(action);
        const trackId = action.payload.id;
        if (!trackId) {
            throw new Error('Expected describe to prepare a track id');
        }
        mocks.addTrack.mockReturnValue({ id: trackId, name: 'Guitar', kind: 'audio' });

        await handleAddTrack.execute(action);

        expect(mocks.addTrack).toHaveBeenCalledWith({
            id: trackId,
            name: 'Guitar',
            kind: 'audio',
            color: action.payload.color,
            initialAlternativeId: action.payload.initialAlternativeId,
        });
    });

    it('pins per-execute creation inputs so redo reproduces identical content', () => {
        // Redo re-executes the original action. The color comes from an
        // advancing palette counter and the alternative/device ids from fresh
        // UUIDs — minted per execute they would make the recreated track
        // diverge from the discard guard, and the undo after a redo would
        // conflict. ensureStableCreationInputs pins them on the payload once.
        const action: Parameters<typeof handleAddTrack.describe>[0] = {
            type: 'addTrack',
            payload: { name: 'Keys', kind: 'midi' },
        };
        handleAddTrack.describe(action);
        const pinned = {
            color: action.payload.color,
            initialAlternativeId: action.payload.initialAlternativeId,
            initialDeviceId: action.payload.initialDeviceId,
        };
        expect(pinned.color).toEqual(expect.any(String));
        expect(pinned.initialAlternativeId).toEqual(expect.any(String));
        expect(pinned.initialDeviceId).toEqual(expect.any(String));

        handleAddTrack.describe(action);
        expect(action.payload.color).toBe(pinned.color);
        expect(action.payload.initialAlternativeId).toBe(pinned.initialAlternativeId);
        expect(action.payload.initialDeviceId).toBe(pinned.initialDeviceId);

        // Explicit inputs are never overwritten.
        const explicit: Parameters<typeof handleAddTrack.describe>[0] = {
            type: 'addTrack',
            payload: {
                name: 'Custom',
                kind: 'audio',
                color: '#123456',
                initialAlternativeId: 'alt-explicit',
            },
        };
        handleAddTrack.describe(explicit);
        expect(explicit.payload.color).toBe('#123456');
        expect(explicit.payload.initialAlternativeId).toBe('alt-explicit');
        expect(explicit.payload.initialDeviceId).toBeUndefined();
    });

    it('describes an inverse that removes the exact created track', () => {
        const action: Parameters<typeof handleAddTrack.describe>[0] = {
            type: 'addTrack',
            payload: { name: 'Keys', kind: 'midi' },
        };
        const described = handleAddTrack.describe(action);
        const trackId = action.payload.id;
        if (!trackId) {
            throw new Error('Expected describe to prepare a track id');
        }

        expect(described).toEqual({
            label: 'Add midi track "Keys"',
            inverseAction: {
                type: 'discardCreatedTrack',
                payload: {
                    trackId,
                    // The guard makes the discard inverse reapply-safe inside
                    // atomic batches; execute finalizes entityJson once the
                    // track lands.
                    generatedMidiStateGuard: {
                        entityJson: '',
                        midiByClipIdJson: '{}',
                    },
                },
            },
        });
        expect(trackId).toMatch(/^track-ai-/);
    });

    it('describes an inverse whose compensation is guarded for atomic batches', () => {
        // executeAppActionBatch's atomic guard requires the inverse handler's
        // canReapplyAfterDivergence to hold; without the guard on the discard
        // inverse, any atomic batch containing addTrack is rejected.
        const action: Parameters<typeof handleAddTrack.describe>[0] = {
            type: 'addTrack',
            payload: { name: 'Keys', kind: 'midi' },
        };
        const described = handleAddTrack.describe(action);
        const inverse = described.inverseAction;
        if (!inverse || inverse.type !== 'discardCreatedTrack') {
            throw new Error('Expected a discardCreatedTrack inverse');
        }
        expect(inverse.payload.generatedMidiStateGuard).toBeDefined();
    });

    it('names a nameless track after the tracks its plan creates before it', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                { id: 'existing-midi', name: 'MIDI 2', kind: 'midi' },
                { id: 'existing-audio', name: 'Audio 6', kind: 'audio' },
            ],
        });
        const plan: Parameters<typeof handleAddTrack.describe>[0][] = [
            { type: 'addTrack', payload: { kind: 'midi' } },
            { type: 'addTrack', payload: { kind: 'audio' } },
            { type: 'addTrack', payload: { kind: 'midi' } },
        ];
        const last = structuredClone(plan[2]!);

        // A raw plan, as AI envelope compilation passes it: the nameless
        // prefix is named by the same rule.
        handleAddTrack.materializeCommandArguments?.(last, { actions: plan, actionIndex: 2 });

        expect(last.payload.name).toBe('MIDI 4');
        expect(plan[0]!.payload.name).toBeUndefined();

        // A prepared prefix, as Command passes it, already carries the names.
        const prepared = structuredClone(plan[2]!);
        handleAddTrack.materializeCommandArguments?.(prepared, {
            actions: plan,
            actionIndex: 2,
            preparedPrefix: [
                { type: 'addTrack', payload: { name: 'MIDI 3', kind: 'midi' } },
                { type: 'addTrack', payload: { name: 'Audio 7', kind: 'audio' } },
            ],
        });
        expect(prepared.payload.name).toBe('MIDI 4');
    });

    it('keeps an explicit name when materializing', () => {
        const action: Parameters<typeof handleAddTrack.describe>[0] = {
            type: 'addTrack',
            payload: { name: 'MIDI 1', kind: 'midi' },
        };
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 'existing', name: 'MIDI 1', kind: 'midi' }] });

        handleAddTrack.materializeCommandArguments?.(action, { actions: [action], actionIndex: 0 });

        expect(action.payload.name).toBe('MIDI 1');
    });

    it('does not claim compensation when the prepared id collides', () => {
        const action = {
            type: 'addTrack',
            payload: { id: 'existing', name: 'Keys', kind: 'midi' },
        } as const;
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 'existing' }] });

        expect(handleAddTrack.describe(action).inverseAction).toBeNull();
        expect(handleAddTrack.isNoop?.(action)).toBe(true);
        expect(handleAddTrack.isNoop?.(action, { replaysRecordedHistory: true })).toBe(false);
        expect(handleAddTrack.execute(action)).toEqual({ status: 'conflict' });
        expect(mocks.addTrack).not.toHaveBeenCalled();
    });
});
