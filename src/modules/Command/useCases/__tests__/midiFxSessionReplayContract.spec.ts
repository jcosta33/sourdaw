import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { clearHandlerRegistry, registerHandlerMap } from '../../stores/handlerRegistry';
import { getInternalUndoSessionReplayContracts } from '../getInternalUndoSessionReplayContracts';

function getContract(actionType: 'addMidiFx' | 'removeMidiFx' | 'bypassMidiFx' | 'updateMidiFxParam') {
    const contract = getInternalUndoSessionReplayContracts().find((candidate) => candidate.actionType === actionType);
    if (!contract) {
        throw new Error(`Expected internal replay contract for ${actionType}`);
    }
    return contract;
}

describe('MIDI FX session replay contracts', () => {
    beforeEach(() => {
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
    });

    afterEach(() => {
        clearHandlerRegistry();
    });

    it('registers forward contracts for all 4 MIDI FX actions', () => {
        for (const actionType of ['addMidiFx', 'removeMidiFx', 'bypassMidiFx', 'updateMidiFxParam'] as const) {
            expect(getContract(actionType)).toMatchObject({
                actionType,
                operationVersion: 1,
                role: 'forward',
            });
        }
    });

    it('validates addMidiFx arguments (including optional expectedMidiFxIds) and entries', () => {
        const contract = getContract('addMidiFx');
        expect(contract.validateArguments({ trackId: 't1', fxType: 'arp', fxId: 'fx1' })).toBe(true);
        expect(
            contract.validateArguments({
                trackId: 't1',
                fxType: 'arp',
                name: 'Arpeggiator',
                fxId: 'fx1',
                expectedMidiFxIds: [],
            })
        ).toBe(true);
        expect(contract.validateArguments({ trackId: 't1', fxType: 'arp', unknownField: 1 })).toBe(false);

        const validAction = {
            type: 'addMidiFx' as const,
            payload: { trackId: 't1', fxType: 'arp' as const, name: 'Arpeggiator', fxId: 'fx1' },
        };
        const validInverse = {
            type: 'removeMidiFx' as const,
            payload: {
                trackId: 't1',
                fxId: 'fx1',
                expectedMidiFxIds: ['fx0', 'fx1'],
                expectedFx: {
                    id: 'fx1',
                    name: 'Arpeggiator',
                    type: 'arp' as const,
                    bypassed: false,
                    parameterValues: {},
                },
            },
        };
        const validRedo = {
            type: 'addMidiFx' as const,
            payload: {
                trackId: 't1',
                fxType: 'arp' as const,
                name: 'Arpeggiator',
                fxId: 'fx1',
                expectedMidiFxIds: ['fx0'],
            },
        };
        expect(
            contract.validateEntry?.({ action: validAction, inverseAction: validInverse, redoAction: validRedo })
        ).toBe(true);

        // Rejects empty fxId
        expect(
            contract.validateEntry?.({
                action: { type: 'addMidiFx', payload: { trackId: 't1', fxType: 'arp', fxId: '' } },
                inverseAction: { type: 'removeMidiFx', payload: { trackId: 't1', fxId: '' } },
            })
        ).toBe(false);

        // Rejects expectedFx type mismatch
        expect(
            contract.validateEntry?.({
                action: validAction,
                inverseAction: {
                    ...validInverse,
                    payload: {
                        ...validInverse.payload,
                        expectedFx: { ...validInverse.payload.expectedFx, type: 'velocity' },
                    },
                },
            })
        ).toBe(false);
    });

    it('accepts restore-shaped addMidiFx entries recorded when a removal is reverted', () => {
        const contract = getContract('addMidiFx');
        const fx = {
            id: 'fx1',
            name: 'Arpeggiator',
            type: 'arp' as const,
            bypassed: true,
            parameterValues: { rate: 0.5 },
        };
        const action = {
            type: 'addMidiFx' as const,
            payload: {
                trackId: 't1',
                fxType: 'arp' as const,
                name: 'Arpeggiator',
                fxId: 'fx1',
                expectedMidiFxIds: ['fx0'],
                restore: { fx, atIndex: 0 },
            },
        };
        const inverse = {
            type: 'removeMidiFx' as const,
            payload: {
                trackId: 't1',
                fxId: 'fx1',
                expectedMidiFxIds: ['fx1', 'fx0'],
                expectedFx: fx,
            },
        };
        const validate = (inverseAction: AppAction | null, redoAction?: AppAction): boolean =>
            contract.validateEntry?.({ action, inverseAction, redoAction }) === true;

        expect(validate(inverse)).toBe(true);
        expect(validate(inverse, action)).toBe(true);

        // The restored snapshot must agree between the forward restore and the remove inverse.
        expect(
            validate({
                ...inverse,
                payload: { ...inverse.payload, expectedFx: { ...fx, bypassed: false } },
            })
        ).toBe(false);
        // The inverse's id list must place the restored effect at the same index.
        expect(
            validate({
                ...inverse,
                payload: { ...inverse.payload, expectedMidiFxIds: ['fx0', 'fx1'] },
            })
        ).toBe(false);
        // A restore forward must not already hold the id it restores.
        expect(
            contract.validateEntry?.({
                action: { ...action, payload: { ...action.payload, expectedMidiFxIds: ['fx1'] } },
                inverseAction: inverse,
            })
        ).toBe(false);
        // A redo, when present, must be the same guarded restore.
        expect(
            validate(inverse, {
                type: 'addMidiFx',
                payload: { trackId: 't1', fxType: 'arp', name: 'Arpeggiator', fxId: 'fx1' },
            })
        ).toBe(false);
    });

    it('validates removeMidiFx arguments (including expectedMidiFxIds and expectedFx) and entries', () => {
        const contract = getContract('removeMidiFx');
        expect(contract.validateArguments({ trackId: 't1', fxId: 'fx1' })).toBe(true);
        expect(
            contract.validateArguments({
                trackId: 't1',
                fxId: 'fx1',
                expectedMidiFxIds: ['fx1'],
                expectedFx: {
                    id: 'fx1',
                    name: 'Arpeggiator',
                    type: 'arp',
                    bypassed: true,
                    parameterValues: { rate: 0.5 },
                },
            })
        ).toBe(true);
        expect(contract.validateArguments({ trackId: 't1', fxId: 'fx1', extra: true })).toBe(false);

        const fx = {
            id: 'fx1',
            name: 'Arpeggiator',
            type: 'arp' as const,
            bypassed: true,
            parameterValues: { rate: 0.5 },
        };
        const validAction = { type: 'removeMidiFx' as const, payload: { trackId: 't1', fxId: 'fx1' } };
        const validInverse = {
            type: 'addMidiFx' as const,
            payload: {
                trackId: 't1',
                fxType: 'arp' as const,
                name: 'Arpeggiator',
                fxId: 'fx1',
                expectedMidiFxIds: [],
                restore: { fx, atIndex: 0 },
            },
        };
        const validRedo = {
            type: 'removeMidiFx' as const,
            payload: { trackId: 't1', fxId: 'fx1', expectedMidiFxIds: ['fx1'], expectedFx: fx },
        };
        expect(
            contract.validateEntry?.({ action: validAction, inverseAction: validInverse, redoAction: validRedo })
        ).toBe(true);

        // Rejects inverse.fxType !== inverse.restore.fx.type
        expect(
            contract.validateEntry?.({
                action: validAction,
                inverseAction: {
                    ...validInverse,
                    payload: { ...validInverse.payload, fxType: 'velocity' },
                },
            })
        ).toBe(false);

        // Rejects empty fxId
        expect(
            contract.validateEntry?.({
                action: { type: 'removeMidiFx', payload: { trackId: 't1', fxId: '' } },
                inverseAction: validInverse,
            })
        ).toBe(false);
    });

    it('validates bypassMidiFx arguments (including expectedBypassed and expectedMidiFxIds) and entries', () => {
        const contract = getContract('bypassMidiFx');
        expect(contract.validateArguments({ trackId: 't1', fxId: 'fx1', bypassed: true })).toBe(true);
        expect(
            contract.validateArguments({
                trackId: 't1',
                fxId: 'fx1',
                bypassed: true,
                expectedBypassed: false,
                expectedMidiFxIds: ['fx1'],
            })
        ).toBe(true);
        expect(contract.validateArguments({ trackId: 't1', fxId: 'fx1', bypassed: 'yes' })).toBe(false);

        const validAction = { type: 'bypassMidiFx' as const, payload: { trackId: 't1', fxId: 'fx1', bypassed: true } };
        const validInverse = {
            type: 'bypassMidiFx' as const,
            payload: { trackId: 't1', fxId: 'fx1', bypassed: false, expectedBypassed: true },
        };
        const validRedo = {
            type: 'bypassMidiFx' as const,
            payload: { trackId: 't1', fxId: 'fx1', bypassed: true, expectedBypassed: false },
        };
        expect(
            contract.validateEntry?.({ action: validAction, inverseAction: validInverse, redoAction: validRedo })
        ).toBe(true);

        // Rejects inverse.bypassed === action.bypassed
        expect(
            contract.validateEntry?.({
                action: validAction,
                inverseAction: { type: 'bypassMidiFx', payload: { trackId: 't1', fxId: 'fx1', bypassed: true } },
            })
        ).toBe(false);

        // Rejects empty fxId
        expect(
            contract.validateEntry?.({
                action: { type: 'bypassMidiFx', payload: { trackId: 't1', fxId: '', bypassed: true } },
                inverseAction: { type: 'bypassMidiFx', payload: { trackId: 't1', fxId: '', bypassed: false } },
            })
        ).toBe(false);
    });

    it('validates updateMidiFxParam arguments (including expected* guards) and entries', () => {
        const contract = getContract('updateMidiFxParam');
        expect(contract.validateArguments({ trackId: 't1', fxId: 'fx1', paramId: 'rate', value: 0.5 })).toBe(true);
        expect(
            contract.validateArguments({
                trackId: 't1',
                fxId: 'fx1',
                paramId: 'rate',
                value: 0.5,
                expectedValue: 0.25,
                expectedValuePresent: true,
                expectedMidiFxIds: ['fx1'],
            })
        ).toBe(true);
        expect(contract.validateArguments({ trackId: 't1', fxId: 'fx1', paramId: 'rate', value: 0.5, bad: 1 })).toBe(
            false
        );

        const validAction = {
            type: 'updateMidiFxParam' as const,
            payload: { trackId: 't1', fxId: 'fx1', paramId: 'rate', value: 0.5 },
        };
        const validInverse = {
            type: 'updateMidiFxParam' as const,
            payload: {
                trackId: 't1',
                fxId: 'fx1',
                paramId: 'rate',
                value: 0.25,
                expectedValue: 0.5,
                expectedValuePresent: true,
            },
        };
        const validRedo = {
            type: 'updateMidiFxParam' as const,
            payload: {
                trackId: 't1',
                fxId: 'fx1',
                paramId: 'rate',
                value: 0.5,
                expectedValue: 0.25,
                expectedValuePresent: true,
            },
        };
        expect(
            contract.validateEntry?.({ action: validAction, inverseAction: validInverse, redoAction: validRedo })
        ).toBe(true);

        // Accepts deleteParameter: true inverse when inverse.value === action.value
        expect(
            contract.validateEntry?.({
                action: validAction,
                inverseAction: {
                    type: 'updateMidiFxParam',
                    payload: {
                        trackId: 't1',
                        fxId: 'fx1',
                        paramId: 'rate',
                        value: 0.5,
                        deleteParameter: true,
                        expectedValue: 0.5,
                        expectedValuePresent: true,
                    },
                },
                redoAction: {
                    type: 'updateMidiFxParam',
                    payload: {
                        trackId: 't1',
                        fxId: 'fx1',
                        paramId: 'rate',
                        value: 0.5,
                        expectedValuePresent: false,
                    },
                },
            })
        ).toBe(true);

        // Rejects value === inverse.value when !deleteParameter
        expect(
            contract.validateEntry?.({
                action: validAction,
                inverseAction: {
                    type: 'updateMidiFxParam',
                    payload: { trackId: 't1', fxId: 'fx1', paramId: 'rate', value: 0.5 },
                },
            })
        ).toBe(false);

        // Rejects inverse.value !== action.value when deleteParameter: true
        expect(
            contract.validateEntry?.({
                action: validAction,
                inverseAction: {
                    type: 'updateMidiFxParam',
                    payload: {
                        trackId: 't1',
                        fxId: 'fx1',
                        paramId: 'rate',
                        value: 0.25,
                        deleteParameter: true,
                    },
                },
            })
        ).toBe(false);

        // Rejects empty fxId
        expect(
            contract.validateEntry?.({
                action: {
                    type: 'updateMidiFxParam',
                    payload: { trackId: 't1', fxId: '', paramId: 'rate', value: 0.5 },
                },
                inverseAction: {
                    type: 'updateMidiFxParam',
                    payload: { trackId: 't1', fxId: '', paramId: 'rate', value: 0.25 },
                },
            })
        ).toBe(false);
    });

    it('rejects bypassMidiFx entries whose inverse or redo bypass guard is omitted or wrong', () => {
        const contract = getContract('bypassMidiFx');
        const action = {
            type: 'bypassMidiFx' as const,
            payload: { trackId: 't1', fxId: 'fx1', bypassed: true },
        };
        const inverse = {
            type: 'bypassMidiFx' as const,
            payload: { trackId: 't1', fxId: 'fx1', bypassed: false, expectedBypassed: true },
        };
        const redo = {
            type: 'bypassMidiFx' as const,
            payload: { trackId: 't1', fxId: 'fx1', bypassed: true, expectedBypassed: false },
        };
        const validate = (inverseAction: AppAction | null, redoAction?: AppAction): boolean =>
            contract.validateEntry?.({ action, inverseAction, redoAction }) === true;

        expect(validate(inverse, redo)).toBe(true);
        expect(validate(inverse, undefined)).toBe(true);
        expect(validate({ ...inverse, payload: { ...inverse.payload, expectedBypassed: undefined } }, redo)).toBe(
            false
        );
        expect(validate(inverse, { ...redo, payload: { ...redo.payload, expectedBypassed: undefined } })).toBe(false);
        expect(validate({ ...inverse, payload: { ...inverse.payload, expectedBypassed: false } }, redo)).toBe(false);
        expect(validate(inverse, { ...redo, payload: { ...redo.payload, expectedBypassed: true } })).toBe(false);
        expect(
            validate(inverse, {
                ...redo,
                payload: { ...redo.payload, expectedBypassed: 'false' as unknown as boolean },
            })
        ).toBe(false);
        expect(
            validate(
                { ...inverse, payload: { ...inverse.payload, expectedMidiFxIds: [123] as unknown as string[] } },
                redo
            )
        ).toBe(false);
    });

    it('rejects updateMidiFxParam entries whose expected-value guards are omitted or inconsistent', () => {
        const contract = getContract('updateMidiFxParam');
        const action = {
            type: 'updateMidiFxParam' as const,
            payload: { trackId: 't1', fxId: 'fx1', paramId: 'rate', value: 0.5 },
        };
        const inverse = {
            type: 'updateMidiFxParam' as const,
            payload: {
                trackId: 't1',
                fxId: 'fx1',
                paramId: 'rate',
                value: 0.25,
                expectedValue: 0.5,
                expectedValuePresent: true,
            },
        };
        const redo = {
            type: 'updateMidiFxParam' as const,
            payload: {
                trackId: 't1',
                fxId: 'fx1',
                paramId: 'rate',
                value: 0.5,
                expectedValue: 0.25,
                expectedValuePresent: true,
            },
        };
        const validate = (inverseAction: AppAction | null, redoAction?: AppAction): boolean =>
            contract.validateEntry?.({ action, inverseAction, redoAction }) === true;

        expect(validate(inverse, redo)).toBe(true);
        expect(validate(inverse, undefined)).toBe(true);
        expect(
            validate(
                {
                    type: 'updateMidiFxParam',
                    payload: {
                        trackId: 't1',
                        fxId: 'fx1',
                        paramId: 'rate',
                        value: 0.25,
                        expectedValue: 0.5,
                    },
                },
                redo
            )
        ).toBe(false);
        expect(
            validate(inverse, {
                type: 'updateMidiFxParam',
                payload: {
                    trackId: 't1',
                    fxId: 'fx1',
                    paramId: 'rate',
                    value: 0.5,
                    expectedValue: 0.25,
                },
            })
        ).toBe(false);
        expect(validate({ ...inverse, payload: { ...inverse.payload, expectedValue: undefined } }, redo)).toBe(false);
        expect(validate({ ...inverse, payload: { ...inverse.payload, expectedValue: 0.4 } }, redo)).toBe(false);
        expect(validate({ ...inverse, payload: { ...inverse.payload, expectedValue: Number.NaN } }, redo)).toBe(false);
        expect(validate({ ...inverse, payload: { ...inverse.payload, expectedValuePresent: false } }, redo)).toBe(
            false
        );
        expect(
            validate(
                { ...inverse, payload: { ...inverse.payload, expectedValuePresent: 'yes' as unknown as boolean } },
                redo
            )
        ).toBe(false);
        expect(validate(inverse, { ...redo, payload: { ...redo.payload, expectedValue: undefined } })).toBe(false);
        expect(validate(inverse, { ...redo, payload: { ...redo.payload, expectedValue: 0.5 } })).toBe(false);
        expect(validate(inverse, { ...redo, payload: { ...redo.payload, expectedValue: Number.NaN } })).toBe(false);
        expect(validate(inverse, { ...redo, payload: { ...redo.payload, expectedValuePresent: false } })).toBe(false);
        expect(
            validate(inverse, {
                ...redo,
                payload: { ...redo.payload, expectedValuePresent: 'yes' as unknown as boolean },
            })
        ).toBe(false);
    });

    it('rejects updateMidiFxParam entries whose presence guard disagrees with the inverse precondition', () => {
        const contract = getContract('updateMidiFxParam');
        const existingAction = {
            type: 'updateMidiFxParam' as const,
            payload: { trackId: 't1', fxId: 'fx1', paramId: 'rate', value: 0.5 },
        };
        const existingInverse = {
            type: 'updateMidiFxParam' as const,
            payload: {
                trackId: 't1',
                fxId: 'fx1',
                paramId: 'rate',
                value: 0.25,
                expectedValue: 0.5,
                expectedValuePresent: true,
            },
        };
        const existingRedo = {
            type: 'updateMidiFxParam' as const,
            payload: {
                trackId: 't1',
                fxId: 'fx1',
                paramId: 'rate',
                value: 0.5,
                expectedValue: 0.25,
                expectedValuePresent: true,
            },
        };
        const validateExisting = (inverseAction: AppAction | null, redoAction?: AppAction): boolean =>
            contract.validateEntry?.({ action: existingAction, inverseAction, redoAction }) === true;

        expect(validateExisting(existingInverse, existingRedo)).toBe(true);
        expect(
            validateExisting(
                {
                    type: 'updateMidiFxParam',
                    payload: {
                        trackId: 't1',
                        fxId: 'fx1',
                        paramId: 'rate',
                        value: 0.25,
                        expectedValuePresent: false,
                    },
                },
                existingRedo
            )
        ).toBe(false);
        expect(
            validateExisting(existingInverse, {
                type: 'updateMidiFxParam',
                payload: {
                    trackId: 't1',
                    fxId: 'fx1',
                    paramId: 'rate',
                    value: 0.5,
                    expectedValuePresent: false,
                },
            })
        ).toBe(false);

        const newAction = {
            type: 'updateMidiFxParam' as const,
            payload: { trackId: 't1', fxId: 'fx1', paramId: 'depth', value: 0.5 },
        };
        const deleteInverse = {
            type: 'updateMidiFxParam' as const,
            payload: {
                trackId: 't1',
                fxId: 'fx1',
                paramId: 'depth',
                value: 0.5,
                deleteParameter: true,
                expectedValue: 0.5,
                expectedValuePresent: true,
            },
        };
        const absentRedo = {
            type: 'updateMidiFxParam' as const,
            payload: {
                trackId: 't1',
                fxId: 'fx1',
                paramId: 'depth',
                value: 0.5,
                expectedValuePresent: false,
            },
        };
        const validateNew = (inverseAction: AppAction | null, redoAction?: AppAction): boolean =>
            contract.validateEntry?.({ action: newAction, inverseAction, redoAction }) === true;

        expect(validateNew(deleteInverse, absentRedo)).toBe(true);
        expect(
            validateNew(
                {
                    type: 'updateMidiFxParam',
                    payload: {
                        trackId: 't1',
                        fxId: 'fx1',
                        paramId: 'depth',
                        value: 0.5,
                        deleteParameter: true,
                        expectedValuePresent: false,
                    },
                },
                absentRedo
            )
        ).toBe(false);
        expect(
            validateNew(deleteInverse, {
                type: 'updateMidiFxParam',
                payload: {
                    trackId: 't1',
                    fxId: 'fx1',
                    paramId: 'depth',
                    value: 0.5,
                    expectedValue: 0.5,
                    expectedValuePresent: true,
                },
            })
        ).toBe(false);
    });

    it('rejects addMidiFx entries whose inverse snapshot or redo list guards are omitted or wrong', () => {
        const contract = getContract('addMidiFx');
        const action = {
            type: 'addMidiFx' as const,
            payload: { trackId: 't1', fxType: 'arp' as const, name: 'Arpeggiator', fxId: 'fx1' },
        };
        const expectedFx = {
            id: 'fx1',
            name: 'Arpeggiator',
            type: 'arp' as const,
            bypassed: false,
            parameterValues: {},
        };
        const inverse = {
            type: 'removeMidiFx' as const,
            payload: { trackId: 't1', fxId: 'fx1', expectedMidiFxIds: ['fx0', 'fx1'], expectedFx },
        };
        const redo = {
            type: 'addMidiFx' as const,
            payload: {
                trackId: 't1',
                fxType: 'arp' as const,
                name: 'Arpeggiator',
                fxId: 'fx1',
                expectedMidiFxIds: ['fx0'],
            },
        };
        const validate = (inverseAction: AppAction | null, redoAction?: AppAction): boolean =>
            contract.validateEntry?.({ action, inverseAction, redoAction }) === true;

        expect(validate(inverse, redo)).toBe(true);
        expect(validate(inverse, undefined)).toBe(true);
        expect(
            validate(
                { type: 'removeMidiFx', payload: { trackId: 't1', fxId: 'fx1', expectedMidiFxIds: ['fx0', 'fx1'] } },
                redo
            )
        ).toBe(false);
        expect(validate({ type: 'removeMidiFx', payload: { trackId: 't1', fxId: 'fx1', expectedFx } }, redo)).toBe(
            false
        );
        expect(
            validate(
                {
                    type: 'removeMidiFx',
                    payload: { trackId: 't1', fxId: 'fx1', expectedMidiFxIds: ['fx1', 'fx0'], expectedFx },
                },
                redo
            )
        ).toBe(false);
        expect(
            validate(
                { type: 'removeMidiFx', payload: { trackId: 't1', fxId: 'fx1', expectedMidiFxIds: [], expectedFx } },
                redo
            )
        ).toBe(false);
        expect(
            validate(
                {
                    type: 'removeMidiFx',
                    payload: {
                        trackId: 't1',
                        fxId: 'fx1',
                        expectedMidiFxIds: ['fx0', 123] as unknown as string[],
                        expectedFx,
                    },
                },
                redo
            )
        ).toBe(false);
        expect(
            validate(
                { ...inverse, payload: { ...inverse.payload, expectedFx: { ...expectedFx, name: 'Other' } } },
                redo
            )
        ).toBe(false);
        expect(
            validate(
                { ...inverse, payload: { ...inverse.payload, expectedFx: { ...expectedFx, bypassed: true } } },
                redo
            )
        ).toBe(false);
        expect(
            validate(
                {
                    ...inverse,
                    payload: { ...inverse.payload, expectedFx: { ...expectedFx, parameterValues: { rate: 0.5 } } },
                },
                redo
            )
        ).toBe(false);
        expect(
            validate(
                {
                    ...inverse,
                    payload: {
                        ...inverse.payload,
                        expectedFx: { ...expectedFx, parameterValues: null as unknown as Record<string, number> },
                    },
                },
                redo
            )
        ).toBe(false);
        expect(validate(inverse, action)).toBe(false);
        expect(validate(inverse, { ...redo, payload: { ...redo.payload, expectedMidiFxIds: ['fx0', 'fx1'] } })).toBe(
            false
        );
        expect(validate(inverse, { ...redo, payload: { ...redo.payload, expectedMidiFxIds: ['wrong'] } })).toBe(false);
        expect(
            validate(inverse, {
                ...redo,
                payload: { ...redo.payload, expectedMidiFxIds: [123] as unknown as string[] },
            })
        ).toBe(false);

        const unnamedAction = {
            type: 'addMidiFx' as const,
            payload: { trackId: 't1', fxType: 'arp' as const, fxId: 'fx1' },
        };
        const unnamedRedo = {
            type: 'addMidiFx' as const,
            payload: { trackId: 't1', fxType: 'arp' as const, fxId: 'fx1', expectedMidiFxIds: ['fx0'] },
        };
        expect(
            contract.validateEntry?.({
                action: unnamedAction,
                inverseAction: {
                    type: 'removeMidiFx',
                    payload: {
                        trackId: 't1',
                        fxId: 'fx1',
                        expectedMidiFxIds: ['fx0', 'fx1'],
                        expectedFx: { ...expectedFx, name: 'ARP' },
                    },
                },
                redoAction: unnamedRedo,
            })
        ).toBe(true);
    });

    it('rejects removeMidiFx entries whose inverse expected list or redo guards are omitted or inconsistent', () => {
        const contract = getContract('removeMidiFx');
        const fx = {
            id: 'fx1',
            name: 'Arpeggiator',
            type: 'arp' as const,
            bypassed: false,
            parameterValues: { rate: 0.25 },
        };
        const action = { type: 'removeMidiFx' as const, payload: { trackId: 't1', fxId: 'fx1' } };
        const inverse = {
            type: 'addMidiFx' as const,
            payload: {
                trackId: 't1',
                fxType: 'arp' as const,
                name: 'Arpeggiator',
                fxId: 'fx1',
                expectedMidiFxIds: ['fx0'],
                restore: { fx, atIndex: 1 },
            },
        };
        const redo = {
            type: 'removeMidiFx' as const,
            payload: { trackId: 't1', fxId: 'fx1', expectedMidiFxIds: ['fx0', 'fx1'], expectedFx: fx },
        };
        const validate = (inverseAction: AppAction | null, redoAction?: AppAction): boolean =>
            contract.validateEntry?.({ action, inverseAction, redoAction }) === true;

        expect(validate(inverse, redo)).toBe(true);
        expect(validate(inverse, undefined)).toBe(true);
        expect(validate({ ...inverse, payload: { ...inverse.payload, expectedMidiFxIds: undefined } }, redo)).toBe(
            false
        );
        expect(
            validate(
                { ...inverse, payload: { ...inverse.payload, expectedMidiFxIds: [123] as unknown as string[] } },
                redo
            )
        ).toBe(false);
        expect(validate({ ...inverse, payload: { ...inverse.payload, restore: { fx, atIndex: 2 } } }, redo)).toBe(
            false
        );
        expect(validate({ ...inverse, payload: { ...inverse.payload, restore: { fx, atIndex: -1 } } }, redo)).toBe(
            false
        );
        expect(validate({ ...inverse, payload: { ...inverse.payload, restore: { fx, atIndex: 0 } } }, redo)).toBe(
            false
        );
        expect(validate(inverse, { ...redo, payload: { ...redo.payload, expectedFx: undefined } })).toBe(false);
        expect(validate(inverse, { ...redo, payload: { ...redo.payload, expectedMidiFxIds: undefined } })).toBe(false);
        expect(validate(inverse, { ...redo, payload: { ...redo.payload, expectedFx: { ...fx, name: 'Other' } } })).toBe(
            false
        );
        expect(
            validate(inverse, { ...redo, payload: { ...redo.payload, expectedFx: { ...fx, bypassed: true } } })
        ).toBe(false);
        expect(
            validate(inverse, {
                ...redo,
                payload: { ...redo.payload, expectedFx: { ...fx, parameterValues: { rate: 0.5 } } },
            })
        ).toBe(false);
        expect(
            validate(inverse, {
                ...redo,
                payload: {
                    ...redo.payload,
                    expectedFx: { ...fx, parameterValues: null as unknown as Record<string, number> },
                },
            })
        ).toBe(false);
        expect(validate(inverse, { ...redo, payload: { ...redo.payload, expectedMidiFxIds: ['fx1', 'fx0'] } })).toBe(
            false
        );
        expect(validate(inverse, { ...redo, payload: { ...redo.payload, expectedMidiFxIds: ['fx0'] } })).toBe(false);
        expect(
            validate(inverse, {
                ...redo,
                payload: { ...redo.payload, expectedMidiFxIds: [123] as unknown as string[] },
            })
        ).toBe(false);
    });

    it('accepts a guarded delete forward action with a value-restore inverse and guarded-delete redo', () => {
        const contract = getContract('updateMidiFxParam');
        const deleteForward = {
            type: 'updateMidiFxParam' as const,
            payload: {
                trackId: 't1',
                fxId: 'fx1',
                paramId: 'rate',
                value: 0.5,
                deleteParameter: true,
                expectedValue: 0.5,
                expectedValuePresent: true,
            },
        };
        const restore = {
            type: 'updateMidiFxParam' as const,
            payload: {
                trackId: 't1',
                fxId: 'fx1',
                paramId: 'rate',
                value: 0.5,
                expectedValuePresent: false,
            },
        };
        const guardedDelete = deleteForward;
        const validate = (action: AppAction, inverseAction: AppAction | null, redoAction?: AppAction): boolean =>
            contract.validateEntry?.({ action, inverseAction, redoAction }) === true;

        expect(validate(deleteForward, restore, guardedDelete)).toBe(true);
        expect(validate(deleteForward, restore)).toBe(true);

        // The forward delete must name the value it expects to remove.
        expect(
            validate(
                {
                    ...deleteForward,
                    payload: { ...deleteForward.payload, expectedValue: 0.75 },
                },
                restore,
                guardedDelete
            )
        ).toBe(false);
        // Its inverse restores the value only while the parameter is absent.
        expect(
            validate(
                deleteForward,
                {
                    ...restore,
                    payload: { ...restore.payload, expectedValuePresent: true, expectedValue: 0.5 },
                },
                guardedDelete
            )
        ).toBe(false);
        // Its redo deletes only while that value is present.
        expect(
            validate(deleteForward, restore, {
                ...guardedDelete,
                payload: { ...guardedDelete.payload, expectedValuePresent: false, expectedValue: undefined },
            })
        ).toBe(false);
    });
});
