import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { configureAutomergeStoragePort, flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';

import { bacteriaStore, getBacteriaState, markBacteriaPatchHydrated } from '../../../stores/bacteriaStore';
import { captureBacteriaDeviceIncarnation } from '../../captureBacteriaDeviceIncarnation';
import { pushBacteriaModAssignmentsToEngine } from '../pushBacteriaModAssignmentsToEngine';
import { setBacteriaModAssignmentsWithAudio } from '../setBacteriaModAssignmentsWithAudio';

vi.mock('../pushBacteriaModAssignmentsToEngine', () => ({ pushBacteriaModAssignmentsToEngine: vi.fn() }));

describe('Bacteria device incarnation authority', () => {
    beforeEach(async () => {
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => undefined });
        const project = runProjectLoadTransaction();
        expect(await project.prepare()).toBe(true);
        expect(project.activate()).toBe(true);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('bacteria incarnation');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
    });

    afterEach(() => {
        bacteriaStore.set({});
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('revokes the captured authority when a routing device is replaced under the same ID', () => {
        const track = createTrack({ id: 'owner', kind: 'audio', name: 'Owner', withoutDefaultDevice: true });
        const device = {
            id: 'bacteria-1',
            type: 'bacteria',
            name: 'Bacteria',
            bypassed: false,
            parameterValues: {},
            deviceState: { version: 1, data: { modAssignments: [] } },
        };
        trackStore.set({ tracks: [{ ...track, devices: [device] }], selectedTrackId: 'owner' });
        flushAutomergeStorageWrites();
        const authority = captureBacteriaDeviceIncarnation(device.id);
        expect(authority?.matchesCommittedParameters({})).toBe(true);
        markBacteriaPatchHydrated(device.id, device.deviceState);
        injectDependencies(setBacteriaModAssignmentsWithAudio, {
            updateDeviceParam: vi.fn(),
            updateDevicePatch: vi.fn(),
            persistDeviceParam: vi.fn(),
            resolveEligibleDeviceWriteTarget: () => ({ status: 'eligible', trackId: 'owner', deviceId: device.id }),
        });
        const rows = [
            { sourceId: 'lfo1', targetParam: 'band0_drive', amount: 0.5, bipolar: true },
        ];
        setBacteriaModAssignmentsWithAudio(device.id, rows);
        expect(getBacteriaState(device.id).patch.modAssignments).toBe(rows);
        expect(pushBacteriaModAssignmentsToEngine).toHaveBeenCalledWith(device.id, rows);

        trackStore.set({ tracks: [{ ...track, devices: [] }], selectedTrackId: 'owner' });
        flushAutomergeStorageWrites();
        trackStore.set({ tracks: [{ ...track, devices: [{ ...device }] }], selectedTrackId: 'owner' });
        flushAutomergeStorageWrites();
        expect(authority?.matchesCommittedParameters({})).toBe(false);
    });
});
