import { setImmediate } from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { logger } from '#/infra/logger/appLogger';
import * as automergeStorage from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, sanitizeTrackSnapshot, trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { executeAppAction } from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import { createHandler } from '#/utils/createHandler';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    fromBacteriaModAssignmentsState,
    toBacteriaModAssignmentsState,
} from '../../models/BacteriaModAssignmentsState';
import { DEFAULT_PATCH, type BacteriaModAssignment, type BacteriaSnapshot } from '../../models/BacteriaPatch';
import { fromBacteriaSnapshotsState, toBacteriaSnapshotsState } from '../../models/BacteriaSnapshotsState';
import {
    bacteriaStore,
    getBacteriaState,
    setBacteriaModAssignments,
    setBacteriaSnapshotValues,
} from '../../stores/bacteriaStore';
import { hydrateBacteriaPatchFromProject } from '../hydrateBacteriaPatchFromProject';
import { initBacteriaModAssignmentsPersistence } from '../initBacteriaModAssignmentsPersistence';

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

const DEVICE_ID = 'bacteria-1';

function row(overrides: Partial<BacteriaModAssignment> = {}): BacteriaModAssignment {
    return { sourceId: 'lfo1', targetParam: 'band0_drive', amount: 0.5, bipolar: true, ...overrides };
}

function makeBacteriaTracks() {
    return sanitizeTrackSnapshot({
        tracks: [
            {
                id: 'track-1',
                name: 'Fx',
                kind: 'midi',
                devices: [{ id: DEVICE_ID, name: 'Bacteria', type: 'bacteria', bypassed: false, parameterValues: {} }],
            },
        ],
        selectedTrackId: null,
    }).tracks;
}

const lock = () =>
    agentProjectRepairStateStore.set({
        audioGraphValid: false,
        detectedRevision: 'revision-1',
        inspectionAvailable: true,
        projectInvariantsValid: false,
        rawProjectRetained: true,
        repairCandidates: [],
        status: 'repair-required',
    });
const unlock = () => agentProjectRepairStateStore.set(null);
const documentRows = () => fromBacteriaModAssignmentsState(trackStore.value?.tracks[0]?.devices[0]?.deviceState);
const documentSnapshots = () => fromBacteriaSnapshotsState(trackStore.value?.tracks[0]?.devices[0]?.deviceState);

function expectedSnapshotsWithCornerA(paramValues: Record<string, number>): BacteriaSnapshot[] {
    return DEFAULT_PATCH.snapshots.map((snapshot, index) => (index === 0 ? { ...snapshot, paramValues } : snapshot));
}

describe('initBacteriaModAssignmentsPersistence on a refused project', () => {
    let stopPersistence: () => void;

    beforeEach(async () => {
        fillActionDispatchRegisteredPorts();
        vi.clearAllMocks();
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => undefined });
        const project = runProjectLoadTransaction();
        expect(await project.prepare()).toBe(true);
        expect(project.activate()).toBe(true);
        automergeStorage.configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('bacteria refusal');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        trackStore.set({ ...defaultTrackState, tracks: makeBacteriaTracks() });
        automergeStorage.flushAutomergeStorageWrites();
        lock();
        bacteriaStore.set({});
        stopPersistence = initBacteriaModAssignmentsPersistence();
        // First sight of the device records its baseline without committing.
        setBacteriaModAssignments(DEVICE_ID, []);
    });

    afterEach(() => {
        stopPersistence();
        bacteriaStore.set({});
        unlock();
        automergeStorage.flushAutomergeStorageWrites();
        trackStore.set(defaultTrackState);
        automergeStorage.flushAutomergeStorageWrites();
        automergeStorage.configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('writes the refused table once the project is unlocked, without a further edit', async () => {
        setBacteriaModAssignments(DEVICE_ID, [row()]);
        await vi.waitFor(() => expect(notifyUser).toHaveBeenCalledTimes(1));
        expect(documentRows()).toBeNull();

        unlock();

        await vi.waitFor(() => expect(documentRows()).toEqual([row()]));
    });

    it('tells the user again after the device leaves the store and returns', async () => {
        setBacteriaModAssignments(DEVICE_ID, [row()]);
        await vi.waitFor(() => expect(notifyUser).toHaveBeenCalledTimes(1));

        bacteriaStore.set({});
        setBacteriaModAssignments(DEVICE_ID, []);
        setBacteriaModAssignments(DEVICE_ID, [row({ amount: 0.25 })]);

        await vi.waitFor(() => expect(notifyUser).toHaveBeenCalledTimes(2));
    });

    it('does not write a refused table into the project that replaced the one it was refused in', async () => {
        setBacteriaModAssignments(DEVICE_ID, [row()]);
        await vi.waitFor(() => expect(notifyUser).toHaveBeenCalledTimes(1));

        // A load installs the new root, then clears the repair state; the new project holds the same device id.
        resetCrdtProjectAuthority('Replacement');
        trackStore.set({ ...defaultTrackState, tracks: makeBacteriaTracks() });
        automergeStorage.flushAutomergeStorageWrites();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));

        expect(agentProjectRepairStateStore.value).toBeNull();
        expect(documentRows()).toBeNull();
    });

    it('writes nothing on unlock when the table was edited back to what the document holds', async () => {
        setBacteriaModAssignments(DEVICE_ID, [row()]);
        await vi.waitFor(() => expect(notifyUser).toHaveBeenCalledTimes(1));
        setBacteriaModAssignments(DEVICE_ID, []);
        const dispatched = vi.spyOn(trackStore, 'set');
        try {
            unlock();
            await setImmediate();

            expect(dispatched).not.toHaveBeenCalled();
            expect(documentRows()).toBeNull();
        } finally {
            dispatched.mockRestore();
        }
    });

    it('writes the refused captured snapshots once the project is unlocked, without a further edit', async () => {
        setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.35, band0_drive: 40 });
        await vi.waitFor(() => expect(notifyUser).toHaveBeenCalledTimes(1));
        expect(documentSnapshots()).toBeNull();

        unlock();

        await vi.waitFor(() =>
            expect(documentSnapshots()).toEqual(expectedSnapshotsWithCornerA({ mix: 0.35, band0_drive: 40 }))
        );
    });

    it('writes nothing on unlock when snapshots were edited back to what the document holds', async () => {
        setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.35 });
        await vi.waitFor(() => expect(notifyUser).toHaveBeenCalledTimes(1));
        setBacteriaSnapshotValues(DEVICE_ID, 0, {});
        const dispatched = vi.spyOn(trackStore, 'set');
        try {
            unlock();
            await setImmediate();

            expect(dispatched).not.toHaveBeenCalled();
            expect(documentSnapshots()).toBeNull();
        } finally {
            dispatched.mockRestore();
        }
    });

    it('does not write refused snapshots into the project that replaced the one it was refused in', async () => {
        setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.35 });
        await vi.waitFor(() => expect(notifyUser).toHaveBeenCalledTimes(1));

        resetCrdtProjectAuthority('Replacement');
        trackStore.set({ ...defaultTrackState, tracks: makeBacteriaTracks() });
        automergeStorage.flushAutomergeStorageWrites();
        await vi.waitFor(() => expect(agentProjectRepairStateStore.value).toBeNull());
        await setImmediate();

        expect(documentSnapshots()).toBeNull();
    });

    it('clears edited snapshot state after a clean commit so a later modAssignments refusal replay preserves externally changed document snapshots', async () => {
        unlock();
        setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.25 });
        await vi.waitFor(() => expect(documentSnapshots()?.[0]?.paramValues).toEqual({ mix: 0.25 }));
        await new Promise<void>((resolve) => queueMicrotask(resolve));

        const externalSnapshots = expectedSnapshotsWithCornerA({ mix: 0.99 });
        const updatedTracks = structuredClone(trackStore.value?.tracks ?? []);
        const targetDevice = updatedTracks[0]?.devices[0];
        if (!targetDevice) {
            throw new Error('Expected Bacteria device in trackStore');
        }
        targetDevice.deviceState = toBacteriaSnapshotsState(externalSnapshots);
        trackStore.set({ ...defaultTrackState, tracks: updatedTracks });
        automergeStorage.flushAutomergeStorageWrites();

        lock();
        setBacteriaModAssignments(DEVICE_ID, [row()]);
        await vi.waitFor(() => expect(notifyUser).toHaveBeenCalledTimes(1));

        unlock();
        await vi.waitFor(() => expect(documentRows()).toEqual([row()]));
        expect(documentSnapshots()?.[0]?.paramValues).toEqual({ mix: 0.99 });
    });

    it('clears edited modAssignments state after a clean commit so a later snapshots refusal replay preserves externally changed document modAssignments', async () => {
        unlock();
        setBacteriaModAssignments(DEVICE_ID, [row({ amount: 0.25 })]);
        await vi.waitFor(() => expect(documentRows()).toEqual([row({ amount: 0.25 })]));
        await new Promise<void>((resolve) => queueMicrotask(resolve));

        const updatedTracks = structuredClone(trackStore.value?.tracks ?? []);
        const targetDevice = updatedTracks[0]?.devices[0];
        if (!targetDevice) {
            throw new Error('Expected Bacteria device in trackStore');
        }
        targetDevice.deviceState = toBacteriaModAssignmentsState([row({ amount: 0.99 })]);
        trackStore.set({ ...defaultTrackState, tracks: updatedTracks });
        automergeStorage.flushAutomergeStorageWrites();

        lock();
        setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.45 });
        await vi.waitFor(() => expect(notifyUser).toHaveBeenCalledTimes(1));

        unlock();
        await vi.waitFor(() => expect(documentSnapshots()?.[0]?.paramValues).toEqual({ mix: 0.45 }));
        expect(documentRows()).toEqual([row({ amount: 0.99 })]);
    });

    it('logs, notifies, and keeps snapshot dirty state for retry when commit rejects outside refusal', async () => {
        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        try {
            unlock();
            const arrangementHandlers = getArrangementHandlers();
            clearHandlerRegistry();
            registerHandlerMap({
                ...arrangementHandlers,
                setDeviceState: createHandler<'setDeviceState'>({
                    undoable: arrangementHandlers.setDeviceState.undoable,
                    describe: arrangementHandlers.setDeviceState.describe,
                    execute: async () => {
                        throw new Error('Storage conflict');
                    },
                }),
            });

            setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.45 });

            await vi.waitFor(() => {
                expect(errorSpy).toHaveBeenCalledWith(
                    expect.objectContaining({
                        message: expect.stringContaining('Failed to persist Bacteria device state'),
                        cause: expect.any(Error),
                    })
                );
                expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('Storage conflict'), 'error');
            });
            expect(documentSnapshots()).toBeNull();

            clearHandlerRegistry();
            registerHandlerMap(arrangementHandlers);

            setBacteriaModAssignments(DEVICE_ID, [row()]);
            await vi.waitFor(() => {
                expect(documentRows()).toEqual([row()]);
                expect(documentSnapshots()).toEqual(expectedSnapshotsWithCornerA({ mix: 0.45 }));
            });
        } finally {
            errorSpy.mockRestore();
        }
    });

    it('preserves un-committed snapshots and modAssignments across parameterValues hydration while locked, then commits on unlock', async () => {
        const initialRows: BacteriaModAssignment[] = [];
        const initialSnapshots = expectedSnapshotsWithCornerA({ mix: 0.1 });
        const initialDeviceState = {
            version: 1,
            data: { modAssignments: initialRows, snapshots: initialSnapshots },
        };
        const tracks = makeBacteriaTracks();
        tracks[0]!.devices[0]!.parameterValues = { mix: 0.1 };
        tracks[0]!.devices[0]!.deviceState = initialDeviceState;
        trackStore.set({ ...defaultTrackState, tracks });
        automergeStorage.flushAutomergeStorageWrites();

        hydrateBacteriaPatchFromProject(DEVICE_ID);
        expect(getBacteriaState(DEVICE_ID).patch.mix).toBe(0.1);

        const editedRows = [row({ amount: 0.8 })];
        setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.35 });
        setBacteriaModAssignments(DEVICE_ID, editedRows);
        await vi.waitFor(() => expect(notifyUser).toHaveBeenCalledTimes(1));

        // Parameter hydration arrives with deviceState unchanged: local refused edits must survive.
        const updatedTracks = makeBacteriaTracks();
        updatedTracks[0]!.devices[0]!.parameterValues = { mix: 0.77 };
        updatedTracks[0]!.devices[0]!.deviceState = initialDeviceState;
        trackStore.set({ ...defaultTrackState, tracks: updatedTracks });
        automergeStorage.flushAutomergeStorageWrites();
        hydrateBacteriaPatchFromProject(DEVICE_ID);

        expect(getBacteriaState(DEVICE_ID).patch.mix).toBe(0.77);
        expect(getBacteriaState(DEVICE_ID).patch.snapshots).toEqual(expectedSnapshotsWithCornerA({ mix: 0.35 }));
        expect(getBacteriaState(DEVICE_ID).patch.modAssignments).toEqual(editedRows);

        unlock();

        await vi.waitFor(() => {
            expect(documentSnapshots()).toEqual(expectedSnapshotsWithCornerA({ mix: 0.35 }));
            expect(documentRows()).toEqual(editedRows);
        });
    });

    it('skips commit and clears editedSnapshotDevices on unlock when documentSnapshots already matches the refused edit', async () => {
        setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.35 });
        await vi.waitFor(() => expect(notifyUser).toHaveBeenCalledTimes(1));

        const reconciledTracks = structuredClone(trackStore.value?.tracks ?? []);
        const targetDevice = reconciledTracks[0]?.devices[0];
        if (!targetDevice) {
            throw new Error('Expected Bacteria device in trackStore');
        }
        targetDevice.deviceState = toBacteriaSnapshotsState(expectedSnapshotsWithCornerA({ mix: 0.35 }));
        trackStore.set({ ...defaultTrackState, tracks: reconciledTracks });
        automergeStorage.flushAutomergeStorageWrites();

        const dispatched = vi.spyOn(trackStore, 'set');
        try {
            unlock();
            await setImmediate();
            expect(dispatched).not.toHaveBeenCalled();
        } finally {
            dispatched.mockRestore();
        }

        const externalTracks = structuredClone(trackStore.value?.tracks ?? []);
        const externalDevice = externalTracks[0]?.devices[0];
        if (!externalDevice) {
            throw new Error('Expected Bacteria device in trackStore');
        }
        externalDevice.deviceState = toBacteriaSnapshotsState(expectedSnapshotsWithCornerA({ mix: 0.99 }));
        trackStore.set({ ...defaultTrackState, tracks: externalTracks });
        automergeStorage.flushAutomergeStorageWrites();

        lock();
        setBacteriaModAssignments(DEVICE_ID, [row()]);
        await vi.waitFor(() => expect(notifyUser).toHaveBeenCalledTimes(2));

        unlock();
        await vi.waitFor(() => expect(documentRows()).toEqual([row()]));
        expect(documentSnapshots()?.[0]?.paramValues).toEqual({ mix: 0.99 });
    });

    it('persists both snapshots and modAssignments when edited synchronously back-to-back (snapshots then modAssignments)', async () => {
        unlock();
        setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.35 });
        setBacteriaModAssignments(DEVICE_ID, [row()]);

        await vi.waitFor(() => {
            expect(documentSnapshots()).toEqual(expectedSnapshotsWithCornerA({ mix: 0.35 }));
            expect(documentRows()).toEqual([row()]);
        });
    });

    it('persists both modAssignments and snapshots when edited synchronously back-to-back (modAssignments then snapshots)', async () => {
        unlock();
        const editedRows = [row({ amount: 0.75 })];
        const expectedSnapshots = DEFAULT_PATCH.snapshots.map((snapshot, index) =>
            index === 1 ? { ...snapshot, paramValues: { mix: 0.65 } } : snapshot
        );

        setBacteriaModAssignments(DEVICE_ID, editedRows);
        setBacteriaSnapshotValues(DEVICE_ID, 1, { mix: 0.65 });

        await vi.waitFor(() => {
            expect(documentRows()).toEqual(editedRows);
            expect(documentSnapshots()).toEqual(expectedSnapshots);
        });
    });

    it('retries and preserves concurrent exportMetadata setDeviceState dispatched right before snapshot edit', async () => {
        unlock();
        const exportCommit = executeAppAction({
            type: 'setDeviceState',
            payload: {
                deviceId: DEVICE_ID,
                state: { version: 1, data: { exportMetadata: { label: 'Guitar' } } },
            },
        });
        setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.55 });
        await exportCommit;

        await vi.waitFor(() => {
            expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState?.data).toEqual({
                exportMetadata: { label: 'Guitar' },
                snapshots: expectedSnapshotsWithCornerA({ mix: 0.55 }),
            });
        });
    });

    it('retries and preserves concurrent exportMetadata setDeviceState that lands while commit #1 awaits Automerge', async () => {
        const commit1Entered = Promise.withResolvers<void>();
        const commit1Gate = Promise.withResolvers<void>();
        let waitCallCount = 0;

        const waitSpy = vi.spyOn(automergeStorage, 'waitForAutomergeSnapshotTransaction').mockImplementation(() => {
            waitCallCount += 1;
            if (waitCallCount === 1) {
                commit1Entered.resolve();
                return commit1Gate.promise;
            }
            return Promise.resolve();
        });

        try {
            unlock();
            setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.55 });
            await commit1Entered.promise;

            await executeAppAction({
                type: 'setDeviceState',
                payload: {
                    deviceId: DEVICE_ID,
                    state: { version: 1, data: { exportMetadata: { label: 'Guitar' } } },
                },
            });

            commit1Gate.resolve();

            await vi.waitFor(() => {
                expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState?.data).toEqual({
                    exportMetadata: { label: 'Guitar' },
                    snapshots: expectedSnapshotsWithCornerA({ mix: 0.55 }),
                });
            });
        } finally {
            commit1Gate.resolve();
            waitSpy.mockRestore();
        }
    });

    it('runs a queued incoming-project commit after an outgoing-project commit is skipped across a root switch with reused deviceId', async () => {
        const commit1Entered = Promise.withResolvers<void>();
        const commit1Gate = Promise.withResolvers<void>();
        let waitCallCount = 0;
        const waitSpy = vi.spyOn(automergeStorage, 'waitForAutomergeSnapshotTransaction').mockImplementation(() => {
            waitCallCount += 1;
            if (waitCallCount === 1) {
                commit1Entered.resolve();
                return commit1Gate.promise;
            }
            return Promise.resolve();
        });

        try {
            unlock();
            setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.35 });
            await commit1Entered.promise;

            // Switch project root while Project 1's commit is suspended before shouldExecute,
            // then edit the reused deviceId in Project 2 so it queues in pendingCommitDevices.
            resetCrdtProjectAuthority('Project-2');
            bacteriaStore.set({});
            trackStore.set({ ...defaultTrackState, tracks: makeBacteriaTracks() });
            automergeStorage.flushAutomergeStorageWrites();
            setBacteriaModAssignments(DEVICE_ID, []);
            setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.77 });

            commit1Gate.resolve();

            await vi.waitFor(() => {
                expect(documentSnapshots()).toEqual(expectedSnapshotsWithCornerA({ mix: 0.77 }));
            });
            expect(waitCallCount).toBe(2);
        } finally {
            commit1Gate.resolve();
            waitSpy.mockRestore();
        }
    });

    it('runs a queued incoming-project commit and suppresses outgoing error notification when an outgoing commit rejects across a root switch', async () => {
        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        const commit1Entered = Promise.withResolvers<void>();
        const commit1Gate = Promise.withResolvers<void>();
        const arrangementHandlers = getArrangementHandlers();

        try {
            unlock();
            clearHandlerRegistry();
            registerHandlerMap({
                ...arrangementHandlers,
                setDeviceState: createHandler<'setDeviceState'>({
                    undoable: arrangementHandlers.setDeviceState.undoable,
                    describe: arrangementHandlers.setDeviceState.describe,
                    execute: async () => {
                        commit1Entered.resolve();
                        await commit1Gate.promise;
                        throw new Error('Outgoing failure');
                    },
                }),
            });

            setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.35 });
            await commit1Entered.promise;

            resetCrdtProjectAuthority('Project-2');
            bacteriaStore.set({});
            trackStore.set({ ...defaultTrackState, tracks: makeBacteriaTracks() });
            automergeStorage.flushAutomergeStorageWrites();
            setBacteriaModAssignments(DEVICE_ID, []);
            setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.88 });

            clearHandlerRegistry();
            registerHandlerMap(arrangementHandlers);
            commit1Gate.resolve();

            await vi.waitFor(() => {
                expect(documentSnapshots()).toEqual(expectedSnapshotsWithCornerA({ mix: 0.88 }));
            });
            expect(errorSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: expect.stringContaining('Failed to persist Bacteria device state'),
                    cause: expect.any(Error),
                })
            );
            expect(notifyUser).not.toHaveBeenCalled();
        } finally {
            commit1Gate.resolve();
            clearHandlerRegistry();
            registerHandlerMap(arrangementHandlers);
            errorSpy.mockRestore();
        }
    });
});
