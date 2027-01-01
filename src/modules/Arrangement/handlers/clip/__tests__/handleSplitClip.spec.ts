import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { LEGACY_MIDI_PROBABILITY_SEED, midiStore } from '#/modules/MIDI/stores';
import { defaultTransportState, timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';
import { type AppAction } from '#/utils/handlerContract';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Clip } from '../../../models/Track';
import { handleSplitClip } from '../handleSplitClip';

const mocks = vi.hoisted(() => ({
    preferences: { snapToZeroCrossing: true },
    getNextAppActionClipId: vi.fn(),
    prepareClipSplit: vi.fn(),
    splitClip: vi.fn(),
    captureClipSplitSource:
        vi.fn<typeof import('../../../useCases/clipEditing/captureClipSplitSource').captureClipSplitSource>(),
    getTrackStoreState: vi.fn<typeof import('../../../useCases/getTrackStoreState').getTrackStoreState>(),
    resolveZeroCrossingPosition:
        vi.fn<typeof import('../../../useCases/timelineInteractions/snapToZeroCrossing').resolveZeroCrossingPosition>(),
}));

vi.mock('#/modules/Preferences/stores', () => ({ preferencesStore: { value: mocks.preferences } }));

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
    const initialTransport = transportStore.value;
    const initialTimeSignatureMap = timeSignatureMapStore.value;

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.preferences.snapToZeroCrossing = true;
        transportStore.set(defaultTransportState);
        timeSignatureMapStore.set({ changes: [] });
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

    afterEach(() => {
        transportStore.set(initialTransport);
        timeSignatureMapStore.set(initialTimeSignatureMap);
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
            label: 'Split clip "Intro" at 1.3.3',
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
        expect(description.label).toBe('Split clip "Intro" at 2.1.1');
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

    it('admits the requested position when zero-crossing snapping is disabled', () => {
        mocks.preferences.snapToZeroCrossing = false;
        const sourceClip = ClipDummy.create({ id: 'c1', trackId: 't1', startBeat: 0, endBeat: 8 });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [TrackDummy.create({ id: 't1', clips: [sourceClip] })],
            selectedTrackId: null,
        });
        mocks.prepareClipSplit.mockReturnValue(null);

        handleSplitClip.describe({ type: 'splitClip', payload: { clipId: 'c1', beat: 4 } });

        expect(mocks.resolveZeroCrossingPosition).not.toHaveBeenCalled();
        expect(mocks.prepareClipSplit).toHaveBeenCalledWith(
            expect.objectContaining({ admittedSplitPosition: { beat: 4 } })
        );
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

    it('formats a zero-crossing-adjusted audio split label without internal clip ID or raw float beat', () => {
        const emptyMidi = {
            notes: { present: false, value: [] },
            controlChanges: { present: false, value: [] },
            pitchBends: { present: false, value: [] },
        };
        const clipId = 'clip-command-12345678-aaaa-bbbb-cccc-1234567890ab';
        const sourceClip: Clip = {
            id: clipId,
            trackId: 't1',
            name: 'Night-Ferry',
            startBeat: 0,
            endBeat: 32,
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
        mocks.resolveZeroCrossingPosition.mockReturnValue({ beat: 16.000499999999995 });
        mocks.prepareClipSplit.mockReturnValue({
            adjustedMediaSplit: 16.000499999999995,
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
                leftClip: { ...sourceClip, name: 'Night-Ferry (L)', endBeat: 16.000499999999995 },
                rightClip: { ...sourceClip, id: 'right-clip', name: 'Night-Ferry (R)', startBeat: 16.000499999999995 },
                rightClipIndex: 1,
                sourceMidi: emptyMidi,
                rightMidi: emptyMidi,
            },
            rightClipId: 'right-clip',
            targetNoteIds: [],
        });

        const description = handleSplitClip.describe({
            type: 'splitClip',
            payload: { clipId, beat: 16 },
        });

        expect(description.label).toBe('Split clip "Night-Ferry" at 5.1.1');
        expect(description.label).not.toContain(clipId);
        expect(description.label).not.toContain('near requested beat');
        expect(description.label).not.toContain('16.000499999999995');
    });

    it('formats the split label using the active time signature meter', () => {
        const emptyMidi = {
            notes: { present: false, value: [] },
            controlChanges: { present: false, value: [] },
            pitchBends: { present: false, value: [] },
        };
        transportStore.set({
            ...defaultTransportState,
            timeSignatureNumerator: 3,
            timeSignatureDenominator: 4,
        });
        const sourceClip: Clip = {
            id: 'c-3-4',
            trackId: 't1',
            name: 'Waltz',
            startBeat: 0,
            endBeat: 16,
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
        mocks.prepareClipSplit.mockReturnValue({
            adjustedMediaSplit: 9,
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
                leftClip: { ...sourceClip, name: 'Waltz (L)', endBeat: 9 },
                rightClip: { ...sourceClip, id: 'right-clip', name: 'Waltz (R)', startBeat: 9 },
                rightClipIndex: 1,
                sourceMidi: emptyMidi,
                rightMidi: emptyMidi,
            },
            rightClipId: 'right-clip',
            targetNoteIds: [],
        });

        const description = handleSplitClip.describe({
            type: 'splitClip',
            payload: { clipId: 'c-3-4', beat: 9 },
        });

        expect(description.label).toBe('Split clip "Waltz" at 4.1.1');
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
