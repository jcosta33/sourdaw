import { change, clone } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bootWalkProject, teardownWalkProject } from '#/app/__tests__/editUndoWalkBoot';
import {
    countPendingAutomergeStorageWrites,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { undoHistoryStore } from '#/modules/Command/stores';
import {
    executeAppAction,
    executeAppActionBatch,
    isAppActionConflictError,
    redo,
    undo,
} from '#/modules/Command/useCases';
import { actionHistoryStore, agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    getCrdtDoc,
    inspectCurrentAgentProjectRepairState,
    mutateCrdtDoc,
    projectCrdtToStores,
} from '#/modules/CrdtDocument/useCases';
import { sidechainStore } from '#/modules/Routing/stores';

import { AutomergeSync } from '../automergeSync';

import { createPeerSyncMessages } from './peerSyncHandshake';

type Root = {
    tracks: NonNullable<typeof trackStore.value>;
    sidechainRoutes: NonNullable<typeof sidechainStore.value>;
    actionHistory: NonNullable<typeof actionHistoryStore.value>;
};

const SOURCE_ID = 'stock-key-source';
const TARGET_ID = 'stock-key-target';
const TARGET_DEVICE_ID = 'selected-stock-compressor';
const OTHER_DEVICE_ID = 'other-stock-compressor';
const ROUTE: NonNullable<typeof sidechainStore.value>['routes'][number] = {
    id: 'stock-key-route',
    sourceTrackId: SOURCE_ID,
    targetTrackId: TARGET_ID,
    targetDeviceId: TARGET_DEVICE_ID,
    targetParameterId: 'threshold',
    gain: 0.63,
    tap: 'pre-fader',
};

function root() {
    const document = getCrdtDoc<Root>('root');
    if (!document) {
        throw new Error('Expected the stock routing project');
    }
    return document;
}

function addRoute() {
    return executeAppAction({
        type: 'addSidechainRoute',
        payload: routePayload(),
    });
}

function routePayload() {
    const { id, ...route } = ROUTE;
    return { ...route, routeId: id };
}

function owners() {
    return structuredClone({
        raw: { tracks: root().tracks, sidechainRoutes: root().sidechainRoutes },
        projected: { tracks: trackStore.value, sidechainRoutes: sidechainStore.value },
    });
}

function observeAuthority() {
    return structuredClone({
        deviceIds: root()
            .tracks.tracks.find((track) => track.id === TARGET_ID)
            ?.devices.map((device) => device.id),
        routes: root().sidechainRoutes.routes,
        history: root().actionHistory,
        repair: inspectCurrentAgentProjectRepairState(),
    });
}

function expectSettledRoutes(routes: (typeof ROUTE)[]) {
    flushAutomergeStorageWrites();
    expect(countPendingAutomergeStorageWrites()).toBe(0);
    expect(root().sidechainRoutes.routes).toEqual(routes);
    expect(sidechainStore.value?.routes).toEqual(routes);
    expect(root().actionHistory).toEqual(actionHistoryStore.value);
    expect(inspectCurrentAgentProjectRepairState()).toBeNull();
    expect(agentProjectRepairStateStore.value).toBeNull();
}

describe('stock sidechain commit authority during peer device removal', () => {
    beforeEach(async () => {
        bootWalkProject();
        for (const id of [SOURCE_ID, TARGET_ID]) {
            await executeAppAction({
                type: 'addTrack',
                payload: { id, kind: 'audio', initialAlternativeId: `${id}-alternative` },
            });
        }
        for (const deviceId of [TARGET_DEVICE_ID, OTHER_DEVICE_ID]) {
            await executeAppAction({
                type: 'addDevice',
                payload: { trackId: TARGET_ID, deviceId, deviceType: 'builtin-sidechain-compressor' },
            });
        }
        mutateCrdtDoc<Root>({
            id: 'root',
            changeFn: (draft) => {
                draft.sidechainRoutes = { routes: [] };
            },
        });
        projectCrdtToStores();
        expectSettledRoutes([]);
        expect(observeAuthority().deviceIds).toEqual([TARGET_DEVICE_ID, OTHER_DEVICE_ID]);
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        teardownWalkProject();
        vi.unstubAllGlobals();
    });

    it('refuses an Add staged before a peer removes its explicit device and publishes no orphan or local history', async () => {
        const beforeHistory = structuredClone(root().actionHistory);
        const beforeUndo = structuredClone(undoHistoryStore.value);
        const peer = change(clone(root()), (draft) => {
            const target = draft.tracks.tracks.find((track) => track.id === TARGET_ID);
            if (!target) {
                throw new Error('Expected the peer target track');
            }
            const deviceIndex = target.devices.findIndex((device) => device.id === TARGET_DEVICE_ID);
            if (deviceIndex < 0) {
                throw new Error('Expected the peer target device');
            }
            target.devices.splice(deviceIndex, 1);
        });
        const preparationEntered = Promise.withResolvers<void>();
        const releasePreparation = Promise.withResolvers<undefined>();
        const applied = Promise.withResolvers<void>();
        const events: Array<{
            phase: 'staged' | 'peer-applied' | 'local-committed';
            authority: ReturnType<typeof observeAuthority>;
        }> = [];
        const persistErrors: unknown[] = [];
        const sync = new AutomergeSync(
            { getConnectedPeerIds: () => [], sendCrdtSync: () => undefined },
            {
                prepareSyncPersistence: () => {
                    preparationEntered.resolve();
                    return releasePreparation.promise;
                },
                onSyncApplied: () => {
                    events.push({ phase: 'peer-applied', authority: observeAuthority() });
                    applied.resolve();
                },
                onPersistError: (error) => persistErrors.push(error),
            }
        );
        const stopObserving = sidechainStore.subscribe((state) => {
            if (state?.routes.some((route) => route.id === ROUTE.id) && events.length === 0) {
                events.push({ phase: 'staged', authority: observeAuthority() });
            }
        });

        try {
            for (const syncMessageBase64 of createPeerSyncMessages({ remote: peer, local: root() })) {
                sync.receiveSync({ peerId: 'stock-routing-peer', docId: 'root', syncMessageBase64 });
            }
            await preparationEntered.promise;
            const outcome = executeAppAction(
                { type: 'addSidechainRoute', payload: routePayload() },
                {
                    onCommitted: () => events.push({ phase: 'local-committed', authority: observeAuthority() }),
                }
            ).then(
                () => ({ status: 'committed' as const }),
                (error: unknown) => ({ status: 'refused' as const, error })
            );
            releasePreparation.resolve(undefined);

            await applied.promise;
            const result = await outcome;
            const persistence = await sync.flushPersistence();
            flushAutomergeStorageWrites();
            const finalAuthority = observeAuthority();
            const diagnostics = JSON.stringify({ events, persistence, persistErrors, finalAuthority });

            expect(events.slice(0, 2), diagnostics).toEqual([
                {
                    phase: 'staged',
                    authority: {
                        deviceIds: [TARGET_DEVICE_ID, OTHER_DEVICE_ID],
                        routes: [],
                        history: beforeHistory,
                        repair: null,
                    },
                },
                {
                    phase: 'peer-applied',
                    authority: {
                        deviceIds: [OTHER_DEVICE_ID],
                        routes: [],
                        history: beforeHistory,
                        repair: null,
                    },
                },
            ]);
            expect(result.status, diagnostics).toBe('refused');
            if (result.status !== 'refused') {
                throw new Error('Expected the staged stock route to be refused');
            }
            expect(isAppActionConflictError(result.error), diagnostics).toBe(true);
            expect(
                events.map((event) => event.phase),
                diagnostics
            ).toEqual(['staged', 'peer-applied']);
            expect(finalAuthority, diagnostics).toEqual({
                deviceIds: [OTHER_DEVICE_ID],
                routes: [],
                history: beforeHistory,
                repair: null,
            });
            expect(undoHistoryStore.value, diagnostics).toEqual(beforeUndo);
            expectSettledRoutes([]);
        } finally {
            releasePreparation.resolve(undefined);
            stopObserving();
            sync.stop();
        }
    });

    it('commits Add while preserving a compatible peer gain edit applied after route staging', async () => {
        const beforeHistory = structuredClone(root().actionHistory);
        const beforeUndoCount = undoHistoryStore.value?.past.length ?? 0;
        const peerGain = 0.41;
        const peer = change(clone(root()), (draft) => {
            const target = draft.tracks.tracks.find((track) => track.id === TARGET_ID);
            if (!target) {
                throw new Error('Expected the peer target track');
            }
            target.gain = peerGain;
        });
        const preparationEntered = Promise.withResolvers<void>();
        const releasePreparation = Promise.withResolvers<undefined>();
        const applied = Promise.withResolvers<void>();
        const events: string[] = [];
        let stagedAuthority: ReturnType<typeof observeAuthority> | undefined;
        let appliedAuthority: ReturnType<typeof observeAuthority> | undefined;
        let appliedGain: number | undefined;
        const persistErrors: unknown[] = [];
        const sync = new AutomergeSync(
            { getConnectedPeerIds: () => [], sendCrdtSync: () => undefined },
            {
                prepareSyncPersistence: () => {
                    preparationEntered.resolve();
                    return releasePreparation.promise;
                },
                onSyncApplied: () => {
                    events.push('peer-applied');
                    appliedAuthority = observeAuthority();
                    appliedGain = root().tracks.tracks.find((track) => track.id === TARGET_ID)?.gain;
                    applied.resolve();
                },
                onPersistError: (error) => persistErrors.push(error),
            }
        );
        const stopObserving = sidechainStore.subscribe((state) => {
            if (state?.routes.some((route) => route.id === ROUTE.id) && events.length === 0) {
                events.push('staged');
                stagedAuthority = observeAuthority();
            }
        });

        try {
            for (const syncMessageBase64 of createPeerSyncMessages({ remote: peer, local: root() })) {
                sync.receiveSync({ peerId: 'stock-routing-peer', docId: 'root', syncMessageBase64 });
            }
            await preparationEntered.promise;
            const outcome = executeAppAction(
                { type: 'addSidechainRoute', payload: routePayload() },
                {
                    onCommitted: () => {
                        events.push('local-committed');
                    },
                }
            ).then(
                () => ({ status: 'committed' as const }),
                (error: unknown) => ({ status: 'refused' as const, error })
            );
            releasePreparation.resolve(undefined);

            await applied.promise;
            const result = await outcome;
            const persistence = await sync.flushPersistence();
            flushAutomergeStorageWrites();
            const diagnostics = JSON.stringify({ events, result, persistence, persistErrors });

            expect(stagedAuthority, diagnostics).toEqual({
                deviceIds: [TARGET_DEVICE_ID, OTHER_DEVICE_ID],
                routes: [],
                history: beforeHistory,
                repair: null,
            });
            expect(appliedAuthority, diagnostics).toEqual(stagedAuthority);
            expect(appliedGain, diagnostics).toBe(peerGain);
            expect(result.status, diagnostics).toBe('committed');
            expect(events, diagnostics).toEqual(['staged', 'peer-applied', 'local-committed']);
            expectSettledRoutes([ROUTE]);
            expect(root().tracks.tracks.find((track) => track.id === TARGET_ID)?.gain).toBe(peerGain);
            expect(trackStore.value?.tracks.find((track) => track.id === TARGET_ID)?.gain).toBe(peerGain);
            expect(root().actionHistory.entries.slice(0, -1)).toEqual(beforeHistory.entries);
            expect(root().actionHistory.entries.at(-1)).toMatchObject({ actionKind: 'addSidechainRoute' });
            expect(undoHistoryStore.value?.past).toHaveLength(beforeUndoCount + 1);
        } finally {
            releasePreparation.resolve(undefined);
            stopObserving();
            sync.stop();
        }
    });

    it('refuses a forward batch whose sidechain target has not been created at preflight without writing', async () => {
        const before = owners();
        const beforeHistory = structuredClone({
            raw: root().actionHistory,
            projected: actionHistoryStore.value,
            undo: undoHistoryStore.value,
        });
        const deviceId = 'batch-created-stock-compressor';
        const result = await executeAppActionBatch([
            {
                type: 'addDevice',
                payload: {
                    trackId: TARGET_ID,
                    deviceId,
                    deviceType: 'builtin-sidechain-compressor',
                    expectedDeviceIds: [TARGET_DEVICE_ID, OTHER_DEVICE_ID],
                    expectedFrozen: false,
                },
            },
            { type: 'addSidechainRoute', payload: { ...routePayload(), targetDeviceId: deviceId } },
        ]);

        expect(result).toMatchObject({
            status: 'conflicted',
            reason: 'Action conflicts with current project state: addSidechainRoute',
            actions: [],
        });
        expectSettledRoutes([]);
        expect(owners()).toEqual(before);
        expect({
            raw: root().actionHistory,
            projected: actionHistoryStore.value,
            undo: undoHistoryStore.value,
        }).toEqual(beforeHistory);
    });

    it('admits a batch that intentionally clears its new stock route before commit', async () => {
        const before = owners();
        const result = await executeAppActionBatch(
            [
                { type: 'addSidechainRoute', payload: routePayload() },
                { type: 'removeSidechainRoute', payload: routePayload() },
            ],
            { requireCompensation: true }
        );

        expect(result.status).toBe('committed');
        expectSettledRoutes([]);
        expect(owners()).toEqual(before);
    });

    it('commits the final gain when a batch adds, clears and re-adds the same stock route identity', async () => {
        const replacementRoute = { ...ROUTE, gain: 0.41 };
        const observedRoutes: (typeof ROUTE)[][] = [];
        let committed = false;
        const stopObserving = sidechainStore.subscribe((state) => {
            observedRoutes.push(structuredClone(state?.routes ?? []));
        });

        try {
            const result = await executeAppActionBatch(
                [
                    { type: 'addSidechainRoute', payload: routePayload() },
                    { type: 'removeSidechainRoute', payload: routePayload() },
                    { type: 'addSidechainRoute', payload: { ...routePayload(), gain: replacementRoute.gain } },
                ],
                {
                    onCommitted: () => {
                        committed = true;
                    },
                }
            );
            flushAutomergeStorageWrites();
            const diagnostics = JSON.stringify({ result, observedRoutes, committed, authority: observeAuthority() });

            expect(observedRoutes, diagnostics).toContainEqual([ROUTE]);
            expect(observedRoutes, diagnostics).toContainEqual([]);
            expect(observedRoutes, diagnostics).toContainEqual([replacementRoute]);
            expect(result.status, diagnostics).toBe('committed');
            expect(committed, diagnostics).toBe(true);
            expectSettledRoutes([replacementRoute]);
        } finally {
            stopObserving();
        }
    });

    it('preserves exact raw and projected owners through legal stock Add, Clear and both Undo/Redo pairs', async () => {
        const empty = owners();
        await addRoute();
        expectSettledRoutes([ROUTE]);
        const connected = owners();

        expect((await undo()).headConsumed).toBe(true);
        expectSettledRoutes([]);
        expect(owners()).toEqual(empty);
        await redo();
        expectSettledRoutes([ROUTE]);
        expect(owners()).toEqual(connected);

        await executeAppAction({
            type: 'removeSidechainRoute',
            payload: routePayload(),
        });
        expectSettledRoutes([]);
        expect(owners()).toEqual(empty);
        expect((await undo()).headConsumed).toBe(true);
        expectSettledRoutes([ROUTE]);
        expect(owners()).toEqual(connected);
        await redo();
        expectSettledRoutes([]);
        expect(owners()).toEqual(empty);
    });
});
