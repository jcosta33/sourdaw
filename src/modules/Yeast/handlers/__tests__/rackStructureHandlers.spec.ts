import { describe, it, expect, vi, beforeEach } from 'vitest';

import { undoHistoryStore } from '#/modules/Command/stores';
import { type AppAction } from '#/utils/handlerContract';

import { PROCESSOR_PARAM_DEFAULTS } from '../../models/ProcessorCatalog';
import { setActiveYeastDevice, type YeastProcessorInfo, type YeastState } from '../../stores/yeastStore';
import { handleAddYeastProcessor } from '../addYeastProcessor';
import { handleRemoveYeastProcessor } from '../removeYeastProcessor';
import { handleReorderYeastProcessor } from '../reorderYeastProcessor';

const mocks = vi.hoisted(() => ({
    storeValue: { value: null as YeastState | null },
    addUseCase: vi.fn(),
    removeUseCase: vi.fn(),
    reorderUseCase: vi.fn(),
    commitProjection: vi.fn(),
    readGrooveAssignments: vi.fn(),
    restoreGrooveAssignments: vi.fn(),
    projectDeviceIds: { value: [] as string[] },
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
    // By default no Yeast device is in the project: every action edits the store's rack, unbound.
    // A test that replays recorded history names one with `useOneYeastDevice`, whose rack is the store's.
    // A fresh add resolves only to a project device, so the first project device is the active one.
    getActiveYeastDeviceId: () => mocks.projectDeviceIds.value[0] ?? null,
    nonActiveYeastDeviceId: () => null,
    yeastDeviceIdsInProjectOrder: () => mocks.projectDeviceIds.value,
    // The real commitYeastProjection's groove reconcile reads the rack union.
    readAllYeastRacks: () => [mocks.storeValue.value ?? { processors: [], uiLevel: 1 }],
    // No device racks are stored, so no deleted device left a rack behind.
    readAllYeastRackEntries: () => [],
    LEGACY_SHARED_RACK_DEVICE_ID: '__legacy_shared_rack__',
}));
// Full stub rather than a spread: importing the real engine module spins up
// worker machinery that pushes this one pin against the default test timeout.
vi.mock('../../engine/yeastRuntime', () => ({
    setYeastRuntimeProjection: vi.fn(),
    applyYeastRuntimeProjection: vi.fn(() => Promise.resolve()),
    getYeastRuntimeStatus: vi.fn(() => 'ready'),
    getYeastRuntimeError: vi.fn(() => undefined),
}));
vi.mock('../../useCases/addYeastProcessor', () => ({
    addYeastProcessor: mocks.addUseCase,
}));
vi.mock('../../useCases/removeYeastProcessor', () => ({
    removeYeastProcessor: mocks.removeUseCase,
}));
vi.mock('../../useCases/reorderYeastProcessor', () => ({
    reorderYeastProcessor: mocks.reorderUseCase,
}));
vi.mock('../../useCases/commitYeastProjection', () => ({
    commitYeastProjection: mocks.commitProjection,
}));
vi.mock('../../useCases/readYeastGrooveAssignments', () => ({
    readYeastGrooveAssignments: mocks.readGrooveAssignments,
}));
vi.mock('../../useCases/restoreYeastGrooveAssignments', () => ({
    restoreYeastGrooveAssignments: mocks.restoreGrooveAssignments,
}));

function seedRack(processors: YeastProcessorInfo[]): void {
    mocks.storeValue.value = { processors, uiLevel: 3 };
}

function useOneYeastDevice(): void {
    mocks.projectDeviceIds.value = ['yeast-1'];
}

function rack(): YeastProcessorInfo[] {
    return [
        { id: 'arp-1', type: 'arpeggiator', name: 'Arp', bypassed: false, params: {} },
        { id: 'filter-1', type: 'filter', name: 'Filter', bypassed: true, params: { gate: 1.1 } },
    ];
}

function newArpAction(): Extract<AppAction, { type: 'addYeastProcessor' }> {
    return { type: 'addYeastProcessor', payload: { processorId: 'new-arp', type: 'arpeggiator', name: 'Arp' } };
}

function oldArpInverse(expectedIndex: number): Extract<AppAction, { type: 'removeYeastProcessor' }> {
    return {
        type: 'removeYeastProcessor',
        payload: {
            processorId: 'new-arp',
            expectedProcessor: { id: 'new-arp', type: 'arpeggiator', name: 'Arp', bypassed: false, params: {} },
            expectedIndex,
        },
    };
}

const invalidCapturedAddCases: Array<
    [string, Partial<Extract<AppAction, { type: 'removeYeastProcessor' }>['payload']>]
> = [
    ['wrong id', { processorId: 'different-arp' }],
    ['wrong append slot', { expectedIndex: 1 }],
    ['changed name', { expectedProcessor: { ...oldArpInverse(2).payload.expectedProcessor, name: 'Other' } }],
    ['changed baseline', { expectedProcessor: { ...oldArpInverse(2).payload.expectedProcessor, params: { gate: 1 } } }],
];

describe('handleAddYeastProcessor', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.projectDeviceIds.value = [];
        undoHistoryStore.set({ past: [], future: [] });
        setActiveYeastDevice(null);
    });

    it('adds through the use case with the payload id', () => {
        seedRack(rack());
        useOneYeastDevice();

        const result = handleAddYeastProcessor.execute({
            type: 'addYeastProcessor',
            payload: { processorId: 'chord-9', type: 'chord', name: 'Chord' },
        });

        expect(result).toEqual({ status: 'written' });
        expect(mocks.addUseCase).toHaveBeenCalledWith('yeast-1', 'chord', { processorId: 'chord-9', name: 'Chord' });
    });

    it('conflicts when the materialized id is already taken', () => {
        seedRack(rack());

        const result = handleAddYeastProcessor.execute({
            type: 'addYeastProcessor',
            payload: { processorId: 'arp-1', type: 'chord', name: 'Chord' },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.addUseCase).not.toHaveBeenCalled();
    });

    it('refuses a direct add when no rack has hydrated', () => {
        mocks.storeValue.value = null;
        const result = handleAddYeastProcessor.execute({
            type: 'addYeastProcessor',
            payload: { processorId: 'new-arp', type: 'arpeggiator', name: 'Arp' },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.addUseCase).not.toHaveBeenCalled();
    });

    it('rejects a forged recorded capture with no matching pending entry before a write', () => {
        seedRack(rack());
        const action = newArpAction();
        const inverseAction = oldArpInverse(2);
        const context = {
            actions: [action],
            actionIndex: 0,
            recordedRedo: { inverseAction, isCurrent: () => true },
        };

        expect(handleAddYeastProcessor.describe(action, context).inverseAction).toBeNull();
        expect(handleAddYeastProcessor.execute(action, context)).toEqual({ status: 'conflict' });
        expect(mocks.addUseCase).not.toHaveBeenCalled();
        expect(undoHistoryStore.value?.future).toEqual([]);
    });

    it.each(invalidCapturedAddCases)('rejects a recorded %s without changing pending history', (_label, patch) => {
        seedRack(rack());
        const action = newArpAction();
        const base = oldArpInverse(2);
        const inverseAction: Extract<AppAction, { type: 'removeYeastProcessor' }> = {
            ...base,
            payload: { ...base.payload, ...patch },
        };
        const entry = {
            id: 'old-add',
            kind: 'action' as const,
            label: 'Add Yeast processor',
            timestamp: 1,
            source: 'manual' as const,
            action,
            inverseAction,
        };
        undoHistoryStore.set({ past: [], future: [entry] });
        const context = {
            actions: [action],
            actionIndex: 0,
            recordedRedo: { inverseAction, isCurrent: () => true },
        };

        expect(handleAddYeastProcessor.describe(action, context).inverseAction).toBeNull();
        expect(handleAddYeastProcessor.execute(action, { ...context, undoEntryId: entry.id })).toEqual({
            status: 'conflict',
        });
        expect(mocks.addUseCase).not.toHaveBeenCalled();
        expect(undoHistoryStore.value?.future).toEqual([entry]);
    });

    it('rejects a capture retired after description before a write', () => {
        useOneYeastDevice();
        seedRack(rack());
        const action = newArpAction();
        const inverseAction = oldArpInverse(2);
        const entry = {
            id: 'old-add',
            kind: 'action' as const,
            label: 'Add Yeast processor',
            timestamp: 1,
            source: 'manual' as const,
            action,
            inverseAction,
        };
        undoHistoryStore.set({ past: [], future: [entry] });
        const context = {
            actions: [action],
            actionIndex: 0,
            recordedRedo: { inverseAction, isCurrent: () => undoHistoryStore.value?.future.includes(entry) === true },
        };
        expect(handleAddYeastProcessor.describe(action, context).inverseAction).toBe(inverseAction);
        undoHistoryStore.set({ past: [], future: [] });

        expect(handleAddYeastProcessor.execute(action, { ...context, undoEntryId: entry.id })).toEqual({
            status: 'conflict',
        });
        expect(mocks.addUseCase).not.toHaveBeenCalled();
        expect(undoHistoryStore.value?.future).toEqual([]);
    });

    it('describes a remove inverse naming the processor it will create', () => {
        seedRack(rack());
        useOneYeastDevice();

        const described = handleAddYeastProcessor.describe({
            type: 'addYeastProcessor',
            payload: { processorId: 'chord-9', type: 'chord', name: 'Chord' },
        });

        expect(described.inverseAction).toEqual({
            type: 'removeYeastProcessor',
            payload: {
                processorId: 'chord-9',
                expectedProcessor: { id: 'chord-9', type: 'chord', name: 'Chord', bypassed: false, params: {} },
                expectedIndex: 2,
                deviceId: 'yeast-1',
            },
        });
    });

    it('re-inserts a removed processor at its old index on the restore leg', () => {
        useOneYeastDevice();
        seedRack([rack()[0]!]);
        const restored = rack()[1]!;

        const result = handleAddYeastProcessor.execute({
            type: 'addYeastProcessor',
            payload: {
                processorId: restored.id,
                type: restored.type,
                name: restored.name,
                restore: { processor: restored, atIndex: 1 },
            },
        });

        expect(result).toEqual({ status: 'written' });
        expect(mocks.commitProjection).toHaveBeenCalledWith([rack()[0]!, restored]);
        expect(mocks.addUseCase).not.toHaveBeenCalled();
    });

    it('refuses the restore leg when the processor is no longer absent', () => {
        seedRack(rack());

        const result = handleAddYeastProcessor.execute({
            type: 'addYeastProcessor',
            payload: {
                processorId: 'filter-1',
                type: 'filter',
                name: 'Filter',
                restore: { processor: rack()[1]!, atIndex: 1 },
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.commitProjection).not.toHaveBeenCalled();
    });

    // `resetModules` forces the real use-case chain (MIDI barrel included) to
    // re-evaluate inside this test, which rides past the default timeout.
    it('lands the payload name the remove-inverse guards (real use case)', { timeout: 30_000 }, async () => {
        // The catalog display name for 'arpeggiator' is 'Arpeggiator'; this
        // payload deliberately carries a custom one. The write must land the
        // payload name — the remove-inverse guards exactly that snapshot, so a
        // catalog-derived write here would fail the guard on undo forever.
        vi.doUnmock('../../useCases/addYeastProcessor');
        vi.doUnmock('../../useCases/commitYeastProjection');
        vi.doUnmock('../../useCases/removeYeastProcessor');
        vi.resetModules();
        const { handleAddYeastProcessor: realAdd } = await import('../addYeastProcessor');
        const { handleRemoveYeastProcessor: realRemove } = await import('../removeYeastProcessor');

        seedRack([]);
        useOneYeastDevice();
        const payload = { processorId: 'arp-9', type: 'arpeggiator' as const, name: 'Custom Calliope' };
        const described = realAdd.describe({ type: 'addYeastProcessor', payload });
        expect(described.inverseAction?.type).toBe('removeYeastProcessor');
        if (described.inverseAction?.type !== 'removeYeastProcessor') {
            throw new Error('Expected a remove inverse');
        }
        expect(described.inverseAction.payload.expectedProcessor.name).toBe('Custom Calliope');
        expect(described.inverseAction.payload.expectedProcessor.params).toEqual(PROCESSOR_PARAM_DEFAULTS.arpeggiator);

        const result = await realAdd.execute({ type: 'addYeastProcessor', payload });
        expect(result).toEqual({ status: 'written' });
        // The write landed exactly the name the inverse guards.
        expect(mocks.storeValue.value?.processors.find((processor) => processor.id === 'arp-9')?.name).toBe(
            'Custom Calliope'
        );
        expect(mocks.storeValue.value?.processors.find((processor) => processor.id === 'arp-9')).toEqual(
            described.inverseAction.payload.expectedProcessor
        );

        // Undo of the add: the guarded remove accepts the state the write
        // landed and empties the rack again.
        const undone = await realRemove.execute(described.inverseAction);
        expect(undone).toEqual({ status: 'written' });
        expect(mocks.storeValue.value?.processors.some((processor) => processor.id === 'arp-9')).toBe(false);
    });

    it('is undoable and declares conflict capability', () => {
        expect(handleAddYeastProcessor.undoable).toBe(true);
        expect(handleAddYeastProcessor.canReportConflict).toBe(true);
    });

    it('defers live runtime projection during isolated-preview for add and restore', async () => {
        seedRack(rack());
        useOneYeastDevice();
        const addAction: Extract<AppAction, { type: 'addYeastProcessor' }> = {
            type: 'addYeastProcessor',
            payload: { processorId: 'chord-9', type: 'chord', name: 'Chord' },
        };

        await handleAddYeastProcessor.execute(addAction, {
            actions: [addAction],
            actionIndex: 0,
            executionMode: 'isolated-preview',
        });

        expect(mocks.addUseCase).toHaveBeenCalledWith('yeast-1', 'chord', {
            processorId: 'chord-9',
            name: 'Chord',
            deferRuntime: true,
        });

        vi.clearAllMocks();
        seedRack([rack()[0]!]);
        const restored = rack()[1]!;
        const restoreAction: Extract<AppAction, { type: 'addYeastProcessor' }> = {
            type: 'addYeastProcessor',
            payload: {
                processorId: restored.id,
                type: restored.type,
                name: restored.name,
                restore: { processor: restored, atIndex: 1 },
            },
        };

        await handleAddYeastProcessor.execute(restoreAction, {
            actions: [restoreAction],
            actionIndex: 0,
            executionMode: 'isolated-preview',
        });

        expect(mocks.commitProjection).toHaveBeenCalledWith([rack()[0]!, restored], { deferRuntime: true });
    });
});

describe('handleRemoveYeastProcessor', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.projectDeviceIds.value = [];
        mocks.readGrooveAssignments.mockReturnValue([]);
    });

    it('removes through the use case when the snapshot still matches', () => {
        useOneYeastDevice();
        seedRack(rack());

        const result = handleRemoveYeastProcessor.execute({
            type: 'removeYeastProcessor',
            payload: { processorId: 'filter-1', expectedProcessor: rack()[1]!, expectedIndex: 1 },
        });

        expect(result).toEqual({ status: 'written' });
        expect(mocks.removeUseCase).toHaveBeenCalledWith('yeast-1', 'filter-1');
    });

    it('refuses when the processor was edited since the snapshot', () => {
        seedRack(rack());

        const result = handleRemoveYeastProcessor.execute({
            type: 'removeYeastProcessor',
            payload: {
                processorId: 'filter-1',
                expectedProcessor: { id: 'filter-1', type: 'filter', name: 'Filter', bypassed: false, params: {} },
                expectedIndex: 1,
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.removeUseCase).not.toHaveBeenCalled();
    });

    it('describes an addYeastProcessor restore inverse captured pre-write', () => {
        useOneYeastDevice();
        seedRack(rack());

        const described = handleRemoveYeastProcessor.describe({
            type: 'removeYeastProcessor',
            payload: { processorId: 'filter-1', expectedProcessor: rack()[1]!, expectedIndex: 1 },
        });

        expect(described.inverseAction).toEqual({
            type: 'addYeastProcessor',
            payload: {
                processorId: 'filter-1',
                type: 'filter',
                name: 'Filter',
                restore: { processor: rack()[1]!, atIndex: 1, grooveAssignments: [] },
                deviceId: 'yeast-1',
            },
        });
        expect(described.redoAction).toEqual({
            type: 'removeYeastProcessor',
            payload: { processorId: 'filter-1', expectedProcessor: rack()[1]!, expectedIndex: 1, deviceId: 'yeast-1' },
        });
    });

    it('carries the processor groove assignments in the restore inverse (#4124)', () => {
        useOneYeastDevice();
        seedRack(rack());
        const assignment = {
            consumerType: 'yeast-processor' as const,
            consumerId: 'yeast-rack:filter-1',
            templateId: 'swing',
            amount: 0.5,
        };
        mocks.readGrooveAssignments.mockReturnValue([assignment]);

        const described = handleRemoveYeastProcessor.describe({
            type: 'removeYeastProcessor',
            payload: { processorId: 'filter-1', expectedProcessor: rack()[1]!, expectedIndex: 1 },
        });

        expect(mocks.readGrooveAssignments).toHaveBeenCalledWith('filter-1');
        const inverse = described.inverseAction;
        if (inverse?.type !== 'addYeastProcessor') {
            throw new Error('Expected an addYeastProcessor restore inverse');
        }
        expect(inverse.payload.restore?.grooveAssignments).toEqual([assignment]);
    });

    it('re-binds the captured groove assignments on the restore leg (#4124)', () => {
        useOneYeastDevice();
        seedRack([rack()[0]!]);
        const restored = rack()[1]!;
        const assignment = {
            consumerType: 'yeast-processor' as const,
            consumerId: 'yeast-rack:filter-1',
            templateId: 'swing',
            amount: 0.5,
        };

        const result = handleAddYeastProcessor.execute({
            type: 'addYeastProcessor',
            payload: {
                processorId: restored.id,
                type: restored.type,
                name: restored.name,
                restore: { processor: restored, atIndex: 1, grooveAssignments: [assignment] },
            },
        });

        expect(result).toEqual({ status: 'written' });
        expect(mocks.commitProjection).toHaveBeenCalledWith([rack()[0]!, restored]);
        expect(mocks.restoreGrooveAssignments).toHaveBeenCalledWith([assignment]);
    });

    it('refuses the restore leg of a legacy remove naming no device when the project has no Yeast device', () => {
        seedRack([rack()[0]!]);
        const restored = rack()[1]!;

        const result = handleAddYeastProcessor.execute({
            type: 'addYeastProcessor',
            payload: {
                processorId: restored.id,
                type: restored.type,
                name: restored.name,
                restore: { processor: restored, atIndex: 1, grooveAssignments: [] },
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.commitProjection).not.toHaveBeenCalled();
        expect(mocks.restoreGrooveAssignments).not.toHaveBeenCalled();
    });

    it('is a noop when the processor is already gone from the rack it names', () => {
        seedRack([]);
        useOneYeastDevice();

        expect(
            handleRemoveYeastProcessor.isNoop?.({
                type: 'removeYeastProcessor',
                payload: {
                    processorId: 'filter-1',
                    expectedProcessor: rack()[1]!,
                    expectedIndex: 1,
                    deviceId: 'yeast-1',
                },
            })
        ).toBe(true);
    });

    it('refuses rather than skips a remove naming no device whose processor no rack holds', () => {
        seedRack([]);
        const action = {
            type: 'removeYeastProcessor' as const,
            payload: { processorId: 'filter-1', expectedProcessor: rack()[1]!, expectedIndex: 1 },
        };

        expect(handleRemoveYeastProcessor.isNoop?.(action)).toBe(false);
        expect(handleRemoveYeastProcessor.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(false);
    });

    it('validates a removal on a named device only while the live processor matches the expected one', () => {
        seedRack(rack());
        useOneYeastDevice();
        const removalExpecting = (
            expectedProcessor: YeastProcessorInfo
        ): Extract<AppAction, { type: 'removeYeastProcessor' }> => ({
            type: 'removeYeastProcessor',
            payload: { processorId: 'filter-1', expectedProcessor, expectedIndex: 1, deviceId: 'yeast-1' },
        });
        const matching = removalExpecting(rack()[1]!);
        const stale = removalExpecting({ ...rack()[1]!, params: { gate: 0.2 } });

        expect(handleRemoveYeastProcessor.validate?.(matching, { actions: [matching], actionIndex: 0 })).toBe(true);
        expect(handleRemoveYeastProcessor.validate?.(stale, { actions: [stale], actionIndex: 0 })).toBe(false);
    });

    it('is undoable and declares conflict capability', () => {
        expect(handleRemoveYeastProcessor.undoable).toBe(true);
        expect(handleRemoveYeastProcessor.canReportConflict).toBe(true);
    });

    it('defers live runtime projection during isolated-preview', () => {
        useOneYeastDevice();
        seedRack(rack());
        const action: Extract<AppAction, { type: 'removeYeastProcessor' }> = {
            type: 'removeYeastProcessor',
            payload: { processorId: 'filter-1', expectedProcessor: rack()[1]!, expectedIndex: 1 },
        };

        const result = handleRemoveYeastProcessor.execute(action, {
            actions: [action],
            actionIndex: 0,
            executionMode: 'isolated-preview',
        });

        expect(result).toEqual({ status: 'written' });
        expect(mocks.removeUseCase).toHaveBeenCalledWith('yeast-1', 'filter-1', { deferRuntime: true });
    });
});

describe('handleReorderYeastProcessor', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('moves through the use case when the id sequence matches', () => {
        useOneYeastDevice();
        seedRack(rack());

        const result = handleReorderYeastProcessor.execute({
            type: 'reorderYeastProcessor',
            payload: { processorId: 'arp-1', toIndex: 1, expectedOrder: ['arp-1', 'filter-1'] },
        });

        expect(result).toEqual({ status: 'written' });
        expect(mocks.reorderUseCase).toHaveBeenCalledWith('yeast-1', 0, 1);
    });

    it('refuses when the rack sequence diverged', () => {
        seedRack(rack());

        const result = handleReorderYeastProcessor.execute({
            type: 'reorderYeastProcessor',
            payload: { processorId: 'arp-1', toIndex: 1, expectedOrder: ['filter-1', 'arp-1'] },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.reorderUseCase).not.toHaveBeenCalled();
    });

    it.each([
        ['one past the last slot', 2],
        ['before the first slot', -1],
    ])('refuses a move to %s although the id sequence matches', (_name, toIndex) => {
        useOneYeastDevice();
        seedRack(rack());

        const result = handleReorderYeastProcessor.execute({
            type: 'reorderYeastProcessor',
            payload: { processorId: 'arp-1', toIndex, expectedOrder: ['arp-1', 'filter-1'] },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.reorderUseCase).not.toHaveBeenCalled();
    });

    it('describes a self-inverse guarded on the post-move sequence', () => {
        useOneYeastDevice();
        seedRack(rack());

        const described = handleReorderYeastProcessor.describe({
            type: 'reorderYeastProcessor',
            payload: { processorId: 'arp-1', toIndex: 1, expectedOrder: ['arp-1', 'filter-1'] },
        });

        expect(described.inverseAction).toEqual({
            type: 'reorderYeastProcessor',
            payload: { processorId: 'arp-1', toIndex: 0, expectedOrder: ['filter-1', 'arp-1'], deviceId: 'yeast-1' },
        });
        expect(described.redoAction).toEqual({
            type: 'reorderYeastProcessor',
            payload: { processorId: 'arp-1', toIndex: 1, expectedOrder: ['arp-1', 'filter-1'], deviceId: 'yeast-1' },
        });
    });

    it('validates against prior reorder siblings in the batch', () => {
        useOneYeastDevice();
        seedRack(rack());
        const context = {
            actions: [
                {
                    type: 'reorderYeastProcessor' as const,
                    payload: { processorId: 'arp-1', toIndex: 1, expectedOrder: ['arp-1', 'filter-1'] },
                },
            ],
            actionIndex: 1,
        };

        // After the sibling move the sequence is ['filter-1', 'arp-1'] — the
        // projected sequence, not the live one, is what the guard reads.
        expect(
            handleReorderYeastProcessor.validate!(
                {
                    type: 'reorderYeastProcessor',
                    payload: { processorId: 'filter-1', toIndex: 1, expectedOrder: ['filter-1', 'arp-1'] },
                },
                context
            )
        ).toBe(true);
        expect(
            handleReorderYeastProcessor.validate!(
                {
                    type: 'reorderYeastProcessor',
                    payload: { processorId: 'filter-1', toIndex: 1, expectedOrder: ['arp-1', 'filter-1'] },
                },
                context
            )
        ).toBe(false);
    });

    it('refuses at validate a destination outside the rack or a processor it lacks, and admits a valid move', () => {
        useOneYeastDevice();
        seedRack(rack());
        const context = { actions: [], actionIndex: 0 };
        const validateMove = (processorId: string, toIndex: number): boolean | undefined =>
            handleReorderYeastProcessor.validate!(
                {
                    type: 'reorderYeastProcessor',
                    payload: { processorId, toIndex, expectedOrder: ['arp-1', 'filter-1'] },
                },
                context
            );

        expect({
            belowStart: validateMove('arp-1', -1),
            pastEnd: validateMove('arp-1', 2),
            ghostProcessor: validateMove('ghost', 1),
            lastSlot: validateMove('arp-1', 1),
        }).toEqual({ belowStart: false, pastEnd: false, ghostProcessor: false, lastSlot: true });
    });

    it('is undoable and declares conflict capability', () => {
        expect(handleReorderYeastProcessor.undoable).toBe(true);
        expect(handleReorderYeastProcessor.canReportConflict).toBe(true);
    });

    it('defers live runtime projection during isolated-preview', () => {
        useOneYeastDevice();
        seedRack(rack());
        const action: Extract<AppAction, { type: 'reorderYeastProcessor' }> = {
            type: 'reorderYeastProcessor',
            payload: { processorId: 'arp-1', toIndex: 1, expectedOrder: ['arp-1', 'filter-1'] },
        };

        const result = handleReorderYeastProcessor.execute(action, {
            actions: [action],
            actionIndex: 0,
            executionMode: 'isolated-preview',
        });

        expect(result).toEqual({ status: 'written' });
        expect(mocks.reorderUseCase).toHaveBeenCalledWith('yeast-1', 0, 1, { deferRuntime: true });
    });
});
