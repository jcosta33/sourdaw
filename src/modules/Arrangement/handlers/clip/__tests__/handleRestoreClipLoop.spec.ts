import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: vi.fn(),
}));

vi.mock('../../../useCases/clipLoop/setClipLoop', () => ({
    setClipLoop: vi.fn(),
}));

vi.mock('../../toHandlerExecutionResult', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../toHandlerExecutionResult')>()),
    toHandlerExecutionResult: vi.fn((didWrite: boolean) => (didWrite ? { status: 'written' } : { status: 'no-write' })),
}));

import { setClipLoop } from '../../../useCases/clipLoop/setClipLoop';
import { getTrackStoreState } from '../../../useCases/getTrackStoreState';
import { handleRestoreClipLoop } from '../handleRestoreClipLoop';

const mockedGetState = vi.mocked(getTrackStoreState);
const mockedSetLoop = vi.mocked(setClipLoop);

function setClip(clip: Record<string, unknown> | null) {
    if (clip === null) {
        mockedGetState.mockReturnValue(null);
    } else {
        mockedGetState.mockReturnValue({ tracks: [{ id: 't1', clips: [clip] }] } as never);
    }
}

beforeEach(() => {
    vi.clearAllMocks();
});

describe('handleRestoreClipLoop — execute', () => {
    it('writes when expected matches current', () => {
        setClip({ id: 'c1', loopEnabled: true });
        mockedSetLoop.mockReturnValue(true);
        const result = handleRestoreClipLoop.execute({
            type: 'restoreClipLoop',
            payload: {
                clipId: 'c1',
                expected: { present: true, enabled: true },
                replacement: { present: true, enabled: false },
            },
        });
        expect(result).toEqual({ status: 'written' });
        // The restore leg forwards the payload's anchor as the third argument
        // (#5198); a keyless replacement payload forwards the absent anchor —
        // the legacy-restoration form.
        expect(mockedSetLoop).toHaveBeenCalledWith('c1', false, undefined, 'unchanged');
    });

    it('returns conflict when expected does not match', () => {
        setClip({ id: 'c1', loopEnabled: false });
        const result = handleRestoreClipLoop.execute({
            type: 'restoreClipLoop',
            payload: {
                clipId: 'c1',
                expected: { present: true, enabled: true },
                replacement: { present: true, enabled: false },
            },
        });
        expect(result).toEqual({ status: 'conflict' });
        expect(mockedSetLoop).not.toHaveBeenCalled();
    });

    it('returns conflict when clip not found', () => {
        setClip(null);
        const result = handleRestoreClipLoop.execute({
            type: 'restoreClipLoop',
            payload: {
                clipId: 'missing',
                expected: { present: false, enabled: false },
                replacement: { present: true, enabled: true },
            },
        });
        expect(result).toEqual({ status: 'conflict' });
    });

    it('passes undefined when replacement.present is false', async () => {
        setClip({ id: 'c1', loopEnabled: undefined });
        mockedSetLoop.mockReturnValue(true);
        await handleRestoreClipLoop.execute({
            type: 'restoreClipLoop',
            payload: {
                clipId: 'c1',
                expected: { present: false, enabled: false },
                replacement: { present: false, enabled: false },
            },
        });
        expect(mockedSetLoop).toHaveBeenCalledWith('c1', undefined, undefined, 'unchanged');
    });

    it('returns conflict instead of no-write when setClipLoop returns false', () => {
        setClip({ id: 'c1', loopEnabled: true });
        mockedSetLoop.mockReturnValue(false);

        const result = handleRestoreClipLoop.execute({
            type: 'restoreClipLoop',
            payload: {
                clipId: 'c1',
                expected: { present: true, enabled: true },
                replacement: { present: true, enabled: false },
            },
        });

        expect(result).toEqual({ status: 'conflict' });
    });
});

describe('handleRestoreClipLoop — isNoop', () => {
    it('returns false when clip not found', () => {
        setClip(null);
        expect(
            handleRestoreClipLoop.isNoop!({
                type: 'restoreClipLoop',
                payload: {
                    clipId: 'c1',
                    expected: { present: true, enabled: true },
                    replacement: { present: true, enabled: true },
                },
            })
        ).toBe(false);
    });

    it('returns true when replacement matches current', () => {
        setClip({ id: 'c1', loopEnabled: true });
        expect(
            handleRestoreClipLoop.isNoop!({
                type: 'restoreClipLoop',
                payload: {
                    clipId: 'c1',
                    expected: { present: true, enabled: true },
                    replacement: { present: true, enabled: true },
                },
            })
        ).toBe(true);
    });

    it('returns false when replacement differs', () => {
        setClip({ id: 'c1', loopEnabled: false });
        expect(
            handleRestoreClipLoop.isNoop!({
                type: 'restoreClipLoop',
                payload: {
                    clipId: 'c1',
                    expected: { present: true, enabled: false },
                    replacement: { present: true, enabled: true },
                },
            })
        ).toBe(false);
    });

    it('returns false when a recorded replacement loop length differs from the clip', () => {
        setClip({ id: 'c1', loopEnabled: true, loopLength: 4 });
        expect(
            handleRestoreClipLoop.isNoop!({
                type: 'restoreClipLoop',
                payload: {
                    clipId: 'c1',
                    expected: { present: true, enabled: true, loopLength: 4 },
                    replacement: { present: true, enabled: true, loopLength: 8 },
                },
            })
        ).toBe(false);
    });

    it('returns false when expected diverges from live clip even if replacement matches live loop state', () => {
        setClip({ id: 'c1', loopEnabled: false });
        const action = {
            type: 'restoreClipLoop' as const,
            payload: {
                clipId: 'c1',
                expected: { present: true, enabled: true },
                replacement: { present: true, enabled: false },
            },
        };

        expect(handleRestoreClipLoop.isNoop?.(action)).toBe(false);
        expect(handleRestoreClipLoop.execute(action)).toEqual({ status: 'conflict' });
    });

    it('returns false when replacement loopOriginBeat differs from live clip loopOriginBeat', () => {
        setClip({ id: 'c1', loopEnabled: true, loopOriginBeat: 8 });
        expect(
            handleRestoreClipLoop.isNoop?.({
                type: 'restoreClipLoop',
                payload: {
                    clipId: 'c1',
                    expected: { present: true, enabled: true },
                    replacement: { present: true, enabled: true, loopOriginBeat: 4 },
                },
            })
        ).toBe(false);
    });

    it('returns true only when the clip holds the recorded replacement loop length', () => {
        setClip({ id: 'c1', loopEnabled: true, loopLength: 8 });
        expect(
            handleRestoreClipLoop.isNoop!({
                type: 'restoreClipLoop',
                payload: {
                    clipId: 'c1',
                    expected: { present: true, enabled: true, loopLength: 4 },
                    replacement: { present: true, enabled: true, loopLength: 8 },
                },
            })
        ).toBe(true);

        setClip({ id: 'c1', loopEnabled: true });
        expect(
            handleRestoreClipLoop.isNoop!({
                type: 'restoreClipLoop',
                payload: {
                    clipId: 'c1',
                    expected: { present: true, enabled: true, loopLength: 8 },
                    replacement: { present: true, enabled: true, loopLength: null },
                },
            })
        ).toBe(true);
    });

    it('conflicts without writing when the captured expected loopOriginBeat differs from the live anchor', () => {
        setClip({ id: 'c1', loopEnabled: true, loopOriginBeat: 8 });
        mockedSetLoop.mockReturnValue(true);
        const action = {
            type: 'restoreClipLoop' as const,
            payload: {
                clipId: 'c1',
                expected: { present: true, enabled: true, loopOriginBeat: 4 },
                replacement: { present: true, enabled: true, loopOriginBeat: 4 },
            },
        };

        expect(handleRestoreClipLoop.isNoop?.(action)).toBe(false);
        expect(handleRestoreClipLoop.execute(action)).toEqual({ status: 'conflict' });
        expect(mockedSetLoop).not.toHaveBeenCalled();
    });

    it('does not report noop when the live anchor matches the replacement but not the expected anchor', () => {
        setClip({ id: 'c1', loopEnabled: true, loopOriginBeat: 4 });
        mockedSetLoop.mockReturnValue(true);
        const action = {
            type: 'restoreClipLoop' as const,
            payload: {
                clipId: 'c1',
                expected: { present: true, enabled: true, loopOriginBeat: 8 },
                replacement: { present: true, enabled: true, loopOriginBeat: 4 },
            },
        };

        expect(handleRestoreClipLoop.isNoop?.(action)).toBe(false);
        expect(handleRestoreClipLoop.execute(action)).toEqual({ status: 'conflict' });
        expect(mockedSetLoop).not.toHaveBeenCalled();
    });
});

describe('handleRestoreClipLoop — describe', () => {
    it('returns label with null inverse', () => {
        const result = handleRestoreClipLoop.describe({
            type: 'restoreClipLoop',
            payload: {
                clipId: 'c1',
                expected: { present: true, enabled: true },
                replacement: { present: true, enabled: false },
            },
        });
        expect(result.label).toBe('Restore clip loop state');
        expect(result.inverseAction).toBeNull();
    });
});
