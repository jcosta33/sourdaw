import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: vi.fn(),
}));

vi.mock('../../../useCases/toggleTrackState/restoreTrackSoloStates', () => ({
    restoreTrackSoloStates: vi.fn(),
}));

vi.mock('../toSoloStateExecutionResult', () => ({
    toSoloStateExecutionResult: vi.fn((changed: boolean) => (changed ? { status: 'written' } : { status: 'no-write' })),
}));

import { getTrackStoreState } from '../../../useCases/getTrackStoreState';
import { restoreTrackSoloStates } from '../../../useCases/toggleTrackState/restoreTrackSoloStates';
import { handleRestoreTrackSoloStates } from '../restoreTrackSoloStates';

const mockedGetState = vi.mocked(getTrackStoreState);
const mockedRestore = vi.mocked(restoreTrackSoloStates);

function setTracks(tracks: Array<{ id: string; soloed: boolean }> | null) {
    if (tracks === null) {
        mockedGetState.mockReturnValue(null);
    } else {
        mockedGetState.mockReturnValue({ tracks } as never);
    }
}

beforeEach(() => {
    vi.clearAllMocks();
    mockedRestore.mockReturnValue(true);
});

describe('handleRestoreTrackSoloStates — execute', () => {
    it('writes when expected matches current', () => {
        setTracks([
            { id: 't1', soloed: true },
            { id: 't2', soloed: false },
        ]);
        const result = handleRestoreTrackSoloStates.execute({
            type: 'restoreTrackSoloStates',
            payload: {
                expected: [
                    { trackId: 't1', soloed: true },
                    { trackId: 't2', soloed: false },
                ],
                replacement: [
                    { trackId: 't1', soloed: false },
                    { trackId: 't2', soloed: true },
                ],
            },
        });
        expect(result).toEqual({ status: 'written' });
        expect(mockedRestore).toHaveBeenCalledWith({
            states: [
                { trackId: 't1', soloed: false },
                { trackId: 't2', soloed: true },
            ],
            deferRuntimeEffect: true,
        });
    });

    it('returns conflict when expected does not match', () => {
        setTracks([{ id: 't1', soloed: false }]);
        const result = handleRestoreTrackSoloStates.execute({
            type: 'restoreTrackSoloStates',
            payload: {
                expected: [{ trackId: 't1', soloed: true }],
                replacement: [{ trackId: 't1', soloed: false }],
            },
        });
        expect(result).toEqual({ status: 'conflict' });
    });

    it('returns conflict when trackIds mismatch', () => {
        setTracks([{ id: 't1', soloed: true }]);
        const result = handleRestoreTrackSoloStates.execute({
            type: 'restoreTrackSoloStates',
            payload: {
                expected: [{ trackId: 't1', soloed: true }],
                replacement: [{ trackId: 't2', soloed: false }],
            },
        });
        expect(result).toEqual({ status: 'conflict' });
    });
});

describe('handleRestoreTrackSoloStates — isNoop', () => {
    it('returns true when replacement already matches', () => {
        setTracks([{ id: 't1', soloed: true }]);
        expect(
            handleRestoreTrackSoloStates.isNoop!({
                type: 'restoreTrackSoloStates',
                payload: {
                    expected: [{ trackId: 't1', soloed: true }],
                    replacement: [{ trackId: 't1', soloed: true }],
                },
            })
        ).toBe(true);
    });

    it('returns false when replacement differs', () => {
        setTracks([{ id: 't1', soloed: true }]);
        expect(
            handleRestoreTrackSoloStates.isNoop!({
                type: 'restoreTrackSoloStates',
                payload: {
                    expected: [{ trackId: 't1', soloed: true }],
                    replacement: [{ trackId: 't1', soloed: false }],
                },
            })
        ).toBe(false);
    });
});

describe('handleRestoreTrackSoloStates — describe', () => {
    it('returns label with null inverse', () => {
        const result = handleRestoreTrackSoloStates.describe({
            type: 'restoreTrackSoloStates',
            payload: { expected: [], replacement: [] },
        });
        expect(result.label).toBe('Restore track solo states');
        expect(result.inverseAction).toBeNull();
    });
});

describe('handleRestoreTrackSoloStates — conflict and batch compensation', () => {
    it('declares canReportConflict true', () => {
        expect(handleRestoreTrackSoloStates.canReportConflict).toBe(true);
    });

    it('certifies reapplication after divergence only for non-empty matching unique track ids', () => {
        expect(
            handleRestoreTrackSoloStates.canReapplyAfterDivergence?.({
                type: 'restoreTrackSoloStates',
                payload: {
                    expected: [{ trackId: 't1', soloed: false }],
                    replacement: [{ trackId: 't1', soloed: true }],
                },
            })
        ).toBe(true);
        expect(
            handleRestoreTrackSoloStates.canReapplyAfterDivergence?.({
                type: 'restoreTrackSoloStates',
                payload: { expected: [], replacement: [] },
            })
        ).toBe(false);
        expect(
            handleRestoreTrackSoloStates.canReapplyAfterDivergence?.({
                type: 'restoreTrackSoloStates',
                payload: {
                    expected: [{ trackId: 't1', soloed: false }],
                    replacement: [{ trackId: 't2', soloed: true }],
                },
            })
        ).toBe(false);
        expect(
            handleRestoreTrackSoloStates.canReapplyAfterDivergence?.({
                type: 'restoreTrackSoloStates',
                payload: {
                    expected: [{ trackId: '', soloed: false }],
                    replacement: [{ trackId: '', soloed: true }],
                },
            })
        ).toBe(false);
    });

    it('validates against planned solo state after earlier batch actions', () => {
        setTracks([
            { id: 't1', soloed: true, devices: [] } as never,
            { id: 't2', soloed: false, devices: [] } as never,
        ]);
        const clear = { type: 'clearSolos' as const };
        const restore = {
            type: 'restoreTrackSoloStates' as const,
            payload: {
                expected: [{ trackId: 't1', soloed: false }],
                replacement: [{ trackId: 't1', soloed: true }],
            },
        };
        const afterClear = { actions: [clear, restore], actionIndex: 1 };
        const withoutClear = { actions: [restore], actionIndex: 0 };

        expect(handleRestoreTrackSoloStates.validate?.(restore, afterClear)).toBe(true);
        expect(handleRestoreTrackSoloStates.validationRefusalReason?.(restore, afterClear)).toBeNull();
        expect(handleRestoreTrackSoloStates.validate?.(restore, withoutClear)).toBe(false);
        expect(handleRestoreTrackSoloStates.validationRefusalReason?.(restore, withoutClear)).toBe(
            'Track solo states changed after the edit this restores'
        );
    });
});
