import { describe, it, expect, vi, beforeEach } from 'vitest';

import { dbToGain, gainToDb } from '#/utils/audioLevelLaw';
import { type AppAction } from '#/utils/handlerContract';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { handleSetClipGain } from '../handleSetClipGain';

const mocks = vi.hoisted(() => ({
    setClipGain: vi.fn(),
    getTrackStoreState: vi.fn<() => { tracks: { id: string; clips: { id: string; gain: number }[] }[] } | null>(),
}));

vi.mock('../../../useCases/clipEditing/setClipGain', () => ({
    setClipGain: mocks.setClipGain,
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

describe('handleSetClipGain', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getTrackStoreState.mockReturnValue(null);
    });

    it('executes setClipGain with the provided payload', () => {
        void handleSetClipGain.execute({
            type: 'setClipGain',
            payload: { clipId: 'c1', gain: 0.5 },
        });

        expect(mocks.setClipGain).toHaveBeenCalledWith('c1', 0.5);
    });

    it('provides a description', () => {
        const desc = handleSetClipGain.describe({
            type: 'setClipGain',
            payload: { clipId: 'c1', gain: 0.5 },
        });
        expect(desc.label).toBe('Set clip gain');
        expect(desc.inverseAction).toBeNull();
    });

    it('describes an inverse restoring the previous gain, guarded by the gain this action writes', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', clips: [{ id: 'c1', gain: 0.8 }] }],
        });

        const desc = handleSetClipGain.describe({
            type: 'setClipGain',
            payload: { clipId: 'c1', gain: 0.5 },
        });

        expect(desc.inverseAction).toEqual({
            type: 'setClipGain',
            payload: { clipId: 'c1', gain: 0.8, expectedGain: 0.5 },
        });
    });

    it('guards the inverse with the clamped gain the write actually lands on', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', clips: [{ id: 'c1', gain: 0.8 }] }],
        });

        const desc = handleSetClipGain.describe({
            type: 'setClipGain',
            payload: { clipId: 'c1', gain: 7 },
        });

        expect(desc.inverseAction).toEqual({
            type: 'setClipGain',
            payload: { clipId: 'c1', gain: 0.8, expectedGain: 2 },
        });
    });

    it('clamps the stored gain on both replay legs when the store holds a gain outside the writer range', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', clips: [{ id: 'c1', gain: 3 }] }],
        });

        const desc = handleSetClipGain.describe({
            type: 'setClipGain',
            payload: { clipId: 'c1', deltaDb: -6 },
        });

        const resolved = dbToGain(gainToDb(3) - 6);

        expect(desc.inverseAction).toEqual({
            type: 'setClipGain',
            payload: { clipId: 'c1', gain: 2, expectedGain: resolved },
        });
        expect(desc.redoAction).toEqual({
            type: 'setClipGain',
            payload: { clipId: 'c1', gain: resolved, expectedGain: 2 },
        });
    });

    it('describes an inverse that is batch-compensable', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', clips: [{ id: 'c1', gain: 0.8 }] }],
        });

        const inverse = handleSetClipGain.describe({
            type: 'setClipGain',
            payload: { clipId: 'c1', gain: 0.5 },
        }).inverseAction;

        if (inverse?.type !== 'setClipGain') {
            throw new Error('expected a setClipGain inverse');
        }
        expect(handleSetClipGain.canReapplyAfterDivergence?.(inverse)).toBe(true);
    });

    it('is undoable', () => {
        expect(handleSetClipGain.undoable).toBe(true);
    });

    describe('replay guard', () => {
        it('is not batch-compensable when expectedGain is absent', () => {
            expect(
                handleSetClipGain.canReapplyAfterDivergence?.({
                    type: 'setClipGain',
                    payload: { clipId: 'c1', gain: 0.5 },
                })
            ).toBe(false);
        });

        it('is batch-compensable when expectedGain is present', () => {
            expect(
                handleSetClipGain.canReapplyAfterDivergence?.({
                    type: 'setClipGain',
                    payload: { clipId: 'c1', gain: 0.5, expectedGain: 0.8 },
                })
            ).toBe(true);
        });

        it('validate passes through when expectedGain is absent', () => {
            expect(
                handleSetClipGain.validate?.(
                    { type: 'setClipGain', payload: { clipId: 'c1', gain: 0.5 } },
                    { actions: [], actionIndex: 0 }
                )
            ).toBe(true);
        });

        it('validate rejects a diverged gain', () => {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 't1', clips: [{ id: 'c1', gain: 0.3 }] }],
            });

            expect(
                handleSetClipGain.validate?.(
                    { type: 'setClipGain', payload: { clipId: 'c1', gain: 0.5, expectedGain: 0.8 } },
                    { actions: [], actionIndex: 0 }
                )
            ).toBe(false);
        });

        it('validate accepts a matching gain', () => {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 't1', clips: [{ id: 'c1', gain: 0.8 }] }],
            });

            expect(
                handleSetClipGain.validate?.(
                    { type: 'setClipGain', payload: { clipId: 'c1', gain: 0.5, expectedGain: 0.8 } },
                    { actions: [], actionIndex: 0 }
                )
            ).toBe(true);
        });

        it('validate rejects when the clip no longer exists', () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: [] });

            expect(
                handleSetClipGain.validate?.(
                    { type: 'setClipGain', payload: { clipId: 'c1', gain: 0.5, expectedGain: 0.8 } },
                    { actions: [], actionIndex: 0 }
                )
            ).toBe(false);
        });

        it('execute reports a conflict when the gain diverged from expectedGain', () => {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 't1', clips: [{ id: 'c1', gain: 0.3 }] }],
            });

            const result = handleSetClipGain.execute({
                type: 'setClipGain',
                payload: { clipId: 'c1', gain: 0.5, expectedGain: 0.8 },
            });

            expect(result).toEqual({ status: 'conflict' });
            expect(mocks.setClipGain).not.toHaveBeenCalled();
        });

        it('execute writes when the gain matches expectedGain', () => {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 't1', clips: [{ id: 'c1', gain: 0.8 }] }],
            });

            void handleSetClipGain.execute({
                type: 'setClipGain',
                payload: { clipId: 'c1', gain: 0.5, expectedGain: 0.8 },
            });

            expect(mocks.setClipGain).toHaveBeenCalledWith('c1', 0.5);
        });

        it('returns conflict instead of no-write when expectedGain matches but setClipGain returns false', () => {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 't1', clips: [{ id: 'c1', gain: 0.8 }] }],
            });
            mocks.setClipGain.mockReturnValue(false);

            expect(
                handleSetClipGain.execute({
                    type: 'setClipGain',
                    payload: { clipId: 'c1', gain: 0.5, expectedGain: 0.8 },
                })
            ).toEqual({ status: 'conflict' });

            expect(
                handleSetClipGain.execute({
                    type: 'setClipGain',
                    payload: { clipId: 'c1', gain: 0.5 },
                })
            ).toEqual({ status: 'no-write' });
        });
    });

    describe('batch prefix validate and describe', () => {
        function createRestoreTrackForClip(trackId: string, clipId: string, gain: number): AppAction {
            const clip = ClipDummy.create({ id: clipId, trackId, gain });
            const restoredTrack = TrackDummy.create({ id: trackId, clips: [clip] });
            return {
                type: 'restoreTrack',
                payload: {
                    trackId,
                    trackSnapshot: restoredTrack,
                    trackName: restoredTrack.name,
                    trackKind: restoredTrack.kind,
                    trackGain: restoredTrack.gain,
                    trackParentId: restoredTrack.parentId,
                    trackIndex: 0,
                    wasSelected: false,
                    routingPatches: [],
                    automationLaneSnapshots: [],
                    clipSatellites: [],
                    midiNotesByClipId: {},
                    midiCcByClipId: {},
                    midiPitchBendByClipId: {},
                    takeLaneSnapshots: [],
                    sidechainRouteSnapshots: [],
                    ownedModulatorSnapshots: [],
                    incomingModulationMappingSnapshots: [],
                },
            };
        }

        it('resolves clip gain from a prior restoreTrack in validate and describe', () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: [] });
            const restoreTrack = createRestoreTrackForClip('t1', 'c1', 0.6);
            const guardedSet: AppAction = {
                type: 'setClipGain',
                payload: { clipId: 'c1', gain: 0.5, expectedGain: 0.6 },
            };
            const mismatchedSet: AppAction = {
                type: 'setClipGain',
                payload: { clipId: 'c1', gain: 0.5, expectedGain: 0.8 },
            };
            const relativeSet: AppAction = {
                type: 'setClipGain',
                payload: { clipId: 'c1', deltaDb: -6 },
            };

            expect(
                handleSetClipGain.validate?.(guardedSet, { actions: [restoreTrack, guardedSet], actionIndex: 1 })
            ).toBe(true);
            expect(
                handleSetClipGain.validate?.(mismatchedSet, { actions: [restoreTrack, mismatchedSet], actionIndex: 1 })
            ).toBe(false);

            const desc = handleSetClipGain.describe(relativeSet, {
                actions: [restoreTrack, relativeSet],
                actionIndex: 1,
            });
            const expectedWritten = dbToGain(gainToDb(0.6) - 6);
            expect(desc.inverseAction).toEqual({
                type: 'setClipGain',
                payload: { clipId: 'c1', gain: 0.6, expectedGain: expectedWritten },
            });
            expect(desc.redoAction).toEqual({
                type: 'setClipGain',
                payload: { clipId: 'c1', gain: expectedWritten, expectedGain: 0.6 },
            });
        });

        it('resolves clip gain from a prior restoreClip with ripplePlan.removedClips in validate and describe', () => {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [TrackDummy.create({ id: 't1', clips: [] })],
            });
            const primary = ClipDummy.create({ id: 'c-other', trackId: 't1', startBeat: 0, endBeat: 2, gain: 0.9 });
            const target = ClipDummy.create({ id: 'c1', trackId: 't1', startBeat: 2, endBeat: 4, gain: 0.4 });
            const restoreClip: AppAction = {
                type: 'restoreClip',
                payload: {
                    clipId: primary.id,
                    trackId: 't1',
                    clipSnapshot: primary,
                    ripplePlan: {
                        removedClips: [primary, target],
                        shiftedClips: [],
                        clipSatellites: [],
                        clipAutomationLanes: [],
                    },
                    midiNotesSnapshot: null,
                    midiCcSnapshot: null,
                    midiPitchBendSnapshot: null,
                    retiredTakeLanes: [],
                },
            };
            const guardedSet: AppAction = {
                type: 'setClipGain',
                payload: { clipId: 'c1', gain: 0.5, expectedGain: 0.4 },
            };
            const mismatchedSet: AppAction = {
                type: 'setClipGain',
                payload: { clipId: 'c1', gain: 0.5, expectedGain: 0.8 },
            };
            const relativeSet: AppAction = {
                type: 'setClipGain',
                payload: { clipId: 'c1', deltaDb: 6 },
            };

            expect(
                handleSetClipGain.validate?.(guardedSet, { actions: [restoreClip, guardedSet], actionIndex: 1 })
            ).toBe(true);
            expect(
                handleSetClipGain.validate?.(mismatchedSet, { actions: [restoreClip, mismatchedSet], actionIndex: 1 })
            ).toBe(false);

            const desc = handleSetClipGain.describe(relativeSet, {
                actions: [restoreClip, relativeSet],
                actionIndex: 1,
            });
            const expectedWritten = dbToGain(gainToDb(0.4) + 6);
            expect(desc.inverseAction).toEqual({
                type: 'setClipGain',
                payload: { clipId: 'c1', gain: 0.4, expectedGain: expectedWritten },
            });
            expect(desc.redoAction).toEqual({
                type: 'setClipGain',
                payload: { clipId: 'c1', gain: expectedWritten, expectedGain: 0.4 },
            });
        });

        it.each<[string, AppAction]>([
            ['removeClip', { type: 'removeClip', payload: { clipId: 'c1', ripple: false } }],
            ['removeTrack', { type: 'removeTrack', payload: { trackId: 't1' } }],
            [
                'discardDuplicatedClip',
                {
                    type: 'discardDuplicatedClip',
                    payload: { clipId: 'c1', generatedMidiStateGuard: { entityJson: '', midiByClipIdJson: '{}' } },
                },
            ],
            ['removeAllTracks', { type: 'removeAllTracks' }],
        ])('refuses validate and returns null inverseAction after prior %s', (_label, prior) => {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [
                    TrackDummy.create({ id: 't1', clips: [ClipDummy.create({ id: 'c1', trackId: 't1', gain: 0.8 })] }),
                ],
            });
            const guardedSet: AppAction = {
                type: 'setClipGain',
                payload: { clipId: 'c1', gain: 0.5, expectedGain: 0.8 },
            };
            const relativeSet: AppAction = {
                type: 'setClipGain',
                payload: { clipId: 'c1', deltaDb: -6 },
            };

            expect(handleSetClipGain.validate?.(guardedSet, { actions: [prior, guardedSet], actionIndex: 1 })).toBe(
                false
            );
            expect(handleSetClipGain.validate?.(relativeSet, { actions: [prior, relativeSet], actionIndex: 1 })).toBe(
                false
            );
            expect(
                handleSetClipGain.describe(guardedSet, { actions: [prior, guardedSet], actionIndex: 1 }).inverseAction
            ).toBeNull();
        });
    });
});
