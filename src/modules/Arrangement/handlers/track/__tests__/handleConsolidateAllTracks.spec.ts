import { describe, it, expect, vi, beforeEach } from 'vitest';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { handleConsolidateAllTracks } from '../handleConsolidateAllTracks';

const mocks = vi.hoisted(() => ({
    getTrackStoreState: vi.fn(),
    bounceInPlace: vi.fn(),
    captureTrackClipStates: vi.fn(),
    removeTakesForClips: vi.fn(),
    captureBounceTrackSource: vi.fn(),
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

vi.mock('../../../useCases/freezeBounce/bounceInPlace', () => ({
    bounceInPlace: mocks.bounceInPlace,
}));

vi.mock('../../../useCases/freezeBounce/captureBounceTrackSource', () => ({
    captureBounceTrackSource: mocks.captureBounceTrackSource,
}));

vi.mock('../../../useCases/captureTrackClipStates', () => ({
    captureTrackClipStates: mocks.captureTrackClipStates,
}));

vi.mock('../../../useCases/comping/removeTakesForClips', () => ({
    removeTakesForClips: mocks.removeTakesForClips,
}));

const mixedTracks = () => [
    TrackDummy.create({ id: 't1', kind: 'audio', clips: [ClipDummy.create()] }),
    TrackDummy.create({ id: 't2', kind: 'midi', clips: [ClipDummy.create()] }),
    TrackDummy.create({ id: 't3', kind: 'audio', clips: [] }), // no clips, excluded
    TrackDummy.create({ id: 't4', kind: 'bus', clips: [ClipDummy.create()] }), // wrong kind, excluded
];

const tracksWithDrumPadAndRegularFolder = () => {
    const drumParent = TrackDummy.create({
        id: 'drum-parent',
        kind: 'folder',
        devices: [{ id: 'dev-toaster', type: 'toaster', name: 'Toaster', bypassed: false, parameterValues: {} }],
    });
    const drumPadChild = TrackDummy.create({
        id: 'pad-child',
        kind: 'midi',
        parentId: drumParent.id,
        devices: [],
        clips: [ClipDummy.create({ id: 'pad-clip', trackId: 'pad-child', type: 'midi', audioBufferId: undefined })],
    });
    const regularFolder = TrackDummy.create({
        id: 'regular-folder',
        kind: 'folder',
        devices: [],
    });
    const regularFolderChild = TrackDummy.create({
        id: 'regular-child',
        kind: 'midi',
        parentId: regularFolder.id,
        devices: [],
        clips: [
            ClipDummy.create({
                id: 'regular-child-clip',
                trackId: 'regular-child',
                type: 'midi',
                audioBufferId: undefined,
            }),
        ],
    });
    return [
        TrackDummy.create({ id: 't1', kind: 'audio', clips: [ClipDummy.create({ id: 'c1', trackId: 't1' })] }),
        TrackDummy.create({
            id: 't2',
            kind: 'midi',
            clips: [ClipDummy.create({ id: 'c2', trackId: 't2', type: 'midi', audioBufferId: undefined })],
        }),
        drumParent,
        drumPadChild,
        regularFolder,
        regularFolderChild,
    ];
};

const onlyDrumPadTracks = () => {
    const drumParent = TrackDummy.create({
        id: 'drum-parent',
        kind: 'folder',
        devices: [{ id: 'dev-toaster', type: 'toaster', name: 'Toaster', bypassed: false, parameterValues: {} }],
    });
    const drumPadChild = TrackDummy.create({
        id: 'pad-child',
        kind: 'midi',
        parentId: drumParent.id,
        devices: [],
        clips: [ClipDummy.create({ id: 'pad-clip', trackId: 'pad-child', type: 'midi', audioBufferId: undefined })],
    });
    return [drumParent, drumPadChild];
};

describe('handleConsolidateAllTracks', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.bounceInPlace.mockResolvedValue(true);
        mocks.captureTrackClipStates.mockReturnValue([]);
        mocks.captureBounceTrackSource.mockReturnValue({
            track: TrackDummy.create({ id: 't1', kind: 'audio', clips: [ClipDummy.create()] }),
            isCurrentProject: () => true,
            matches: () => true,
            commitValidation: () => undefined,
        });
    });

    describe('execute', () => {
        it('returns no-write and bounces nothing when track store state is unavailable', async () => {
            mocks.getTrackStoreState.mockReturnValue(null);

            const result = await handleConsolidateAllTracks.execute({
                type: 'consolidateAllTracks',
                payload: undefined,
            });

            expect(mocks.bounceInPlace).not.toHaveBeenCalled();
            expect(result).toEqual({ status: 'no-write' });
        });

        it('bounces audio and midi tracks that have clips, skipping ineligible ones', async () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: mixedTracks() });

            const result = await handleConsolidateAllTracks.execute({
                type: 'consolidateAllTracks',
                payload: undefined,
            });

            expect(mocks.bounceInPlace).toHaveBeenCalledTimes(2);
            // `recordUndoEntry: false` on every nested bounce: this command owns one
            // atomic undo unit, and a nested callback entry underneath it would hold a
            // part-way-through-the-loop snapshot that undoing past this command replays.
            // `transactionScope` re-enters that unit's storage transaction, because
            // every bounce after the first runs past the `await` that dropped it.
            expect(mocks.bounceInPlace).toHaveBeenNthCalledWith(1, 't1', {
                recordUndoEntry: false,
                transactionScope: expect.any(Function),
                signal: undefined,
                deferUndoEntry: expect.any(Function),
                deferTrackWrite: expect.any(Function),
            });
            expect(mocks.bounceInPlace).toHaveBeenNthCalledWith(2, 't2', {
                recordUndoEntry: false,
                transactionScope: expect.any(Function),
                signal: undefined,
                deferUndoEntry: expect.any(Function),
                deferTrackWrite: expect.any(Function),
            });
            expect(result).toEqual({ status: 'written' });
        });

        it('defers per-track buffer publication until afterCommit/afterAmbiguousCommit and forwards AbortSignal', async () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: mixedTracks() });
            const publishFirst = vi.fn();
            const publishSecond = vi.fn();
            mocks.bounceInPlace
                .mockImplementationOnce(async (_trackId, options) => {
                    options?.deferUndoEntry?.(publishFirst);
                    return true;
                })
                .mockImplementationOnce(async (_trackId, options) => {
                    options?.deferUndoEntry?.(publishSecond);
                    return true;
                });
            const controller = new AbortController();

            const action = { type: 'consolidateAllTracks' as const, payload: undefined };
            const result = await handleConsolidateAllTracks.execute(action, {
                actions: [action],
                actionIndex: 0,
                signal: controller.signal,
            });

            expect(mocks.captureBounceTrackSource).toHaveBeenCalledWith(
                expect.objectContaining({ withinOpenTransaction: false })
            );
            expect(mocks.bounceInPlace).toHaveBeenNthCalledWith(
                1,
                't1',
                expect.objectContaining({ signal: controller.signal })
            );
            expect(publishFirst).not.toHaveBeenCalled();
            expect(publishSecond).not.toHaveBeenCalled();
            if (!result || result.status !== 'written' || !result.afterCommit) {
                throw new Error('expected deferred post-commit publication hooks');
            }
            await result.afterCommit();
            expect(publishFirst).toHaveBeenCalledTimes(1);
            expect(publishSecond).toHaveBeenCalledTimes(1);
            await result.afterAmbiguousCommit();
            expect(publishFirst).toHaveBeenCalledTimes(2);
            expect(publishSecond).toHaveBeenCalledTimes(2);
        });

        it('passes withinOpenTransaction: true to captureBounceTrackSource in a multi-action context', async () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: mixedTracks() });
            const sibling = { type: 'renameTrack' as const, payload: { trackId: 't1', name: 'Renamed' } };
            const action = { type: 'consolidateAllTracks' as const, payload: undefined };

            await handleConsolidateAllTracks.execute(action, {
                actions: [sibling, action],
                actionIndex: 1,
            });
            await handleConsolidateAllTracks.execute(action, {
                actions: [action, sibling],
                actionIndex: 0,
            });

            expect(mocks.captureBounceTrackSource).toHaveBeenNthCalledWith(
                1,
                expect.objectContaining({ withinOpenTransaction: true })
            );
            expect(mocks.captureBounceTrackSource).toHaveBeenNthCalledWith(
                2,
                expect.objectContaining({ withinOpenTransaction: true })
            );
        });

        it('returns no-write when no track matches the predicate', async () => {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [
                    TrackDummy.create({ id: 't3', kind: 'audio', clips: [] }),
                    TrackDummy.create({ id: 't4', kind: 'bus', clips: [ClipDummy.create()] }),
                ],
            });

            const result = await handleConsolidateAllTracks.execute({
                type: 'consolidateAllTracks',
                payload: undefined,
            });

            expect(mocks.bounceInPlace).not.toHaveBeenCalled();
            expect(result).toEqual({ status: 'no-write' });
        });

        // A refused bounce (an unrenderable device on the track, see
        // `buildDeviceChain`'s plugin refusal) resolves `false`. A loop where
        // every eligible track refused wrote nothing, so filing `written`
        // would leave an inert undo entry with no change behind it.
        it('returns no-write when every bounce in the loop refuses', async () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: mixedTracks() });
            mocks.bounceInPlace.mockResolvedValue(false);

            const result = await handleConsolidateAllTracks.execute({
                type: 'consolidateAllTracks',
                payload: undefined,
            });

            expect(mocks.bounceInPlace).toHaveBeenCalledTimes(2);
            expect(result).toEqual({ status: 'no-write' });
        });

        // A partial write is still a write: one bounced track changed real
        // clips, so the undo unit this command files has content to restore.
        it('returns written when at least one bounce in the loop writes', async () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: mixedTracks() });
            mocks.bounceInPlace.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

            const result = await handleConsolidateAllTracks.execute({
                type: 'consolidateAllTracks',
                payload: undefined,
            });

            expect(mocks.bounceInPlace).toHaveBeenCalledTimes(2);
            expect(result).toEqual({ status: 'written' });
        });

        it('forwards retiredAutomationLaneIds from deferred bounce writes into commitValidation', async () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: mixedTracks() });
            const commitValidation = vi.fn().mockReturnValue({
                documentId: 'root',
                beforeCommit: () => null,
                beforeMutation: () => null,
                validateDocument: () => null,
                release: () => undefined,
            });
            mocks.captureBounceTrackSource.mockReturnValue({
                track: TrackDummy.create({ id: 't1', kind: 'audio', clips: [ClipDummy.create()] }),
                isCurrentProject: () => true,
                matches: () => true,
                commitValidation,
            });
            mocks.bounceInPlace
                .mockImplementationOnce(async (_trackId, options) => {
                    options?.deferTrackWrite?.({
                        trackId: 't1',
                        applyWrite: () => ({
                            trackId: 't1',
                            addedClipId: 'bounced-t1',
                            retiredAutomationLaneIds: ['lane-gain-t1', 'lane-pan-t1'],
                        }),
                    });
                    return true;
                })
                .mockImplementationOnce(async (_trackId, options) => {
                    options?.deferTrackWrite?.({
                        trackId: 't2',
                        applyWrite: () => ({
                            trackId: 't2',
                            addedClipId: 'bounced-t2',
                            retiredAutomationLaneIds: ['lane-gain-t2'],
                        }),
                    });
                    return true;
                });

            const result = await handleConsolidateAllTracks.execute({
                type: 'consolidateAllTracks',
                payload: undefined,
            });

            expect(result).toMatchObject({ status: 'written' });
            expect(commitValidation).toHaveBeenCalledWith(
                expect.objectContaining({
                    addedClipIds: ['bounced-t1', 'bounced-t2'],
                    retiredAutomationLaneIds: ['lane-gain-t1', 'lane-pan-t1', 'lane-gain-t2'],
                })
            );
        });
    });

    describe('describe', () => {
        it('provides a description', () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: mixedTracks() });
            const desc = handleConsolidateAllTracks.describe({ type: 'consolidateAllTracks', payload: undefined });
            expect(desc.label).toBe('Consolidate all tracks');
        });

        it('emits a null inverse and captures nothing when no track matches the predicate', () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: [] });

            const desc = handleConsolidateAllTracks.describe({ type: 'consolidateAllTracks', payload: undefined });

            expect(desc.inverseAction).toBeNull();
            expect(mocks.captureTrackClipStates).not.toHaveBeenCalled();
        });

        it('captures the pre-consolidate state for exactly the eligible tracks, as one inverse', () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: mixedTracks() });
            const preConsolidateState = [
                { trackId: 't1', clips: [], midiNotesByClipId: {}, midiCcByClipId: {}, midiPitchBendByClipId: {} },
                { trackId: 't2', clips: [], midiNotesByClipId: {}, midiCcByClipId: {}, midiPitchBendByClipId: {} },
            ];
            mocks.captureTrackClipStates.mockReturnValue(preConsolidateState);

            const desc = handleConsolidateAllTracks.describe({ type: 'consolidateAllTracks', payload: undefined });

            expect(mocks.captureTrackClipStates).toHaveBeenCalledWith(['t1', 't2'], expect.any(Array), {
                includeMixerState: true,
            });
            if (!desc.inverseAction || desc.inverseAction.type !== 'restoreTrackClipStates') {
                throw new Error('expected a restoreTrackClipStates inverse action');
            }
            expect(desc.inverseAction.payload.replacement).toBe(preConsolidateState);
            expect(desc.inverseAction.payload.expected).toEqual([]);
            // Ineligible tracks never enter the undo unit.
            const coveredTrackIds = desc.inverseAction.payload.replacement.map((entry) => entry.trackId);
            expect(coveredTrackIds).not.toContain('t3');
            expect(coveredTrackIds).not.toContain('t4');
        });
    });

    it('round-trips: one inverse restores the pre-consolidate clips for every eligible track, and redo re-applies the post-consolidate collections', async () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: mixedTracks() });
        const preConsolidateState = [
            {
                trackId: 't1',
                clips: [{ id: 'c1', trackId: 't1', startBeat: 0, endBeat: 4 }],
                midiNotesByClipId: {},
                midiCcByClipId: {},
                midiPitchBendByClipId: {},
            },
            {
                trackId: 't2',
                clips: [{ id: 'c2', trackId: 't2', startBeat: 0, endBeat: 4 }],
                midiNotesByClipId: {},
                midiCcByClipId: {},
                midiPitchBendByClipId: {},
            },
        ];
        const postConsolidateState = [
            {
                trackId: 't1',
                clips: [{ id: 'bounced-t1', trackId: 't1', startBeat: 0, endBeat: 4 }],
                midiNotesByClipId: {},
                midiCcByClipId: {},
                midiPitchBendByClipId: {},
            },
            {
                trackId: 't2',
                clips: [{ id: 'bounced-t2', trackId: 't2', startBeat: 0, endBeat: 4 }],
                midiNotesByClipId: {},
                midiCcByClipId: {},
                midiPitchBendByClipId: {},
            },
        ];
        mocks.captureTrackClipStates.mockReturnValueOnce(preConsolidateState).mockReturnValueOnce(postConsolidateState);

        const action = { type: 'consolidateAllTracks' as const, payload: undefined };
        const desc = handleConsolidateAllTracks.describe(action);
        if (!desc.inverseAction || desc.inverseAction.type !== 'restoreTrackClipStates') {
            throw new Error('expected a restoreTrackClipStates inverse action');
        }
        if (!desc.redoAction || desc.redoAction.type !== 'restoreTrackClipStates') {
            throw new Error('expected a restoreTrackClipStates redo action');
        }

        expect(desc.inverseAction.payload.expected).toEqual([]);
        expect(desc.redoAction.payload.replacement).toEqual([]);

        const result = await handleConsolidateAllTracks.execute(action);

        expect(result).toEqual({ status: 'written' });
        expect(mocks.bounceInPlace).toHaveBeenCalledTimes(2);
        expect(mocks.captureTrackClipStates).toHaveBeenLastCalledWith(['t1', 't2'], [], { includeMixerState: true });
        expect(desc.inverseAction.payload.expected).toEqual(postConsolidateState);
        expect(desc.inverseAction.payload.replacement).toEqual(preConsolidateState);
        expect(desc.redoAction.payload.expected).toEqual(preConsolidateState);
        expect(desc.redoAction.payload.replacement).toEqual(postConsolidateState);
    });

    it('describe-time and execute-time predicates select the exact same eligible tracks', async () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: mixedTracks() });

        const action = { type: 'consolidateAllTracks' as const, payload: undefined };
        handleConsolidateAllTracks.describe(action);
        const [describeCallArgs] = mocks.captureTrackClipStates.mock.calls;

        await handleConsolidateAllTracks.execute(action);
        const executeTimeTrackIds = mocks.bounceInPlace.mock.calls.map((call) => call[0]);

        expect(describeCallArgs![0]).toEqual(['t1', 't2']);
        expect(executeTimeTrackIds).toEqual(['t1', 't2']);
    });

    describe('take retirement (#4518)', () => {
        const takeTracks = () => [
            TrackDummy.create({
                id: 't1',
                kind: 'audio',
                clips: [ClipDummy.create({ id: 't1-clip', trackId: 't1' })],
                alternatives: [
                    {
                        id: 'alt-1',
                        name: 'Alternative 1',
                        clips: [ClipDummy.create({ id: 't1-hidden', trackId: 't1' })],
                    },
                ],
            }),
            TrackDummy.create({ id: 't2', kind: 'midi', clips: [ClipDummy.create({ id: 't2-clip', trackId: 't2' })] }),
        ];

        it('retires the takes of every replaced clip — the active collection only — after the bounces land', async () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: takeTracks() });

            const result = await handleConsolidateAllTracks.execute({
                type: 'consolidateAllTracks',
                payload: undefined,
            });

            expect(result).toEqual({ status: 'written' });
            expect(mocks.removeTakesForClips).toHaveBeenCalledTimes(1);
            const [retiredIds] = mocks.removeTakesForClips.mock.calls[0]!;
            // A replace-destination bounce swaps only track.clips: the hidden
            // alternative's clip survives, so its takes must not retire.
            expect(retiredIds).toEqual(expect.arrayContaining(['t1-clip', 't2-clip']));
            expect(retiredIds).not.toContain('t1-hidden');
        });

        it('retires nothing for a track whose bounce refused — its clips stayed, so its takes are still live', async () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: takeTracks() });
            mocks.bounceInPlace.mockImplementation((trackId: string) => Promise.resolve(trackId === 't1'));

            const result = await handleConsolidateAllTracks.execute({
                type: 'consolidateAllTracks',
                payload: undefined,
            });

            expect(result).toEqual({ status: 'written' });
            expect(mocks.removeTakesForClips).toHaveBeenCalledTimes(1);
            const [retiredIds] = mocks.removeTakesForClips.mock.calls[0]!;
            expect(retiredIds).toEqual(['t1-clip']);
            expect(retiredIds).not.toContain('t2-clip');
            expect(retiredIds).not.toContain('t1-hidden');
        });

        it('retires nothing when every bounce refuses', async () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: takeTracks() });
            mocks.bounceInPlace.mockResolvedValue(false);

            const result = await handleConsolidateAllTracks.execute({
                type: 'consolidateAllTracks',
                payload: undefined,
            });

            expect(result).toEqual({ status: 'no-write' });
            expect(mocks.removeTakesForClips).toHaveBeenCalledTimes(1);
            expect(mocks.removeTakesForClips).toHaveBeenCalledWith([]);
        });

        it('names the replaced clip ids in the pre-consolidate capture so the inverse can restore the retired lanes', () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: takeTracks() });

            handleConsolidateAllTracks.describe({ type: 'consolidateAllTracks', payload: undefined });

            const [, capturedRetiringIds] = mocks.captureTrackClipStates.mock.calls[0]!;
            expect(mocks.captureTrackClipStates).toHaveBeenCalledWith(['t1', 't2'], expect.any(Array), {
                includeMixerState: true,
            });
            expect(capturedRetiringIds).toEqual(expect.arrayContaining(['t1-clip', 't2-clip']));
            expect(capturedRetiringIds).not.toContain('t1-hidden');
        });
    });

    describe('isNoop', () => {
        it('is true on a project with no eligible track', () => {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [
                    TrackDummy.create({ id: 't3', kind: 'audio', clips: [] }),
                    TrackDummy.create({ id: 't4', kind: 'bus', clips: [ClipDummy.create()] }),
                ],
            });

            expect(handleConsolidateAllTracks.isNoop?.({ type: 'consolidateAllTracks', payload: undefined })).toBe(
                true
            );
        });

        it('is false when at least one track matches the predicate', () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: mixedTracks() });

            expect(handleConsolidateAllTracks.isNoop?.({ type: 'consolidateAllTracks', payload: undefined })).toBe(
                false
            );
        });

        it('is true when the only tracks with clips are drum pad child tracks', () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: onlyDrumPadTracks() });

            expect(handleConsolidateAllTracks.isNoop?.({ type: 'consolidateAllTracks', payload: undefined })).toBe(
                true
            );
        });
    });

    describe('drum pad child tracks (#9050)', () => {
        it('bounces normal tracks and regular-folder children while skipping drum pad child tracks', async () => {
            const tracks = tracksWithDrumPadAndRegularFolder();
            const drumPadBefore = structuredClone(tracks.find((track) => track.id === 'pad-child'));
            mocks.getTrackStoreState.mockReturnValue({ tracks });

            const result = await handleConsolidateAllTracks.execute({
                type: 'consolidateAllTracks',
                payload: undefined,
            });

            expect(result).toEqual({ status: 'written' });
            expect(mocks.bounceInPlace.mock.calls.map((call) => call[0])).toEqual(['t1', 't2', 'regular-child']);
            expect(tracks.find((track) => track.id === 'pad-child')).toEqual(drumPadBefore);
        });

        it('excludes drum pad child tracks from describe captureTrackClipStates so describe and execute match', async () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: tracksWithDrumPadAndRegularFolder() });

            const action = { type: 'consolidateAllTracks' as const, payload: undefined };
            handleConsolidateAllTracks.describe(action);
            const [describedTrackIds] = mocks.captureTrackClipStates.mock.calls[0]!;

            await handleConsolidateAllTracks.execute(action);
            const executedTrackIds = mocks.bounceInPlace.mock.calls.map((call) => call[0]);

            expect(describedTrackIds).toEqual(['t1', 't2', 'regular-child']);
            expect(executedTrackIds).toEqual(['t1', 't2', 'regular-child']);
        });

        it('returns no-write without calling bounceInPlace when only drum pad child tracks have clips', async () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: onlyDrumPadTracks() });

            const result = await handleConsolidateAllTracks.execute({
                type: 'consolidateAllTracks',
                payload: undefined,
            });

            expect(result).toEqual({ status: 'no-write' });
            expect(mocks.bounceInPlace).not.toHaveBeenCalled();
        });
    });

    it('is undoable', () => {
        expect(handleConsolidateAllTracks.undoable).toBe(true);
    });

    it('declares unsupported-external preview execution with no abort compensation', () => {
        expect(handleConsolidateAllTracks.previewExecution).toBe('unsupported-external');
        expect(handleConsolidateAllTracks.requiresAbortCompensation).toBe(false);
    });
});
