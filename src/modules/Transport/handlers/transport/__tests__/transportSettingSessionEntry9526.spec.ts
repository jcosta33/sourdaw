import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    type AppAction,
    type HandlerDescribeResult,
    type HandlerSessionActionEntry,
    type HandlerValidationContext,
} from '#/utils/handlerContract';

import { defaultTransportState } from '../../../models/TransportState';
import { getTransportState } from '../../../useCases/transportQueries/getTransportState';
import { handleSetMetronomeEnabled } from '../handleSetMetronomeEnabled';
import { handleSetMetronomeVolume } from '../handleSetMetronomeVolume';
import { handleSetPunchEnabled } from '../handleSetPunchEnabled';
import { handleSetTimeSignature } from '../handleSetTimeSignature';

vi.mock('../../../useCases/transportQueries/getTransportState', () => ({
    getTransportState: vi.fn(),
}));
vi.mock('../../../useCases/transportControls/setMetronomeEnabled', () => ({ setMetronomeEnabled: vi.fn() }));
vi.mock('../../../useCases/transportControls/setMetronomeVolume', () => ({ setMetronomeVolume: vi.fn() }));
vi.mock('../../../useCases/transportControls/setPunchEnabled', () => ({ setPunchEnabled: vi.fn() }));
vi.mock('../../../useCases/setTimeSignature', () => ({ setTimeSignature: vi.fn() }));

type MetroEnabledAction = Extract<AppAction, { type: 'setMetronomeEnabled' }>;
type PunchEnabledAction = Extract<AppAction, { type: 'setPunchEnabled' }>;
type MetroVolumeAction = Extract<AppAction, { type: 'setMetronomeVolume' }>;
type MeterAction = Extract<AppAction, { type: 'setTimeSignature' }>;

function makeEntry(
    action: AppAction,
    inverseAction: AppAction | null,
    redoAction?: AppAction
): HandlerSessionActionEntry {
    return { action, inverseAction, redoAction };
}

function entryFromDescribe(action: AppAction, description: HandlerDescribeResult): HandlerSessionActionEntry {
    return {
        action,
        inverseAction: description.inverseAction ?? null,
        redoAction: description.redoAction,
    };
}

function allFalse(
    entries: readonly HandlerSessionActionEntry[],
    validate?: (entry: HandlerSessionActionEntry) => boolean
) {
    return entries.map((entry) => validate?.(entry));
}

describe('Transport setting validateSessionEntry', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            metronomeEnabled: false,
            metronomeVolume: 0.4,
            punchInEnabled: false,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
        });
    });

    it('declares validateSessionEntry on all four handlers', () => {
        expect(typeof handleSetMetronomeEnabled.validateSessionEntry).toBe('function');
        expect(typeof handleSetMetronomeVolume.validateSessionEntry).toBe('function');
        expect(typeof handleSetPunchEnabled.validateSessionEntry).toBe('function');
        expect(typeof handleSetTimeSignature.validateSessionEntry).toBe('function');
    });

    it('keeps identical-shaped setMetronomeEnabled and setPunchEnabled entries distinct', () => {
        const metro: MetroEnabledAction = { type: 'setMetronomeEnabled', payload: { enabled: true } };
        const punch: PunchEnabledAction = { type: 'setPunchEnabled', payload: { enabled: true } };
        const meter: MeterAction = { type: 'setTimeSignature', payload: { numerator: 3, denominator: 4 } };
        const metroEntry = entryFromDescribe(metro, handleSetMetronomeEnabled.describe(metro));
        const punchEntry = entryFromDescribe(punch, handleSetPunchEnabled.describe(punch));
        const meterEntry = entryFromDescribe(meter, handleSetTimeSignature.describe(meter));
        const validators = [
            handleSetMetronomeEnabled.validateSessionEntry,
            handleSetMetronomeVolume.validateSessionEntry,
            handleSetPunchEnabled.validateSessionEntry,
            handleSetTimeSignature.validateSessionEntry,
        ];
        expect(validators.map((validate) => validate?.(metroEntry))).toEqual([true, false, false, false]);
        expect(validators.map((validate) => validate?.(punchEntry))).toEqual([false, false, true, false]);
        expect(validators.map((validate) => validate?.(meterEntry))).toEqual([false, false, false, true]);
    });

    describe('setMetronomeEnabled', () => {
        it('accepts describe round-trips including batch projection, equal values, and null inverse', () => {
            const plain: MetroEnabledAction = { type: 'setMetronomeEnabled', payload: { enabled: true } };
            const guarded: MetroEnabledAction = {
                type: 'setMetronomeEnabled',
                payload: { enabled: true, expectedEnabled: false },
            };
            const sameValue: MetroEnabledAction = { type: 'setMetronomeEnabled', payload: { enabled: false } };
            const togglePrior: AppAction = { type: 'toggleMetronome' };
            const batchContext: HandlerValidationContext = { actions: [togglePrior], actionIndex: 1 };

            vi.mocked(getTransportState).mockReturnValue({ ...defaultTransportState, metronomeEnabled: true });
            const batchEntry = entryFromDescribe(plain, handleSetMetronomeEnabled.describe(plain, batchContext));
            vi.mocked(getTransportState).mockReturnValue({ ...defaultTransportState, metronomeEnabled: false });
            const entries = [
                entryFromDescribe(plain, handleSetMetronomeEnabled.describe(plain)),
                entryFromDescribe(guarded, handleSetMetronomeEnabled.describe(guarded)),
                entryFromDescribe(sameValue, handleSetMetronomeEnabled.describe(sameValue)),
                batchEntry,
            ];

            vi.mocked(getTransportState).mockReturnValue(null);
            const absent = entryFromDescribe(plain, handleSetMetronomeEnabled.describe(plain));
            entries.push(absent);

            expect(absent.inverseAction).toBeNull();
            expect(allFalse(entries, handleSetMetronomeEnabled.validateSessionEntry)).toEqual([
                true,
                true,
                true,
                true,
                true,
            ]);
        });

        it('rejects unguarded, mismatched-guard, cross-target, and null-inverse mixtures', () => {
            const action: AppAction = { type: 'setMetronomeEnabled', payload: { enabled: true } };
            const inverse: AppAction = {
                type: 'setMetronomeEnabled',
                payload: { enabled: false, expectedEnabled: true },
            };
            const redo: AppAction = { type: 'setMetronomeEnabled', payload: { enabled: true, expectedEnabled: false } };
            const forgeries = [
                makeEntry(action, { type: 'setMetronomeEnabled', payload: { enabled: false } }, redo),
                makeEntry(action, inverse, { type: 'setMetronomeEnabled', payload: { enabled: true } }),
                makeEntry(
                    action,
                    { type: 'setMetronomeEnabled', payload: { enabled: true, expectedEnabled: true } },
                    redo
                ),
                makeEntry(action, inverse, {
                    type: 'setMetronomeEnabled',
                    payload: { enabled: false, expectedEnabled: false },
                }),
                makeEntry(
                    action,
                    { type: 'setPunchEnabled', payload: { enabled: false, expectedEnabled: true } },
                    redo
                ),
                makeEntry(action, inverse, {
                    type: 'setLoopEnabled',
                    payload: { enabled: true, expectedEnabled: false },
                }),
                makeEntry(action, null, redo),
                makeEntry(action, inverse),
                makeEntry({ type: 'setPunchEnabled', payload: { enabled: true } }, inverse, redo),
            ];
            expect(allFalse(forgeries, handleSetMetronomeEnabled.validateSessionEntry)).toEqual(
                forgeries.map(() => false)
            );
        });
    });

    describe('setPunchEnabled', () => {
        it('accepts describe round-trips including toggle projection and null inverse', () => {
            const plain: PunchEnabledAction = { type: 'setPunchEnabled', payload: { enabled: true } };
            const guarded: PunchEnabledAction = {
                type: 'setPunchEnabled',
                payload: { enabled: true, expectedEnabled: false },
            };
            const sameValue: PunchEnabledAction = { type: 'setPunchEnabled', payload: { enabled: false } };
            const togglePrior: AppAction = { type: 'togglePunch' };
            const batchContext: HandlerValidationContext = { actions: [togglePrior], actionIndex: 1 };

            vi.mocked(getTransportState).mockReturnValue({ ...defaultTransportState, punchInEnabled: true });
            const batchEntry = entryFromDescribe(plain, handleSetPunchEnabled.describe(plain, batchContext));
            vi.mocked(getTransportState).mockReturnValue({ ...defaultTransportState, punchInEnabled: false });
            const entries = [
                entryFromDescribe(plain, handleSetPunchEnabled.describe(plain)),
                entryFromDescribe(guarded, handleSetPunchEnabled.describe(guarded)),
                entryFromDescribe(sameValue, handleSetPunchEnabled.describe(sameValue)),
                batchEntry,
            ];

            vi.mocked(getTransportState).mockReturnValue(null);
            entries.push(entryFromDescribe(plain, handleSetPunchEnabled.describe(plain)));

            expect(allFalse(entries, handleSetPunchEnabled.validateSessionEntry)).toEqual([
                true,
                true,
                true,
                true,
                true,
            ]);
        });

        it('rejects forged setPunchEnabled entries', () => {
            const action: AppAction = { type: 'setPunchEnabled', payload: { enabled: true } };
            const inverse: AppAction = { type: 'setPunchEnabled', payload: { enabled: false, expectedEnabled: true } };
            const redo: AppAction = { type: 'setPunchEnabled', payload: { enabled: true, expectedEnabled: false } };
            const forgeries = [
                makeEntry(action, { type: 'setPunchEnabled', payload: { enabled: false } }, redo),
                makeEntry(action, inverse, { type: 'setPunchEnabled', payload: { enabled: true } }),
                makeEntry(
                    action,
                    { type: 'setPunchEnabled', payload: { enabled: false, expectedEnabled: false } },
                    redo
                ),
                makeEntry(action, inverse, {
                    type: 'setPunchEnabled',
                    payload: { enabled: true, expectedEnabled: true },
                }),
                makeEntry(
                    action,
                    { type: 'setMetronomeEnabled', payload: { enabled: false, expectedEnabled: true } },
                    redo
                ),
                makeEntry(action, null, redo),
                makeEntry(action, inverse, undefined),
                makeEntry({ type: 'setMetronomeEnabled', payload: { enabled: true } }, inverse, redo),
            ];
            expect(allFalse(forgeries, handleSetPunchEnabled.validateSessionEntry)).toEqual(forgeries.map(() => false));
        });
    });

    describe('setMetronomeVolume', () => {
        it('accepts linear, dB, deltaDb, clamped, -0, and all null-inverse describe branches', () => {
            const linear: MetroVolumeAction = { type: 'setMetronomeVolume', payload: { volume: 0.75 } };
            const guarded: MetroVolumeAction = {
                type: 'setMetronomeVolume',
                payload: { volume: 0.75, expectedVolume: 0.4 },
            };
            const absDb: MetroVolumeAction = { type: 'setMetronomeVolume', payload: { volumeDb: -6 } };
            const deltaDb: MetroVolumeAction = { type: 'setMetronomeVolume', payload: { deltaDb: -6 } };
            const clamped: MetroVolumeAction = { type: 'setMetronomeVolume', payload: { volume: 2 } };
            const negZeroForward: MetroVolumeAction = { type: 'setMetronomeVolume', payload: { volume: -0 } };
            const noLevel: MetroVolumeAction = { type: 'setMetronomeVolume', payload: {} };
            const twoLevels: MetroVolumeAction = { type: 'setMetronomeVolume', payload: { volume: 0.5, volumeDb: -6 } };
            const belowFloor: MetroVolumeAction = { type: 'setMetronomeVolume', payload: { volumeDb: -80 } };

            const entries = [
                entryFromDescribe(linear, handleSetMetronomeVolume.describe(linear)),
                entryFromDescribe(guarded, handleSetMetronomeVolume.describe(guarded)),
                entryFromDescribe(absDb, handleSetMetronomeVolume.describe(absDb)),
                entryFromDescribe(deltaDb, handleSetMetronomeVolume.describe(deltaDb)),
                entryFromDescribe(clamped, handleSetMetronomeVolume.describe(clamped)),
                entryFromDescribe(negZeroForward, handleSetMetronomeVolume.describe(negZeroForward)),
                entryFromDescribe(noLevel, handleSetMetronomeVolume.describe(noLevel)),
                entryFromDescribe(twoLevels, handleSetMetronomeVolume.describe(twoLevels)),
                entryFromDescribe(belowFloor, handleSetMetronomeVolume.describe(belowFloor)),
            ];

            vi.mocked(getTransportState).mockReturnValue({ ...defaultTransportState, metronomeVolume: 0 });
            const silentDelta: MetroVolumeAction = { type: 'setMetronomeVolume', payload: { deltaDb: -3 } };
            const negZeroGuard: MetroVolumeAction = {
                type: 'setMetronomeVolume',
                payload: { volume: 0.5, expectedVolume: -0 },
            };
            entries.push(entryFromDescribe(silentDelta, handleSetMetronomeVolume.describe(silentDelta)));
            entries.push(entryFromDescribe(negZeroGuard, handleSetMetronomeVolume.describe(negZeroGuard)));

            vi.mocked(getTransportState).mockReturnValue(null);
            entries.push(entryFromDescribe(linear, handleSetMetronomeVolume.describe(linear)));

            expect(allFalse(entries, handleSetMetronomeVolume.validateSessionEntry)).toEqual(entries.map(() => true));
        });

        it('rejects mismatched, unguarded, out-of-range, and extra-field volume legs', () => {
            const action: MetroVolumeAction = { type: 'setMetronomeVolume', payload: { volume: 0.75 } };
            const inverse: AppAction = { type: 'setMetronomeVolume', payload: { volume: 0.4, expectedVolume: 0.75 } };
            const redo: AppAction = { type: 'setMetronomeVolume', payload: { volume: 0.75, expectedVolume: 0.4 } };
            const forgeries = [
                makeEntry(action, { type: 'setMetronomeVolume', payload: { volume: 0.4 } }, redo),
                makeEntry(action, inverse, { type: 'setMetronomeVolume', payload: { volume: 0.75 } }),
                makeEntry(action, { type: 'setMetronomeVolume', payload: { volume: 0.4, expectedVolume: 0.5 } }, redo),
                makeEntry(action, inverse, {
                    type: 'setMetronomeVolume',
                    payload: { volume: 0.5, expectedVolume: 0.4 },
                }),
                makeEntry(
                    action,
                    { type: 'setMetronomeVolume', payload: { volume: 0.4, expectedVolume: 0.75, volumeDb: -6 } },
                    redo
                ),
                makeEntry(action, inverse, {
                    type: 'setMetronomeVolume',
                    payload: { volume: 1.5, expectedVolume: 0.4 },
                }),
                makeEntry(action, { type: 'setMetronomeVolume', payload: { volume: 0.4, expectedVolume: 1.5 } }, redo),
                makeEntry(
                    action,
                    { type: 'setMetronomeVolume', payload: { volume: 0.4, expectedVolume: 0.5 } },
                    { type: 'setMetronomeVolume', payload: { volume: 0.5, expectedVolume: 0.4 } }
                ),
                makeEntry(action, { type: 'setMasterGain', payload: { gain: 0.4 } }, redo),
                makeEntry(action, null, redo),
                makeEntry(action, inverse),
            ];
            expect(allFalse(forgeries, handleSetMetronomeVolume.validateSessionEntry)).toEqual(
                forgeries.map(() => false)
            );
        });
    });

    describe('setTimeSignature', () => {
        it('accepts valid, guarded, partially guarded, invalid-forward, and null-live describe branches', () => {
            const plain: MeterAction = { type: 'setTimeSignature', payload: { numerator: 3, denominator: 8 } };
            const guarded: MeterAction = {
                type: 'setTimeSignature',
                payload: { numerator: 3, denominator: 8, expectedNumerator: 4, expectedDenominator: 4 },
            };
            const partialGuard: MeterAction = {
                type: 'setTimeSignature',
                payload: { numerator: 3, denominator: 8, expectedNumerator: 4 },
            };
            const invalidDen: MeterAction = { type: 'setTimeSignature', payload: { numerator: 5, denominator: 3 } };
            const invalidNum: MeterAction = { type: 'setTimeSignature', payload: { numerator: 0, denominator: 4 } };
            const fractional: MeterAction = { type: 'setTimeSignature', payload: { numerator: 4.5, denominator: 4 } };
            const priorValid: AppAction = { type: 'setTimeSignature', payload: { numerator: 6, denominator: 8 } };
            const priorInvalid: AppAction = { type: 'setTimeSignature', payload: { numerator: 7, denominator: 3 } };
            const batchContext: HandlerValidationContext = {
                actions: [priorValid, priorInvalid],
                actionIndex: 2,
            };

            const batchEntry = entryFromDescribe(plain, handleSetTimeSignature.describe(plain, batchContext));
            const entries = [
                entryFromDescribe(plain, handleSetTimeSignature.describe(plain)),
                entryFromDescribe(guarded, handleSetTimeSignature.describe(guarded)),
                entryFromDescribe(partialGuard, handleSetTimeSignature.describe(partialGuard)),
                entryFromDescribe(invalidDen, handleSetTimeSignature.describe(invalidDen)),
                entryFromDescribe(invalidNum, handleSetTimeSignature.describe(invalidNum)),
                entryFromDescribe(fractional, handleSetTimeSignature.describe(fractional)),
                batchEntry,
            ];

            vi.mocked(getTransportState).mockReturnValue(null);
            const absent = entryFromDescribe(plain, handleSetTimeSignature.describe(plain));
            entries.push(absent);

            expect(absent.inverseAction).toBeNull();
            expect(allFalse(entries, handleSetTimeSignature.validateSessionEntry)).toEqual(entries.map(() => true));
        });

        it('rejects partial leg guards, mismatched meters, invalid previous meters, and leg mixtures', () => {
            const action: AppAction = { type: 'setTimeSignature', payload: { numerator: 3, denominator: 8 } };
            const inverse: AppAction = {
                type: 'setTimeSignature',
                payload: { numerator: 4, denominator: 4, expectedNumerator: 3, expectedDenominator: 8 },
            };
            const redo: AppAction = {
                type: 'setTimeSignature',
                payload: { numerator: 3, denominator: 8, expectedNumerator: 4, expectedDenominator: 4 },
            };
            const forgeries = [
                makeEntry(
                    action,
                    { type: 'setTimeSignature', payload: { numerator: 4, denominator: 4, expectedNumerator: 3 } },
                    redo
                ),
                makeEntry(action, inverse, { type: 'setTimeSignature', payload: { numerator: 3, denominator: 8 } }),
                makeEntry(
                    action,
                    {
                        type: 'setTimeSignature',
                        payload: { numerator: 4, denominator: 4, expectedNumerator: 4, expectedDenominator: 8 },
                    },
                    redo
                ),
                makeEntry(action, inverse, {
                    type: 'setTimeSignature',
                    payload: { numerator: 3, denominator: 4, expectedNumerator: 4, expectedDenominator: 4 },
                }),
                makeEntry(
                    action,
                    {
                        type: 'setTimeSignature',
                        payload: { numerator: 5, denominator: 3, expectedNumerator: 3, expectedDenominator: 8 },
                    },
                    {
                        type: 'setTimeSignature',
                        payload: { numerator: 3, denominator: 8, expectedNumerator: 5, expectedDenominator: 3 },
                    }
                ),
                makeEntry(
                    action,
                    { type: 'setPunchEnabled', payload: { enabled: false, expectedEnabled: true } },
                    redo
                ),
                makeEntry(action, null, redo),
                makeEntry(action, inverse),
                makeEntry({ type: 'setMetronomeEnabled', payload: { enabled: true } }, inverse, redo),
            ];
            expect(allFalse(forgeries, handleSetTimeSignature.validateSessionEntry)).toEqual(
                forgeries.map(() => false)
            );
        });
    });
});
