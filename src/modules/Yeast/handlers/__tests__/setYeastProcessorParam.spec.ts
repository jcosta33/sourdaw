import { describe, it, expect, vi, beforeEach } from 'vitest';

import { setActiveYeastDevice, type YeastState } from '../../stores/yeastStore';
import { handleSetYeastProcessorParam } from '../setYeastProcessorParam';

const mocks = vi.hoisted(() => ({
    storeValue: { value: null as YeastState | null },
    setParamUseCase: vi.fn(() => Promise.resolve()),
    setGrooveTemplateUseCase: vi.fn(() => Promise.resolve()),
}));
vi.mock('../../stores/yeastStore', () => ({
    yeastStore: {
        get value() {
            return mocks.storeValue.value;
        },
        set: vi.fn((state: YeastState) => {
            mocks.storeValue.value = state;
        }),
    },
    setActiveYeastDevice: vi.fn(),
    // One Yeast device in the project: every action edits its rack, which the store holds as the active one.
    getActiveYeastDeviceId: () => 'yeast-1',
    nonActiveYeastDeviceId: () => null,
    yeastDeviceIdsInProjectOrder: () => ['yeast-1'],
    // No device racks are stored, so no deleted device left a rack behind.
    readAllYeastRackEntries: () => [],
    LEGACY_SHARED_RACK_DEVICE_ID: '__legacy_shared_rack__',
}));
vi.mock('../../useCases/setYeastProcessorParam', () => ({
    CHORD_MEMORY_COMMAND_PARAMS: new Set(['learn', 'clear']),
    GROOVE_AMOUNT_PARAM: 'amount',
    setYeastProcessorParam: mocks.setParamUseCase,
}));
vi.mock('../../useCases/setYeastGrooveTemplate', () => ({
    setYeastGrooveTemplate: mocks.setGrooveTemplateUseCase,
}));

function seedRack(state: YeastState | null): void {
    mocks.storeValue.value = state;
}

function rackWith(processors: YeastState['processors']): YeastState {
    return { processors, uiLevel: 3 };
}

function filterProcessor(): YeastState['processors'][number] {
    return { id: 'filter-1', type: 'filter', name: 'Filter', bypassed: false, params: { gate: 0.8 } };
}

function chordMemoryProcessor(): YeastState['processors'][number] {
    return {
        id: 'cm-1',
        type: 'chordMemory',
        name: 'Chord Memory',
        bypassed: false,
        params: { transpose_mode: 1 },
    };
}

describe('handleSetYeastProcessorParam', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        setActiveYeastDevice(null);
    });

    it('writes a fresh request and routes it through the use case', async () => {
        seedRack(rackWith([filterProcessor()]));

        const result = await handleSetYeastProcessorParam.execute({
            type: 'setYeastProcessorParam',
            payload: { processorId: 'filter-1', paramId: 'gate', value: 1.2 },
        });

        expect(result).toEqual({ status: 'written' });
        expect(mocks.setParamUseCase).toHaveBeenCalledWith('yeast-1', 'filter-1', { name: 'gate', value: 1.2 });
    });

    it('writes when expectedValue still matches the live value', async () => {
        seedRack(rackWith([filterProcessor()]));

        const result = await handleSetYeastProcessorParam.execute({
            type: 'setYeastProcessorParam',
            payload: { processorId: 'filter-1', paramId: 'gate', value: 1.2, expectedValue: 0.8 },
        });

        expect(result).toEqual({ status: 'written' });
    });

    it('refuses with nothing written when expectedValue diverged', async () => {
        seedRack(rackWith([filterProcessor()]));

        const result = await handleSetYeastProcessorParam.execute({
            type: 'setYeastProcessorParam',
            payload: { processorId: 'filter-1', paramId: 'gate', value: 1.2, expectedValue: 0.5 },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setParamUseCase).not.toHaveBeenCalled();
        expect(mocks.storeValue.value?.processors[0]?.params?.gate).toBe(0.8);
    });

    it('refuses when the processor vanished', async () => {
        seedRack(rackWith([]));

        const result = await handleSetYeastProcessorParam.execute({
            type: 'setYeastProcessorParam',
            payload: { processorId: 'filter-1', paramId: 'gate', value: 1.2 },
        });

        expect(result).toEqual({ status: 'conflict' });
    });

    it('delegates the groove amount to no-write without touching any use case', async () => {
        seedRack(
            rackWith([{ id: 'groove-1', type: 'groove', name: 'Groove', bypassed: false, params: { amount: 0.5 } }])
        );

        const result = await handleSetYeastProcessorParam.execute({
            type: 'setYeastProcessorParam',
            payload: { processorId: 'groove-1', paramId: 'amount', value: 0.9, expectedValue: 0.5 },
        });
        expect(result).toEqual({ status: 'no-write' });
        expect(mocks.setParamUseCase).not.toHaveBeenCalled();
        expect(mocks.setGrooveTemplateUseCase).not.toHaveBeenCalled();
        expect(mocks.storeValue.value?.processors[0]?.params?.amount).toBe(0.5);
    });

    it.each(['learn', 'clear'])(
        'reports no-write for Chord Memory %s command without calling the use case',
        async (paramId) => {
            seedRack(rackWith([chordMemoryProcessor()]));

            const result = await handleSetYeastProcessorParam.execute({
                type: 'setYeastProcessorParam',
                payload: { processorId: 'cm-1', paramId, value: 1 },
            });

            expect(result).toEqual({ status: 'no-write' });
            expect(mocks.setParamUseCase).not.toHaveBeenCalled();
            expect(mocks.storeValue.value?.processors[0]?.params).toEqual({ transpose_mode: 1 });
        }
    );

    it('treats Chord Memory learn and clear commands as noops while keeping durable params active', () => {
        seedRack(rackWith([chordMemoryProcessor()]));

        expect(
            handleSetYeastProcessorParam.isNoop?.({
                type: 'setYeastProcessorParam',
                payload: { processorId: 'cm-1', paramId: 'learn', value: 1 },
            })
        ).toBe(true);
        expect(
            handleSetYeastProcessorParam.isNoop?.({
                type: 'setYeastProcessorParam',
                payload: { processorId: 'cm-1', paramId: 'clear', value: 1 },
            })
        ).toBe(true);
        expect(
            handleSetYeastProcessorParam.isNoop?.({
                type: 'setYeastProcessorParam',
                payload: { processorId: 'cm-1', paramId: 'transpose_mode', value: 0 },
            })
        ).toBe(false);
    });

    it.each(['learn', 'clear'])('refuses validating Chord Memory %s command on a live processor', (paramId) => {
        seedRack(rackWith([chordMemoryProcessor()]));

        const action = {
            type: 'setYeastProcessorParam' as const,
            payload: { processorId: 'cm-1', paramId, value: 1 },
        };

        expect(
            handleSetYeastProcessorParam.validate!(action, {
                actions: [action],
                actionIndex: 0,
            })
        ).toBe(false);
    });

    it.each(['learn', 'clear'])(
        'refuses validating Chord Memory %s command on a processor added earlier in the batch',
        (paramId) => {
            seedRack(rackWith([]));
            const addAction = {
                type: 'addYeastProcessor' as const,
                payload: { processorId: 'cm-1', type: 'chordMemory' as const, name: 'Chord Memory' },
            };
            const editAction = {
                type: 'setYeastProcessorParam' as const,
                payload: { processorId: 'cm-1', paramId, value: 1 },
            };

            expect(
                handleSetYeastProcessorParam.validate!(editAction, {
                    actions: [addAction, editAction],
                    actionIndex: 1,
                })
            ).toBe(false);
        }
    );

    it('still validates and writes durable Chord Memory parameters', async () => {
        seedRack(rackWith([chordMemoryProcessor()]));
        const action = {
            type: 'setYeastProcessorParam' as const,
            payload: { processorId: 'cm-1', paramId: 'transpose_mode', value: 0, expectedValue: 1 },
        };

        expect(
            handleSetYeastProcessorParam.validate!(action, {
                actions: [action],
                actionIndex: 0,
            })
        ).toBe(true);

        const result = await handleSetYeastProcessorParam.execute(action);
        expect(result).toEqual({ status: 'written' });
        expect(mocks.setParamUseCase).toHaveBeenCalledWith('yeast-1', 'cm-1', { name: 'transpose_mode', value: 0 });
    });

    it('is a noop when the live value already equals the request', () => {
        seedRack(rackWith([filterProcessor()]));

        expect(
            handleSetYeastProcessorParam.isNoop?.({
                type: 'setYeastProcessorParam',
                payload: { processorId: 'filter-1', paramId: 'gate', value: 0.8 },
            })
        ).toBe(true);
        expect(
            handleSetYeastProcessorParam.isNoop?.({
                type: 'setYeastProcessorParam',
                payload: { processorId: 'filter-1', paramId: 'gate', value: 1.2 },
            })
        ).toBe(false);
    });

    it('describes an inverse/redo pair that returns the pre-gesture value', () => {
        seedRack(rackWith([filterProcessor()]));

        const described = handleSetYeastProcessorParam.describe({
            type: 'setYeastProcessorParam',
            payload: { processorId: 'filter-1', paramId: 'gate', value: 1.2, expectedValue: 0.8 },
        });

        expect(described.label).toBe('Set Yeast parameter');
        expect(described.inverseAction).toEqual({
            type: 'setYeastProcessorParam',
            payload: { processorId: 'filter-1', paramId: 'gate', value: 0.8, expectedValue: 1.2, deviceId: 'yeast-1' },
        });
        expect(described.redoAction).toEqual({
            type: 'setYeastProcessorParam',
            payload: { processorId: 'filter-1', paramId: 'gate', value: 1.2, expectedValue: 0.8, deviceId: 'yeast-1' },
        });
    });

    it('validates against a prior same-key sibling in the batch', () => {
        seedRack(rackWith([filterProcessor()]));
        const context = {
            actions: [
                {
                    type: 'setYeastProcessorParam' as const,
                    payload: { processorId: 'filter-1', paramId: 'gate', value: 1.2 },
                },
            ],
            actionIndex: 1,
        };

        // Live gate is 0.8, but the prior sibling writes 1.2 first — the guard
        // must read the projected value, not the live one.
        expect(
            handleSetYeastProcessorParam.validate!(
                {
                    type: 'setYeastProcessorParam',
                    payload: { processorId: 'filter-1', paramId: 'gate', value: 0.4, expectedValue: 1.2 },
                },
                context
            )
        ).toBe(true);
        expect(
            handleSetYeastProcessorParam.validate!(
                {
                    type: 'setYeastProcessorParam',
                    payload: { processorId: 'filter-1', paramId: 'gate', value: 0.4, expectedValue: 0.8 },
                },
                context
            )
        ).toBe(false);
    });

    it('refuses a parameter edit when an intervening removal cleared the added processor', () => {
        seedRack(rackWith([]));
        const addAction = {
            type: 'addYeastProcessor' as const,
            payload: { processorId: 'arp-4', type: 'arpeggiator' as const, name: 'Arpeggiator' },
        };
        const removeAction = {
            type: 'removeYeastProcessor' as const,
            payload: {
                processorId: 'arp-4',
                expectedProcessor: {
                    id: 'arp-4',
                    type: 'arpeggiator' as const,
                    name: 'Arpeggiator',
                    bypassed: false,
                },
                expectedIndex: 0,
            },
        };
        const editAction = {
            type: 'setYeastProcessorParam' as const,
            payload: { processorId: 'arp-4', paramId: 'gate', value: 0.5 },
        };

        expect(
            handleSetYeastProcessorParam.validate!(editAction, {
                actions: [addAction, removeAction, editAction],
                actionIndex: 2,
            })
        ).toBe(false);
    });

    it('projects params from an earlier addYeastProcessor restore payload', () => {
        seedRack(rackWith([]));
        const addAction = {
            type: 'addYeastProcessor' as const,
            payload: {
                processorId: 'arp-4',
                type: 'arpeggiator' as const,
                name: 'Arpeggiator',
                restore: {
                    processor: {
                        id: 'arp-4',
                        type: 'arpeggiator' as const,
                        name: 'Arpeggiator',
                        bypassed: false,
                        params: { gate: 0.35 },
                    },
                    atIndex: 0,
                },
            },
        };
        const editAction = {
            type: 'setYeastProcessorParam' as const,
            payload: { processorId: 'arp-4', paramId: 'gate', value: 0.75, expectedValue: 0.35 },
        };
        const context = {
            actions: [addAction, editAction],
            actionIndex: 1,
        };

        expect(handleSetYeastProcessorParam.validate!(editAction, context)).toBe(true);
        const described = handleSetYeastProcessorParam.describe(editAction, context);
        expect(described.inverseAction).toEqual({
            type: 'setYeastProcessorParam',
            payload: {
                processorId: 'arp-4',
                paramId: 'gate',
                value: 0.35,
                expectedValue: 0.75,
            },
        });
    });

    it('refuses a parameter edit on a missing device after adding on another device', () => {
        seedRack(rackWith([]));
        const addAction = {
            type: 'addYeastProcessor' as const,
            payload: {
                processorId: 'arp-4',
                type: 'arpeggiator' as const,
                name: 'Arpeggiator',
                deviceId: 'yeast-1',
            },
        };
        const editAction = {
            type: 'setYeastProcessorParam' as const,
            payload: {
                processorId: 'arp-4',
                deviceId: 'missing-device',
                paramId: 'gate',
                value: 0.5,
            },
        };

        expect(
            handleSetYeastProcessorParam.validate!(editAction, {
                actions: [addAction, editAction],
                actionIndex: 1,
            })
        ).toBe(false);
    });

    it('is undoable and declares conflict capability', () => {
        expect(handleSetYeastProcessorParam.undoable).toBe(true);
        expect(handleSetYeastProcessorParam.canReportConflict).toBe(true);
    });

    it('defers live runtime projection during isolated-preview', async () => {
        seedRack(rackWith([filterProcessor()]));
        const action = {
            type: 'setYeastProcessorParam' as const,
            payload: { processorId: 'filter-1', paramId: 'gate', value: 1.2 },
        };

        const result = await handleSetYeastProcessorParam.execute(action, {
            actions: [action],
            actionIndex: 0,
            executionMode: 'isolated-preview',
        });

        expect(result).toEqual({ status: 'written' });
        expect(mocks.setParamUseCase).toHaveBeenCalledWith(
            'yeast-1',
            'filter-1',
            { name: 'gate', value: 1.2 },
            {
                deferRuntime: true,
            }
        );
    });
});
