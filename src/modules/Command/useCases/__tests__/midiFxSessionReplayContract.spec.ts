import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getArrangementHandlers } from '#/modules/Arrangement/useCases';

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
});
