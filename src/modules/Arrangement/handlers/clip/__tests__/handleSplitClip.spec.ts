import { describe, it, expect, vi, beforeEach } from 'vitest';

import { LEGACY_MIDI_PROBABILITY_SEED, midiStore } from '#/modules/MIDI/stores';
import { type AppAction } from '#/utils/handlerContract';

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

    it('is undoable and reports conflicts', () => {
        expect(handleSplitClip.undoable).toBe(true);
        expect(handleSplitClip.requiresAbortCompensation).toBe(false);
        expect(handleSplitClip.canReportConflict).toBe(true);
    });

    it('refuses execute with conflict when a described MIDI clip diverges before execute', () => {
        const emptyMidi = {
            notes: { present: false, value: [] },
            controlChanges: { present: false, value: [] },
            pitchBends: { present: false, value: [] },
        };
        const leftClip: Clip = {
            id: 'c-midi',
            trackId: 't1',
            name: 'Keys',
            startBeat: 0,
            endBeat: 8,
            type: 'midi',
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
        mocks.prepareClipSplit.mockReturnValue({
            adjustedMediaSplit: 4,
            previous: {
                trackId: 't1',
                leftClip,
                rightClip: null,
                rightClipIndex: 1,
                sourceMidi: emptyMidi,
                rightMidi: emptyMidi,
            },
            next: {
                trackId: 't1',
                leftClip: { ...leftClip, name: 'Keys (L)', endBeat: 4 },
                rightClip: { ...leftClip, id: 'right-clip', name: 'Keys (R)', startBeat: 4 },
                rightClipIndex: 1,
                sourceMidi: emptyMidi,
                rightMidi: emptyMidi,
            },
            rightClipId: 'right-clip',
            targetNoteIds: [],
        });

        const action: Extract<AppAction, { type: 'splitClip' }> = {
            type: 'splitClip',
            payload: { clipId: 'c-midi', beat: 4 },
        };
        handleSplitClip.describe(action);
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [TrackDummy.create({ id: 't1', clips: [{ ...leftClip, name: 'Peer Renamed' }] })],
            selectedTrackId: null,
        });

        expect(handleSplitClip.execute(action)).toEqual({ status: 'conflict' });
        expect(mocks.splitClip).not.toHaveBeenCalled();
    });

    it('refuses execute with conflict when MIDI notes diverge before execute', () => {
        const originalNotes = [{ id: 'n1', pitch: 60, startBeat: 0, duration: 2, velocity: 100 }];
        const sourceMidi = {
            notes: { present: true as const, value: originalNotes },
            controlChanges: { present: false as const, value: [] },
            pitchBends: { present: false as const, value: [] },
        };
        const emptyMidi = {
            notes: { present: false as const, value: [] },
            controlChanges: { present: false as const, value: [] },
            pitchBends: { present: false as const, value: [] },
        };
        const leftClip: Clip = {
            id: 'c-midi-notes',
            trackId: 't1',
            name: 'Keys',
            startBeat: 0,
            endBeat: 8,
            type: 'midi',
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#000000',
            locked: false,
            muted: false,
        };
        try {
            midiStore.set({
                probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
                notesByClipId: { 'c-midi-notes': originalNotes },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [TrackDummy.create({ id: 't1', clips: [leftClip] })],
                selectedTrackId: null,
            });
            mocks.prepareClipSplit.mockReturnValue({
                adjustedMediaSplit: 4,
                previous: {
                    trackId: 't1',
                    leftClip,
                    rightClip: null,
                    rightClipIndex: 1,
                    sourceMidi,
                    rightMidi: emptyMidi,
                },
                next: {
                    trackId: 't1',
                    leftClip: { ...leftClip, name: 'Keys (L)', endBeat: 4 },
                    rightClip: { ...leftClip, id: 'right-clip', name: 'Keys (R)', startBeat: 4 },
                    rightClipIndex: 1,
                    sourceMidi,
                    rightMidi: emptyMidi,
                },
                rightClipId: 'right-clip',
                targetNoteIds: [],
            });

            const action: Extract<AppAction, { type: 'splitClip' }> = {
                type: 'splitClip',
                payload: { clipId: 'c-midi-notes', beat: 4 },
            };
            handleSplitClip.describe(action);

            midiStore.set({
                probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
                notesByClipId: { 'c-midi-notes': [{ id: 'peer', pitch: 67, startBeat: 0, duration: 1, velocity: 90 }] },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
            expect(handleSplitClip.execute(action)).toEqual({ status: 'conflict' });
            expect(mocks.splitClip).not.toHaveBeenCalled();
        } finally {
            midiStore.set({
                probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
                notesByClipId: {},
                ccByClipId: {},
                pitchBendByClipId: {},
            });
        }
    });
});
