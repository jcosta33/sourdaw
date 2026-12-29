import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    addMidiFxToStrip,
    removeMidiFxFromStrip,
    updateMidiFxBypass,
    updateMidiFxParam,
} from '#/modules/AudioEngine/useCases';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { type Track, trackStore } from '../../../stores/trackStore';
import { addMidiFx } from '../../../useCases/device/addMidiFx';
import { updateMidiFxParam as updateMidiFxParamUseCase } from '../../../useCases/device/updateMidiFxParam';
import { handleAddMidiFx } from '../handleAddMidiFx';
import { handleBypassMidiFx } from '../handleBypassMidiFx';
import { handleRemoveMidiFx } from '../handleRemoveMidiFx';
import { handleUpdateMidiFxParam } from '../handleUpdateMidiFxParam';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        addMidiFxToStrip: vi.fn(),
        updateMidiFxBypass: vi.fn(),
        updateMidiFxParam: vi.fn(),
        removeMidiFxFromStrip: vi.fn(),
    };
});

const baseTrack: Track = {
    id: 'track-1',
    name: 'Track 1',
    kind: 'midi',
    muted: false,
    soloed: false,
    armed: false,
    gain: 0.8,
    pan: 0,
    color: '#ff0000',
    clips: [],
    devices: [],
    midiFx: [],
    sends: [],
    frozen: false,
    freezeState: { status: 'unfrozen' },
    parentId: null,
    collapsed: false,
    inputMonitoring: 'auto',
    hidden: false,
    disabled: false,
    height: 80,
    outputId: 'master',
    automationMode: 'read',
    groupId: null,
    soloSafe: false,
    notes: '',
    inputId: null,
    activeAlternativeId: 'alt-1',
    alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
    vcaGroupId: null,
    midiOutputTrackId: null,
    followChordTrack: false,
};

function validateSingleton<TAction extends AppAction>(
    handler: { validate?: (action: TAction, context: HandlerValidationContext) => boolean },
    action: TAction
): boolean | undefined {
    return handler.validate?.(action, { actions: [action], actionIndex: 0 });
}

describe('midiFxHandlers', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        trackStore.set({
            tracks: [
                {
                    ...baseTrack,
                    midiFx: [
                        {
                            id: 'fx1',
                            name: 'Arpeggiator',
                            type: 'arp',
                            bypassed: false,
                            parameterValues: { rate: 0.25 },
                        },
                    ],
                },
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
    });

    it('handleAddMidiFx executes, does not mutate payload, provides guarded inverse/redo, and syncs store + engine', () => {
        const action = {
            type: 'addMidiFx' as const,
            payload: { trackId: 'track-1', fxType: 'velocity' as const, name: 'Velocity', fxId: 'fx2' },
        };
        const snapshot = structuredClone(action);
        const desc = handleAddMidiFx.describe(action);
        expect(action).toEqual(snapshot);
        expect(desc.label).toBe('Add Velocity');
        expect(desc.inverseAction).toEqual({
            type: 'removeMidiFx',
            payload: {
                trackId: 'track-1',
                fxId: 'fx2',
                expectedMidiFxIds: ['fx1', 'fx2'],
                expectedFx: {
                    id: 'fx2',
                    name: 'Velocity',
                    type: 'velocity',
                    bypassed: false,
                    parameterValues: {},
                },
            },
        });
        expect(desc.redoAction).toEqual({
            type: 'addMidiFx',
            payload: {
                trackId: 'track-1',
                fxType: 'velocity',
                name: 'Velocity',
                fxId: 'fx2',
                expectedMidiFxIds: ['fx1'],
            },
        });

        const res = handleAddMidiFx.execute(action);
        expect(res).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks[0]?.midiFx).toHaveLength(2);
        expect(trackStore.value?.tracks[0]?.midiFx[1]).toEqual({
            id: 'fx2',
            name: 'Velocity',
            type: 'velocity',
            bypassed: false,
            parameterValues: {},
        });
        expect(addMidiFxToStrip).toHaveBeenCalledWith('track-1', 'fx2', 'velocity');
    });

    it('handleAddMidiFx handles restore payload with bypassed state and parameter values and syncs engine', () => {
        const action = {
            type: 'addMidiFx' as const,
            payload: {
                trackId: 'track-1',
                fxType: 'velocity' as const,
                restore: {
                    fx: {
                        id: 'fx-restored',
                        name: 'Velocity Restored',
                        type: 'velocity' as const,
                        bypassed: true,
                        parameterValues: { scale: 1.5 },
                    },
                    atIndex: 0,
                },
            },
        };
        const snapshot = structuredClone(action);
        const desc = handleAddMidiFx.describe(action);
        expect(action).toEqual(snapshot);
        expect(desc.label).toBe('Restore Velocity Restored');
        expect(desc.redoAction).toBeUndefined();
        expect(desc.inverseAction).toEqual({
            type: 'removeMidiFx',
            payload: {
                trackId: 'track-1',
                fxId: 'fx-restored',
                expectedMidiFxIds: ['fx-restored', 'fx1'],
                expectedFx: action.payload.restore.fx,
            },
        });

        const res = handleAddMidiFx.execute(action);
        expect(res).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks[0]?.midiFx[0]).toEqual({
            id: 'fx-restored',
            name: 'Velocity Restored',
            type: 'velocity',
            bypassed: true,
            parameterValues: { scale: 1.5 },
        });
        expect(addMidiFxToStrip).toHaveBeenCalledWith('track-1', 'fx-restored', 'velocity');
        expect(updateMidiFxBypass).toHaveBeenCalledWith('track-1', 'fx-restored', true);
        expect(updateMidiFxParam).toHaveBeenCalledWith('track-1', 'fx-restored', 'scale', 1.5);
    });

    it('handleRemoveMidiFx checks isNoop, describes, executes, and syncs store + engine', () => {
        const noopAction = { type: 'removeMidiFx' as const, payload: { trackId: 'track-1', fxId: 'nonexistent' } };
        expect(handleRemoveMidiFx.isNoop?.(noopAction)).toBe(true);

        const action = { type: 'removeMidiFx' as const, payload: { trackId: 'track-1', fxId: 'fx1' } };
        expect(handleRemoveMidiFx.isNoop?.(action)).toBe(false);

        const desc = handleRemoveMidiFx.describe(action);
        expect(desc.label).toBe('Remove Arpeggiator');
        expect(desc.inverseAction).toEqual({
            type: 'addMidiFx',
            payload: {
                trackId: 'track-1',
                fxType: 'arp',
                name: 'Arpeggiator',
                fxId: 'fx1',
                expectedMidiFxIds: [],
                restore: {
                    fx: {
                        id: 'fx1',
                        name: 'Arpeggiator',
                        type: 'arp',
                        bypassed: false,
                        parameterValues: { rate: 0.25 },
                    },
                    atIndex: 0,
                },
            },
        });
        expect(desc.redoAction).toEqual({
            type: 'removeMidiFx',
            payload: {
                trackId: 'track-1',
                fxId: 'fx1',
                expectedMidiFxIds: ['fx1'],
                expectedFx: {
                    id: 'fx1',
                    name: 'Arpeggiator',
                    type: 'arp',
                    bypassed: false,
                    parameterValues: { rate: 0.25 },
                },
            },
        });

        const res = handleRemoveMidiFx.execute(action);
        expect(res).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks[0]?.midiFx).toEqual([]);
        expect(removeMidiFxFromStrip).toHaveBeenCalledWith('track-1', 'fx1');
    });

    it('handleBypassMidiFx checks isNoop, describes, executes, and syncs store + engine', () => {
        const missingAction = {
            type: 'bypassMidiFx' as const,
            payload: { trackId: 'track-1', fxId: 'nonexistent', bypassed: true },
        };
        expect(handleBypassMidiFx.isNoop?.(missingAction)).toBe(true);
        expect(handleBypassMidiFx.execute(missingAction)).toEqual({ status: 'no-write' });

        const noopAction = {
            type: 'bypassMidiFx' as const,
            payload: { trackId: 'track-1', fxId: 'fx1', bypassed: false },
        };
        expect(handleBypassMidiFx.isNoop?.(noopAction)).toBe(true);

        const action = { type: 'bypassMidiFx' as const, payload: { trackId: 'track-1', fxId: 'fx1', bypassed: true } };
        expect(handleBypassMidiFx.isNoop?.(action)).toBe(false);

        const desc = handleBypassMidiFx.describe(action);
        expect(desc.label).toBe('Bypass MIDI FX');
        expect(desc.inverseAction).toEqual({
            type: 'bypassMidiFx',
            payload: { trackId: 'track-1', fxId: 'fx1', bypassed: false, expectedBypassed: true },
        });
        expect(desc.redoAction).toEqual({
            type: 'bypassMidiFx',
            payload: { trackId: 'track-1', fxId: 'fx1', bypassed: true, expectedBypassed: false },
        });

        const res = handleBypassMidiFx.execute(action);
        expect(res).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks[0]?.midiFx[0]?.bypassed).toBe(true);
        expect(updateMidiFxBypass).toHaveBeenCalledWith('track-1', 'fx1', true);
    });

    it('handleUpdateMidiFxParam checks isNoop, describes, executes, and syncs store + engine', () => {
        const noopAction = {
            type: 'updateMidiFxParam' as const,
            payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'rate', value: 0.25 },
        };
        expect(handleUpdateMidiFxParam.isNoop?.(noopAction)).toBe(true);

        const action = {
            type: 'updateMidiFxParam' as const,
            payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'rate', value: 0.5 },
        };
        expect(handleUpdateMidiFxParam.isNoop?.(action)).toBe(false);

        const desc = handleUpdateMidiFxParam.describe(action);
        expect(desc.label).toBe('Set Arpeggiator rate');
        expect(desc.inverseAction).toEqual({
            type: 'updateMidiFxParam',
            payload: {
                trackId: 'track-1',
                fxId: 'fx1',
                paramId: 'rate',
                value: 0.25,
                expectedValue: 0.5,
                expectedValuePresent: true,
            },
        });
        expect(desc.redoAction).toEqual({
            type: 'updateMidiFxParam',
            payload: {
                trackId: 'track-1',
                fxId: 'fx1',
                paramId: 'rate',
                value: 0.5,
                expectedValue: 0.25,
                expectedValuePresent: true,
            },
        });

        const res = handleUpdateMidiFxParam.execute(action);
        expect(res).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks[0]?.midiFx[0]?.parameterValues.rate).toBe(0.5);
        expect(updateMidiFxParam).toHaveBeenCalledWith('track-1', 'fx1', 'rate', 0.5);

        // Test deleteParameter (initially unset param or deleting param)
        const deleteAction = {
            type: 'updateMidiFxParam' as const,
            payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'nonexistent', value: 1, deleteParameter: true },
        };
        expect(handleUpdateMidiFxParam.isNoop?.(deleteAction)).toBe(true);

        // Describe setting an unset parameter (inverse should have deleteParameter: true)
        const setUnsetParamAction = {
            type: 'updateMidiFxParam' as const,
            payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'unsetValue', value: 2 },
        };
        const descUnset = handleUpdateMidiFxParam.describe(setUnsetParamAction);
        expect(descUnset.inverseAction).toEqual({
            type: 'updateMidiFxParam',
            payload: {
                trackId: 'track-1',
                fxId: 'fx1',
                paramId: 'unsetValue',
                value: 2,
                deleteParameter: true,
                expectedValue: 2,
                expectedValuePresent: true,
            },
        });
        expect(descUnset.redoAction).toEqual({
            type: 'updateMidiFxParam',
            payload: {
                trackId: 'track-1',
                fxId: 'fx1',
                paramId: 'unsetValue',
                value: 2,
                expectedValuePresent: false,
            },
        });
        expect(handleUpdateMidiFxParam.execute(setUnsetParamAction)).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks[0]?.midiFx[0]?.parameterValues).toHaveProperty('unsetValue', 2);
        expect(updateMidiFxParam).toHaveBeenCalledWith('track-1', 'fx1', 'unsetValue', 2);

        const removeSetParamAction = {
            type: 'updateMidiFxParam' as const,
            payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'unsetValue', value: 2, deleteParameter: true },
        };
        expect(handleUpdateMidiFxParam.isNoop?.(removeSetParamAction)).toBe(false);
        expect(handleUpdateMidiFxParam.execute(removeSetParamAction)).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks[0]?.midiFx[0]?.parameterValues).not.toHaveProperty('unsetValue');
        expect(updateMidiFxParam).toHaveBeenCalledWith('track-1', 'fx1', 'unsetValue', 2);

        // Deleting a known parameter resolves its TRACK_MIDI_FX_PARAMETERS fallback for the engine
        vi.mocked(updateMidiFxParam).mockClear();
        const removeKnownParamAction = {
            type: 'updateMidiFxParam' as const,
            payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'rate', value: 0.5, deleteParameter: true },
        };
        expect(handleUpdateMidiFxParam.isNoop?.(removeKnownParamAction)).toBe(false);
        expect(handleUpdateMidiFxParam.execute(removeKnownParamAction)).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks[0]?.midiFx[0]?.parameterValues).not.toHaveProperty('rate');
        expect(updateMidiFxParam).toHaveBeenCalledWith('track-1', 'fx1', 'rate', 0.25);
    });

    it('plans and validates multi-step batches using getPlannedTrackState context', () => {
        const batch: AppAction[] = [
            { type: 'addMidiFx', payload: { trackId: 'track-1', fxType: 'velocity', name: 'Velocity', fxId: 'fx2' } },
            { type: 'updateMidiFxParam', payload: { trackId: 'track-1', fxId: 'fx2', paramId: 'scale', value: 1.5 } },
            { type: 'bypassMidiFx', payload: { trackId: 'track-1', fxId: 'fx2', bypassed: true } },
            { type: 'removeMidiFx', payload: { trackId: 'track-1', fxId: 'fx2' } },
        ];

        expect(
            handleAddMidiFx.validate?.(batch[0] as Extract<AppAction, { type: 'addMidiFx' }>, {
                actions: batch,
                actionIndex: 0,
            })
        ).toBe(true);
        expect(
            handleUpdateMidiFxParam.validate?.(batch[1] as Extract<AppAction, { type: 'updateMidiFxParam' }>, {
                actions: batch,
                actionIndex: 1,
            })
        ).toBe(true);
        expect(
            handleBypassMidiFx.validate?.(batch[2] as Extract<AppAction, { type: 'bypassMidiFx' }>, {
                actions: batch,
                actionIndex: 2,
            })
        ).toBe(true);
        expect(
            handleRemoveMidiFx.validate?.(batch[3] as Extract<AppAction, { type: 'removeMidiFx' }>, {
                actions: batch,
                actionIndex: 3,
            })
        ).toBe(true);

        const paramDesc = handleUpdateMidiFxParam.describe(
            batch[1] as Extract<AppAction, { type: 'updateMidiFxParam' }>,
            { actions: batch, actionIndex: 1 }
        );
        expect(paramDesc.inverseAction).toEqual({
            type: 'updateMidiFxParam',
            payload: {
                trackId: 'track-1',
                fxId: 'fx2',
                paramId: 'scale',
                value: 1.5,
                deleteParameter: true,
                expectedValue: 1.5,
                expectedValuePresent: true,
            },
        });

        const removeDesc = handleRemoveMidiFx.describe(batch[3] as Extract<AppAction, { type: 'removeMidiFx' }>, {
            actions: batch,
            actionIndex: 3,
        });
        expect(removeDesc.inverseAction).toEqual({
            type: 'addMidiFx',
            payload: {
                trackId: 'track-1',
                fxType: 'velocity',
                name: 'Velocity',
                fxId: 'fx2',
                expectedMidiFxIds: ['fx1'],
                restore: {
                    fx: {
                        id: 'fx2',
                        name: 'Velocity',
                        type: 'velocity',
                        bypassed: true,
                        parameterValues: { scale: 1.5 },
                    },
                    atIndex: 1,
                },
            },
        });
    });

    it('returns conflict on diverged expected* guards, reports isNoop false, and exposes canReapplyAfterDivergence', () => {
        const divergedAdd = {
            type: 'addMidiFx' as const,
            payload: { trackId: 'track-1', fxType: 'velocity' as const, fxId: 'fx2', expectedMidiFxIds: [] },
        };
        expect(handleAddMidiFx.canReapplyAfterDivergence?.(divergedAdd)).toBe(true);
        expect(
            handleAddMidiFx.canReapplyAfterDivergence?.({
                type: 'addMidiFx',
                payload: { trackId: 'track-1', fxType: 'velocity', fxId: 'fx2' },
            })
        ).toBe(false);
        expect(handleAddMidiFx.execute(divergedAdd)).toEqual({ status: 'conflict' });
        expect(
            handleAddMidiFx.execute({
                type: 'addMidiFx',
                payload: { trackId: 'track-1', fxType: 'arp', fxId: 'fx1' },
            })
        ).toEqual({ status: 'conflict' });

        const divergedRemove = {
            type: 'removeMidiFx' as const,
            payload: {
                trackId: 'track-1',
                fxId: 'fx1',
                expectedMidiFxIds: ['fx1'],
                expectedFx: {
                    id: 'fx1',
                    name: 'Arpeggiator',
                    type: 'arp' as const,
                    bypassed: true,
                    parameterValues: { rate: 0.25 },
                },
            },
        };
        expect(handleRemoveMidiFx.canReapplyAfterDivergence?.(divergedRemove)).toBe(true);
        expect(handleRemoveMidiFx.isNoop?.(divergedRemove)).toBe(false);
        expect(handleRemoveMidiFx.execute(divergedRemove)).toEqual({ status: 'conflict' });

        const divergedBypass = {
            type: 'bypassMidiFx' as const,
            payload: { trackId: 'track-1', fxId: 'fx1', bypassed: false, expectedBypassed: true },
        };
        expect(handleBypassMidiFx.canReapplyAfterDivergence?.(divergedBypass)).toBe(true);
        expect(handleBypassMidiFx.isNoop?.(divergedBypass)).toBe(false);
        expect(handleBypassMidiFx.execute(divergedBypass)).toEqual({ status: 'conflict' });

        const divergedParam = {
            type: 'updateMidiFxParam' as const,
            payload: {
                trackId: 'track-1',
                fxId: 'fx1',
                paramId: 'rate',
                value: 0.5,
                expectedValue: 0.75,
                expectedValuePresent: true,
            },
        };
        expect(handleUpdateMidiFxParam.canReapplyAfterDivergence?.(divergedParam)).toBe(true);
        expect(handleUpdateMidiFxParam.isNoop?.(divergedParam)).toBe(false);
        expect(handleUpdateMidiFxParam.execute(divergedParam)).toEqual({ status: 'conflict' });

        expect(addMidiFxToStrip).not.toHaveBeenCalled();
        expect(removeMidiFxFromStrip).not.toHaveBeenCalled();
        expect(updateMidiFxBypass).not.toHaveBeenCalled();
        expect(updateMidiFxParam).not.toHaveBeenCalled();
    });

    it('validates session replay entries for all four MIDI FX handlers and rejects malformed pairs', () => {
        const addAction = {
            type: 'addMidiFx' as const,
            payload: { trackId: 'track-1', fxType: 'velocity' as const, name: 'Velocity', fxId: 'fx2' },
        };
        const addDesc = handleAddMidiFx.describe(addAction);
        expect(
            handleAddMidiFx.validateSessionEntry?.({
                action: addAction,
                inverseAction: addDesc.inverseAction ?? null,
                redoAction: addDesc.redoAction,
            })
        ).toBe(true);
        expect(
            handleAddMidiFx.validateSessionEntry?.({
                action: { type: 'addMidiFx', payload: { trackId: 'track-1', fxType: 'velocity', fxId: '' } },
                inverseAction: { type: 'removeMidiFx', payload: { trackId: 'track-1', fxId: '' } },
                redoAction: undefined,
            })
        ).toBe(false);
        expect(
            handleAddMidiFx.validateSessionEntry?.({
                action: addAction,
                inverseAction: { type: 'removeMidiFx', payload: { trackId: 'track-1', fxId: 'other' } },
                redoAction: undefined,
            })
        ).toBe(false);
        expect(
            handleAddMidiFx.validateSessionEntry?.({
                action: {
                    type: 'addMidiFx',
                    payload: {
                        trackId: 'track-1',
                        fxType: 'velocity',
                        fxId: 'fx2',
                        restore: {
                            fx: { id: 'fx2', name: 'Velocity', type: 'velocity', bypassed: false, parameterValues: {} },
                            atIndex: 0,
                        },
                    },
                },
                inverseAction: addDesc.inverseAction ?? null,
                redoAction: undefined,
            })
        ).toBe(false);

        const removeAction = { type: 'removeMidiFx' as const, payload: { trackId: 'track-1', fxId: 'fx1' } };
        const removeDesc = handleRemoveMidiFx.describe(removeAction);
        expect(
            handleRemoveMidiFx.validateSessionEntry?.({
                action: removeAction,
                inverseAction: removeDesc.inverseAction ?? null,
                redoAction: removeDesc.redoAction,
            })
        ).toBe(true);
        expect(
            handleRemoveMidiFx.validateSessionEntry?.({
                action: removeAction,
                inverseAction: {
                    type: 'addMidiFx',
                    payload: { trackId: 'track-1', fxType: 'arp', fxId: 'fx1' },
                },
                redoAction: undefined,
            })
        ).toBe(false);
        expect(
            handleRemoveMidiFx.validateSessionEntry?.({
                action: removeAction,
                inverseAction: {
                    type: 'addMidiFx',
                    payload: {
                        trackId: 'track-1',
                        fxType: 'velocity',
                        fxId: 'fx1',
                        restore: {
                            fx: {
                                id: 'fx1',
                                name: 'Arpeggiator',
                                type: 'arp',
                                bypassed: false,
                                parameterValues: { rate: 0.25 },
                            },
                            atIndex: 0,
                        },
                    },
                },
                redoAction: undefined,
            })
        ).toBe(false);

        const bypassAction = {
            type: 'bypassMidiFx' as const,
            payload: { trackId: 'track-1', fxId: 'fx1', bypassed: true },
        };
        const bypassDesc = handleBypassMidiFx.describe(bypassAction);
        expect(
            handleBypassMidiFx.validateSessionEntry?.({
                action: bypassAction,
                inverseAction: bypassDesc.inverseAction ?? null,
                redoAction: bypassDesc.redoAction,
            })
        ).toBe(true);
        expect(
            handleBypassMidiFx.validateSessionEntry?.({
                action: bypassAction,
                inverseAction: { type: 'bypassMidiFx', payload: { trackId: 'track-1', fxId: 'fx1', bypassed: true } },
                redoAction: undefined,
            })
        ).toBe(false);
        expect(
            handleBypassMidiFx.validateSessionEntry?.({
                action: bypassAction,
                inverseAction: bypassDesc.inverseAction ?? null,
                redoAction: { type: 'bypassMidiFx', payload: { trackId: 'track-1', fxId: 'fx1', bypassed: false } },
            })
        ).toBe(false);

        const paramAction = {
            type: 'updateMidiFxParam' as const,
            payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'rate', value: 0.5 },
        };
        const paramDesc = handleUpdateMidiFxParam.describe(paramAction);
        expect(
            handleUpdateMidiFxParam.validateSessionEntry?.({
                action: paramAction,
                inverseAction: paramDesc.inverseAction ?? null,
                redoAction: paramDesc.redoAction,
            })
        ).toBe(true);
        expect(
            handleUpdateMidiFxParam.validateSessionEntry?.({
                action: paramAction,
                inverseAction: {
                    type: 'updateMidiFxParam',
                    payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'rate', value: 0.5 },
                },
                redoAction: undefined,
            })
        ).toBe(false);
        expect(
            handleUpdateMidiFxParam.validateSessionEntry?.({
                action: paramAction,
                inverseAction: {
                    type: 'updateMidiFxParam',
                    payload: {
                        trackId: 'track-1',
                        fxId: 'fx1',
                        paramId: 'rate',
                        value: 0.25,
                        deleteParameter: true,
                    },
                },
                redoAction: undefined,
            })
        ).toBe(false);
        expect(
            handleUpdateMidiFxParam.validateSessionEntry?.({
                action: { ...paramAction, payload: { ...paramAction.payload, deleteParameter: true } },
                inverseAction: paramDesc.inverseAction ?? null,
                redoAction: undefined,
            })
        ).toBe(false);
    });

    it('accepts describe-shaped updateMidiFxParam entries for existing and new states while refusing forward deleteParameter entries', () => {
        const existingAction = {
            type: 'updateMidiFxParam' as const,
            payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'rate', value: 0.5 },
        };
        const existingDesc = handleUpdateMidiFxParam.describe(existingAction);
        expect(
            handleUpdateMidiFxParam.validateSessionEntry?.({
                action: existingAction,
                inverseAction: existingDesc.inverseAction ?? null,
                redoAction: existingDesc.redoAction,
            })
        ).toBe(true);

        const newAction = {
            type: 'updateMidiFxParam' as const,
            payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'depth', value: 0.5 },
        };
        const newDesc = handleUpdateMidiFxParam.describe(newAction);
        expect(newDesc.inverseAction).toMatchObject({ payload: { deleteParameter: true } });
        expect(newDesc.redoAction).toMatchObject({ payload: { expectedValuePresent: false } });
        expect(
            handleUpdateMidiFxParam.validateSessionEntry?.({
                action: newAction,
                inverseAction: newDesc.inverseAction ?? null,
                redoAction: newDesc.redoAction,
            })
        ).toBe(true);

        const deleteAction = {
            type: 'updateMidiFxParam' as const,
            payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'rate', value: 0.25, deleteParameter: true },
        };
        const deleteDesc = handleUpdateMidiFxParam.describe(deleteAction);
        expect(deleteDesc.inverseAction).toEqual({
            type: 'updateMidiFxParam',
            payload: {
                trackId: 'track-1',
                fxId: 'fx1',
                paramId: 'rate',
                value: 0.25,
                expectedValuePresent: false,
            },
        });
        expect(deleteDesc.redoAction).toEqual({
            type: 'updateMidiFxParam',
            payload: {
                trackId: 'track-1',
                fxId: 'fx1',
                paramId: 'rate',
                value: 0.25,
                deleteParameter: true,
                expectedValue: 0.25,
                expectedValuePresent: true,
            },
        });
        expect(
            handleUpdateMidiFxParam.validateSessionEntry?.({
                action: deleteAction,
                inverseAction: deleteDesc.inverseAction ?? null,
                redoAction: deleteDesc.redoAction,
            })
        ).toBe(false);

        const absentDeleteAction = {
            type: 'updateMidiFxParam' as const,
            payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'absent', value: 0.5, deleteParameter: true },
        };
        expect(handleUpdateMidiFxParam.describe(absentDeleteAction).inverseAction).toBeNull();
    });

    it('observes expectedValuePresent as the sole mismatching guard in validate, isNoop, execute, and canReapplyAfterDivergence', () => {
        const presentWhenExpectedAbsent = {
            type: 'updateMidiFxParam' as const,
            payload: {
                trackId: 'track-1',
                fxId: 'fx1',
                paramId: 'rate',
                value: 0.25,
                expectedValuePresent: false,
            },
        };
        expect(handleUpdateMidiFxParam.canReapplyAfterDivergence?.(presentWhenExpectedAbsent)).toBe(true);
        expect(validateSingleton(handleUpdateMidiFxParam, presentWhenExpectedAbsent)).toBe(false);
        expect(handleUpdateMidiFxParam.isNoop?.(presentWhenExpectedAbsent)).toBe(false);
        expect(handleUpdateMidiFxParam.execute(presentWhenExpectedAbsent)).toEqual({ status: 'conflict' });
        expect(trackStore.value?.tracks[0]?.midiFx[0]?.parameterValues).toEqual({ rate: 0.25 });

        const unsetWhenExpectedPresent = {
            type: 'updateMidiFxParam' as const,
            payload: {
                trackId: 'track-1',
                fxId: 'fx1',
                paramId: 'chance',
                value: 50,
                expectedValuePresent: true,
            },
        };
        expect(handleUpdateMidiFxParam.canReapplyAfterDivergence?.(unsetWhenExpectedPresent)).toBe(false);
        expect(validateSingleton(handleUpdateMidiFxParam, unsetWhenExpectedPresent)).toBe(false);
        expect(handleUpdateMidiFxParam.isNoop?.(unsetWhenExpectedPresent)).toBe(false);
        expect(handleUpdateMidiFxParam.execute(unsetWhenExpectedPresent)).toEqual({ status: 'conflict' });
        expect(trackStore.value?.tracks[0]?.midiFx[0]?.parameterValues).not.toHaveProperty('chance');
        expect(updateMidiFxParam).not.toHaveBeenCalled();
    });

    it('rejects invalid addMidiFx restore payloads, non-MIDI tracks, and duplicate fxIds', () => {
        const existingTracks = trackStore.value?.tracks ?? [];
        trackStore.set({
            tracks: [...existingTracks, { ...baseTrack, id: 'audio-track', kind: 'audio', midiFx: [] }],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const baseRestoreFx = {
            id: 'fx-restored',
            name: 'Velocity',
            type: 'velocity' as const,
            bypassed: false,
            parameterValues: {},
        };

        const invalidRestores: Array<Extract<AppAction, { type: 'addMidiFx' }>> = [
            {
                type: 'addMidiFx',
                payload: {
                    trackId: 'track-1',
                    fxType: 'arp',
                    restore: { fx: baseRestoreFx, atIndex: 0 },
                },
            },
            {
                type: 'addMidiFx',
                payload: {
                    trackId: 'track-1',
                    fxType: 'velocity',
                    restore: { fx: baseRestoreFx, atIndex: -1 },
                },
            },
            {
                type: 'addMidiFx',
                payload: {
                    trackId: 'track-1',
                    fxType: 'velocity',
                    restore: { fx: baseRestoreFx, atIndex: 2 },
                },
            },
            {
                type: 'addMidiFx',
                payload: {
                    trackId: 'track-1',
                    fxType: 'velocity',
                    restore: { fx: baseRestoreFx, atIndex: 0.5 },
                },
            },
            {
                type: 'addMidiFx',
                payload: {
                    trackId: 'track-1',
                    fxType: 'velocity',
                    fxId: 'different-id',
                    restore: { fx: baseRestoreFx, atIndex: 0 },
                },
            },
            {
                type: 'addMidiFx',
                payload: {
                    trackId: 'track-1',
                    fxType: 'velocity',
                    restore: { fx: { ...baseRestoreFx, id: '' }, atIndex: 0 },
                },
            },
            {
                type: 'addMidiFx',
                payload: {
                    trackId: 'audio-track',
                    fxType: 'velocity',
                    restore: { fx: baseRestoreFx, atIndex: 0 },
                },
            },
            {
                type: 'addMidiFx',
                payload: {
                    trackId: 'track-1',
                    fxType: 'arp',
                    restore: { fx: { ...baseRestoreFx, id: 'fx1', type: 'arp' }, atIndex: 0 },
                },
            },
        ];

        for (const action of invalidRestores) {
            expect(validateSingleton(handleAddMidiFx, action)).toBe(false);
            expect(handleAddMidiFx.execute(action)).toEqual({ status: 'conflict' });
        }

        expect(
            validateSingleton(handleAddMidiFx, {
                type: 'addMidiFx',
                payload: { trackId: 'audio-track', fxType: 'velocity', fxId: 'fx-audio' },
            })
        ).toBe(false);
        expect(
            validateSingleton(handleAddMidiFx, {
                type: 'addMidiFx',
                payload: { trackId: 'track-1', fxType: 'velocity', fxId: '' },
            })
        ).toBe(false);
        expect(
            validateSingleton(handleAddMidiFx, {
                type: 'addMidiFx',
                payload: { trackId: 'track-1', fxType: 'velocity', fxId: 'fx1' },
            })
        ).toBe(false);
        expect(
            validateSingleton(handleAddMidiFx, {
                type: 'addMidiFx',
                payload: { trackId: 'track-1', fxType: 'velocity', fxId: 'fx2', expectedMidiFxIds: [] },
            })
        ).toBe(false);
        expect(addMidiFxToStrip).not.toHaveBeenCalled();
    });

    it('rejects removeMidiFx expectedMidiFxIds length/order mismatches, missing fxId, and expectedFx mismatches', () => {
        trackStore.set({
            tracks: [
                {
                    ...baseTrack,
                    midiFx: [
                        { id: 'fx1', name: 'Arp', type: 'arp', bypassed: false, parameterValues: { rate: 0.25 } },
                        { id: 'fx2', name: 'Vel', type: 'velocity', bypassed: false, parameterValues: { scale: 1 } },
                    ],
                },
                { ...baseTrack, id: 'audio-track', kind: 'audio', midiFx: [] },
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const matchingFx1 = {
            id: 'fx1',
            name: 'Arp',
            type: 'arp' as const,
            bypassed: false,
            parameterValues: { rate: 0.25 },
        };

        const invalidRemoves: Array<Extract<AppAction, { type: 'removeMidiFx' }>> = [
            {
                type: 'removeMidiFx',
                payload: { trackId: 'track-1', fxId: 'fx1', expectedMidiFxIds: ['fx1'] },
            },
            {
                type: 'removeMidiFx',
                payload: { trackId: 'track-1', fxId: 'fx1', expectedMidiFxIds: ['fx2', 'fx1'] },
            },
            {
                type: 'removeMidiFx',
                payload: { trackId: 'track-1', fxId: 'missing-fx', expectedMidiFxIds: ['fx1', 'fx2'] },
            },
            {
                type: 'removeMidiFx',
                payload: {
                    trackId: 'track-1',
                    fxId: 'fx1',
                    expectedMidiFxIds: ['fx1', 'fx2'],
                    expectedFx: { ...matchingFx1, name: 'Other' },
                },
            },
            {
                type: 'removeMidiFx',
                payload: {
                    trackId: 'track-1',
                    fxId: 'fx1',
                    expectedMidiFxIds: ['fx1', 'fx2'],
                    expectedFx: { ...matchingFx1, parameterValues: { rate: 0.5 } },
                },
            },
        ];

        for (const action of invalidRemoves) {
            expect(validateSingleton(handleRemoveMidiFx, action)).toBe(false);
            expect(handleRemoveMidiFx.execute(action)).toEqual({ status: 'conflict' });
        }

        expect(
            validateSingleton(handleRemoveMidiFx, { type: 'removeMidiFx', payload: { trackId: 'track-1', fxId: '' } })
        ).toBe(false);
        expect(
            validateSingleton(handleRemoveMidiFx, {
                type: 'removeMidiFx',
                payload: { trackId: 'audio-track', fxId: 'fx1' },
            })
        ).toBe(false);
        expect(removeMidiFxFromStrip).not.toHaveBeenCalled();
    });

    it('rejects negative validate and validateSessionEntry cases across all four MIDI FX handlers', () => {
        expect(
            validateSingleton(handleBypassMidiFx, {
                type: 'bypassMidiFx',
                payload: { trackId: 'track-1', fxId: '', bypassed: true },
            })
        ).toBe(false);
        expect(
            validateSingleton(handleBypassMidiFx, {
                type: 'bypassMidiFx',
                payload: { trackId: 'track-1', fxId: 'missing', bypassed: true },
            })
        ).toBe(false);
        expect(
            validateSingleton(handleBypassMidiFx, {
                type: 'bypassMidiFx',
                payload: { trackId: 'track-1', fxId: 'fx1', bypassed: true, expectedBypassed: true },
            })
        ).toBe(false);
        expect(
            validateSingleton(handleBypassMidiFx, {
                type: 'bypassMidiFx',
                payload: { trackId: 'track-1', fxId: 'fx1', bypassed: true, expectedMidiFxIds: [] },
            })
        ).toBe(false);
        expect(
            validateSingleton(handleUpdateMidiFxParam, {
                type: 'updateMidiFxParam',
                payload: { trackId: 'track-1', fxId: '', paramId: 'rate', value: 0.5 },
            })
        ).toBe(false);
        expect(
            validateSingleton(handleUpdateMidiFxParam, {
                type: 'updateMidiFxParam',
                payload: { trackId: 'track-1', fxId: 'fx1', paramId: '', value: 0.5 },
            })
        ).toBe(false);
        expect(
            validateSingleton(handleUpdateMidiFxParam, {
                type: 'updateMidiFxParam',
                payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'rate', value: Number.NaN },
            })
        ).toBe(false);
        expect(
            validateSingleton(handleUpdateMidiFxParam, {
                type: 'updateMidiFxParam',
                payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'rate', value: 0.5, expectedValue: 0.75 },
            })
        ).toBe(false);
        expect(
            validateSingleton(handleUpdateMidiFxParam, {
                type: 'updateMidiFxParam',
                payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'rate', value: 0.5, expectedMidiFxIds: [] },
            })
        ).toBe(false);

        const addAction = {
            type: 'addMidiFx' as const,
            payload: { trackId: 'track-1', fxType: 'velocity' as const, name: 'Velocity', fxId: 'fx2' },
        };
        const addDesc = handleAddMidiFx.describe(addAction);
        expect(
            handleAddMidiFx.validateSessionEntry?.({
                action: addAction,
                inverseAction: addDesc.inverseAction ?? null,
                redoAction: {
                    type: 'addMidiFx',
                    payload: {
                        trackId: 'track-1',
                        fxType: 'velocity',
                        name: 'Velocity',
                        fxId: 'fx2',
                        expectedMidiFxIds: ['wrong'],
                    },
                },
            })
        ).toBe(false);

        const removeAction = { type: 'removeMidiFx' as const, payload: { trackId: 'track-1', fxId: 'fx1' } };
        const removeDesc = handleRemoveMidiFx.describe(removeAction);
        expect(
            handleRemoveMidiFx.validateSessionEntry?.({
                action: removeAction,
                inverseAction: removeDesc.inverseAction ?? null,
                redoAction: {
                    type: 'removeMidiFx',
                    payload: {
                        trackId: 'track-1',
                        fxId: 'fx1',
                        expectedFx: {
                            id: 'fx1',
                            name: 'Wrong',
                            type: 'arp',
                            bypassed: false,
                            parameterValues: { rate: 0.25 },
                        },
                    },
                },
            })
        ).toBe(false);

        const bypassAction = {
            type: 'bypassMidiFx' as const,
            payload: { trackId: 'track-1', fxId: 'fx1', bypassed: true },
        };
        const bypassDesc = handleBypassMidiFx.describe(bypassAction);
        expect(
            handleBypassMidiFx.validateSessionEntry?.({
                action: bypassAction,
                inverseAction: {
                    type: 'bypassMidiFx',
                    payload: { trackId: 'track-1', fxId: 'fx1', bypassed: false, expectedBypassed: false },
                },
                redoAction: bypassDesc.redoAction,
            })
        ).toBe(false);

        const paramAction = {
            type: 'updateMidiFxParam' as const,
            payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'rate', value: 0.5 },
        };
        const paramDesc = handleUpdateMidiFxParam.describe(paramAction);
        expect(
            handleUpdateMidiFxParam.validateSessionEntry?.({
                action: paramAction,
                inverseAction: paramDesc.inverseAction ?? null,
                redoAction: {
                    type: 'updateMidiFxParam',
                    payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'rate', value: 0.5, deleteParameter: true },
                },
            })
        ).toBe(false);
    });

    it('rejects adding MIDI FX when fxId collides with another track midiFx ID', () => {
        trackStore.set({
            tracks: [
                { ...baseTrack, id: 'track-1', midiFx: [] },
                {
                    ...baseTrack,
                    id: 'track-2',
                    name: 'Track 2',
                    midiFx: [
                        {
                            id: 'fx-other',
                            name: 'Arpeggiator',
                            type: 'arp',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                },
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const snapshot = structuredClone(trackStore.value);
        const action = {
            type: 'addMidiFx' as const,
            payload: { trackId: 'track-1', fxType: 'velocity' as const, fxId: 'fx-other' },
        };

        expect(addMidiFx('track-1', 'velocity', 'Velocity', { fxId: 'fx-other' })).toBe(false);
        expect(trackStore.value).toEqual(snapshot);
        expect(addMidiFxToStrip).not.toHaveBeenCalled();

        expect(validateSingleton(handleAddMidiFx, action)).toBe(false);
        expect(handleAddMidiFx.execute(action)).toEqual({ status: 'conflict' });
        expect(trackStore.value).toEqual(snapshot);
        expect(addMidiFxToStrip).not.toHaveBeenCalled();
    });

    it('rejects adding MIDI FX when fxId collides with another track device, clip, or track ID', () => {
        trackStore.set({
            tracks: [
                { ...baseTrack, id: 'track-1', midiFx: [] },
                {
                    ...baseTrack,
                    id: 'track-2',
                    name: 'Track 2',
                    devices: [
                        {
                            id: 'dev-other',
                            name: 'Synth',
                            type: 'builtin-synth',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                    clips: [
                        {
                            id: 'clip-other',
                            trackId: 'track-2',
                            name: 'Clip',
                            startBeat: 0,
                            endBeat: 4,
                            type: 'midi',
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                            gain: 1,
                            color: '#00ff00',
                            locked: false,
                            muted: false,
                        },
                    ],
                },
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const snapshot = structuredClone(trackStore.value);

        for (const collidingId of ['dev-other', 'clip-other', 'track-2'] as const) {
            const action = {
                type: 'addMidiFx' as const,
                payload: { trackId: 'track-1', fxType: 'velocity' as const, fxId: collidingId },
            };

            expect(addMidiFx('track-1', 'velocity', 'Velocity', { fxId: collidingId })).toBe(false);
            expect(trackStore.value).toEqual(snapshot);
            expect(validateSingleton(handleAddMidiFx, action)).toBe(false);
            expect(handleAddMidiFx.execute(action)).toEqual({ status: 'conflict' });
            expect(trackStore.value).toEqual(snapshot);
        }

        expect(addMidiFxToStrip).not.toHaveBeenCalled();
    });

    it('validates cross-track fxId uniqueness across multi-step batch actions using context', () => {
        trackStore.set({
            tracks: [
                { ...baseTrack, id: 'track-1', midiFx: [] },
                {
                    ...baseTrack,
                    id: 'track-2',
                    name: 'Track 2',
                    midiFx: [
                        {
                            id: 'fx-other',
                            name: 'Arpeggiator',
                            type: 'arp',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                },
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const duplicateInBatch: AppAction[] = [
            { type: 'addMidiFx', payload: { trackId: 'track-2', fxType: 'arp', fxId: 'fx-batch' } },
            { type: 'addMidiFx', payload: { trackId: 'track-1', fxType: 'velocity', fxId: 'fx-batch' } },
        ];
        expect(
            handleAddMidiFx.validate?.(duplicateInBatch[1] as Extract<AppAction, { type: 'addMidiFx' }>, {
                actions: duplicateInBatch,
                actionIndex: 1,
            })
        ).toBe(false);

        const reuseAfterRemove: AppAction[] = [
            { type: 'removeMidiFx', payload: { trackId: 'track-2', fxId: 'fx-other' } },
            { type: 'addMidiFx', payload: { trackId: 'track-1', fxType: 'velocity', fxId: 'fx-other' } },
        ];
        expect(
            handleAddMidiFx.validate?.(reuseAfterRemove[1] as Extract<AppAction, { type: 'addMidiFx' }>, {
                actions: reuseAfterRemove,
                actionIndex: 1,
            })
        ).toBe(true);

        const collideWithNewTrackMidiFx: AppAction[] = [
            { type: 'addTrack', payload: { id: 'track-3', kind: 'midi' } },
            { type: 'addMidiFx', payload: { trackId: 'track-3', fxType: 'arp', fxId: 'fx-new-track' } },
            { type: 'addMidiFx', payload: { trackId: 'track-1', fxType: 'velocity', fxId: 'fx-new-track' } },
        ];
        expect(
            handleAddMidiFx.validate?.(collideWithNewTrackMidiFx[2] as Extract<AppAction, { type: 'addMidiFx' }>, {
                actions: collideWithNewTrackMidiFx,
                actionIndex: 2,
            })
        ).toBe(false);
    });

    it('rejects adding MIDI FX when fxId collides with prior clip, alternative, or restoreTracks batch actions', () => {
        trackStore.set({
            tracks: [
                { ...baseTrack, id: 'track-1', midiFx: [] },
                { ...baseTrack, id: 'track-2', name: 'Track 2', midiFx: [] },
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const clipBatch: AppAction[] = [
            {
                type: 'addClip',
                payload: { id: 'clip-batch', trackId: 'track-2', startBeat: 0, endBeat: 4, name: 'Clip' },
            },
            { type: 'addMidiFx', payload: { trackId: 'track-1', fxType: 'velocity', fxId: 'clip-batch' } },
        ];
        expect(
            handleAddMidiFx.validate?.(clipBatch[1] as Extract<AppAction, { type: 'addMidiFx' }>, {
                actions: clipBatch,
                actionIndex: 1,
            })
        ).toBe(false);

        const altBatch: AppAction[] = [
            {
                type: 'createTrackAlternative',
                payload: { trackId: 'track-2', name: 'Alt 2', duplicateActive: false, alternativeId: 'alt-batch' },
            },
            { type: 'addMidiFx', payload: { trackId: 'track-1', fxType: 'velocity', fxId: 'alt-batch' } },
        ];
        expect(
            handleAddMidiFx.validate?.(altBatch[1] as Extract<AppAction, { type: 'addMidiFx' }>, {
                actions: altBatch,
                actionIndex: 1,
            })
        ).toBe(false);

        const restoredTrackSnapshot = {
            ...baseTrack,
            id: 'track-3',
            name: 'Restored Track',
            midiFx: [
                {
                    id: 'fx-restored-track',
                    name: 'Arpeggiator',
                    type: 'arp' as const,
                    bypassed: false,
                    parameterValues: {},
                },
            ],
            devices: [
                {
                    id: 'dev-restored-track',
                    name: 'Synth',
                    type: 'builtin-synth',
                    bypassed: false,
                    parameterValues: {},
                },
            ],
            clips: [
                {
                    id: 'clip-restored-track',
                    trackId: 'track-3',
                    name: 'Restored Clip',
                    startBeat: 0,
                    endBeat: 4,
                    type: 'midi' as const,
                    fadeInBeats: 0,
                    fadeOutBeats: 0,
                    gain: 1,
                    color: '#00ff00',
                    locked: false,
                    muted: false,
                },
            ],
        };

        for (const collidingId of [
            'track-3',
            'fx-restored-track',
            'dev-restored-track',
            'clip-restored-track',
        ] as const) {
            const restoreBatch: AppAction[] = [
                {
                    type: 'restoreTracks',
                    payload: {
                        restores: [
                            {
                                trackId: 'track-3',
                                trackSnapshot: restoredTrackSnapshot,
                                trackName: 'Restored Track',
                                trackKind: 'midi',
                                trackGain: 0.8,
                                trackParentId: null,
                                trackIndex: 2,
                                wasSelected: false,
                                routingPatches: [],
                                automationLaneSnapshots: [],
                                clipSatellites: [],
                                midiNotesByClipId: {},
                                midiCcByClipId: {},
                                midiPitchBendByClipId: {},
                                takeLaneSnapshots: [],
                                sidechainRouteSnapshots: [],
                                ownedModulatorSnapshots: [],
                                incomingModulationMappingSnapshots: [],
                            },
                        ],
                    },
                },
                { type: 'addMidiFx', payload: { trackId: 'track-1', fxType: 'velocity', fxId: collidingId } },
            ];
            expect(
                handleAddMidiFx.validate?.(restoreBatch[1] as Extract<AppAction, { type: 'addMidiFx' }>, {
                    actions: restoreBatch,
                    actionIndex: 1,
                })
            ).toBe(false);
        }
    });

    it('rejects non-finite parameter values in updateMidiFxParam use case and handleUpdateMidiFxParam.execute', () => {
        const snapshot = structuredClone(trackStore.value);
        for (const badValue of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
            expect(
                updateMidiFxParamUseCase({ trackId: 'track-1', fxId: 'fx1', paramId: 'rate', value: badValue })
            ).toBe(false);
            expect(trackStore.value).toEqual(snapshot);

            expect(
                handleUpdateMidiFxParam.execute({
                    type: 'updateMidiFxParam',
                    payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'rate', value: badValue },
                })
            ).toEqual({ status: 'no-write' });
            expect(trackStore.value).toEqual(snapshot);
        }
        expect(updateMidiFxParam).not.toHaveBeenCalled();
    });

    it('rejects non-finite restore parameterValues and malformed restore.fx in handleAddMidiFx and addMidiFx', () => {
        const snapshot = structuredClone(trackStore.value);

        for (const badValue of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
            const badRestoreAction: Extract<AppAction, { type: 'addMidiFx' }> = {
                type: 'addMidiFx',
                payload: {
                    trackId: 'track-1',
                    fxType: 'velocity',
                    restore: {
                        fx: {
                            id: 'fx-bad-param',
                            name: 'Velocity',
                            type: 'velocity',
                            bypassed: false,
                            parameterValues: { scale: badValue },
                        },
                        atIndex: 0,
                    },
                },
            };

            expect(validateSingleton(handleAddMidiFx, badRestoreAction)).toBe(false);
            expect(handleAddMidiFx.execute(badRestoreAction)).toEqual({ status: 'conflict' });
            expect(trackStore.value).toEqual(snapshot);

            expect(
                addMidiFx('track-1', 'velocity', 'Velocity', {
                    fxId: 'fx-nan',
                    parameterValues: { scale: badValue },
                })
            ).toBe(false);
            expect(trackStore.value).toEqual(snapshot);
        }

        const malformedRestoreAction = {
            type: 'addMidiFx',
            payload: {
                trackId: 'track-1',
                fxType: 'velocity',
                restore: {
                    fx: {
                        id: 'fx-malformed',
                        name: 123 as unknown as string,
                        type: 'velocity',
                        bypassed: false,
                        parameterValues: {},
                    },
                    atIndex: 0,
                },
            },
        } as Extract<AppAction, { type: 'addMidiFx' }>;

        expect(validateSingleton(handleAddMidiFx, malformedRestoreAction)).toBe(false);
        expect(handleAddMidiFx.execute(malformedRestoreAction)).toEqual({ status: 'conflict' });
        expect(trackStore.value).toEqual(snapshot);
        expect(addMidiFxToStrip).not.toHaveBeenCalled();
    });

    it('covers handleAddMidiFx edge branches across describe, execute, and validateSessionEntry', () => {
        const currentTracks = trackStore.value?.tracks ?? [];
        trackStore.set({
            tracks: [...currentTracks, { ...baseTrack, id: 'audio-track', kind: 'audio', midiFx: [] }],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const addAction: Extract<AppAction, { type: 'addMidiFx' }> = {
            type: 'addMidiFx',
            payload: { trackId: 'track-1', fxType: 'velocity', name: 'Velocity', fxId: 'fx2' },
        };

        // validateSessionEntry requires complete inverse guards and a redo list consistent with them
        const fullyGuardedInverse = {
            type: 'removeMidiFx' as const,
            payload: {
                trackId: 'track-1',
                fxId: 'fx2',
                expectedMidiFxIds: ['fx1', 'fx2'],
                expectedFx: {
                    id: 'fx2',
                    name: 'Velocity',
                    type: 'velocity' as const,
                    bypassed: false,
                    parameterValues: {},
                },
            },
        };
        const fullyGuardedRedo = {
            type: 'addMidiFx' as const,
            payload: { ...addAction.payload, expectedMidiFxIds: ['fx1'] },
        };
        expect(
            handleAddMidiFx.validateSessionEntry?.({
                action: addAction,
                inverseAction: fullyGuardedInverse,
                redoAction: undefined,
            })
        ).toBe(true);
        expect(
            handleAddMidiFx.validateSessionEntry?.({
                action: addAction,
                inverseAction: fullyGuardedInverse,
                redoAction: fullyGuardedRedo,
            })
        ).toBe(true);
        expect(
            handleAddMidiFx.validateSessionEntry?.({
                action: addAction,
                inverseAction: { type: 'removeMidiFx', payload: { trackId: 'track-1', fxId: 'fx2' } },
                redoAction: undefined,
            })
        ).toBe(false);
        expect(
            handleAddMidiFx.validateSessionEntry?.({
                action: addAction,
                inverseAction: { type: 'removeMidiFx', payload: { trackId: 'track-1', fxId: 'fx2' } },
                redoAction: fullyGuardedRedo,
            })
        ).toBe(false);
        expect(
            handleAddMidiFx.validateSessionEntry?.({
                action: addAction,
                inverseAction: {
                    type: 'removeMidiFx',
                    payload: { trackId: 'track-1', fxId: 'fx2', expectedMidiFxIds: ['fx1', 'fx2'] },
                },
                redoAction: fullyGuardedRedo,
            })
        ).toBe(false);
        expect(
            handleAddMidiFx.validateSessionEntry?.({
                action: addAction,
                inverseAction: fullyGuardedInverse,
                redoAction: addAction,
            })
        ).toBe(false);
        expect(
            handleAddMidiFx.validateSessionEntry?.({
                action: addAction,
                inverseAction: {
                    type: 'removeMidiFx',
                    payload: {
                        trackId: 'track-1',
                        fxId: 'fx2',
                        expectedMidiFxIds: ['fx1', 'fx2'],
                        expectedFx: { ...fullyGuardedInverse.payload.expectedFx, name: 'Other' },
                    },
                },
                redoAction: fullyGuardedRedo,
            })
        ).toBe(false);
        expect(
            handleAddMidiFx.validateSessionEntry?.({
                action: addAction,
                inverseAction: fullyGuardedInverse,
                redoAction: { type: 'removeMidiFx', payload: { trackId: 'track-1', fxId: 'fx2' } },
            })
        ).toBe(false);
        expect(
            handleAddMidiFx.validateSessionEntry?.({
                action: addAction,
                inverseAction: fullyGuardedInverse,
                redoAction: {
                    type: 'addMidiFx',
                    payload: {
                        ...addAction.payload,
                        expectedMidiFxIds: [123] as unknown as string[],
                    },
                },
            })
        ).toBe(false);

        // describe on missing track, non-MIDI track, or empty fxId returns inverseAction: null
        expect(
            handleAddMidiFx.describe({
                type: 'addMidiFx',
                payload: { trackId: 'missing-track', fxType: 'arp', fxId: 'fx2' },
            })
        ).toEqual({ label: 'Add arp', inverseAction: null });
        expect(
            handleAddMidiFx.describe({
                type: 'addMidiFx',
                payload: { trackId: 'audio-track', fxType: 'arp', fxId: 'fx2' },
            })
        ).toEqual({ label: 'Add arp', inverseAction: null });
        expect(
            handleAddMidiFx.describe({
                type: 'addMidiFx',
                payload: { trackId: 'track-1', fxType: 'arp', fxId: '' },
            })
        ).toEqual({ label: 'Add arp', inverseAction: null });

        // execute with empty fxId without guards -> no-write
        expect(
            handleAddMidiFx.execute({
                type: 'addMidiFx',
                payload: { trackId: 'track-1', fxType: 'arp', fxId: '' },
            })
        ).toEqual({ status: 'no-write' });

        // execute on non-MIDI track without guards -> addMidiFx returns false -> no-write
        expect(
            handleAddMidiFx.execute({
                type: 'addMidiFx',
                payload: { trackId: 'audio-track', fxType: 'arp', fxId: 'fx-audio' },
            })
        ).toEqual({ status: 'no-write' });
    });

    it('covers handleUpdateMidiFxParam, handleRemoveMidiFx, and handleBypassMidiFx edge branches', () => {
        const currentTracks = trackStore.value?.tracks ?? [];
        trackStore.set({
            tracks: [...currentTracks, { ...baseTrack, id: 'audio-track', kind: 'audio', midiFx: [] }],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        // handleUpdateMidiFxParam validate on missing track/fxId
        expect(
            validateSingleton(handleUpdateMidiFxParam, {
                type: 'updateMidiFxParam',
                payload: { trackId: 'missing-track', fxId: 'fx1', paramId: 'rate', value: 0.5 },
            })
        ).toBe(false);
        expect(
            validateSingleton(handleUpdateMidiFxParam, {
                type: 'updateMidiFxParam',
                payload: { trackId: 'track-1', fxId: 'missing-fx', paramId: 'rate', value: 0.5 },
            })
        ).toBe(false);

        // handleUpdateMidiFxParam isNoop on missing track/fxId
        expect(
            handleUpdateMidiFxParam.isNoop?.({
                type: 'updateMidiFxParam',
                payload: { trackId: 'missing-track', fxId: 'fx1', paramId: 'rate', value: 0.5 },
            })
        ).toBe(true);

        // handleUpdateMidiFxParam describe when missing track and guards are omitted or incomplete
        expect(
            handleUpdateMidiFxParam.describe({
                type: 'updateMidiFxParam',
                payload: { trackId: 'missing-track', fxId: 'fx1', paramId: 'rate', value: 0.5 },
            })
        ).toEqual({ label: 'Set MIDI FX rate', inverseAction: null });
        expect(
            handleUpdateMidiFxParam.describe({
                type: 'updateMidiFxParam',
                payload: {
                    trackId: 'missing-track',
                    fxId: 'fx1',
                    paramId: 'rate',
                    value: 0.5,
                    deleteParameter: true,
                    expectedValuePresent: true,
                },
            })
        ).toEqual({ label: 'Set MIDI FX rate', inverseAction: null });
        expect(
            handleUpdateMidiFxParam.describe({
                type: 'updateMidiFxParam',
                payload: {
                    trackId: 'missing-track',
                    fxId: 'fx1',
                    paramId: 'rate',
                    value: 0.5,
                    expectedValuePresent: true,
                },
            })
        ).toEqual({ label: 'Set MIDI FX rate', inverseAction: null });

        // handleUpdateMidiFxParam validateSessionEntry branches
        const paramAction: Extract<AppAction, { type: 'updateMidiFxParam' }> = {
            type: 'updateMidiFxParam',
            payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'rate', value: 0.5 },
        };
        const paramDesc = handleUpdateMidiFxParam.describe(paramAction);
        expect(
            handleUpdateMidiFxParam.validateSessionEntry?.({
                action: paramAction,
                inverseAction: paramDesc.inverseAction ?? null,
                redoAction: undefined,
            })
        ).toBe(true);
        expect(
            handleUpdateMidiFxParam.validateSessionEntry?.({
                action: paramAction,
                inverseAction: null,
                redoAction: undefined,
            })
        ).toBe(false);
        expect(
            handleUpdateMidiFxParam.validateSessionEntry?.({
                action: paramAction,
                inverseAction: {
                    type: 'updateMidiFxParam',
                    payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'rate', value: Number.NaN },
                },
                redoAction: undefined,
            })
        ).toBe(false);
        expect(
            handleUpdateMidiFxParam.validateSessionEntry?.({
                action: paramAction,
                inverseAction: {
                    type: 'updateMidiFxParam',
                    payload: {
                        trackId: 'track-1',
                        fxId: 'fx1',
                        paramId: 'rate',
                        value: 0.25,
                        expectedValue: Number.NaN,
                    },
                },
                redoAction: undefined,
            })
        ).toBe(false);
        expect(
            handleUpdateMidiFxParam.validateSessionEntry?.({
                action: paramAction,
                inverseAction: {
                    type: 'updateMidiFxParam',
                    payload: {
                        trackId: 'track-1',
                        fxId: 'fx1',
                        paramId: 'rate',
                        value: 0.25,
                        expectedValuePresent: 'yes' as unknown as boolean,
                    },
                },
                redoAction: undefined,
            })
        ).toBe(false);
        expect(
            handleUpdateMidiFxParam.validateSessionEntry?.({
                action: paramAction,
                inverseAction: paramDesc.inverseAction ?? null,
                redoAction: {
                    type: 'updateMidiFxParam',
                    payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'rate', value: 0.99 },
                },
            })
        ).toBe(false);

        // handleRemoveMidiFx edge branches
        const removeAction: Extract<AppAction, { type: 'removeMidiFx' }> = {
            type: 'removeMidiFx',
            payload: { trackId: 'track-1', fxId: 'fx1' },
        };
        const removeDesc = handleRemoveMidiFx.describe(removeAction);
        expect(
            handleRemoveMidiFx.validateSessionEntry?.({
                action: removeAction,
                inverseAction: removeDesc.inverseAction ?? null,
                redoAction: undefined,
            })
        ).toBe(true);
        expect(
            handleRemoveMidiFx.validateSessionEntry?.({
                action: removeAction,
                inverseAction: null,
                redoAction: undefined,
            })
        ).toBe(false);
        expect(
            handleRemoveMidiFx.validateSessionEntry?.({
                action: removeAction,
                inverseAction: removeDesc.inverseAction ?? null,
                redoAction: { type: 'removeMidiFx', payload: { trackId: 'track-1', fxId: 'other' } },
            })
        ).toBe(false);
        expect(
            handleRemoveMidiFx.validateSessionEntry?.({
                action: removeAction,
                inverseAction: removeDesc.inverseAction ?? null,
                redoAction: {
                    type: 'removeMidiFx',
                    payload: {
                        trackId: 'track-1',
                        fxId: 'fx1',
                        expectedMidiFxIds: [123] as unknown as string[],
                    },
                },
            })
        ).toBe(false);
        expect(
            handleRemoveMidiFx.describe({
                type: 'removeMidiFx',
                payload: { trackId: 'missing-track', fxId: 'fx1' },
            })
        ).toEqual({ label: 'Remove MIDI FX', inverseAction: null });
        expect(
            handleRemoveMidiFx.describe({
                type: 'removeMidiFx',
                payload: { trackId: 'audio-track', fxId: 'fx1' },
            })
        ).toEqual({ label: 'Remove MIDI FX', inverseAction: null });

        // handleBypassMidiFx edge branches
        const bypassAction: Extract<AppAction, { type: 'bypassMidiFx' }> = {
            type: 'bypassMidiFx',
            payload: { trackId: 'track-1', fxId: 'fx1', bypassed: true },
        };
        const bypassDesc = handleBypassMidiFx.describe(bypassAction);
        expect(
            handleBypassMidiFx.validateSessionEntry?.({
                action: bypassAction,
                inverseAction: bypassDesc.inverseAction ?? null,
                redoAction: undefined,
            })
        ).toBe(true);
        expect(
            handleBypassMidiFx.describe({
                type: 'bypassMidiFx',
                payload: { trackId: 'missing-track', fxId: 'fx1', bypassed: true },
            })
        ).toEqual({ label: 'Bypass MIDI FX', inverseAction: null });
    });
});
