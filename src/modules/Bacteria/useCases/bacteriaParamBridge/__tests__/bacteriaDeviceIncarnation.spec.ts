import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { configureAutomergeStoragePort, flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, setDeviceState } from '#/modules/Arrangement/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';

import {
    bacteriaStore,
    getBacteriaState,
    markBacteriaPatchHydrated,
    setBacteriaModAssignments,
} from '../../../stores/bacteriaStore';
import { captureBacteriaDeviceIncarnation } from '../../captureBacteriaDeviceIncarnation';
import { initBacteriaModAssignmentsPersistence } from '../../initBacteriaModAssignmentsPersistence';
import { pushBacteriaModAssignmentsToEngine } from '../pushBacteriaModAssignmentsToEngine';
import { setBacteriaModAssignmentsWithAudio } from '../setBacteriaModAssignmentsWithAudio';

vi.mock('../pushBacteriaModAssignmentsToEngine', () => ({ pushBacteriaModAssignmentsToEngine: vi.fn() }));
const mocks = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    createUserAppActionRefusalEpisodes: () => ({ execute: mocks.execute, end: vi.fn(), endAll: vi.fn() }),
}));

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
        expect(authority?.isSameIncarnation()).toBe(false);
    });

    it('retains a pending routing edit across sibling insertion and reordering', async () => {
        const track = createTrack({ id: 'owner', kind: 'audio', name: 'Owner', withoutDefaultDevice: true });
        const device = {
            id: 'bacteria-1',
            type: 'bacteria',
            name: 'Bacteria',
            bypassed: false,
            parameterValues: {},
            deviceState: { version: 1, data: { modAssignments: [] } },
        };
        const sibling = { ...device, id: 'sibling' };
        trackStore.set({ tracks: [{ ...track, devices: [device, sibling] }], selectedTrackId: 'owner' });
        flushAutomergeStorageWrites();
        const authority = captureBacteriaDeviceIncarnation(device.id);
        expect(authority?.isSameIncarnation()).toBe(true);
        setBacteriaModAssignments(device.id, []);
        markBacteriaPatchHydrated(device.id, device.deviceState);
        injectDependencies(setBacteriaModAssignmentsWithAudio, {
            updateDeviceParam: vi.fn(),
            updateDevicePatch: vi.fn(),
            persistDeviceParam: vi.fn(),
            resolveEligibleDeviceWriteTarget: () => ({ status: 'eligible', trackId: 'owner', deviceId: device.id }),
        });
        const first = Promise.withResolvers<'skipped'>();
        mocks.execute.mockReturnValueOnce(first.promise);
        mocks.execute.mockImplementation(async (_key, action) => {
            setDeviceState(action.payload);
            return 'committed';
        });
        const stop = initBacteriaModAssignmentsPersistence();
        try {
            const rows = [{ sourceId: 'lfo1', targetParam: 'band0_drive', amount: 0.5, bipolar: true }];
            setBacteriaModAssignmentsWithAudio(device.id, rows);
            const inserted = { ...device, id: 'inserted' };
            trackStore.set({
                tracks: [{ ...track, devices: [sibling, inserted, device] }],
                selectedTrackId: 'owner',
            });
            flushAutomergeStorageWrites();
            setDeviceState({ deviceId: device.id, state: { version: 1, data: { modAssignments: [], futureKey: 42 } } });
            flushAutomergeStorageWrites();
            expect(authority?.isSameIncarnation()).toBe(true);
            expect(authority?.matchesCommittedParameters({})).toBe(false);
            first.resolve('skipped');
            await vi.waitFor(() => {
                const saved = trackStore.value?.tracks[0]?.devices.find((candidate) => candidate.id === device.id);
                expect(saved?.deviceState?.data).toMatchObject({ modAssignments: rows, futureKey: 42 });
            });
            expect(mocks.execute).toHaveBeenCalledTimes(2);
            expect(trackStore.value?.tracks[0]?.devices.map((candidate) => candidate.id)).toEqual([
                'sibling',
                'inserted',
                device.id,
            ]);
        } finally {
            stop();
        }
    });
});
