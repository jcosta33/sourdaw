import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { executeRemoveDeviceAction } from '#/modules/Arrangement/useCases';
import { executeAppAction, redo, undo } from '#/modules/Command/useCases';
import { getCrdtDoc } from '#/modules/CrdtDocument/useCases';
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
    },
    {
        id: 'stock-route-retain',
        sourceTrackId: 'stock-key-retain',
        targetTrackId,
        targetDeviceId: retainedDeviceId,
        targetParameterId: 'threshold',
        gain: 0.81,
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

describe('stock sidechain target device removal', () => {
    beforeEach(bootWalkProject);
    afterEach(() => {
        teardownWalkProject();
        vi.unstubAllGlobals();
    });

    it('removes only the target route and restores its exact device and route through Undo and Redo', async () => {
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

        await executeRemoveDeviceAction(removedDeviceId);
        flushAutomergeStorageWrites();
        const retainedDevices = originalDevices.filter((device) => device.id === retainedDeviceId);
        const retainedRoutes = routes.filter((route) => route.targetDeviceId === retainedDeviceId);
        expect(targetDevices(root())).toEqual(retainedDevices);
        expect(sidechainRows(root()).filter((route) => route.targetDeviceId === retainedDeviceId)).toEqual(
            retainedRoutes
        );
        expectState(retainedDevices, retainedRoutes);

        await undo();
        expectState(originalDevices, routes);

        await redo();
        expectState(retainedDevices, retainedRoutes);
    });
});
