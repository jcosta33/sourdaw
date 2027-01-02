import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { executeRemoveDeviceAction } from '#/modules/Arrangement/useCases';
import { readAudioEngine } from '#/modules/AudioEngine/useCases';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, executeAppActionBatch, redo, undo } from '#/modules/Command/useCases';
import {
    captureProjectRootIdentity,
    getCrdtDoc,
    mutateCrdtDoc,
    projectCrdtToStores,
    replaceCrdtDocInLineage,
} from '#/modules/CrdtDocument/useCases';
import { sidechainStore } from '#/modules/Routing/stores';

import { captureAgentProjectInspectionState } from '../captureCommandBatchPreflightState';

import { bootWalkProject, pendingWriteCount, reprojectFromDocument, teardownWalkProject } from './editUndoWalkBoot';

type Root = {
    tracks: { tracks: NonNullable<typeof trackStore.value>['tracks'] };
    sidechainRoutes: NonNullable<typeof sidechainStore.value>;
};

const targetTrackId = 'stock-compressor-target';
const removedDeviceId = 'stock-compressor-remove';
const retainedDeviceId = 'stock-compressor-retain';
const routes = [
    {
        id: 'stock-route-remove',
        sourceTrackId: 'stock-key-remove',
        targetTrackId,
        targetDeviceId: removedDeviceId,
        targetParameterId: 'threshold',
        gain: 0.37,
        tap: 'pre-fader' as const,
    },
    {
        id: 'stock-route-retain',
        sourceTrackId: 'stock-key-retain',
        targetTrackId,
        targetDeviceId: retainedDeviceId,
        targetParameterId: 'threshold',
        gain: 0.81,
        tap: 'pre-fader' as const,
    },
];

function root() {
    const document = getCrdtDoc<Root>('root');
    if (!document) {
        throw new Error('Expected the production project root');
    }
    return document;
}

function sidechainRows(document: Root) {
    return document.sidechainRoutes.routes.toSorted((left, right) => left.id.localeCompare(right.id));
}

function targetDevices(document: Root) {
    const target = document.tracks.tracks.find((track) => track.id === targetTrackId);
    if (!target) {
        throw new Error('Expected the target track');
    }
    return target.devices;
}

function expectValidDocument(document: Root) {
    expect(captureAgentProjectInspectionState({ projectDocument: document, targetIds: [] })).toMatchObject({
        audioGraphValid: true,
        projectInvariantsValid: true,
    });
}

function expectState(expectedDevices: ReturnType<typeof targetDevices>, expectedRoutes: typeof routes) {
    flushAutomergeStorageWrites();
    expect(pendingWriteCount()).toBe(0);
    const live = root();
    const saved = Automerge.load<Root>(Automerge.save(live));
    const observations = { live: observeDocument(live), saved: observeDocument(saved) };
    const expected = {
        devices: expectedDevices,
        routes: expectedRoutes,
        audioGraphValid: true,
        projectInvariantsValid: true,
    };
    expect(observations).toEqual({ live: expected, saved: expected });

    reprojectFromDocument();
    expect(trackStore.value?.tracks).toEqual(root().tracks.tracks);
    expect(sidechainStore.value?.routes.toSorted((left, right) => left.id.localeCompare(right.id))).toEqual(
        expectedRoutes
    );
    expectValidDocument(root());
}

function observeDocument(document: Root) {
    const { audioGraphValid, projectInvariantsValid } = captureAgentProjectInspectionState({
        projectDocument: document,
        targetIds: [],
    });
    return {
        devices: targetDevices(document),
        routes: sidechainRows(document),
        audioGraphValid,
        projectInvariantsValid,
    };
}

async function seedStockRoutes() {
    for (const id of [targetTrackId, ...routes.map((route) => route.sourceTrackId)]) {
        await executeAppAction({
            type: 'addTrack',
            payload: { id, kind: 'audio', initialAlternativeId: `${id}-alternative` },
        });
    }
    for (const deviceId of [removedDeviceId, retainedDeviceId]) {
        await executeAppAction({
            type: 'addDevice',
            payload: { trackId: targetTrackId, deviceId, deviceType: 'builtin-sidechain-compressor' },
        });
    }
    for (const route of routes) {
        const { id, ...payload } = route;
        await executeAppAction({ type: 'addSidechainRoute', payload: { ...payload, routeId: id } });
    }
    flushAutomergeStorageWrites();
    const originalDevices = structuredClone(targetDevices(root()));
    expect(originalDevices.map((device) => device.id)).toEqual([removedDeviceId, retainedDeviceId]);
    expectState(originalDevices, routes);
    return originalDevices;
}

function expectTargetTrackRemoved() {
    flushAutomergeStorageWrites();
    expect(pendingWriteCount()).toBe(0);
    const live = root();
    const saved = Automerge.load<Root>(Automerge.save(live));
    for (const document of [live, saved]) {
        expect(document.tracks.tracks.some((track) => track.id === targetTrackId)).toBe(false);
        expect(sidechainRows(document)).toEqual([]);
        expectValidDocument(document);
    }
    reprojectFromDocument();
    expect(trackStore.value?.tracks).toEqual(root().tracks.tracks);
    expect(sidechainStore.value?.routes).toEqual([]);
}

describe('stock sidechain target device removal', () => {
    beforeEach(bootWalkProject);
    afterEach(() => {
        vi.restoreAllMocks();
        teardownWalkProject();
        vi.unstubAllGlobals();
    });

    it('removes only the target route and restores its exact device and route through Undo and Redo', async () => {
        const originalDevices = await seedStockRoutes();
        const engine = readAudioEngine();
        const wire = engine.wireSidechainRoute.bind(engine);
        const unwire = engine.unwireSidechainRoute.bind(engine);
        const wires: Array<{
            args: Parameters<typeof engine.wireSidechainRoute>;
            state: ReturnType<typeof observeDocument>;
        }> = [];
        const unwires: Array<{
            args: Parameters<typeof engine.unwireSidechainRoute>;
            state: ReturnType<typeof observeDocument>;
        }> = [];
        vi.spyOn(engine, 'wireSidechainRoute').mockImplementation((...args) => {
            wires.push({ args, state: observeDocument(root()) });
            wire(...args);
        });
        vi.spyOn(engine, 'unwireSidechainRoute').mockImplementation((...args) => {
            unwires.push({ args, state: observeDocument(root()) });
            unwire(...args);
        });

        await executeRemoveDeviceAction(removedDeviceId);
        flushAutomergeStorageWrites();
        const retainedDevices = originalDevices.filter((device) => device.id === retainedDeviceId);
        const retainedRoutes = routes.filter((route) => route.targetDeviceId === retainedDeviceId);
        expect(targetDevices(root())).toEqual(retainedDevices);
        expect(sidechainRows(root()).filter((route) => route.targetDeviceId === retainedDeviceId)).toEqual(
            retainedRoutes
        );
        const removedKey = unwires.filter(({ args }) => args[1] === removedDeviceId);
        expect(removedKey.length).toBeGreaterThan(0);
        for (const observation of removedKey) {
            expect(observation).toEqual({
                args: ['stock-key-remove', removedDeviceId],
                state: {
                    devices: retainedDevices,
                    routes: retainedRoutes,
                    audioGraphValid: true,
                    projectInvariantsValid: true,
                },
            });
        }
        expectState(retainedDevices, retainedRoutes);

        wires.length = 0;
        await undo();
        const restoredKey = wires.filter(({ args }) => args[2] === removedDeviceId);
        expect(restoredKey.length).toBeGreaterThan(0);
        for (const observation of restoredKey) {
            expect(observation).toEqual({
                args: ['stock-key-remove', targetTrackId, removedDeviceId, 'pre-fader'],
                state: {
                    devices: originalDevices,
                    routes,
                    audioGraphValid: true,
                    projectInvariantsValid: true,
                },
            });
        }
        expectState(originalDevices, routes);

        await redo();
        expectState(retainedDevices, retainedRoutes);
    });

    it('captures the cleared prefix in grouped device removal and replays the whole group', async () => {
        const originalDevices = await seedStockRoutes();
        const cleared = routes[0]!;
        const { id, ...payload } = cleared;
        const result = await executeAppActionBatch(
            [
                { type: 'removeSidechainRoute', payload: { ...payload, routeId: id } },
                { type: 'removeDevice', payload: { deviceId: removedDeviceId } },
            ],
            { groupId: 'clear-then-remove-stock-device' }
        );
        expect(result.status).toBe('committed');
        const entry = undoHistoryStore.value?.past.at(-1);
        expect(entry?.kind === 'action' && entry.inverseAction).toMatchObject({
            type: 'restoreDevice',
            payload: { sidechainRouteSnapshots: [] },
        });
        const retainedDevices = originalDevices.filter((device) => device.id === retainedDeviceId);
        const retainedRoutes = routes.filter((route) => route.targetDeviceId === retainedDeviceId);
        expectState(retainedDevices, retainedRoutes);

        await undo();
        expectState(originalDevices, routes);

        await redo();
        expectState(retainedDevices, retainedRoutes);
    });

    it('captures device removal before grouped track removal and restores each route once', async () => {
        const originalDevices = await seedStockRoutes();
        const result = await executeAppActionBatch(
            [
                { type: 'removeDevice', payload: { deviceId: removedDeviceId } },
                { type: 'removeTrack', payload: { trackId: targetTrackId } },
            ],
            { groupId: 'remove-stock-device-then-track' }
        );
        expect(result.status).toBe('committed');
        const entry = undoHistoryStore.value?.past.at(-1);
        expect(entry?.kind === 'action' && entry.inverseAction).toMatchObject({
            type: 'restoreTrack',
            payload: { sidechainRouteSnapshots: routes.filter((route) => route.targetDeviceId === retainedDeviceId) },
        });
        expectTargetTrackRemoved();

        await undo();
        expectState(originalDevices, routes);

        await redo();
        expectTargetTrackRemoved();
    });

    it('captures a newly added route before grouped removal without restoring it before the group', async () => {
        const originalDevices = await seedStockRoutes();
        const { id, ...payload } = routes[0]!;
        await executeAppAction({ type: 'removeSidechainRoute', payload: { ...payload, routeId: id } });
        const retainedRoutes = routes.filter((route) => route.targetDeviceId === retainedDeviceId);
        expectState(originalDevices, retainedRoutes);

        const result = await executeAppActionBatch(
            [
                { type: 'addSidechainRoute', payload: { ...payload, routeId: id } },
                { type: 'removeDevice', payload: { deviceId: removedDeviceId } },
            ],
            { groupId: 'add-stock-route-then-remove-device' }
        );
        expect(result.status).toBe('committed');
        const entry = undoHistoryStore.value?.past.at(-1);
        expect(entry?.kind === 'action' && entry.inverseAction).toMatchObject({
            type: 'restoreDevice',
            payload: { sidechainRouteSnapshots: [routes[0]] },
        });
        const retainedDevices = originalDevices.filter((device) => device.id === retainedDeviceId);
        expectState(retainedDevices, retainedRoutes);

        await undo();
        expectState(originalDevices, retainedRoutes);

        await redo();
        expectState(retainedDevices, retainedRoutes);
    });

    it('replays a group replacing the stock compressor with an ordinary gain under the same id', async () => {
        const originalDevices = await seedStockRoutes();
        const result = await executeAppActionBatch(
            [
                { type: 'removeDevice', payload: { deviceId: removedDeviceId } },
                {
                    type: 'addDevice',
                    payload: { trackId: targetTrackId, deviceId: removedDeviceId, deviceType: 'builtin-gain' },
                },
            ],
            { groupId: 'replace-stock-compressor-with-gain' }
        );
        expect(result.status).toBe('committed');
        const replacementDevices = structuredClone(targetDevices(root()));
        expect(replacementDevices.map(({ id, type }) => ({ id, type }))).toEqual([
            { id: retainedDeviceId, type: 'builtin-sidechain-compressor' },
            { id: removedDeviceId, type: 'builtin-gain' },
        ]);
        const retainedRoutes = routes.filter((route) => route.targetDeviceId === retainedDeviceId);
        expectState(replacementDevices, retainedRoutes);

        const initialGain = targetDevices(root()).find((device) => device.id === removedDeviceId);
        if (!initialGain) {
            throw new Error('Expected the published gain device');
        }
        let previousGainObjectId = Automerge.getObjectId(initialGain);
        expect(typeof previousGainObjectId).toBe('string');
        for (let cycle = 0; cycle < 2; cycle += 1) {
            await undo();
            expectState(originalDevices, routes);

            await redo();
            expectState(replacementDevices, retainedRoutes);
            const gain = targetDevices(root()).find((device) => device.id === removedDeviceId);
            if (!gain) {
                throw new Error('Expected the replayed gain device');
            }
            const gainObjectId = Automerge.getObjectId(gain);
            expect(typeof gainObjectId).toBe('string');
            expect(gainObjectId).not.toBe(previousGainObjectId);
            previousGainObjectId = gainObjectId;
        }
    });

    it('preserves a peer gain incarnation when Undo would reverse the stock replacement group', async () => {
        await seedStockRoutes();
        const result = await executeAppActionBatch(
            [
                { type: 'removeDevice', payload: { deviceId: removedDeviceId } },
                {
                    type: 'addDevice',
                    payload: { trackId: targetTrackId, deviceId: removedDeviceId, deviceType: 'builtin-gain' },
                },
            ],
            { groupId: 'peer-replaced-stock-to-gain-group' }
        );
        expect(result.status).toBe('committed');
        const publishedGain = targetDevices(root()).find((device) => device.id === removedDeviceId);
        const publishedTrack = root().tracks.tracks.find((track) => track.id === targetTrackId);
        if (!publishedGain || !publishedTrack) {
            throw new Error('Expected the published gain replacement');
        }
        expect(publishedGain.type).toBe('builtin-gain');
        expect(publishedGain.parameterValues['gain-level']).not.toBe(-11);
        const publishedGainObjectId = Automerge.getObjectId(publishedGain);
        const trackObjectId = Automerge.getObjectId(publishedTrack);
        expect(typeof publishedGainObjectId).toBe('string');
        expect(typeof trackObjectId).toBe('string');
        const rootIdentity = captureProjectRootIdentity();
        const history = structuredClone(undoHistoryStore.value);
        const retainedRoutes = routes.filter((route) => route.targetDeviceId === retainedDeviceId);
        expectState(structuredClone(targetDevices(root())), retainedRoutes);

        const peerGain = {
            ...structuredClone(publishedGain),
            parameterValues: { ...publishedGain.parameterValues, 'gain-level': -11 },
        };
        const peerDevices = targetDevices(root()).map((device) =>
            device.id === removedDeviceId ? peerGain : structuredClone(device)
        );
        mutateCrdtDoc<Root>({
            id: 'root',
            changeFn: (document) => {
                const track = document.tracks.tracks.find((candidate) => candidate.id === targetTrackId);
                if (!track) {
                    throw new Error('Expected the peer gain track');
                }
                const index = track.devices.findIndex((device) => device.id === removedDeviceId);
                expect(index).toBeGreaterThanOrEqual(0);
                track.devices[index] = peerGain;
            },
        });
        reprojectFromDocument();
        const peer = targetDevices(root()).find((device) => device.id === removedDeviceId);
        const currentTrack = root().tracks.tracks.find((track) => track.id === targetTrackId);
        if (!peer || !currentTrack) {
            throw new Error('Expected the peer gain incarnation');
        }
        const peerObjectId = Automerge.getObjectId(peer);
        expect(typeof peerObjectId).toBe('string');
        expect(peerObjectId).not.toBe(publishedGainObjectId);
        expect(Automerge.getObjectId(currentTrack)).toBe(trackObjectId);
        expect(captureProjectRootIdentity()).toBe(rootIdentity);
        expectState(peerDevices, retainedRoutes);
        expect(undoHistoryStore.value).toEqual(history);

        await undo({ stepOverConflicts: false });
        flushAutomergeStorageWrites();
        expect(pendingWriteCount()).toBe(0);
        const saved = Automerge.load<Root>(Automerge.save(root()));
        const liveDevice = targetDevices(root()).find((device) => device.id === removedDeviceId);
        const savedDevice = targetDevices(saved).find((device) => device.id === removedDeviceId);
        const afterUndo = {
            live: observeDocument(root()),
            saved: observeDocument(saved),
            liveDeviceObjectId: liveDevice ? Automerge.getObjectId(liveDevice) : undefined,
            savedDeviceObjectId: savedDevice ? Automerge.getObjectId(savedDevice) : undefined,
            history: structuredClone(undoHistoryStore.value),
        };
        const expected = {
            devices: peerDevices,
            routes: retainedRoutes,
            audioGraphValid: true,
            projectInvariantsValid: true,
        };
        expect(afterUndo).toEqual({
            live: expected,
            saved: expected,
            liveDeviceObjectId: peerObjectId,
            savedDeviceObjectId: peerObjectId,
            history,
        });
    });

    it.each([
        { replay: 'stock Restore', grouped: false, removalStatus: 'applied', priorInverseCount: 0 },
        { replay: 'recorded Clear then Remove', grouped: true, removalStatus: 'committed', priorInverseCount: 1 },
    ])('preserves peer source deletion between $replay staging and commit', async (scenario) => {
        const originalDevices = await seedStockRoutes();
        const cleared = routes[0]!;
        const { id, ...payload } = cleared;
        let removalOutcome: { status: string };
        if (scenario.grouped) {
            const result = await executeAppActionBatch(
                [
                    { type: 'removeSidechainRoute', payload: { ...payload, routeId: id } },
                    { type: 'removeDevice', payload: { deviceId: removedDeviceId } },
                ],
                { groupId: 'clear-remove-stock-source-race' }
            );
            removalOutcome = { status: result.status };
        } else {
            removalOutcome = await executeRemoveDeviceAction(removedDeviceId);
        }
        expect(removalOutcome).toEqual({ status: scenario.removalStatus });
        const retainedDevices = originalDevices.filter((device) => device.id === retainedDeviceId);
        const retainedRoutes = routes.filter((route) => route.targetDeviceId === retainedDeviceId);
        expectState(retainedDevices, retainedRoutes);
        const history = structuredClone(undoHistoryStore.value);
        const inverses = history?.past
            .slice(-scenario.priorInverseCount - 1)
            .map((entry) => entry.kind === 'action' && entry.inverseAction);
        const precedingInverse = [{ type: 'addSidechainRoute', payload: { ...payload, routeId: id } }].slice(
            0,
            scenario.priorInverseCount
        );
        const capturedRoutes = [cleared].slice(scenario.priorInverseCount);
        expect(inverses).toEqual([
            ...precedingInverse,
            expect.objectContaining({
                type: 'restoreDevice',
                payload: expect.objectContaining({ sidechainRouteSnapshots: capturedRoutes }),
            }),
        ]);
        const rootIdentity = captureProjectRootIdentity();
        const trace: string[] = [];

        function evidence(document: Root) {
            return {
                ...observeDocument(document),
                tracks: structuredClone(document.tracks.tracks),
                sourcePresent: document.tracks.tracks.some((track) => track.id === 'stock-key-remove'),
            };
        }
        type PeerOutcome =
            | {
                  status: 'applied';
                  before: ReturnType<typeof evidence>;
                  after: ReturnType<typeof evidence>;
                  stagedDevices: ReturnType<typeof targetDevices> | undefined;
                  stagedRoutes: NonNullable<typeof sidechainStore.value>['routes'] | undefined;
                  localActor: string;
                  peerActor: string;
                  rootIdentity: ReturnType<typeof captureProjectRootIdentity>;
              }
            | { status: 'failed'; error: unknown };
        const pendingPeer: { work?: Promise<PeerOutcome> } = {};
        const offers: ReturnType<typeof evidence>[] = [];
        const pendingProjectionOffers: ReturnType<typeof evidence>[] = [];
        const engine = readAudioEngine();
        const wire = engine.wireSidechainRoute.bind(engine);
        vi.spyOn(engine, 'wireSidechainRoute').mockImplementation((...args) => {
            if (args[2] === removedDeviceId) {
                const observation = evidence(root());
                const committed = observation.routes.some(
                    (route) =>
                        route.sourceTrackId === args[0] &&
                        route.targetTrackId === args[1] &&
                        route.targetDeviceId === args[2]
                );
                if (committed) {
                    trace.push('committed-route-offered');
                    offers.push(observation);
                } else {
                    trace.push('pending-projection-offered');
                    pendingProjectionOffers.push(observation);
                }
            }
            wire(...args);
        });
        const stopWatching = sidechainStore.subscribe(() => {
            if (pendingPeer.work) {
                return;
            }
            const staged = sidechainStore.value?.routes.some((route) => route.id === 'stock-route-remove');
            const before = evidence(root());
            if (!staged || before.routes.some((route) => route.id === 'stock-route-remove')) {
                return;
            }
            if (before.devices.some((device) => device.id === removedDeviceId)) {
                return;
            }
            const stagedTrack = trackStore.value?.tracks.find((track) => track.id === targetTrackId);
            const stagedDevices = structuredClone(stagedTrack?.devices);
            const stagedRoutes = structuredClone(
                sidechainStore.value?.routes.toSorted((left, right) => left.id.localeCompare(right.id))
            );
            trace.push('restore-staged');
            pendingPeer.work = new Promise<PeerOutcome>((resolve) => {
                queueMicrotask(() => {
                    try {
                        const document = root();
                        const current = evidence(document);
                        if (
                            current.devices.some((device) => device.id === removedDeviceId) ||
                            current.routes.some((route) => route.id === 'stock-route-remove')
                        ) {
                            throw new Error('Restore committed before the staged peer deletion');
                        }
                        const peer = Automerge.change(
                            Automerge.clone(document, { actor: 'a1'.repeat(16) }),
                            (draft) => {
                                const index = draft.tracks.tracks.findIndex((track) => track.id === 'stock-key-remove');
                                if (index < 0) {
                                    throw new Error('Expected the unreferenced peer source track');
                                }
                                draft.tracks.tracks.splice(index, 1);
                            }
                        );
                        const merged = Automerge.merge(Automerge.clone(document), peer);
                        replaceCrdtDocInLineage({ id: 'root', doc: merged });
                        projectCrdtToStores();
                        trace.push('peer-applied');
                        resolve({
                            status: 'applied',
                            before: current,
                            after: evidence(root()),
                            stagedDevices,
                            stagedRoutes,
                            localActor: Automerge.getActorId(document),
                            peerActor: Automerge.getActorId(peer),
                            rootIdentity: captureProjectRootIdentity(),
                        });
                    } catch (error) {
                        trace.push('peer-failed');
                        resolve({ status: 'failed', error });
                    }
                });
            });
        });

        try {
            const result = await undo({
                stepOverConflicts: false,
                onCommitted: () => trace.push('undo-committed'),
            });
            const work = pendingPeer.work;
            if (!work) {
                throw new Error(`Undo did not expose an uncommitted staged route: ${trace.join(', ')}`);
            }
            const peer = await work;
            if (peer.status === 'failed') {
                throw peer.error;
            }
            const committedTrace = trace.filter((event) => event !== 'pending-projection-offered');
            expect(committedTrace.slice(0, 2)).toEqual(['restore-staged', 'peer-applied']);
            expect(peer.peerActor).not.toBe(peer.localActor);
            expect(peer.rootIdentity).toBe(rootIdentity);
            expect(peer.stagedDevices).toEqual(originalDevices);
            expect(peer.stagedRoutes).toEqual(routes);
            expect(peer.before).toMatchObject({
                devices: retainedDevices,
                routes: retainedRoutes,
                sourcePresent: true,
                audioGraphValid: true,
                projectInvariantsValid: true,
            });
            const expected = {
                ...peer.before,
                tracks: peer.before.tracks.filter((track) => track.id !== 'stock-key-remove'),
                sourcePresent: false,
            };
            expect(peer.after).toEqual(expected);

            flushAutomergeStorageWrites();
            expect(pendingWriteCount()).toBe(0);
            const saved = Automerge.load<Root>(Automerge.save(root()));
            const afterUndo = {
                live: evidence(root()),
                saved: evidence(saved),
                projectedTracks: structuredClone(trackStore.value?.tracks),
                projectedRoutes: structuredClone(sidechainStore.value?.routes),
                history: structuredClone(undoHistoryStore.value),
                headConsumed: result.headConsumed,
                offers,
            };
            const pendingOfferCount = pendingProjectionOffers.length;
            const offerDiagnostic = `Pending projection offers: ${pendingOfferCount}; ${trace.join(' > ')}`;
            expect(afterUndo, offerDiagnostic).toEqual({
                live: expected,
                saved: expected,
                projectedTracks: expected.tracks,
                projectedRoutes: retainedRoutes,
                history,
                headConsumed: false,
                offers: [],
            });
        } finally {
            stopWatching();
            if (pendingPeer.work) {
                await pendingPeer.work;
            }
        }
    });

    it.each([false, true])('preserves peer route edits when Redo captured an empty roster: %s', async (empty) => {
        const originalDevices = await seedStockRoutes();
        const removedRoute = routes[0]!;
        if (empty) {
            const { id, ...payload } = removedRoute;
            await executeAppAction({ type: 'removeSidechainRoute', payload: { ...payload, routeId: id } });
        }
        await executeRemoveDeviceAction(removedDeviceId);
        await undo();
        const future = structuredClone(undoHistoryStore.value?.future);
        mutateCrdtDoc<Root>({
            id: 'root',
            changeFn: (document) => {
                const peerRoute = { ...removedRoute, gain: 0.62 };
                const index = document.sidechainRoutes.routes.findIndex((route) => route.id === removedRoute.id);
                expect(index === -1).toBe(empty);
                if (empty) {
                    document.sidechainRoutes.routes.push(peerRoute);
                } else {
                    document.sidechainRoutes.routes[index] = peerRoute;
                }
            },
        });
        reprojectFromDocument();
        const peerRoutes = routes.map((route) => (route.id === removedRoute.id ? { ...route, gain: 0.62 } : route));
        expectState(originalDevices, peerRoutes);

        await redo({ stepOverConflicts: false });
        expectState(originalDevices, peerRoutes);
        expect(undoHistoryStore.value?.future).toEqual(future);
    });

    it('keeps an ordinary unkeyed device inverse compatible without sidechain snapshot data', async () => {
        await seedStockRoutes();
        const deviceId = 'ordinary-unkeyed-gain';
        await executeAppAction({
            type: 'addDevice',
            payload: { trackId: targetTrackId, deviceId, deviceType: 'builtin-gain' },
        });
        const originalDevices = structuredClone(targetDevices(root()));
        expectState(originalDevices, routes);
        await executeRemoveDeviceAction(deviceId);
        const entry = undoHistoryStore.value?.past.at(-1);
        expect(entry?.kind === 'action' && entry.inverseAction).toMatchObject({ type: 'restoreDevice' });
        if (entry?.kind !== 'action' || entry.inverseAction?.type !== 'restoreDevice') {
            throw new Error('Expected the ordinary device removal inverse');
        }
        expect(entry.inverseAction.payload).not.toHaveProperty('sidechainRouteSnapshots');
        expectState(
            originalDevices.filter((device) => device.id !== deviceId),
            routes
        );

        await undo();
        expectState(originalDevices, routes);

        await redo();
        expectState(
            originalDevices.filter((device) => device.id !== deviceId),
            routes
        );
    });

    it.each(['builtin-sidechain-compressor', 'builtin-gain'])(
        'refuses Redo when a peer replaces the restored compressor with %s under the same device id',
        async (replacementType) => {
            const originalDevices = await seedStockRoutes();
            let replacementTemplate = originalDevices[0]!;
            if (replacementType === 'builtin-gain') {
                await executeAppAction({
                    type: 'addDevice',
                    payload: {
                        trackId: 'stock-key-retain',
                        deviceId: 'peer-gain-template',
                        deviceType: 'builtin-gain',
                    },
                });
                const template = trackStore.value?.tracks
                    .find((track) => track.id === 'stock-key-retain')
                    ?.devices.find((device) => device.id === 'peer-gain-template');
                if (!template) {
                    throw new Error('Expected the registered ordinary gain device fixture');
                }
                replacementTemplate = structuredClone(template);
            }
            await executeRemoveDeviceAction(removedDeviceId);
            await undo();
            expectState(originalDevices, routes);
            const future = structuredClone(undoHistoryStore.value?.future);
            const peerDevices = originalDevices.map((device) => {
                if (device.id !== removedDeviceId) {
                    return device;
                }
                if (replacementType === 'builtin-gain') {
                    return { ...replacementTemplate, id: removedDeviceId };
                }
                return { ...device, parameterValues: { ...device.parameterValues, threshold: -33 } };
            });
            const peerRoutes = routes.filter(
                (route) => replacementType !== 'builtin-gain' || route.targetDeviceId !== removedDeviceId
            );
            mutateCrdtDoc<Root>({
                id: 'root',
                changeFn: (document) => {
                    const target = document.tracks.tracks.find((track) => track.id === targetTrackId);
                    const replacement = peerDevices.find((device) => device.id === removedDeviceId);
                    if (!target || !replacement) {
                        throw new Error('Expected the peer replacement target');
                    }
                    const index = target.devices.findIndex((device) => device.id === removedDeviceId);
                    expect(index).toBeGreaterThanOrEqual(0);
                    target.devices[index] = replacement;
                    const obsoleteRouteIndex = document.sidechainRoutes.routes.findIndex(
                        (route) => route.id === 'stock-route-remove'
                    );
                    expect(obsoleteRouteIndex).toBeGreaterThanOrEqual(0);
                    if (replacementType === 'builtin-gain') {
                        document.sidechainRoutes.routes.splice(obsoleteRouteIndex, 1);
                    }
                },
            });
            reprojectFromDocument();
            expectState(peerDevices, peerRoutes);

            await redo({ stepOverConflicts: false });
            expectState(peerDevices, peerRoutes);
            expect(undoHistoryStore.value?.future).toEqual(future);
        }
    );
});
