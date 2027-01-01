import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, setDeviceState } from '#/modules/Arrangement/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { DEFAULT_PATCH } from '../../../models/BacteriaPatch';
import { toBacteriaSnapshotsState } from '../../../models/BacteriaSnapshotsState';
import {
    bacteriaStore,
    getBacteriaState,
    loadBacteriaPatch,
    markBacteriaPatchHydrated,
    setBacteriaModAssignments,
    setBacteriaParam,
} from '../../../stores/bacteriaStore';
import { ownsPendingBacteriaField } from '../../bacteriaPendingFieldBaselines';
import { initBacteriaModAssignmentsPersistence } from '../../initBacteriaModAssignmentsPersistence';
import { captureBacteriaSnapshot } from '../captureBacteriaSnapshot';
import { pushBacteriaModAssignmentsToEngine } from '../pushBacteriaModAssignmentsToEngine';
import { selectBacteriaFactoryPreset } from '../selectBacteriaFactoryPreset';
import { setBacteriaModAssignmentsWithAudio } from '../setBacteriaModAssignmentsWithAudio';
import { writeBacteriaModRoutes } from '../writeBacteriaModRoutes';

const mocks = vi.hoisted(() => ({
    execute: vi.fn(),
    executeUserAppAction: vi.fn(),
    root: vi.fn(() => 'root-1'),
    incarnation: { current: 0 },
}));

vi.mock('../../captureBacteriaDeviceIncarnation', () => ({
    captureBacteriaDeviceIncarnation: () => {
        const incarnation = mocks.incarnation.current;
        return { isSameIncarnation: () => incarnation === mocks.incarnation.current };
    },
}));

vi.mock('#/modules/CrdtDocument/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/stores')>()),
    captureProjectRootIdentity: mocks.root,
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    createUserAppActionRefusalEpisodes: () => ({ execute: mocks.execute, end: vi.fn(), endAll: vi.fn() }),
    executeUserAppAction: mocks.executeUserAppAction,
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    captureDevicePatchCommitValidation: () => ({ isCurrent: () => true }),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

vi.mock('../pushBacteriaModAssignmentsToEngine', () => ({
    pushBacteriaModAssignmentsToEngine: vi.fn(),
}));

const deviceId = 'bacteria-1';

describe('unsupported Bacteria device state', () => {
    let stop: () => void;

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.root.mockReturnValue('root-1');
        bacteriaStore.set({});
        const deps = {
            updateDeviceParam: vi.fn(),
            updateDevicePatch: vi.fn(),
            persistDeviceParam: vi.fn(),
            resolveEligibleDeviceWriteTarget: vi.fn().mockReturnValue({
                status: 'eligible',
                trackId: 'track-1',
                deviceId,
            }),
        };
        injectDependencies(captureBacteriaSnapshot, deps);
        injectDependencies(setBacteriaModAssignmentsWithAudio, deps);
        mocks.execute.mockImplementation(async (_key, action) => {
            setDeviceState(action.payload);
            return 'committed';
        });
        mocks.executeUserAppAction.mockImplementation(async (action) => {
            setDeviceState({ deviceId, state: action.payload.after.deviceState });
        });
        stop = initBacteriaModAssignmentsPersistence();
    });

    afterEach(() => {
        stop();
        bacteriaStore.set({});
        trackStore.set(null);
    });

    function seed(version: number) {
        mocks.incarnation.current += 1;
        const deviceState = {
            version,
            data: {
                snapshots: toBacteriaSnapshotsState(DEFAULT_PATCH.snapshots).data.snapshots!,
                modAssignments: [],
                exportMetadata: { label: 'keep' },
                futureKey: { value: 42 },
            },
        };
        const track = createTrack({ id: 'track-1', name: 'Track', kind: 'audio', withoutDefaultDevice: true });
        track.devices = [
            { id: deviceId, type: 'bacteria', name: 'Bacteria', bypassed: false, parameterValues: {}, deviceState },
        ];
        trackStore.set({ tracks: [track], selectedTrackId: null });
        setBacteriaParam(deviceId, 'mix', 0.25);
        markBacteriaPatchHydrated(deviceId, deviceState);
        return deviceState;
    }

    it.each([0, 2])('preserves version %i on snapshot capture', (version) => {
        const original = seed(version);
        const before = getBacteriaState(deviceId).patch.snapshots;
        captureBacteriaSnapshot(deviceId, 0);
        expect(notifyUser).toHaveBeenCalledWith(
            'This Bacteria device state version is unsupported. The snapshot was not saved.',
            'warning'
        );
        expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual(original);
        expect(getBacteriaState(deviceId).patch.snapshots).toEqual(before);
        expect(mocks.execute).not.toHaveBeenCalled();
    });

    it.each([0, 2])('preserves version %i on modulation routing', (version) => {
        const original = seed(version);
        const before = getBacteriaState(deviceId).patch.modAssignments;
        setBacteriaModAssignmentsWithAudio(deviceId, [
            { sourceId: 'lfo1', targetParam: 'band0_drive', amount: 0.5, bipolar: true },
        ]);
        expect(notifyUser).toHaveBeenCalledWith(
            'This Bacteria device state version is unsupported. Routing was not saved.',
            'warning'
        );
        expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual(original);
        expect(getBacteriaState(deviceId).patch.modAssignments).toEqual(before);
        expect(pushBacteriaModAssignmentsToEngine).not.toHaveBeenCalled();
        expect(mocks.execute).not.toHaveBeenCalled();
    });

    it.each([0, 2])('preserves version %i on preset selection', async (version) => {
        const original = seed(version);
        await selectBacteriaFactoryPreset(deviceId, 'bac-warm-tape');
        expect(notifyUser).toHaveBeenCalledWith(
            'This Bacteria device state version is unsupported. The preset was not loaded.',
            'warning'
        );
        expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual(original);
        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
    });

    it.each([0, 2])('preserves version %i on factory route edits', async (version) => {
        const original = seed(version);
        const edit = vi.fn(() => [{ sourceId: 'lfo1', targetParam: 'band0_drive', amount: 0.5, bipolar: true }]);
        await writeBacteriaModRoutes(deviceId, 'Add Bacteria modulation', edit);
        expect(edit).not.toHaveBeenCalled();
        expect(notifyUser).toHaveBeenCalledWith(
            'This Bacteria device state version is unsupported. Routing was not saved.',
            'warning'
        );
        expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual(original);
        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
    });

    it.each(['skipped', 'refused'] as const)(
        'retires a %s routing edit after an unsupported project state arrives',
        async (outcome) => {
            const original = seed(1);
            const prior = getBacteriaState(deviceId).patch.modAssignments;
            const pending = Promise.withResolvers<'skipped' | 'refused'>();
            mocks.execute.mockReturnValueOnce(pending.promise);
            const rows = [{ sourceId: 'lfo1', targetParam: 'band0_drive', amount: 0.5, bipolar: true }];
            setBacteriaModAssignmentsWithAudio(deviceId, rows);
            expect(pushBacteriaModAssignmentsToEngine).toHaveBeenLastCalledWith(deviceId, rows);

            const opaque = { version: 2, data: { futureKey: 'keep' } };
            setDeviceState({ deviceId, state: opaque });
            pending.resolve(outcome);
            await pending.promise;
            await vi.waitFor(() => {
                expect(getBacteriaState(deviceId).patch.modAssignments).toBe(prior);
                expect(pushBacteriaModAssignmentsToEngine).toHaveBeenLastCalledWith(deviceId, prior);
            });
            expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual(opaque);

            setDeviceState({ deviceId, state: original });
            await Promise.resolve();
            expect(mocks.execute).toHaveBeenCalledTimes(1);
            expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual(original);
        }
    );

    it('preserves supported sibling data when capturing a snapshot', () => {
        const original = seed(1);
        captureBacteriaSnapshot(deviceId, 0);
        expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState?.data).toMatchObject({
            exportMetadata: original.data.exportMetadata,
            futureKey: original.data.futureKey,
            modAssignments: original.data.modAssignments,
            snapshots: expect.any(Array),
        });
    });

    it('does not restore a prior project’s routing into a reused device ID', async () => {
        seed(1);
        const pending = Promise.withResolvers<'skipped'>();
        mocks.execute.mockReturnValueOnce(pending.promise);
        setBacteriaModAssignmentsWithAudio(deviceId, [
            { sourceId: 'lfo1', targetParam: 'band0_drive', amount: 0.5, bipolar: true },
        ]);

        mocks.root.mockReturnValue('root-2');
        bacteriaStore.set({});
        const replacement = seed(2);
        const newPatch = getBacteriaState(deviceId).patch;
        vi.mocked(pushBacteriaModAssignmentsToEngine).mockClear();
        pending.resolve('skipped');
        await pending.promise;
        await Promise.resolve();

        expect(getBacteriaState(deviceId).patch).toBe(newPatch);
        expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual(replacement);
        expect(pushBacteriaModAssignmentsToEngine).not.toHaveBeenCalled();
    });

    it('accepts a second routing gesture while the first supported write is pending', async () => {
        seed(1);
        const pending = Promise.withResolvers<'skipped'>();
        mocks.execute.mockReturnValueOnce(pending.promise);
        const first = [{ sourceId: 'lfo1', targetParam: 'band0_drive', amount: 0.5, bipolar: true }];
        const second = [{ ...first[0]!, amount: 0.9 }];

        setBacteriaModAssignmentsWithAudio(deviceId, first);
        setBacteriaModAssignmentsWithAudio(deviceId, second);
        expect(getBacteriaState(deviceId).patch.modAssignments).toBe(second);
        expect(ownsPendingBacteriaField(deviceId, 'modAssignments', second)).toBe(true);
        expect(pushBacteriaModAssignmentsToEngine).toHaveBeenLastCalledWith(deviceId, second);

        pending.resolve('skipped');
        await vi.waitFor(() =>
            expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState?.data.modAssignments).toEqual(second)
        );
        await vi.waitFor(() => expect(ownsPendingBacteriaField(deviceId, 'modAssignments', second)).toBe(false));
    });

    it('accepts a second snapshot while the first supported write is pending', async () => {
        seed(1);
        const pending = Promise.withResolvers<'skipped'>();
        mocks.execute.mockReturnValueOnce(pending.promise);
        captureBacteriaSnapshot(deviceId, 0);
        setBacteriaParam(deviceId, 'mix', 0.75);
        captureBacteriaSnapshot(deviceId, 1);
        const snapshots = getBacteriaState(deviceId).patch.snapshots;
        expect(snapshots[1]?.paramValues.mix).toBe(0.75);

        pending.resolve('skipped');
        await vi.waitFor(() =>
            expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState?.data.snapshots).toEqual(
                toBacteriaSnapshotsState(snapshots).data.snapshots
            )
        );
    });

    it('does not restore routing into a replacement device incarnation', async () => {
        seed(1);
        const pending = Promise.withResolvers<'skipped'>();
        mocks.execute.mockReturnValueOnce(pending.promise);
        const rows = [{ sourceId: 'lfo1', targetParam: 'band0_drive', amount: 0.5, bipolar: true }];
        setBacteriaModAssignmentsWithAudio(deviceId, rows);

        mocks.incarnation.current += 1;
        setDeviceState({ deviceId, state: { version: 2, data: { futureKey: 'replacement' } } });
        vi.mocked(pushBacteriaModAssignmentsToEngine).mockClear();
        pending.resolve('skipped');
        await pending.promise;
        await Promise.resolve();

        expect(getBacteriaState(deviceId).patch.modAssignments).toBe(rows);
        expect(pushBacteriaModAssignmentsToEngine).not.toHaveBeenCalled();
    });

    it.each(['device', 'root'] as const)('revokes dispatch and commit when the %s changes', async (change) => {
        seed(1);
        const pending = Promise.withResolvers<'skipped'>();
        mocks.execute.mockReturnValueOnce(pending.promise);
        setBacteriaModAssignmentsWithAudio(deviceId, [
            { sourceId: 'lfo1', targetParam: 'band0_drive', amount: 0.5, bipolar: true },
        ]);
        const options: { shouldExecute: () => boolean; shouldCommit: () => boolean } = mocks.execute.mock.calls[0]?.[2];
        expect(options.shouldExecute()).toBe(true);
        expect(options.shouldCommit()).toBe(true);
        if (change === 'device') {
            mocks.incarnation.current += 1;
        } else {
            mocks.root.mockReturnValue('root-2');
        }
        expect(options.shouldExecute()).toBe(false);
        expect(options.shouldCommit()).toBe(false);
        vi.mocked(pushBacteriaModAssignmentsToEngine).mockClear();
        pending.resolve('skipped');
        await pending.promise;
        await Promise.resolve();
        expect(pushBacteriaModAssignmentsToEngine).not.toHaveBeenCalled();
    });

    it('does not replay a replaced device’s pending routing after v1 returns', async () => {
        const original = seed(1);
        const pending = Promise.withResolvers<'skipped'>();
        mocks.execute.mockReturnValueOnce(pending.promise);
        const oldRows = [{ sourceId: 'lfo1', targetParam: 'band0_drive', amount: 0.5, bipolar: true }];
        setBacteriaModAssignmentsWithAudio(deviceId, oldRows);
        mocks.incarnation.current += 1;
        setDeviceState({ deviceId, state: { version: 2, data: { futureKey: 'replacement' } } });
        pending.resolve('skipped');
        await pending.promise;
        await Promise.resolve();

        setDeviceState({ deviceId, state: original });
        setBacteriaModAssignments(deviceId, []);
        markBacteriaPatchHydrated(deviceId, original);
        const newRows = [{ sourceId: 'macro1', targetParam: 'band1_drive', amount: 0.9, bipolar: false }];
        setBacteriaModAssignmentsWithAudio(deviceId, newRows);

        await vi.waitFor(() =>
            expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState?.data.modAssignments).toEqual(newRows)
        );
        expect(mocks.execute).toHaveBeenCalledTimes(2);
    });

    it('does not queue unowned changes made while the project envelope is unsupported', () => {
        const original = seed(1);
        setDeviceState({ deviceId, state: { version: 2, data: { futureKey: 'keep' } } });
        setBacteriaModAssignments(deviceId, [
            { sourceId: 'lfo1', targetParam: 'band0_drive', amount: 0.5, bipolar: true },
        ]);
        setDeviceState({ deviceId, state: original });
        setBacteriaParam(deviceId, 'mix', 0.75);

        expect(mocks.execute).not.toHaveBeenCalled();
        expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual(original);
    });

    it('does not replay a replaced device’s routing after a rejected dispatch', async () => {
        const original = seed(1);
        const pending = Promise.withResolvers<'skipped'>();
        mocks.execute.mockReturnValueOnce(pending.promise);
        setBacteriaModAssignmentsWithAudio(deviceId, [
            { sourceId: 'lfo1', targetParam: 'band0_drive', amount: 0.5, bipolar: true },
        ]);
        mocks.incarnation.current += 1;
        setDeviceState({ deviceId, state: { version: 2, data: { futureKey: 'keep' } } });
        pending.reject(new Error('dispatch conflict'));
        await expect(pending.promise).rejects.toThrow('dispatch conflict');
        await Promise.resolve();

        setDeviceState({ deviceId, state: original });
        setBacteriaModAssignments(deviceId, []);
        setBacteriaParam(deviceId, 'mix', 0.75);
        expect(mocks.execute).toHaveBeenCalledTimes(1);
        expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual(original);
    });

    it('uses the empty decoded table for a supported chunk with invalid rows', () => {
        seed(1);
        const malformed = { version: 1, data: { modAssignments: [null], futureKey: 42 } };
        setDeviceState({ deviceId, state: malformed });
        markBacteriaPatchHydrated(deviceId, malformed);
        const rows = [{ sourceId: 'lfo1', targetParam: 'band0_drive', amount: 0.5, bipolar: true }];
        setBacteriaModAssignmentsWithAudio(deviceId, rows);

        expect(getBacteriaState(deviceId).patch.modAssignments).toBe(rows);
        expect(pushBacteriaModAssignmentsToEngine).toHaveBeenCalledWith(deviceId, rows);
        expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState?.data).toMatchObject({
            modAssignments: rows,
            futureKey: 42,
        });
    });

    it('uses default snapshots when a supported chunk has no valid corners', () => {
        seed(1);
        const malformed = { version: 1, data: { snapshots: [null], futureKey: 42 } };
        setDeviceState({ deviceId, state: malformed });
        markBacteriaPatchHydrated(deviceId, malformed);

        captureBacteriaSnapshot(deviceId, 0);
        expect(getBacteriaState(deviceId).patch.snapshots[0]?.paramValues.mix).toBe(0.25);
        expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState?.data.futureKey).toBe(42);
    });

    it('edits supported partial snapshots while preserving sibling data', () => {
        seed(1);
        const partial = {
            version: 1,
            data: { snapshots: [{ id: 'A', name: 'A', paramValues: { mix: 0.2 } }], futureKey: 42 },
        };
        setDeviceState({ deviceId, state: partial });
        markBacteriaPatchHydrated(deviceId, partial);
        const snapshots = structuredClone(DEFAULT_PATCH.snapshots);
        snapshots[0] = { id: 'A', name: 'A', paramValues: { mix: 0.2 } };
        const patch = getBacteriaState(deviceId).patch;
        loadBacteriaPatch(deviceId, { ...patch, snapshots });

        captureBacteriaSnapshot(deviceId, 1);
        expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState?.data.futureKey).toBe(42);
        expect(getBacteriaState(deviceId).patch.snapshots[1]?.paramValues.mix).toBe(0.25);
    });

    it('edits supported routing containing valid and invalid rows', () => {
        seed(1);
        const row = { sourceId: 'lfo1', targetParam: 'band0_drive', amount: 0.5, bipolar: true };
        const mixed = { version: 1, data: { modAssignments: [row, null], futureKey: 42 } };
        setDeviceState({ deviceId, state: mixed });
        markBacteriaPatchHydrated(deviceId, mixed);
        setBacteriaModAssignments(deviceId, [row]);
        const next = [{ ...row, amount: 0.9 }];

        setBacteriaModAssignmentsWithAudio(deviceId, next);
        expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState?.data).toMatchObject({
            modAssignments: next,
            futureKey: 42,
        });
    });
});
