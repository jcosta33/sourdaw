import { change, clone } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bootWalkProject, teardownWalkProject } from '#/app/__tests__/editUndoWalkBoot';
import {
    countPendingAutomergeStorageWrites,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, isAppActionConflictError, redo, undo } from '#/modules/Command/useCases';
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
const ROUTE = {
    id: 'stock-key-route',
    sourceTrackId: SOURCE_ID,
    targetTrackId: TARGET_ID,
    targetDeviceId: TARGET_DEVICE_ID,
    targetParameterId: 'threshold',
    gain: 0.63,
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
