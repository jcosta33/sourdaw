import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { handleSetDeviceParameter } from '../handleSetDeviceParameter';

const mocks = vi.hoisted(() => ({
    getTrackStoreState: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    updateDeviceParam: vi.fn(),
}));

vi.mock('#/modules/Automation/useCases', () => ({
    captureAutomationRecordingRollback: vi.fn(() => vi.fn()),
}));

vi.mock('../../../useCases/device/setDeviceParameter/setDeviceParameter', () => ({
    setDeviceParameter: vi.fn(),
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

type SetParamAction = Extract<AppAction, { type: 'setDeviceParameter' }>;
type SetParamPayload = SetParamAction['payload'];

const TRACK_ID = 'track-1';
const DEVICE_ID = 'comp-1';
const OTHER_DEVICE_ID = 'comp-2';
const DEVICE_TYPE = 'builtin-compressor';
const DEVICE_IDS = [DEVICE_ID];

function action(overrides: Partial<SetParamPayload> = {}): SetParamAction {
    return {
        type: 'setDeviceParameter',
        payload: {
            deviceId: DEVICE_ID,
            paramId: 'comp-threshold',
            value: -45,
            ...overrides,
        },
    };
}

function guardedInverse(overrides: Partial<SetParamPayload> = {}): SetParamAction {
    return action({
        value: -20,
        expectedTrackId: TRACK_ID,
        expectedDeviceType: DEVICE_TYPE,
        expectedDeviceIds: [...DEVICE_IDS],
        expectedValue: -45,
        expectedValuePresent: true,
        expectedTrackFrozen: false,
        ...overrides,
    });
}

function guardedRedo(overrides: Partial<SetParamPayload> = {}): SetParamAction {
    return action({
        value: -45,
        expectedTrackId: TRACK_ID,
        expectedDeviceType: DEVICE_TYPE,
        expectedDeviceIds: [...DEVICE_IDS],
        expectedValue: -20,
        expectedValuePresent: true,
        expectedTrackFrozen: false,
        ...overrides,
    });
}

function validate(entry: {
    action: SetParamAction;
    inverseAction: AppAction | null;
    redoAction?: AppAction;
}): boolean | undefined {
    const result = handleSetDeviceParameter.validateSessionEntry?.(entry);
    expect(mocks.getTrackStoreState).not.toHaveBeenCalled();
    return result;
}

describe('handleSetDeviceParameter.validateSessionEntry', () => {
    beforeEach(() => {
        mocks.getTrackStoreState.mockReset();
    });

    describe('target identity mismatch checks', () => {
        it('rejects wrong deviceId in inverseAction', () => {
            expect(
                validate({
                    action: action(),
                    inverseAction: guardedInverse({ deviceId: OTHER_DEVICE_ID, expectedDeviceIds: [OTHER_DEVICE_ID] }),
                    redoAction: guardedRedo(),
                })
            ).toBe(false);
        });

        it('rejects wrong deviceId in redoAction', () => {
            expect(
                validate({
                    action: action(),
                    inverseAction: guardedInverse(),
                    redoAction: guardedRedo({ deviceId: OTHER_DEVICE_ID, expectedDeviceIds: [OTHER_DEVICE_ID] }),
                })
            ).toBe(false);
        });

        it('rejects wrong paramId in inverseAction (comp-ratio on comp-threshold)', () => {
            expect(
                validate({
                    action: action(),
                    inverseAction: guardedInverse({ paramId: 'comp-ratio', value: 4, expectedValue: 20 }),
                    redoAction: guardedRedo(),
                })
            ).toBe(false);
        });

        it('rejects wrong paramId in redoAction', () => {
            expect(
                validate({
                    action: action(),
                    inverseAction: guardedInverse(),
                    redoAction: guardedRedo({ paramId: 'comp-ratio', value: 20, expectedValue: 4 }),
                })
            ).toBe(false);
        });
    });

    describe('expected and restored presence/value checks', () => {
        it('rejects guarded inverseAction with wrong expectedValue', () => {
            expect(
                validate({
                    action: action({ value: -45 }),
                    inverseAction: guardedInverse({ expectedValue: -30 }),
                    redoAction: guardedRedo({ value: -45 }),
                })
            ).toBe(false);
        });

        it.each([false, undefined] as const)(
            'rejects guarded inverseAction with expectedValuePresent=%s',
            (expectedValuePresent) => {
                expect(
                    validate({
                        action: action(),
                        inverseAction: guardedInverse({
                            expectedValuePresent,
                            expectedValue: expectedValuePresent === false ? undefined : -45,
                        }),
                        redoAction: guardedRedo(),
                    })
                ).toBe(false);
            }
        );

        it('rejects guarded redoAction with value mismatching clamped forward value', () => {
            expect(
                validate({
                    action: action({ value: -45 }),
                    inverseAction: guardedInverse({ expectedValue: -45 }),
                    redoAction: guardedRedo({ value: -35 }),
                })
            ).toBe(false);
        });

        it.each([
            { expectedValuePresent: true as const, expectedValue: 0 },
            { expectedValuePresent: false as const, expectedValue: 0 },
            { expectedValuePresent: undefined, expectedValue: 0 },
        ])(
            'rejects absent-restore inverse paired with redo $expectedValuePresent / $expectedValue',
            (redoOverrides) => {
                expect(
                    validate({
                        action: action({ paramId: 'comp-auto-makeup', value: 1 }),
                        inverseAction: guardedInverse({
                            paramId: 'comp-auto-makeup',
                            value: 0,
                            expectedValue: 1,
                            deleteParameter: true,
                        }),
                        redoAction: guardedRedo({
                            paramId: 'comp-auto-makeup',
                            value: 1,
                            ...redoOverrides,
                        }),
                    })
                ).toBe(false);
            }
        );

        it.each([
            { expectedValuePresent: false as const, expectedValue: undefined },
            { expectedValuePresent: true as const, expectedValue: -15 },
            { expectedValuePresent: true as const, expectedValue: undefined },
            { expectedValuePresent: undefined, expectedValue: -20 },
        ])(
            'rejects present-restore inverse paired with redo $expectedValuePresent / $expectedValue',
            (redoOverrides) => {
                expect(
                    validate({
                        action: action(),
                        inverseAction: guardedInverse({ value: -20, expectedValue: -45 }),
                        redoAction: guardedRedo({ value: -45, ...redoOverrides }),
                    })
                ).toBe(false);
            }
        );
    });

    describe('topology and eligibility guard checks', () => {
        it.each([
            { field: 'expectedTrackId', value: 'other-track' },
            { field: 'expectedDeviceType', value: 'builtin-reverb' },
            { field: 'expectedDeviceIds', value: [DEVICE_ID, 'extra-device'] },
            { field: 'expectedTrackFrozen', value: true },
        ] as const)('rejects mismatched $field between forward and inverse', ({ field, value }) => {
            expect(
                validate({
                    action: action({ [field]: value }),
                    inverseAction: guardedInverse(),
                    redoAction: guardedRedo(),
                })
            ).toBe(false);
        });

        it.each([
            { field: 'expectedTrackId', value: 'other-track' },
            { field: 'expectedDeviceType', value: 'builtin-reverb' },
            { field: 'expectedDeviceIds', value: [DEVICE_ID, 'extra-device'] },
            { field: 'expectedTrackFrozen', value: true },
        ] as const)('rejects mismatched $field between inverse and redo', ({ field, value }) => {
            expect(
                validate({
                    action: action(),
                    inverseAction: guardedInverse(),
                    redoAction: guardedRedo({ [field]: value }),
                })
            ).toBe(false);
        });

        it('rejects expectedDeviceIds that do not contain deviceId', () => {
            expect(
                validate({
                    action: action(),
                    inverseAction: guardedInverse({ expectedDeviceIds: [OTHER_DEVICE_ID] }),
                    redoAction: guardedRedo({ expectedDeviceIds: [OTHER_DEVICE_ID] }),
                })
            ).toBe(false);
        });
    });

    describe('self-contradiction and forward/inverse disagreement checks', () => {
        it('rejects forward with expectedValuePresent: false and expectedValue set', () => {
            expect(
                validate({
                    action: action({ expectedValuePresent: false, expectedValue: -20 }),
                    inverseAction: guardedInverse({ deleteParameter: true }),
                    redoAction: guardedRedo({ expectedValuePresent: false, expectedValue: undefined }),
                })
            ).toBe(false);
        });

        it('rejects forward with deleteParameter: true', () => {
            expect(
                validate({
                    action: action({ deleteParameter: true }),
                    inverseAction: guardedInverse(),
                    redoAction: guardedRedo(),
                })
            ).toBe(false);
        });

        it('rejects redo with deleteParameter: true', () => {
            expect(
                validate({
                    action: action(),
                    inverseAction: guardedInverse(),
                    redoAction: guardedRedo({ deleteParameter: true }),
                })
            ).toBe(false);
        });

        it('rejects deleteParameter: false on forward, inverse, and redo', () => {
            expect(
                validate({
                    action: action({ deleteParameter: false }),
                    inverseAction: guardedInverse(),
                    redoAction: guardedRedo(),
                })
            ).toBe(false);
            expect(
                validate({
                    action: action(),
                    inverseAction: guardedInverse({ deleteParameter: false }),
                    redoAction: guardedRedo(),
                })
            ).toBe(false);
            expect(
                validate({
                    action: action(),
                    inverseAction: guardedInverse(),
                    redoAction: guardedRedo({ deleteParameter: false }),
                })
            ).toBe(false);
        });

        it('rejects empty deviceId/paramId and empty or duplicate expectedDeviceIds', () => {
            expect(
                validate({
                    action: action({ deviceId: '' }),
                    inverseAction: guardedInverse({ deviceId: '', expectedDeviceIds: [''] }),
                })
            ).toBe(false);
            expect(
                validate({
                    action: action({ paramId: '' }),
                    inverseAction: guardedInverse({ paramId: '' }),
                })
            ).toBe(false);
            expect(
                validate({
                    action: action(),
                    inverseAction: guardedInverse({ expectedDeviceIds: [DEVICE_ID, ''] }),
                    redoAction: guardedRedo({ expectedDeviceIds: [DEVICE_ID, ''] }),
                })
            ).toBe(false);
            expect(
                validate({
                    action: action(),
                    inverseAction: guardedInverse({ expectedDeviceIds: [DEVICE_ID, DEVICE_ID] }),
                    redoAction: guardedRedo({ expectedDeviceIds: [DEVICE_ID, DEVICE_ID] }),
                })
            ).toBe(false);
        });

        it('rejects non-finite values and expectedValues', () => {
            expect(
                validate({
                    action: action({ value: Number.NaN }),
                    inverseAction: guardedInverse(),
                    redoAction: guardedRedo(),
                })
            ).toBe(false);
            expect(
                validate({
                    action: action(),
                    inverseAction: guardedInverse({ expectedValue: Number.POSITIVE_INFINITY }),
                    redoAction: guardedRedo(),
                })
            ).toBe(false);
        });

        it('rejects forward.expectedValue disagreeing with inverse.value', () => {
            expect(
                validate({
                    action: action({ expectedValue: -10 }),
                    inverseAction: guardedInverse({ value: -20 }),
                    redoAction: guardedRedo({ expectedValue: -20 }),
                })
            ).toBe(false);
        });

        it('rejects forward.expectedValue set when inverse deletes parameter', () => {
            expect(
                validate({
                    action: action({ paramId: 'comp-auto-makeup', value: 1, expectedValue: 0 }),
                    inverseAction: guardedInverse({
                        paramId: 'comp-auto-makeup',
                        value: 0,
                        expectedValue: 1,
                        deleteParameter: true,
                    }),
                    redoAction: guardedRedo({
                        paramId: 'comp-auto-makeup',
                        value: 1,
                        expectedValuePresent: false,
                        expectedValue: undefined,
                    }),
                })
            ).toBe(false);
        });

        it('rejects forward.expectedValuePresent: false without inverse.deleteParameter: true', () => {
            expect(
                validate({
                    action: action({ paramId: 'comp-auto-makeup', value: 1, expectedValuePresent: false }),
                    inverseAction: guardedInverse({
                        paramId: 'comp-auto-makeup',
                        value: 0,
                        expectedValue: 1,
                        deleteParameter: undefined,
                    }),
                    redoAction: guardedRedo({
                        paramId: 'comp-auto-makeup',
                        value: 1,
                        expectedValuePresent: true,
                        expectedValue: 0,
                    }),
                })
            ).toBe(false);
        });

        it('rejects forward.expectedValuePresent: true paired with inverse.deleteParameter: true', () => {
            expect(
                validate({
                    action: action({ paramId: 'comp-auto-makeup', value: 1, expectedValuePresent: true }),
                    inverseAction: guardedInverse({
                        paramId: 'comp-auto-makeup',
                        value: 0,
                        expectedValue: 1,
                        deleteParameter: true,
                    }),
                    redoAction: guardedRedo({
                        paramId: 'comp-auto-makeup',
                        value: 1,
                        expectedValuePresent: false,
                        expectedValue: undefined,
                    }),
                })
            ).toBe(false);
        });

        it('rejects downgrading a guarded forward action to an unguarded legacy inverse', () => {
            expect(
                validate({
                    action: action({ expectedTrackId: TRACK_ID }),
                    inverseAction: action({ value: -20 }),
                    redoAction: action({ value: -45 }),
                })
            ).toBe(false);
        });
    });

    describe('mixed guarded/legacy legs and missing inverse checks', () => {
        it('rejects guarded inverse paired with legacy redo', () => {
            expect(
                validate({
                    action: action(),
                    inverseAction: guardedInverse(),
                    redoAction: action({ value: -45 }),
                })
            ).toBe(false);
        });

        it('rejects legacy inverse paired with guarded redo', () => {
            expect(
                validate({
                    action: action(),
                    inverseAction: action({ value: -20 }),
                    redoAction: guardedRedo(),
                })
            ).toBe(false);
        });

        it('rejects partially guarded inverse', () => {
            expect(
                validate({
                    action: action(),
                    inverseAction: action({ value: -20, expectedTrackId: TRACK_ID }),
                })
            ).toBe(false);
        });

        it('rejects legacy redoAction with value disagreeing with forward value', () => {
            expect(
                validate({
                    action: action({ value: -45 }),
                    inverseAction: action({ value: -20 }),
                    redoAction: action({ value: -30 }),
                })
            ).toBe(false);
        });

        it('rejects inverseAction: null paired with a defined redoAction', () => {
            expect(
                validate({
                    action: action(),
                    inverseAction: null,
                    redoAction: action(),
                })
            ).toBe(false);
        });
    });

    describe('policy and unit agreement', () => {
        it('rejects mismatched automationRecordingPolicy across legs', () => {
            expect(
                validate({
                    action: action({ automationRecordingPolicy: 'suppressed' }),
                    inverseAction: guardedInverse({ automationRecordingPolicy: undefined }),
                    redoAction: guardedRedo({ automationRecordingPolicy: 'suppressed' }),
                })
            ).toBe(false);
        });

        it('rejects mismatched valueUnit across legs', () => {
            expect(
                validate({
                    action: action({ valueUnit: 'dB' }),
                    inverseAction: guardedInverse({ valueUnit: 'dB' }),
                    redoAction: guardedRedo({ valueUnit: 'ms' }),
                })
            ).toBe(false);
        });
    });

    describe('valid persisted replay pairs', () => {
        it('accepts guarded present-parameter edit including clamped out-of-range forward value', () => {
            // comp-threshold minValue is -60, so -99 clamps to -60.
            expect(
                validate({
                    action: action({ value: -99 }),
                    inverseAction: guardedInverse({ value: -20, expectedValue: -60 }),
                    redoAction: guardedRedo({ value: -60, expectedValue: -20 }),
                })
            ).toBe(true);
        });

        it('accepts guarded absent-parameter edit with guarded forward', () => {
            expect(
                validate({
                    action: action({
                        paramId: 'comp-auto-makeup',
                        value: 1,
                        expectedTrackId: TRACK_ID,
                        expectedDeviceType: DEVICE_TYPE,
                        expectedDeviceIds: [...DEVICE_IDS],
                        expectedValuePresent: false,
                        expectedTrackFrozen: false,
                    }),
                    inverseAction: guardedInverse({
                        paramId: 'comp-auto-makeup',
                        value: 0,
                        expectedValue: 1,
                        deleteParameter: true,
                    }),
                    redoAction: guardedRedo({
                        paramId: 'comp-auto-makeup',
                        value: 1,
                        expectedValuePresent: false,
                        expectedValue: undefined,
                    }),
                })
            ).toBe(true);
        });

        it('accepts guarded forward carrying explicit topology and value guards', () => {
            expect(
                validate({
                    action: action({
                        value: -45,
                        expectedTrackId: TRACK_ID,
                        expectedDeviceType: DEVICE_TYPE,
                        expectedDeviceIds: [...DEVICE_IDS],
                        expectedValue: -20,
                        expectedValuePresent: true,
                        expectedTrackFrozen: false,
                    }),
                    inverseAction: guardedInverse({ value: -20, expectedValue: -45 }),
                    redoAction: guardedRedo({ value: -45, expectedValue: -20 }),
                })
            ).toBe(true);
        });

        it('accepts valid legacy unguarded pairs with and without redoAction', () => {
            expect(
                validate({
                    action: action({ value: -45 }),
                    inverseAction: action({ value: -20 }),
                    redoAction: action({ value: -45 }),
                })
            ).toBe(true);
            expect(
                validate({
                    action: action({ value: -45, valueUnit: 'dB', automationRecordingPolicy: 'suppressed' }),
                    inverseAction: action({ value: -20, valueUnit: 'dB', automationRecordingPolicy: 'suppressed' }),
                })
            ).toBe(true);
        });

        it('accepts null inverse with undefined redo, and valid guarded inverse with undefined redo', () => {
            expect(
                validate({
                    action: action(),
                    inverseAction: null,
                })
            ).toBe(true);
            expect(
                validate({
                    action: action(),
                    inverseAction: guardedInverse(),
                })
            ).toBe(true);
        });
    });
});

describe('validateSessionEntry with values set along', () => {
    const forward = action({ deviceId: DEVICE_ID, paramId: 'amount', value: 90 });
    const target = { paramId: 'amount', expectedDeviceType: 'gluten' };
    const restore = {
        threshold: { value: -18, expectedValue: -36.5 },
        ratio: { value: 4, expectedValue: 2 + 6 * 0.9 },
    };
    const replay = {
        threshold: { value: -36.5, expectedValue: -18 },
        ratio: { value: 2 + 6 * 0.9, expectedValue: 4 },
    };
    const carryingValues = (replayAction: SetParamAction, linkedValues: SetParamPayload['linkedValues']) => {
        if (linkedValues) {
            replayAction.payload.linkedValues = linkedValues;
        }
        return replayAction;
    };
    const inverse = (linkedValues?: SetParamPayload['linkedValues']) =>
        carryingValues(guardedInverse({ ...target, value: 50, expectedValue: 90 }), linkedValues);
    const redo = (linkedValues?: SetParamPayload['linkedValues']) =>
        carryingValues(guardedRedo({ ...target, value: 90, expectedValue: 50 }), linkedValues);

    it('accepts a pair that restores what the write derived', () => {
        expect(validate({ action: forward, inverseAction: inverse(restore), redoAction: redo(replay) })).toBe(true);
    });

    it('accepts a pair recorded before values were set along', () => {
        expect(validate({ action: forward, inverseAction: inverse(), redoAction: redo() })).toBe(true);
    });

    it.each([
        [
            'an inverse expecting a value the write did not derive',
            { ...restore, ratio: { value: 4, expectedValue: 8 } },
        ],
        ['an inverse missing one value', { threshold: restore.threshold }],
    ])('refuses %s', (_name, linkedValues) => {
        expect(validate({ action: forward, inverseAction: inverse(linkedValues), redoAction: redo(replay) })).toBe(
            false
        );
    });

    it('refuses a redo that does not mirror the inverse', () => {
        const other = { ...replay, threshold: { value: -36.5, expectedValue: -20 } };

        expect(validate({ action: forward, inverseAction: inverse(restore), redoAction: redo(other) })).toBe(false);
    });

    it('refuses a forward write that already carries replay values', () => {
        const carrying = action({ paramId: 'amount', value: 90, linkedValues: replay });

        expect(validate({ action: carrying, inverseAction: inverse(restore), redoAction: redo(replay) })).toBe(false);
    });

    it('refuses a forward write that says the values its inverse restores', () => {
        const carrying = action({
            paramId: 'amount',
            value: 90,
            expectedDeviceType: 'gluten',
            linkedValues: restore,
        });

        expect(validate({ action: carrying, inverseAction: inverse(restore), redoAction: redo(replay) })).toBe(false);
    });

    it.each(['5', '[]', '"threshold"', 'null'])('refuses linked values that are %s on any leg', (json) => {
        const malformed: SetParamPayload['linkedValues'] = JSON.parse(json);
        const carrying = action({ paramId: 'amount', value: 90, linkedValues: malformed });
        const badInverse = guardedInverse({ ...target, value: 50, expectedValue: 90, linkedValues: malformed });
        const badRedo = guardedRedo({ ...target, value: 90, expectedValue: 50, linkedValues: malformed });

        expect(validate({ action: carrying, inverseAction: inverse(), redoAction: redo() })).toBe(false);
        expect(validate({ action: forward, inverseAction: badInverse, redoAction: redo() })).toBe(false);
        expect(validate({ action: forward, inverseAction: inverse(), redoAction: badRedo })).toBe(false);
    });

    describe('on a forward write that says what it sets along', () => {
        const kept = { value: -18, expectedValue: -18 };
        const says = { threshold: kept, ratio: replay.ratio };
        const carrying = (linkedValues: SetParamPayload['linkedValues']) =>
            action({ paramId: 'amount', value: 90, expectedDeviceType: 'gluten', linkedValues });
        const check = (
            saying: SetParamPayload['linkedValues'],
            restored: SetParamPayload['linkedValues'],
            redone: SetParamPayload['linkedValues']
        ) => validate({ action: carrying(saying), inverseAction: inverse(restored), redoAction: redo(redone) });

        it('accepts a pair that restores what was there and repeats what it said', () => {
            expect(check(says, { threshold: kept, ratio: restore.ratio }, says)).toBe(true);
        });

        it('accepts a pair for a value another writer had moved, which the write left alone', () => {
            const moved = { value: 3, expectedValue: 3 };

            expect(check(says, { threshold: kept, ratio: moved }, { threshold: kept, ratio: moved })).toBe(true);
        });

        it('accepts a pair that changed nothing along', () => {
            expect(check(says, undefined, undefined)).toBe(true);
        });

        it.each([
            ['an inverse restoring over a value the write kept', { threshold: restore.threshold }, replay.threshold],
            ['a redo that does not repeat what the write said', { threshold: kept }, replay.threshold],
        ])('refuses %s', (_name, restored, redone) => {
            const restoredAll = { ratio: restore.ratio, ...restored };

            expect(check(says, restoredAll, { threshold: redone, ratio: says.ratio })).toBe(false);
        });

        it.each([
            ['names only some of them', { threshold: kept }],
            ['removes one', { threshold: { value: null, expectedValue: -18 }, ratio: says.ratio }],
        ])('refuses a write that %s', (_name, saying) => {
            expect(check(saying, undefined, undefined)).toBe(false);
        });

        it('refuses a write with nothing to undo it', () => {
            expect(validate({ action: carrying(says), inverseAction: null })).toBe(false);
        });
    });
});

describe('skipLinkedParameters replay policy', () => {
    const skipForward = action({ skipLinkedParameters: true });
    const skipInverse = guardedInverse({ skipLinkedParameters: true });
    const skipRedo = guardedRedo({ skipLinkedParameters: true });

    it('accepts matching skip forward, inverse, and redo', () => {
        expect(validate({ action: skipForward, inverseAction: skipInverse, redoAction: skipRedo })).toBe(true);
    });

    it('accepts a skip forward write with no inverse and no redo', () => {
        expect(validate({ action: skipForward, inverseAction: null })).toBe(true);
    });

    it.each([
        { name: 'inverse only', forward: action(), inverse: skipInverse, redoAction: guardedRedo() },
        { name: 'redo only', forward: action(), inverse: guardedInverse(), redoAction: skipRedo },
        {
            name: 'forward and redo without inverse',
            forward: skipForward,
            inverse: guardedInverse(),
            redoAction: skipRedo,
        },
        {
            name: 'forward and inverse without redo',
            forward: skipForward,
            inverse: skipInverse,
            redoAction: guardedRedo(),
        },
    ])('rejects a skip mismatch on $name', ({ forward, inverse, redoAction }) => {
        expect(validate({ action: forward, inverseAction: inverse, redoAction })).toBe(false);
    });

    it('rejects skip together with linkedValues on any leg', () => {
        const linkedValues = { threshold: { value: -12, expectedValue: -18 } };

        expect(
            validate({
                action: action({ expectedDeviceType: DEVICE_TYPE, skipLinkedParameters: true, linkedValues }),
                inverseAction: skipInverse,
                redoAction: skipRedo,
            })
        ).toBe(false);
        expect(
            validate({
                action: skipForward,
                inverseAction: guardedInverse({ skipLinkedParameters: true, linkedValues }),
                redoAction: skipRedo,
            })
        ).toBe(false);
        expect(
            validate({
                action: skipForward,
                inverseAction: skipInverse,
                redoAction: guardedRedo({ skipLinkedParameters: true, linkedValues }),
            })
        ).toBe(false);
    });

    it('rejects a skip forward downgraded to an unguarded replay', () => {
        expect(
            validate({
                action: skipForward,
                inverseAction: action({ value: -20 }),
                redoAction: action({ value: -45 }),
            })
        ).toBe(false);
        expect(
            validate({
                action: skipForward,
                inverseAction: action({ value: -20, skipLinkedParameters: true }),
                redoAction: action({ value: -45, skipLinkedParameters: true }),
            })
        ).toBe(false);
    });

    it('accepts an inverse that deletes the absent source with skip and a matching redo', () => {
        const forward = action({
            paramId: 'comp-auto-makeup',
            value: 1,
            expectedTrackId: TRACK_ID,
            expectedDeviceType: DEVICE_TYPE,
            expectedDeviceIds: [...DEVICE_IDS],
            expectedValuePresent: false,
            expectedTrackFrozen: false,
            skipLinkedParameters: true,
        });

        expect(
            validate({
                action: forward,
                inverseAction: guardedInverse({
                    paramId: 'comp-auto-makeup',
                    value: 0,
                    expectedValue: 1,
                    deleteParameter: true,
                    skipLinkedParameters: true,
                }),
                redoAction: guardedRedo({
                    paramId: 'comp-auto-makeup',
                    value: 1,
                    expectedValuePresent: false,
                    expectedValue: undefined,
                    skipLinkedParameters: true,
                }),
            })
        ).toBe(true);
    });

    it.each(['"true"', '1', 'null'])('rejects a nonboolean skip flag %s on any leg', (json) => {
        const malformed: SetParamPayload['skipLinkedParameters'] = JSON.parse(json);

        expect(
            validate({
                action: action({ skipLinkedParameters: malformed }),
                inverseAction: skipInverse,
                redoAction: skipRedo,
            })
        ).toBe(false);
        expect(
            validate({
                action: skipForward,
                inverseAction: guardedInverse({ skipLinkedParameters: malformed }),
                redoAction: skipRedo,
            })
        ).toBe(false);
        expect(
            validate({
                action: skipForward,
                inverseAction: skipInverse,
                redoAction: guardedRedo({ skipLinkedParameters: malformed }),
            })
        ).toBe(false);
    });
});
