import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    assignments: [] as Array<{
        consumerType: string;
        consumerId: string;
        templateId: string;
        amount: number;
    }>,
    restoreGrooveAssignment: vi.fn(),
    entries: [
        {
            deviceId: 'device-a',
            state: {
                processors: [{ id: 'groove-live', type: 'groove', name: 'Groove', bypassed: false }],
                uiLevel: 1,
            },
        },
    ] as Array<{ deviceId: string; state: { processors: unknown[]; uiLevel: number } }>,
    reachable: new Set(['device-a']),
}));

vi.mock('#/modules/MIDI/stores', () => ({
    grooveTemplateStore: {
        get value() {
            return { assignments: mocks.assignments };
        },
    },
}));
vi.mock('#/modules/MIDI/useCases', () => ({
    getScopedGrooveConsumerId: ({ ownerId, localId }: { ownerId: string; localId: string }) => `${ownerId}:${localId}`,
    restoreGrooveAssignment: mocks.restoreGrooveAssignment,
    getScopedGrooveAssignment: vi.fn(),
}));
vi.mock('../../stores/yeastStore', () => ({
    // Rack state is per device instance (issue #2422): the live-consumer set
    // is the union across every reachable rack, provided here as the store
    // would list them.
    LEGACY_SHARED_RACK_DEVICE_ID: '__legacy_shared_rack__',
    readAllYeastRackEntries: () => mocks.entries,
}));
vi.mock('../readReachableYeastDeviceIds', () => ({
    readReachableYeastDeviceIds: () => mocks.reachable,
}));

const { reconcileYeastGrooveAssignments } = await import('../reconcileYeastGrooveAssignments');

describe('reconcileYeastGrooveAssignments', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.restoreGrooveAssignment.mockReturnValue({ status: 'written' });
        mocks.entries = [
            {
                deviceId: 'device-a',
                state: {
                    processors: [{ id: 'groove-live', type: 'groove', name: 'Groove', bypassed: false }],
                    uiLevel: 1,
                },
            },
        ];
        mocks.reachable = new Set(['device-a']);
        mocks.assignments = [
            {
                consumerType: 'yeast-processor',
                consumerId: 'yeast-rack:groove-live',
                templateId: 'straight',
                amount: 0.5,
            },
            {
                consumerType: 'yeast-processor',
                consumerId: 'yeast-rack:groove-orphan',
                templateId: 'straight',
                amount: 0.5,
            },
            { consumerType: 'clip', consumerId: 'clip-1', templateId: 'straight', amount: 0.5 },
        ];
    });

    it('keeps groove assignments of non-active device racks', () => {
        // Two devices, each with its own rack: reconciling after a commit on
        // the ACTIVE rack must not strip the other device's groove
        // assignment. Mutation: reverting the live-consumer set to the
        // active rack only reds this test.
        mocks.entries = [
            {
                deviceId: 'device-a',
                state: {
                    processors: [{ id: 'groove-a', type: 'groove', name: 'A', bypassed: false }],
                    uiLevel: 1,
                },
            },
            {
                deviceId: 'device-b',
                state: {
                    processors: [{ id: 'groove-b', type: 'groove', name: 'B', bypassed: false }],
                    uiLevel: 1,
                },
            },
        ];
        mocks.reachable = new Set(['device-a', 'device-b']);
        mocks.assignments = [
            {
                consumerType: 'yeast-processor',
                consumerId: 'yeast-rack:groove-a',
                templateId: 'straight',
                amount: 0.5,
            },
            {
                consumerType: 'yeast-processor',
                consumerId: 'yeast-rack:groove-b',
                templateId: 'straight',
                amount: 0.5,
            },
        ];

        expect(reconcileYeastGrooveAssignments()).toBe(false);

        expect(mocks.restoreGrooveAssignment).not.toHaveBeenCalled();
    });

    it('removes orphan assignments while preserving live Yeast and foreign consumers', () => {
        expect(reconcileYeastGrooveAssignments()).toBe(true);

        expect(mocks.restoreGrooveAssignment).toHaveBeenCalledOnce();
        expect(mocks.restoreGrooveAssignment).toHaveBeenCalledWith({
            consumerType: 'yeast-processor',
            consumerId: 'yeast-rack:groove-orphan',
            assignment: null,
        });
    });

    it('does not let an unreachable rack keep its processors live', () => {
        mocks.entries = [
            {
                deviceId: 'device-a',
                state: {
                    processors: [{ id: 'groove-live', type: 'groove', name: 'Groove', bypassed: false }],
                    uiLevel: 1,
                },
            },
            {
                deviceId: 'device-gone',
                state: {
                    processors: [{ id: 'groove-gone', type: 'groove', name: 'Gone', bypassed: false }],
                    uiLevel: 1,
                },
            },
        ];
        mocks.reachable = new Set(['device-a']);
        mocks.assignments = [
            {
                consumerType: 'yeast-processor',
                consumerId: 'yeast-rack:groove-live',
                templateId: 'straight',
                amount: 0.5,
            },
            {
                consumerType: 'yeast-processor',
                consumerId: 'yeast-rack:groove-gone',
                templateId: 'straight',
                amount: 0.5,
            },
        ];

        expect(reconcileYeastGrooveAssignments()).toBe(true);

        expect(mocks.restoreGrooveAssignment).toHaveBeenCalledOnce();
        expect(mocks.restoreGrooveAssignment).toHaveBeenCalledWith({
            consumerType: 'yeast-processor',
            consumerId: 'yeast-rack:groove-gone',
            assignment: null,
        });
    });
});
