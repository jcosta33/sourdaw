import { describe, it, expect, vi, beforeEach } from 'vitest';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { type Clip } from '../../../models/Track';
import { audioClipSlipOwner } from '../../../useCases/clipEditing/audioClipSlipOwner';
import { handleSlipClipContent } from '../handleSlipClipContent';

const mocks = vi.hoisted(() => ({
    slipClipContent: vi.fn<typeof import('../../../useCases/clipEditing/slipClipContent').slipClipContent>(),
    getTrackStoreState: vi.fn<
        () => {
            tracks: {
                id: string;
                clips: Clip[];
            }[];
        } | null
    >(),
}));

vi.mock('../../../useCases/clipEditing/slipClipContent', () => ({
    slipClipContent: mocks.slipClipContent,
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

describe('handleSlipClipContent', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.slipClipContent.mockReset();
        mocks.getTrackStoreState.mockReturnValue(null);
    });

    it('executes slipClipContent with the provided payload', () => {
        void handleSlipClipContent.execute({
            type: 'slipClipContent',
            payload: { clipId: 'c1', clipType: 'midi', offset: 1.5 },
        });

        // A fresh keyless dispatch forwards no recorded lift or anchor — the handler
        // passes the payload's fields verbatim.
        expect(mocks.slipClipContent).toHaveBeenCalledWith(
            'c1',
            'midi',
            1.5,
            undefined,
            { restore: undefined },
            undefined
        );
    });

    it('provides a description with no inverse when the clip is gone', () => {
        const desc = handleSlipClipContent.describe({
            type: 'slipClipContent',
            payload: { clipId: 'c1', clipType: 'audio', offset: 1.5 },
        });
        expect(desc.label).toBe('Slip clip content');
        expect(desc.inverseAction).toBeNull();
    });

    it('captures exact source presence and both replay directions for audio', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    clips: [ClipDummy.create({ id: 'c1', trackId: 't1', type: 'audio', audioOffsetBeats: -2 })],
                },
            ],
        });

        const desc = handleSlipClipContent.describe({
            type: 'slipClipContent',
            payload: { clipId: 'c1', clipType: 'audio', offset: 1.5 },
        });

        expect(desc.inverseAction).toMatchObject({
            type: 'restoreAudioClipSlip',
            payload: {
                clipId: 'c1',
                offset: 1.5,
                direction: 'restore',
                before: { clip: { audioOffsetBeats: -2 } },
                after: { clip: { audioOffsetBeats: 1.5, audioOffsetSeconds: 0.75, audioUnwrappedOffsetSeconds: 0.75 } },
            },
        });
        expect(desc.redoAction).toMatchObject({ type: 'restoreAudioClipSlip', payload: { direction: 'apply' } });
    });

    it('records a zero lift on the midi inverse — the restoration key rides every capture', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', clips: [ClipDummy.create({ id: 'cm', type: 'midi' })] }],
        });

        const desc = handleSlipClipContent.describe({
            type: 'slipClipContent',
            payload: { clipId: 'cm', clipType: 'midi', offset: 1 },
        });

        // Zero included: the replay keys verbatim restoration on the key's
        // presence, so a capture that omitted it at lift 0 sent the undo
        // through the fresh wrap law instead of restoring the captured
        // offset (#5198 repair). The inverse also records loopOriginBeat (#9136).
        expect(desc.inverseAction).toEqual({
            type: 'slipClipContent',
            payload: {
                clipId: 'cm',
                clipType: 'midi',
                offset: 0,
                rowLiftBeats: 0,
                expectedOffset: 1,
                loopOriginBeat: null,
                expectedLoopOriginBeat: null,
            },
        });
    });

    it('is undoable', () => {
        expect(handleSlipClipContent.undoable).toBe(true);
    });

    it('refuses a missing audio source owner before executing the slip', () => {
        expect(
            handleSlipClipContent.execute({
                type: 'slipClipContent',
                payload: { clipId: 'c1', clipType: 'audio', offset: 1 },
            })
        ).toEqual({ status: 'conflict' });
        expect(mocks.slipClipContent).not.toHaveBeenCalled();
    });

    it('captures an audio slip from the live clip the store holds and refuses when the owner no longer matches', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', clips: [ClipDummy.create({ id: 'c1', trackId: 't1', type: 'audio' })] }],
        });
        const matches = vi.spyOn(audioClipSlipOwner, 'matches').mockReturnValue(false);

        expect(
            handleSlipClipContent.execute({
                type: 'slipClipContent',
                payload: { clipId: 'c1', clipType: 'audio', offset: 1 },
            })
        ).toEqual({ status: 'conflict' });
        expect(matches).toHaveBeenCalledWith(
            expect.objectContaining({ clip: expect.objectContaining({ id: 'c1' }) }),
            expect.anything()
        );
        matches.mockRestore();
    });

    it('records the actual MIDI owner capture and passes reciprocal data on its real inverse', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', clips: [ClipDummy.create({ id: 'cm', trackId: 't1', type: 'midi' })] }],
        });
        const action = {
            type: 'slipClipContent' as const,
            payload: { clipId: 'cm', clipType: 'midi' as const, offset: -1 },
        };
        const description = handleSlipClipContent.describe(action);
        expect(description.redoAction?.type).toBe('slipClipContent');
        expect(description.redoAction?.payload).not.toBe(action.payload);
        const capture = {
            beatDelta: 8,
            coordinates: [{ kind: 'note' as const, id: 'note', beforeBeat: 0.1, afterBeat: 8.1 }],
        };
        mocks.slipClipContent.mockImplementationOnce((_id, _type, _offset, _lift, coordinates) => {
            if (!coordinates) {
                throw new Error('Expected the MIDI coordinate capture output');
            }
            coordinates.capture = capture;
            return true;
        });
        expect(handleSlipClipContent.execute(action)).toEqual({ status: 'written' });
        expect(Object.hasOwn(action.payload, 'midiRowCoordinates')).toBe(false);
        expect(mocks.slipClipContent).toHaveBeenCalledWith(
            'cm',
            'midi',
            -1,
            undefined,
            {
                restore: undefined,
                capture,
            },
            undefined
        );
        expect(description.inverseAction).toMatchObject({ payload: { rowLiftBeats: -8, midiRowCoordinates: capture } });
        if (description.inverseAction?.type !== 'slipClipContent') {
            throw new Error('Expected a slip inverse');
        }
        mocks.slipClipContent.mockReturnValueOnce(true);
        // The forward write is mocked, so the stored offset the inverse guards is set by hand.
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    clips: [
                        ClipDummy.create({
                            id: 'cm',
                            trackId: 't1',
                            type: 'midi',
                            midiOffsetBeats: description.inverseAction.payload.expectedOffset,
                        }),
                    ],
                },
            ],
        });
        expect(handleSlipClipContent.execute(description.inverseAction)).toEqual({ status: 'written' });
        expect(mocks.slipClipContent).toHaveBeenLastCalledWith('cm', 'midi', 0, -8, { restore: capture }, null);
    });

    it.each([false, true])('distinguishes a fresh MIDI no-write from unsafe coordinate refusal: %s', (refused) => {
        mocks.slipClipContent.mockImplementationOnce((_id, _type, _offset, _lift, coordinates) => {
            if (!coordinates) {
                throw new Error('Expected MIDI coordinate preflight output');
            }
            if (refused) {
                coordinates.refused = true;
            }
            return false;
        });
        expect(
            handleSlipClipContent.execute({
                type: 'slipClipContent',
                payload: { clipId: 'cm', clipType: 'midi', offset: -1 },
            })
        ).toEqual({ status: refused ? 'conflict' : 'no-write' });
    });

    it('reports conflict on a guarded MIDI slip when slipClipContent writes nothing', () => {
        expect(handleSlipClipContent.canReportConflict).toBe(true);
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                { id: 't1', clips: [ClipDummy.create({ id: 'cm', trackId: 't1', type: 'midi', midiOffsetBeats: 0 })] },
            ],
        });
        mocks.slipClipContent.mockReturnValueOnce(false);
        expect(
            handleSlipClipContent.execute({
                type: 'slipClipContent',
                payload: { clipId: 'cm', clipType: 'midi', offset: 1, expectedOffset: 0 },
            })
        ).toEqual({ status: 'conflict' });
    });

    it('refuses an unguarded legacy MIDI slip inverse during recorded-history replay without writing', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                { id: 't1', clips: [ClipDummy.create({ id: 'cm', trackId: 't1', type: 'midi', midiOffsetBeats: 3 })] },
            ],
        });
        const legacyInverse = {
            type: 'slipClipContent' as const,
            payload: { clipId: 'cm', clipType: 'midi' as const, offset: 0, rowLiftBeats: -8 },
        };
        const replayContext = { actions: [legacyInverse], actionIndex: 0, replaysRecordedHistory: true };

        expect(handleSlipClipContent.validate?.(legacyInverse, replayContext)).toBe(false);
        expect(handleSlipClipContent.execute(legacyInverse, replayContext)).toEqual({ status: 'conflict' });
        expect(mocks.slipClipContent).not.toHaveBeenCalled();

        mocks.slipClipContent.mockReturnValueOnce(true);
        expect(handleSlipClipContent.execute(legacyInverse)).toEqual({ status: 'written' });
        expect(mocks.slipClipContent).toHaveBeenCalledWith('cm', 'midi', 0, -8, { restore: undefined }, undefined);
    });

    it('refuses an unguarded legacy MIDI slip replay that omits rowLiftBeats as well', () => {
        const legacyAction = {
            type: 'slipClipContent' as const,
            payload: { clipId: 'cm', clipType: 'midi' as const, offset: 0 },
        };
        const replayContext = { actions: [legacyAction], actionIndex: 0, replaysRecordedHistory: true };

        expect(handleSlipClipContent.validate?.(legacyAction, replayContext)).toBe(false);
        expect(handleSlipClipContent.execute(legacyAction, replayContext)).toEqual({ status: 'conflict' });
        expect(mocks.slipClipContent).not.toHaveBeenCalled();
    });

    it('refuses legacy audio slip inverses during recorded-history replay even if expectedOffset is present', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    clips: [
                        ClipDummy.create({
                            id: 'c1',
                            trackId: 't1',
                            type: 'audio',
                            audioOffsetBeats: 2,
                            midiOffsetBeats: 0,
                        }),
                    ],
                },
            ],
        });
        const proof = {
            documentId: 'root' as const,
            beforeCommit: () => null,
            validateDocument: () => null,
            release: () => undefined,
        };
        const matches = vi.spyOn(audioClipSlipOwner, 'matches').mockReturnValue(true);
        const captureCommitValidation = vi.spyOn(audioClipSlipOwner, 'captureCommitValidation').mockReturnValue(proof);
        const write = vi.spyOn(audioClipSlipOwner, 'write').mockReturnValue(true);
        try {
            const legacyAudioInverse = {
                type: 'slipClipContent' as const,
                payload: { clipId: 'c1', clipType: 'audio' as const, offset: 0 },
            };
            const replayContext = { actions: [legacyAudioInverse], actionIndex: 0, replaysRecordedHistory: true };

            expect(handleSlipClipContent.validate?.(legacyAudioInverse, replayContext)).toBe(false);
            expect(handleSlipClipContent.execute(legacyAudioInverse, replayContext)).toEqual({ status: 'conflict' });
            expect(write).not.toHaveBeenCalled();

            const guardedAudioReplay = {
                type: 'slipClipContent' as const,
                payload: { clipId: 'c1', clipType: 'audio' as const, offset: 0, expectedOffset: 0 },
            };
            const guardedReplayContext = {
                actions: [guardedAudioReplay],
                actionIndex: 0,
                replaysRecordedHistory: true,
            };

            expect(handleSlipClipContent.validate?.(guardedAudioReplay, guardedReplayContext)).toBe(false);
            expect(handleSlipClipContent.execute(guardedAudioReplay, guardedReplayContext)).toEqual({
                status: 'conflict',
            });
            expect(write).not.toHaveBeenCalled();
            expect(mocks.slipClipContent).not.toHaveBeenCalled();

            expect(
                handleSlipClipContent.validate?.(legacyAudioInverse, { actions: [legacyAudioInverse], actionIndex: 0 })
            ).toBe(true);
            expect(handleSlipClipContent.execute(legacyAudioInverse)).toEqual({
                status: 'written',
                commitValidation: proof,
            });
            expect(write).toHaveBeenCalledOnce();
        } finally {
            matches.mockRestore();
            captureCommitValidation.mockRestore();
            write.mockRestore();
        }
    });

    it('allows a guarded MIDI slip replay when expectedOffset matches live midiOffsetBeats', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                { id: 't1', clips: [ClipDummy.create({ id: 'cm', trackId: 't1', type: 'midi', midiOffsetBeats: 3 })] },
            ],
        });
        const guardedInverse = {
            type: 'slipClipContent' as const,
            payload: { clipId: 'cm', clipType: 'midi' as const, offset: 0, rowLiftBeats: -8, expectedOffset: 3 },
        };
        const replayContext = { actions: [guardedInverse], actionIndex: 0, replaysRecordedHistory: true };

        expect(handleSlipClipContent.validate?.(guardedInverse, replayContext)).toBe(true);
        mocks.slipClipContent.mockReturnValueOnce(true);
        expect(handleSlipClipContent.execute(guardedInverse, replayContext)).toEqual({ status: 'written' });
        expect(mocks.slipClipContent).toHaveBeenCalledWith('cm', 'midi', 0, -8, { restore: undefined }, undefined);
    });

    it('refuses a MIDI slip replay when expectedLoopOriginBeat diverges from live loopOriginBeat', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    clips: [
                        ClipDummy.create({
                            id: 'cm',
                            trackId: 't1',
                            type: 'midi',
                            midiOffsetBeats: 3,
                            loopOriginBeat: 5,
                        }),
                    ],
                },
            ],
        });
        const guardedInverse = {
            type: 'slipClipContent' as const,
            payload: {
                clipId: 'cm',
                clipType: 'midi' as const,
                offset: 0,
                rowLiftBeats: 0,
                expectedOffset: 3,
                loopOriginBeat: 8,
                expectedLoopOriginBeat: 7,
            },
        };
        const replayContext = { actions: [guardedInverse], actionIndex: 0, replaysRecordedHistory: true };

        expect(handleSlipClipContent.validate?.(guardedInverse, replayContext)).toBe(false);
        expect(handleSlipClipContent.execute(guardedInverse, replayContext)).toEqual({ status: 'conflict' });
        expect(mocks.slipClipContent).not.toHaveBeenCalled();
    });

    it('refuses to capture an audio slip carrying loopOriginBeat', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', clips: [ClipDummy.create({ id: 'c1', trackId: 't1', type: 'audio' })] }],
        });

        const desc = handleSlipClipContent.describe({
            type: 'slipClipContent',
            payload: { clipId: 'c1', clipType: 'audio', offset: 1, loopOriginBeat: 2 },
        });
        expect(desc.inverseAction).toBeNull();
    });

    it('refuses a forged MIDI slip carrying loopOriginBeat without rowLiftBeats', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', clips: [ClipDummy.create({ id: 'cm', trackId: 't1', type: 'midi' })] }],
        });
        const forged = {
            type: 'slipClipContent' as const,
            payload: { clipId: 'cm', clipType: 'midi' as const, offset: 1, loopOriginBeat: 2 },
        };
        expect(handleSlipClipContent.describe(forged).inverseAction).toBeNull();
        expect(handleSlipClipContent.validate?.(forged, { actions: [forged], actionIndex: 0 })).toBe(false);
        expect(handleSlipClipContent.execute(forged)).toEqual({ status: 'conflict' });
        expect(mocks.slipClipContent).not.toHaveBeenCalled();
    });

    it('normalizes non-finite stored loopOriginBeat to null when describing a MIDI slip', () => {
        for (const badOrigin of [Number.NaN, Number.POSITIVE_INFINITY]) {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [
                    {
                        id: 't1',
                        clips: [
                            ClipDummy.create({
                                id: 'cm',
                                trackId: 't1',
                                type: 'midi',
                                loopEnabled: true,
                                loopLength: 4,
                                loopOriginBeat: badOrigin,
                            }),
                        ],
                    },
                ],
            });
            const desc = handleSlipClipContent.describe({
                type: 'slipClipContent',
                payload: { clipId: 'cm', clipType: 'midi', offset: 1 },
            });
            expect(desc.inverseAction).toMatchObject({
                payload: { loopOriginBeat: null, expectedLoopOriginBeat: null },
            });
            expect(desc.redoAction).toMatchObject({
                payload: { expectedLoopOriginBeat: null },
            });
        }
    });

    it('reports conflict when a slip carrying only expectedLoopOriginBeat writes nothing', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    clips: [ClipDummy.create({ id: 'cm', trackId: 't1', type: 'midi', loopOriginBeat: 5 })],
                },
            ],
        });
        mocks.slipClipContent.mockReturnValueOnce(false);
        expect(
            handleSlipClipContent.execute({
                type: 'slipClipContent',
                payload: { clipId: 'cm', clipType: 'midi', offset: 1, expectedLoopOriginBeat: 5 },
            })
        ).toEqual({ status: 'conflict' });
    });
});
