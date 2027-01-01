import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: vi.fn(),
}));

vi.mock('../../../useCases/clipEditing/restoreCrossfadeClips', () => ({
    restoreCrossfadeClips: vi.fn(),
}));

vi.mock('../../toHandlerExecutionResult', () => ({
    toHandlerExecutionResult: vi.fn((didWrite: boolean) => (didWrite ? { status: 'written' } : { status: 'no-write' })),
}));

import { restoreCrossfadeClips } from '../../../useCases/clipEditing/restoreCrossfadeClips';
import { getTrackStoreState } from '../../../useCases/getTrackStoreState';
import { handleRestoreCrossfadeClips } from '../handleRestoreCrossfadeClips';

const mockedGetState = vi.mocked(getTrackStoreState);
const mockedRestore = vi.mocked(restoreCrossfadeClips);

function makeClip(id: string, overrides: Record<string, unknown> = {}) {
    return { id, endBeat: 4, startBeat: 0, fadeInBeats: 0, fadeOutBeats: 0, locked: false, ...overrides };
}

function setClips(clips: Record<string, unknown>[] | null) {
    if (clips === null) {
        mockedGetState.mockReturnValue(null);
    } else {
        mockedGetState.mockReturnValue({ tracks: [{ id: 't1', clips }] } as never);
    }
}

const matchingExpected = {
    clipAEndBeat: 4,
    clipAFadeOutBeats: 0,
    clipBStartBeat: 0,
    clipBFadeInBeats: 0,
};

beforeEach(() => {
    vi.clearAllMocks();
});

describe('handleRestoreCrossfadeClips — execute', () => {
    it('writes when both clips found and expected matches', () => {
        setClips([makeClip('a'), makeClip('b')]);
        mockedRestore.mockReturnValue(true);
        const result = handleRestoreCrossfadeClips.execute({
            type: 'restoreCrossfadeClips',
            payload: {
                clipAId: 'a',
                clipBId: 'b',
                expected: matchingExpected,
                replacement: matchingExpected,
            },
        });
        expect(result).toEqual({ status: 'written' });
        expect(mockedRestore).toHaveBeenCalledTimes(1);
    });

    it('returns conflict when clipA not found', () => {
        setClips([makeClip('b')]);
        const result = handleRestoreCrossfadeClips.execute({
            type: 'restoreCrossfadeClips',
            payload: { clipAId: 'a', clipBId: 'b', expected: matchingExpected, replacement: matchingExpected },
        });
        expect(result).toEqual({ status: 'conflict' });
        expect(mockedRestore).not.toHaveBeenCalled();
    });

    it('returns conflict when clipA is locked', () => {
        setClips([makeClip('a', { locked: true }), makeClip('b')]);
        const result = handleRestoreCrossfadeClips.execute({
            type: 'restoreCrossfadeClips',
            payload: { clipAId: 'a', clipBId: 'b', expected: matchingExpected, replacement: matchingExpected },
        });
        expect(result).toEqual({ status: 'conflict' });
    });

    it('returns conflict when expected snapshot does not match current', () => {
        setClips([makeClip('a', { endBeat: 8 }), makeClip('b')]);
        const result = handleRestoreCrossfadeClips.execute({
            type: 'restoreCrossfadeClips',
            payload: {
                clipAId: 'a',
                clipBId: 'b',
                expected: matchingExpected,
                replacement: matchingExpected,
            },
        });
        expect(result).toEqual({ status: 'conflict' });
    });

    it('returns conflict when expected clipBAudioOffsetBeats does not match current clip audioOffsetBeats', () => {
        setClips([makeClip('a'), makeClip('b', { audioOffsetBeats: 2 })]);
        const result = handleRestoreCrossfadeClips.execute({
            type: 'restoreCrossfadeClips',
            payload: {
                clipAId: 'a',
                clipBId: 'b',
                expected: { ...matchingExpected, clipBAudioOffsetBeats: 1.5 },
                replacement: matchingExpected,
            },
        });
        expect(result).toEqual({ status: 'conflict' });
        expect(mockedRestore).not.toHaveBeenCalled();
    });

    it('writes when expected matches current clip state including clipBAudioOffsetBeats', () => {
        setClips([makeClip('a'), makeClip('b', { audioOffsetBeats: 2 })]);
        mockedRestore.mockReturnValue(true);
        const result = handleRestoreCrossfadeClips.execute({
            type: 'restoreCrossfadeClips',
            payload: {
                clipAId: 'a',
                clipBId: 'b',
                expected: { ...matchingExpected, clipBAudioOffsetBeats: 2 },
                replacement: { ...matchingExpected, clipBAudioOffsetBeats: 1.5 },
            },
        });
        expect(result).toEqual({ status: 'written' });
        expect(mockedRestore).toHaveBeenCalledWith({
            clipAId: 'a',
            clipBId: 'b',
            replacement: { ...matchingExpected, clipBAudioOffsetBeats: 1.5 },
        });
    });

    it('returns conflict when expected clipBMidiOffsetBeats does not match current clip midiOffsetBeats', () => {
        setClips([makeClip('a'), makeClip('b', { midiOffsetBeats: 2 })]);
        const result = handleRestoreCrossfadeClips.execute({
            type: 'restoreCrossfadeClips',
            payload: {
                clipAId: 'a',
                clipBId: 'b',
                expected: { ...matchingExpected, clipBMidiOffsetBeats: 1.5 },
                replacement: matchingExpected,
            },
        });
        expect(result).toEqual({ status: 'conflict' });
        expect(mockedRestore).not.toHaveBeenCalled();
    });

    it('writes when expected matches current clip state including clipBMidiOffsetBeats', () => {
        setClips([makeClip('a'), makeClip('b', { midiOffsetBeats: 2 })]);
        mockedRestore.mockReturnValue(true);
        const result = handleRestoreCrossfadeClips.execute({
            type: 'restoreCrossfadeClips',
            payload: {
                clipAId: 'a',
                clipBId: 'b',
                expected: { ...matchingExpected, clipBMidiOffsetBeats: 2 },
                replacement: { ...matchingExpected, clipBMidiOffsetBeats: 1.5 },
            },
        });
        expect(result).toEqual({ status: 'written' });
        expect(mockedRestore).toHaveBeenCalledWith({
            clipAId: 'a',
            clipBId: 'b',
            replacement: { ...matchingExpected, clipBMidiOffsetBeats: 1.5 },
        });
    });
});

describe('handleRestoreCrossfadeClips — isNoop', () => {
    it('returns false when clips not found', () => {
        setClips([]);
        expect(
            handleRestoreCrossfadeClips.isNoop!({
                type: 'restoreCrossfadeClips',
                payload: { clipAId: 'a', clipBId: 'b', expected: matchingExpected, replacement: matchingExpected },
            })
        ).toBe(false);
    });

    it('returns true when replacement already matches current state', () => {
        setClips([makeClip('a'), makeClip('b')]);
        expect(
            handleRestoreCrossfadeClips.isNoop!({
                type: 'restoreCrossfadeClips',
                payload: { clipAId: 'a', clipBId: 'b', expected: matchingExpected, replacement: matchingExpected },
            })
        ).toBe(true);
    });

    it('returns false when replacement differs from current', () => {
        setClips([makeClip('a', { endBeat: 8 }), makeClip('b')]);
        expect(
            handleRestoreCrossfadeClips.isNoop!({
                type: 'restoreCrossfadeClips',
                payload: { clipAId: 'a', clipBId: 'b', expected: matchingExpected, replacement: matchingExpected },
            })
        ).toBe(false);
    });

    it('returns true when replacement matches current state including audioOffsetBeats', () => {
        setClips([makeClip('a'), makeClip('b', { audioOffsetBeats: 2 })]);
        expect(
            handleRestoreCrossfadeClips.isNoop!({
                type: 'restoreCrossfadeClips',
                payload: {
                    clipAId: 'a',
                    clipBId: 'b',
                    expected: { ...matchingExpected, clipBAudioOffsetBeats: 2 },
                    replacement: { ...matchingExpected, clipBAudioOffsetBeats: 2 },
                },
            })
        ).toBe(true);
    });

    it('returns false when replacement differs from current state only in audioOffsetBeats', () => {
        setClips([makeClip('a'), makeClip('b', { audioOffsetBeats: 2 })]);
        expect(
            handleRestoreCrossfadeClips.isNoop!({
                type: 'restoreCrossfadeClips',
                payload: {
                    clipAId: 'a',
                    clipBId: 'b',
                    expected: { ...matchingExpected, clipBAudioOffsetBeats: 2 },
                    replacement: { ...matchingExpected, clipBAudioOffsetBeats: 1.5 },
                },
            })
        ).toBe(false);
    });

    it('returns true when replacement matches current state including midiOffsetBeats', () => {
        setClips([makeClip('a'), makeClip('b', { midiOffsetBeats: 2 })]);
        expect(
            handleRestoreCrossfadeClips.isNoop!({
                type: 'restoreCrossfadeClips',
                payload: {
                    clipAId: 'a',
                    clipBId: 'b',
                    expected: { ...matchingExpected, clipBMidiOffsetBeats: 2 },
                    replacement: { ...matchingExpected, clipBMidiOffsetBeats: 2 },
                },
            })
        ).toBe(true);
    });

    it('returns false when replacement differs from current state only in midiOffsetBeats', () => {
        setClips([makeClip('a'), makeClip('b', { midiOffsetBeats: 2 })]);
        expect(
            handleRestoreCrossfadeClips.isNoop!({
                type: 'restoreCrossfadeClips',
                payload: {
                    clipAId: 'a',
                    clipBId: 'b',
                    expected: { ...matchingExpected, clipBMidiOffsetBeats: 2 },
                    replacement: { ...matchingExpected, clipBMidiOffsetBeats: 1.5 },
                },
            })
        ).toBe(false);
    });
});

describe('handleRestoreCrossfadeClips — canonical clip B clock guard', () => {
    const clock = { audioOffsetSeconds: 1.625, audioUnwrappedOffsetSeconds: 2.125 };

    it('returns conflict when clip B source clock moved since the capture', () => {
        setClips([makeClip('a'), makeClip('b', { audioOffsetSeconds: 1.5, audioUnwrappedOffsetSeconds: 2.125 })]);
        const result = handleRestoreCrossfadeClips.execute({
            type: 'restoreCrossfadeClips',
            payload: {
                clipAId: 'a',
                clipBId: 'b',
                expected: { ...matchingExpected, clipBAudioSource: clock },
                replacement: matchingExpected,
            },
        });
        expect(result).toEqual({ status: 'conflict' });
        expect(mockedRestore).not.toHaveBeenCalled();
    });

    it.each([
        'audioOffsetSeconds',
        'audioUnwrappedOffsetSeconds',
        'audioLoopStartSeconds',
        'audioLoopPassEntrySeconds',
        'audioLoopPassOriginBeat',
    ] as const)('returns conflict when live clip B differs from the capture only in %s', (field) => {
        const captured = {
            audioOffsetSeconds: 2,
            audioUnwrappedOffsetSeconds: 1.5,
            audioLoopStartSeconds: 0.5,
            audioLoopPassEntrySeconds: 1,
            audioLoopPassOriginBeat: 3,
        };
        setClips([makeClip('a'), makeClip('b', { ...captured, [field]: captured[field] + 0.25 })]);
        const result = handleRestoreCrossfadeClips.execute({
            type: 'restoreCrossfadeClips',
            payload: {
                clipAId: 'a',
                clipBId: 'b',
                expected: { ...matchingExpected, clipBAudioSource: captured },
                replacement: matchingExpected,
            },
        });
        expect(result).toEqual({ status: 'conflict' });
        expect(mockedRestore).not.toHaveBeenCalled();
    });

    it('writes when clip B source clock still matches the capture', () => {
        setClips([makeClip('a'), makeClip('b', clock)]);
        mockedRestore.mockReturnValue(true);
        const result = handleRestoreCrossfadeClips.execute({
            type: 'restoreCrossfadeClips',
            payload: {
                clipAId: 'a',
                clipBId: 'b',
                expected: { ...matchingExpected, clipBAudioSource: clock },
                replacement: { ...matchingExpected, clipBAudioSource: { audioOffsetSeconds: 2 } },
            },
        });
        expect(result).toEqual({ status: 'written' });
    });

    it('accepts a legacy capture without a clock whatever clip B carries', () => {
        setClips([makeClip('a'), makeClip('b', clock)]);
        mockedRestore.mockReturnValue(true);
        const result = handleRestoreCrossfadeClips.execute({
            type: 'restoreCrossfadeClips',
            payload: { clipAId: 'a', clipBId: 'b', expected: matchingExpected, replacement: matchingExpected },
        });
        expect(result).toEqual({ status: 'written' });
    });
});

describe('handleRestoreCrossfadeClips — describe', () => {
    it('returns label with null inverse', () => {
        const result = handleRestoreCrossfadeClips.describe({
            type: 'restoreCrossfadeClips',
            payload: { clipAId: 'a', clipBId: 'b', expected: matchingExpected, replacement: matchingExpected },
        });
        expect(result.label).toBe('Restore crossfade clips');
        expect(result.inverseAction).toBeNull();
    });

    it('reports conflicts, reapplies after divergence, and refuses frozen tracks on validate and execute', () => {
        const action = {
            type: 'restoreCrossfadeClips' as const,
            payload: { clipAId: 'a', clipBId: 'b', expected: matchingExpected, replacement: matchingExpected },
        };
        expect(handleRestoreCrossfadeClips.canReportConflict).toBe(true);
        expect(handleRestoreCrossfadeClips.canReapplyAfterDivergence?.(action)).toBe(true);

        mockedGetState.mockReturnValue({
            tracks: [{ id: 't1', frozen: true, clips: [makeClip('a'), makeClip('b')] }],
        } as never);
        expect(handleRestoreCrossfadeClips.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(false);
        expect(handleRestoreCrossfadeClips.execute(action)).toEqual({ status: 'conflict' });
        expect(mockedRestore).not.toHaveBeenCalled();
    });

    it('returns no-write only when restoreCrossfadeClips returns false and replacement already matches', () => {
        const replacement = { clipAEndBeat: 5, clipAFadeOutBeats: 0, clipBStartBeat: 0, clipBFadeInBeats: 0 };
        setClips([makeClip('a'), makeClip('b')]);
        mockedRestore.mockReturnValue(false);

        expect(
            handleRestoreCrossfadeClips.execute({
                type: 'restoreCrossfadeClips',
                payload: { clipAId: 'a', clipBId: 'b', expected: matchingExpected, replacement },
            })
        ).toEqual({ status: 'conflict' });

        expect(
            handleRestoreCrossfadeClips.execute({
                type: 'restoreCrossfadeClips',
                payload: { clipAId: 'a', clipBId: 'b', expected: matchingExpected, replacement: matchingExpected },
            })
        ).toEqual({ status: 'no-write' });
    });
});
