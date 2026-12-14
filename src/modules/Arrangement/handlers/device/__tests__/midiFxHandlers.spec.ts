import { describe, it, expect, vi, beforeEach } from 'vitest';

import { trackStore } from '../../../stores/trackStore';
import type { Track } from '../../../stores/trackStore';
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

describe('midiFxHandlers', () => {
    beforeEach(() => {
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

    it('handleAddMidiFx executes, describes, and provides inverse remove action', () => {
        const action = {
            type: 'addMidiFx' as const,
            payload: { trackId: 'track-1', fxType: 'velocity' as const, name: 'Velocity', fxId: 'fx2' },
        };
        const desc = handleAddMidiFx.describe(action);
        expect(desc.label).toBe('Add Velocity');
        expect(desc.inverseAction).toEqual({
            type: 'removeMidiFx',
            payload: { trackId: 'track-1', fxId: 'fx2' },
        });

        const res = handleAddMidiFx.execute(action);
        expect(res).toEqual({ status: 'written' });
    });

    it('handleAddMidiFx handles restore payload with bypassed state and parameter values', () => {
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
        const desc = handleAddMidiFx.describe(action);
        expect(desc.label).toBe('Restore Velocity Restored');
        const res = handleAddMidiFx.execute(action);
        expect(res).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks[0]?.midiFx[0]).toEqual({
            id: 'fx-restored',
            name: 'Velocity Restored',
            type: 'velocity',
            bypassed: true,
            parameterValues: { scale: 1.5 },
        });
    });

    it('handleRemoveMidiFx checks isNoop, describes, executes, and provides inverse add action with restore', () => {
        const noopAction = { type: 'removeMidiFx' as const, payload: { trackId: 'track-1', fxId: 'nonexistent' } };
        expect(handleRemoveMidiFx.isNoop?.(noopAction)).toBe(true);

        const action = { type: 'removeMidiFx' as const, payload: { trackId: 'track-1', fxId: 'fx1' } };
        expect(handleRemoveMidiFx.isNoop?.(action)).toBe(false);

        const desc = handleRemoveMidiFx.describe(action);
        expect(desc.label).toBe('Remove Arpeggiator');
        expect(desc.inverseAction).toMatchObject({
            type: 'addMidiFx',
            payload: {
                trackId: 'track-1',
                fxType: 'arp',
                name: 'Arpeggiator',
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
        });

        const res = handleRemoveMidiFx.execute(action);
        expect(res).toEqual({ status: 'written' });
    });

    it('handleBypassMidiFx checks isNoop, describes, and executes', () => {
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
            payload: { trackId: 'track-1', fxId: 'fx1', bypassed: false },
        });

        const res = handleBypassMidiFx.execute(action);
        expect(res).toEqual({ status: 'written' });
    });

    it('handleUpdateMidiFxParam checks isNoop, describes, and executes including deleteParameter and restore unset param', () => {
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
            payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'rate', value: 0.25 },
        });

        const res = handleUpdateMidiFxParam.execute(action);
        expect(res).toEqual({ status: 'written' });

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
            payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'unsetValue', value: 2, deleteParameter: true },
        });
        expect(handleUpdateMidiFxParam.execute(setUnsetParamAction)).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks[0]?.midiFx[0]?.parameterValues).toHaveProperty('unsetValue', 2);

        const removeSetParamAction = {
            type: 'updateMidiFxParam' as const,
            payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'unsetValue', value: 2, deleteParameter: true },
        };
        expect(handleUpdateMidiFxParam.isNoop?.(removeSetParamAction)).toBe(false);
        expect(handleUpdateMidiFxParam.execute(removeSetParamAction)).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks[0]?.midiFx[0]?.parameterValues).not.toHaveProperty('unsetValue');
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
                inverseAction: addDesc.inverseAction,
                redoAction: undefined,
            })
        ).toBe(true);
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
                inverseAction: addDesc.inverseAction,
                redoAction: undefined,
            })
        ).toBe(false);

        const removeAction = { type: 'removeMidiFx' as const, payload: { trackId: 'track-1', fxId: 'fx1' } };
        const removeDesc = handleRemoveMidiFx.describe(removeAction);
        expect(
            handleRemoveMidiFx.validateSessionEntry?.({
                action: removeAction,
                inverseAction: removeDesc.inverseAction,
                redoAction: undefined,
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

        const bypassAction = {
            type: 'bypassMidiFx' as const,
            payload: { trackId: 'track-1', fxId: 'fx1', bypassed: true },
        };
        const bypassDesc = handleBypassMidiFx.describe(bypassAction);
        expect(
            handleBypassMidiFx.validateSessionEntry?.({
                action: bypassAction,
                inverseAction: bypassDesc.inverseAction,
                redoAction: undefined,
            })
        ).toBe(true);
        expect(
            handleBypassMidiFx.validateSessionEntry?.({
                action: bypassAction,
                inverseAction: bypassDesc.inverseAction,
                redoAction: bypassAction,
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
                inverseAction: paramDesc.inverseAction,
                redoAction: undefined,
            })
        ).toBe(true);
        expect(
            handleUpdateMidiFxParam.validateSessionEntry?.({
                action: { ...paramAction, payload: { ...paramAction.payload, deleteParameter: true } },
                inverseAction: paramDesc.inverseAction,
                redoAction: undefined,
            })
        ).toBe(false);
    });
});
