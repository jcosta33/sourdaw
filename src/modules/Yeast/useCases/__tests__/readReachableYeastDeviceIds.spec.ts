import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type UndoHistoryStoreState } from '#/modules/Command/stores';
import { type AppAction } from '#/utils/handlerContract';

type HistoryEntry = UndoHistoryStoreState['past'][number];

const mocks = vi.hoisted(() => ({
    projectDeviceIds: [] as string[],
    storedRackDeviceIds: [] as string[],
    arrangements: [] as Array<{
        id: string;
        tracks: { tracks: Array<{ devices: Array<{ id: string; type: string }> }> };
    }>,
    history: { past: [] as HistoryEntry[], future: [] as HistoryEntry[] },
    pendingActions: [] as unknown[],
}));

vi.mock('#/modules/Command/stores', () => ({
    undoHistoryStore: {
        get value() {
            return mocks.history;
        },
    },
    pendingHistoryActionsStore: {
        get value() {
            return mocks.pendingActions;
        },
    },
}));
vi.mock('#/modules/Project/stores', () => ({
    arrangementStore: {
        get value() {
            return {
                arrangements: mocks.arrangements,
                activeArrangementId: 'arrangement-a',
            };
        },
    },
}));
vi.mock('../../stores/yeastStore', () => ({
    yeastDeviceIdsInProjectOrder: () => mocks.projectDeviceIds,
    readAllYeastRackEntries: () => mocks.storedRackDeviceIds.map((deviceId) => ({ deviceId })),
}));

const { collectYeastDeviceIds } = await import('../collectYeastDeviceIds');
const { readReachableYeastDeviceIds } = await import('../readReachableYeastDeviceIds');

function actionEntry(
    id: string,
    action: AppAction,
    inverseAction: AppAction | null,
    redoAction?: AppAction
): HistoryEntry {
    return { id, label: id, timestamp: 0, source: 'manual', kind: 'action', action, inverseAction, redoAction };
}

function restoreDeviceAction(deviceId: string, deviceType: string): AppAction {
    return {
        type: 'restoreDevice',
        payload: {
            trackId: 'track-a',
            deviceSnapshot: { id: deviceId, name: deviceId, type: deviceType, bypassed: false, parameterValues: {} },
            deviceIndex: 0,
        },
    };
}

describe('readReachableYeastDeviceIds', () => {
    beforeEach(() => {
        mocks.projectDeviceIds = [];
        mocks.storedRackDeviceIds = [];
        mocks.arrangements = [];
        mocks.history = { past: [], future: [] };
        mocks.pendingActions = [];
    });

    it('includes live project devices and devices held only by a stored non-active arrangement', () => {
        mocks.projectDeviceIds = ['project-yeast'];
        mocks.arrangements = [
            {
                id: 'arrangement-a',
                // The active arrangement's stored snapshot is stale: this device was removed from
                // the live project and must not keep its rack reachable.
                tracks: { tracks: [{ devices: [{ id: 'stale-active-yeast', type: 'yeast' }] }] },
            },
            {
                id: 'arrangement-b',
                tracks: {
                    tracks: [
                        { devices: [{ id: 'arrangement-yeast', type: 'yeast' }] },
                        { devices: [{ id: 'arrangement-other', type: 'synth' }] },
                    ],
                },
            },
        ];

        expect([...readReachableYeastDeviceIds()].sort()).toEqual(['arrangement-yeast', 'project-yeast']);
    });

    it('includes the yeast devices an undo or redo action can restore', () => {
        mocks.history = {
            past: [
                actionEntry(
                    'undo-removal',
                    { type: 'removeDevice', payload: { deviceId: 'removed-yeast' } },
                    restoreDeviceAction('removed-yeast', 'yeast')
                ),
                actionEntry(
                    'redo-add',
                    { type: 'addDevice', payload: { trackId: 'track-a', deviceType: 'yeast', deviceId: 'redo-yeast' } },
                    null
                ),
            ],
            future: [
                actionEntry(
                    'future-removal',
                    { type: 'removeDevice', payload: { deviceId: 'future-yeast' } },
                    restoreDeviceAction('future-yeast', 'yeast')
                ),
            ],
        };

        expect([...readReachableYeastDeviceIds()].sort()).toEqual(['future-yeast', 'redo-yeast', 'removed-yeast']);
    });

    it('includes a yeast device a batch inverse can restore before the batch publishes', () => {
        mocks.pendingActions = [restoreDeviceAction('pending-batch-yeast', 'yeast')];

        expect(readReachableYeastDeviceIds()).toContain('pending-batch-yeast');
    });

    it('reads a yeast device inside a codec-encoded track state and ignores other device types', () => {
        const encoded = {
            type: 'object',
            prototype: 'object',
            entries: [
                { key: 'type', value: { type: 'string', value: 'yeast' } },
                { key: 'id', value: { type: 'string', value: 'codec-yeast' } },
            ],
        };
        const other = {
            type: 'object',
            prototype: 'object',
            entries: [
                { key: 'type', value: { type: 'string', value: 'synth' } },
                { key: 'id', value: { type: 'string', value: 'codec-synth' } },
            ],
        };

        expect(collectYeastDeviceIds([encoded, other]).sort()).toEqual(['codec-yeast']);
    });

    it('keeps every stored rack reachable while a callback entry remains in undo or redo history', () => {
        mocks.projectDeviceIds = ['live-yeast'];
        mocks.storedRackDeviceIds = ['live-yeast', 'callback-restorable-yeast'];
        mocks.history = {
            past: [],
            future: [
                {
                    id: 'bounce',
                    label: 'Bounce Track',
                    timestamp: 0,
                    source: 'manual',
                    kind: 'callback',
                    undo: () => undefined,
                    redo: () => undefined,
                },
            ],
        };

        expect([...readReachableYeastDeviceIds()].sort()).toEqual(['callback-restorable-yeast', 'live-yeast']);

        mocks.history = { past: [], future: [] };

        expect([...readReachableYeastDeviceIds()].sort()).toEqual(['live-yeast']);
    });
});
