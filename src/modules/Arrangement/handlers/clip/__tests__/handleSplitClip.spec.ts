import { describe, it, expect, vi, beforeEach } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Clip } from '../../../models/Track';
import { handleSplitClip } from '../handleSplitClip';

const mocks = vi.hoisted(() => ({
    getNextAppActionClipId: vi.fn(),
    prepareClipSplit: vi.fn(),
    splitClip: vi.fn(),
    captureClipSplitSource:
        vi.fn<typeof import('../../../useCases/clipEditing/captureClipSplitSource').captureClipSplitSource>(),
    getTrackStoreState: vi.fn<typeof import('../../../useCases/getTrackStoreState').getTrackStoreState>(),
    resolveZeroCrossingPosition:
        vi.fn<typeof import('../../../useCases/timelineInteractions/snapToZeroCrossing').resolveZeroCrossingPosition>(),
}));

vi.mock('../../../useCases/clip/getNextAppActionClipId', () => ({
    getNextAppActionClipId: mocks.getNextAppActionClipId,
}));

vi.mock('../../../useCases/clipEditing/prepareClipSplit', () => ({
    prepareClipSplit: mocks.prepareClipSplit,
}));

vi.mock('../../../useCases/clipEditing/splitClip', () => ({
    splitClip: mocks.splitClip,
}));

vi.mock('../../../useCases/clipEditing/captureClipSplitSource', () => ({
    captureClipSplitSource: mocks.captureClipSplitSource,
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

vi.mock('../../../useCases/timelineInteractions/snapToZeroCrossing', () => ({
    resolveZeroCrossingPosition: mocks.resolveZeroCrossingPosition,
}));

describe('handleSplitClip', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getNextAppActionClipId.mockReturnValue('right-clip');
        mocks.prepareClipSplit.mockReturnValue(null);
        mocks.splitClip.mockReturnValue('right-clip');
        mocks.captureClipSplitSource.mockReturnValue({
            validation: {
                documentId: 'root',
                beforeCommit: () => null,
                validateDocument: () => null,
                release: () => undefined,
            },
            captureWrittenState: () => true,
        });
        mocks.getTrackStoreState.mockReturnValue(null);
        mocks.resolveZeroCrossingPosition.mockImplementation((_clip, beat) => ({ beat }));
    });

    it('executes splitClip with the provided payload', () => {
        const result = handleSplitClip.execute({
            type: 'splitClip',
            payload: { clipId: 'c1', beat: 2.5 },
        });

        // The re-key holder rides the options object (#5048); without a prior
        // describe() there is no pending capture, so it carries undefined.
        expect(mocks.splitClip).toHaveBeenCalledWith('c1', 2.5, undefined, undefined, undefined, {
            reKeyedTakeLanes: undefined,
        });
        expect(result).toEqual({ status: 'written' });
    });

    it('returns no-write when the split is rejected', () => {
        mocks.splitClip.mockReturnValue(null);

        const result = handleSplitClip.execute({
            type: 'splitClip',
            payload: { clipId: 'c1', beat: 2.5 },
        });

        expect(result).toEqual({ status: 'no-write' });
    });

    it('prepares deterministic replay metadata and guarded inverse/redo actions', () => {
        const emptyMidi = {
            notes: { present: false, value: [] },
            controlChanges: { present: false, value: [] },
            pitchBends: { present: false, value: [] },
        };
        const leftClip: Clip = {
            id: 'c1',
            trackId: 't1',
            name: 'Intro',
            startBeat: 0,
            endBeat: 5,
            type: 'audio',
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#000000',
            locked: false,
            muted: false,
        };
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [TrackDummy.create({ id: 't1', clips: [leftClip] })],
            selectedTrackId: null,
        });
        const rightClip = { ...leftClip, id: 'right-clip', name: 'Intro (R)', startBeat: 2.5 };
        const previous = {
            trackId: 't1',
            leftClip,
            rightClip: null,
            rightClipIndex: 1,
            sourceMidi: emptyMidi,
            rightMidi: emptyMidi,
        };
        const next = {
            ...previous,
            leftClip: { ...leftClip, name: 'Intro (L)', endBeat: 2.5 },
            rightClip,
        };
        mocks.prepareClipSplit.mockReturnValue({
            adjustedMediaSplit: 2.5,
            previous,
            next,
            rightClipId: 'right-clip',
            targetNoteIds: ['note-right'],
        });
        const action: Extract<AppAction, { type: 'splitClip' }> = {
            type: 'splitClip',
            payload: { clipId: 'c1', beat: 2.5 },
        };

        const desc = handleSplitClip.describe(action);

        expect(action.payload).toEqual({
            clipId: 'c1',
            beat: 2.5,
            rightClipId: 'right-clip',
            targetNoteIds: ['note-right'],
            resolvedBeat: 2.5,
        });
        expect(desc).toMatchObject({
            label: 'Split clip "Intro" (c1) at beat 2.5',
            inverseAction: {
                type: 'restoreClipSplitState',
                payload: { clipId: 'c1', rightClipId: 'right-clip', expected: next, replacement: previous },
            },
            redoAction: {
                type: 'restoreClipSplitState',
                payload: { clipId: 'c1', rightClipId: 'right-clip', expected: previous, replacement: next },
            },
        });
        // The undo leg fills these arrays in place and the redo reads them, so
        // both payloads must carry the SAME instances or the legs disagree
        // (#4521, #5048).
        const inverse = desc.inverseAction as Extract<AppAction, { type: 'restoreClipSplitState' }>;
        const redo = desc.redoAction as Extract<AppAction, { type: 'restoreClipSplitState' }>;
        expect(inverse.payload.retiredTakeLanes).toEqual([]);
        expect(inverse.payload.retiredTakeLanes).toBe(redo.payload.retiredTakeLanes);
        expect(inverse.payload.splitSourceProof).toEqual({ changeHash: '', memberId: '' });
        expect(inverse.payload.splitSourceProof).toBe(redo.payload.splitSourceProof);
        expect(inverse.payload.reKeyedTakeLanes).toEqual([]);
        expect(inverse.payload.reKeyedTakeLanes).toBe(redo.payload.reKeyedTakeLanes);
    });

    it('describes the actual zero-crossing-adjusted split beat', async () => {
        const emptyMidi = {
            notes: { present: false, value: [] },
            controlChanges: { present: false, value: [] },
            pitchBends: { present: false, value: [] },
        };
        const sourceClip: Clip = {
            id: 'c1',
            trackId: 't1',
            name: 'Intro',
            startBeat: 0,
            endBeat: 8,
            type: 'audio',
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#000000',
            locked: false,
            muted: false,
        };
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [TrackDummy.create({ id: 't1', clips: [sourceClip] })],
            selectedTrackId: null,
        });
        mocks.resolveZeroCrossingPosition.mockReturnValue({ beat: 4.125 });
        mocks.prepareClipSplit.mockReturnValue({
            adjustedMediaSplit: 4.125,
            previous: {
                trackId: 't1',
                leftClip: sourceClip,
                rightClip: null,
                rightClipIndex: 1,
                sourceMidi: emptyMidi,
                rightMidi: emptyMidi,
            },
            next: {
                trackId: 't1',
                leftClip: { ...sourceClip, name: 'Intro (L)', endBeat: 4.125 },
                rightClip: { ...sourceClip, id: 'right-clip', name: 'Intro (R)', startBeat: 4.125 },
                rightClipIndex: 1,
                sourceMidi: emptyMidi,
                rightMidi: emptyMidi,
            },
            rightClipId: 'right-clip',
            targetNoteIds: [],
        });

        const action: Extract<AppAction, { type: 'splitClip' }> = {
            type: 'splitClip',
            payload: { clipId: 'c1', beat: 4 },
        };
        const description = handleSplitClip.describe(action);

        expect(mocks.resolveZeroCrossingPosition).toHaveBeenCalledWith(sourceClip, 4, expect.any(Object));
        expect(mocks.prepareClipSplit).toHaveBeenCalledWith(
            expect.objectContaining({ admittedSplitPosition: { beat: 4.125 } })
        );
        expect(description.label).toBe('Split clip "Intro" (c1) near requested beat 4 at beat 4.125');
        expect(action.payload.resolvedBeat).toBe(4.125);

        await handleSplitClip.execute(action);
        const reKeyedTakeLanes = (description.redoAction as Extract<AppAction, { type: 'restoreClipSplitState' }>)
            .payload.reKeyedTakeLanes;
        expect(mocks.prepareClipSplit).toHaveBeenCalledTimes(1);
        expect(mocks.splitClip).toHaveBeenCalledWith('c1', 4, 'right-clip', [], 4.125, {
            reKeyedTakeLanes,
            prepared: mocks.prepareClipSplit.mock.results[0]?.value,
        });
    });

    it('is undoable', () => {
        expect(handleSplitClip.undoable).toBe(true);
        expect(handleSplitClip.requiresAbortCompensation).toBe(false);
    });

    it('admitForwardDispatch refuses locked clips or frozen tracks and admits unlocked clips on unfrozen tracks', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                TrackDummy.create({
                    id: 't-open',
                    clips: [
                        ClipDummy.create({
                            id: 'open-clip',
                            trackId: 't-open',
                            startBeat: 0,
                            endBeat: 4,
                        }),
                        ClipDummy.create({
                            id: 'locked-clip',
                            trackId: 't-open',
                            startBeat: 4,
                            endBeat: 8,
                            locked: true,
                        }),
                    ],
                }),
                TrackDummy.create({
                    id: 't-frozen',
                    frozen: true,
                    clips: [
                        ClipDummy.create({
                            id: 'frozen-clip',
                            trackId: 't-frozen',
                            startBeat: 0,
                            endBeat: 4,
                        }),
                    ],
                }),
            ],
            selectedTrackId: null,
        });

        expect(
            handleSplitClip.admitForwardDispatch?.({ type: 'splitClip', payload: { clipId: 'locked-clip', beat: 6 } })
        ).toContain('locked');
        expect(
            handleSplitClip.admitForwardDispatch?.({ type: 'splitClip', payload: { clipId: 'frozen-clip', beat: 2 } })
        ).toContain('frozen');
        expect(
            handleSplitClip.admitForwardDispatch?.({ type: 'splitClip', payload: { clipId: 'open-clip', beat: 2 } })
        ).toBeNull();
    });

    it('validate and validationRefusalReason refuse locked clips and frozen tracks and admit unlocked clips', () => {
        const openClip = ClipDummy.create({
            id: 'open-clip',
            trackId: 't-open',
            startBeat: 0,
            endBeat: 4,
        });
        const lockedClip = ClipDummy.create({
            id: 'locked-clip',
            trackId: 't-open',
            startBeat: 4,
            endBeat: 8,
            locked: true,
        });
        const frozenClip = ClipDummy.create({
            id: 'frozen-clip',
            trackId: 't-frozen',
            startBeat: 0,
            endBeat: 4,
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                TrackDummy.create({ id: 't-open', clips: [openClip, lockedClip] }),
                TrackDummy.create({ id: 't-frozen', frozen: true, clips: [frozenClip] }),
            ],
            selectedTrackId: null,
        });

        const lockedAction: Extract<AppAction, { type: 'splitClip' }> = {
            type: 'splitClip',
            payload: { clipId: 'locked-clip', beat: 6 },
        };
        const lockedContext = { actions: [lockedAction], actionIndex: 0 };
        expect(handleSplitClip.validate?.(lockedAction, lockedContext)).toBe(false);
        expect(handleSplitClip.validationRefusalReason?.(lockedAction, lockedContext)).toContain('locked');

        const frozenAction: Extract<AppAction, { type: 'splitClip' }> = {
            type: 'splitClip',
            payload: { clipId: 'frozen-clip', beat: 2 },
        };
        const frozenContext = { actions: [frozenAction], actionIndex: 0 };
        expect(handleSplitClip.validate?.(frozenAction, frozenContext)).toBe(false);
        expect(handleSplitClip.validationRefusalReason?.(frozenAction, frozenContext)).toContain('frozen');

        const emptyMidi = {
            notes: { present: false, value: [] },
            controlChanges: { present: false, value: [] },
            pitchBends: { present: false, value: [] },
        };
        mocks.prepareClipSplit.mockReturnValueOnce({
            adjustedMediaSplit: 2,
            previous: {
                trackId: 't-open',
                leftClip: openClip,
                rightClip: null,
                rightClipIndex: 1,
                sourceMidi: emptyMidi,
                rightMidi: emptyMidi,
            },
            next: {
                trackId: 't-open',
                leftClip: { ...openClip, endBeat: 2 },
                rightClip: { ...openClip, id: 'right-clip', startBeat: 2 },
                rightClipIndex: 1,
                sourceMidi: emptyMidi,
                rightMidi: emptyMidi,
            },
            rightClipId: 'right-clip',
            targetNoteIds: [],
        });
        const openAction: Extract<AppAction, { type: 'splitClip' }> = {
            type: 'splitClip',
            payload: { clipId: 'open-clip', beat: 2 },
        };
        const openContext = { actions: [openAction], actionIndex: 0 };
        expect(handleSplitClip.validate?.(openAction, openContext)).toBe(true);
        expect(handleSplitClip.validationRefusalReason?.(openAction, openContext)).toBeNull();
    });
});
