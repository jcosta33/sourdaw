import { setImmediate } from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    executeAppAction: vi.fn(),
    episodeExecute: vi.fn(
        async (_key: string, action: unknown, options?: unknown): Promise<'committed' | 'refused' | 'skipped'> => {
            await mocks.executeAppAction(action, options);
            return 'committed';
        }
    ),
    pushUndoEntry: vi.fn(),
    captureProjectRootIdentity: vi.fn(() => 'root-1'),
    hydrateBacteriaModAssignmentsFromProject: vi.fn(
        (_deviceId: string) => null as ReturnType<typeof hydrateBacteriaModAssignmentsFromProject>
    ),
}));

// `hydrateBacteriaPatchFromProject`'s real implementation pulls in the
// `Arrangement` stores barrel, which reaches `pushUndoEntry` through modules
// this spec never exercises (Automation, ElasticAudio), and ElasticAudio reaches
// `executeUserAppAction`; the barrel-mock coverage check needs both named here
// even though no test calls them.
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    isAppActionConflictError: vi.fn(() => false),
    // The persistence init dispatches through its episodes object; route it to the captured door so
    // these cases observe the committed action. Refusal handling is pinned in the refusal spec.
    createUserAppActionRefusalEpisodes: () => ({
        execute: mocks.episodeExecute,
        end: vi.fn(),
        endAll: vi.fn(),
    }),
    describeAppActionRefusal: vi.fn(),
    isAppActionAdmissionRefusal: vi.fn(),
    commitUndoEntry: vi.fn(),
    createUndoEntry: vi.fn(),
    getExecutableAppActionEffect: vi.fn(() => null),
    executeAppAction: mocks.executeAppAction,
    executeAppActionBatch: vi.fn(),
    executeUserAppAction: vi.fn(),
    commitRedoInverseCapture: vi.fn(),
    isAppActionCommittedError: vi.fn(() => false),
    pushUndoEntry: mocks.pushUndoEntry,
    readUndoEntryForInverse: vi.fn(() => null),
    REDO_NOT_APPLIED: Symbol('REDO_NOT_APPLIED'),
    UNDO_CONFLICT: Symbol('UNDO_CONFLICT'),
    resetActionReplayAuthority: vi.fn(),
}));

vi.mock('#/modules/CrdtDocument/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/CrdtDocument/stores')>();
    return {
        ...actual,
        captureProjectRootIdentity: mocks.captureProjectRootIdentity,
    };
});

vi.mock('../hydrateBacteriaModAssignmentsFromProject', () => ({
    hydrateBacteriaModAssignmentsFromProject: mocks.hydrateBacteriaModAssignmentsFromProject,
}));

vi.mock('../captureBacteriaDeviceIncarnation', () => ({
    captureBacteriaDeviceIncarnation: () => ({ isSameIncarnation: () => true }),
}));

import { trackStore } from '#/modules/Arrangement/stores';

import { DEFAULT_PATCH, type BacteriaModAssignment } from '../../models/BacteriaPatch';
import {
    bacteriaStore,
    getBacteriaState,
    setBacteriaModAssignments,
    setBacteriaSnapshotValues,
    setBacteriaUiLevel,
    updateBacteriaMeters,
} from '../../stores/bacteriaStore';
import { hydrateBacteriaPatchFromProject } from '../hydrateBacteriaPatchFromProject';
import { initBacteriaModAssignmentsPersistence } from '../initBacteriaModAssignmentsPersistence';

import type { hydrateBacteriaModAssignmentsFromProject } from '../hydrateBacteriaModAssignmentsFromProject';

const DEVICE_ID = 'bacteria-1';

type CommitExecuteOptions = {
    skipMacroRecording?: boolean;
    shouldExecute?: () => boolean;
    shouldCommit?: () => boolean;
};

function row(overrides: Partial<BacteriaModAssignment> = {}): BacteriaModAssignment {
    return { sourceId: 'lfo1', targetParam: 'band0_drive', amount: 0.5, bipolar: true, ...overrides };
}

describe('initBacteriaModAssignmentsPersistence', () => {
    let stop: () => void;

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.episodeExecute.mockImplementation(async (_key: string, action: unknown, options?: unknown) => {
            await mocks.executeAppAction(action, options);
            return 'committed';
        });
        mocks.captureProjectRootIdentity.mockReturnValue('root-1');
        mocks.hydrateBacteriaModAssignmentsFromProject.mockReturnValue(null);
        bacteriaStore.set({});
        stop = initBacteriaModAssignmentsPersistence();
    });

    afterEach(() => {
        stop();
        bacteriaStore.set({});
        trackStore.set(null);
    });

    it('subscribes and returns an unsubscribe function', () => {
        expect(typeof stop).toBe('function');
    });

    it('does not commit on first sight of a device with a table', () => {
        setBacteriaModAssignments(DEVICE_ID, [row()]);

        expect(mocks.executeAppAction).not.toHaveBeenCalled();
    });

    it('commits exactly one setDeviceState action when the table changes and differs from the document', () => {
        trackStore.set({
            tracks: [{ id: 't1', devices: [{ id: DEVICE_ID, type: 'bacteria' }] }],
        } as unknown as typeof trackStore.value);
        setBacteriaModAssignments(DEVICE_ID, []);
        vi.clearAllMocks();
        mocks.hydrateBacteriaModAssignmentsFromProject.mockReturnValue([]);

        const nextRows = [row({ targetParam: 'band1_filterCutoff' })];
        setBacteriaModAssignments(DEVICE_ID, nextRows);

        expect(mocks.executeAppAction).toHaveBeenCalledExactlyOnceWith(
            {
                type: 'setDeviceState',
                payload: {
                    deviceId: DEVICE_ID,
                    state: { version: 1, data: { modAssignments: nextRows } },
                    precondition: { trackId: 't1', version: 1, before: null },
                },
            },
            {
                skipMacroRecording: true,
                shouldExecute: expect.any(Function),
                shouldCommit: expect.any(Function),
            }
        );
    });

    it('does not commit when the new table equals, row for row, the document decoded table', () => {
        setBacteriaModAssignments(DEVICE_ID, [row()]);
        vi.clearAllMocks();
        mocks.hydrateBacteriaModAssignmentsFromProject.mockReturnValue([row({ targetParam: 'band2_gain' })]);

        // A distinct array reference, but equal row for row to the mocked document.
        setBacteriaModAssignments(DEVICE_ID, [row({ targetParam: 'band2_gain' })]);

        expect(mocks.executeAppAction).not.toHaveBeenCalled();
    });

    it('does not commit when only bandLevels changes (same modAssignments reference)', () => {
        setBacteriaModAssignments(DEVICE_ID, [row()]);
        vi.clearAllMocks();

        updateBacteriaMeters(DEVICE_ID, -6, -6, [0.1, 0.2, 0, 0, 0, 0]);

        expect(mocks.executeAppAction).not.toHaveBeenCalled();
    });

    it('forgets a device that disappears, so a reused id is treated as first sight', () => {
        setBacteriaModAssignments(DEVICE_ID, [row()]);
        bacteriaStore.set({});
        vi.clearAllMocks();

        setBacteriaModAssignments(DEVICE_ID, [row()]);

        expect(mocks.executeAppAction).not.toHaveBeenCalled();
    });

    it('commits [r1, r2] when an edit builds on the table the panel hydration projected from the document (#4756)', async () => {
        // The real document read, not the canned mock: this is the one case
        // that must prove the load-subscriber-equality skip and the panel
        // hydration cooperate rather than fight, so both run for real.
        const actual = await vi.importActual<typeof import('../hydrateBacteriaModAssignmentsFromProject')>(
            '../hydrateBacteriaModAssignmentsFromProject'
        );
        mocks.hydrateBacteriaModAssignmentsFromProject.mockImplementation(
            actual.hydrateBacteriaModAssignmentsFromProject
        );

        const r1 = row();
        const r2 = row({ targetParam: 'band2_gain' });
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    devices: [
                        {
                            id: DEVICE_ID,
                            type: 'bacteria',
                            deviceState: { version: 1, data: { modAssignments: [r1] } },
                        },
                    ],
                },
            ],
        } as unknown as typeof trackStore.value);

        // First sight: the default empty table, not an edit.
        setBacteriaUiLevel(DEVICE_ID, 1);
        // Panel mount hydration: builds the table on top of the document's [r1]
        // rather than the store's still-empty one, and must not itself commit
        // since it only re-states what the document already holds.
        hydrateBacteriaPatchFromProject(DEVICE_ID);
        expect(mocks.executeAppAction).not.toHaveBeenCalled();

        // The routing-matrix edit: add r2 on top of the hydrated [r1].
        const table = getBacteriaState(DEVICE_ID).patch.modAssignments;
        setBacteriaModAssignments(DEVICE_ID, [...table, r2]);

        expect(mocks.executeAppAction).toHaveBeenCalledExactlyOnceWith(
            {
                type: 'setDeviceState',
                payload: {
                    deviceId: DEVICE_ID,
                    state: { version: 1, data: { modAssignments: [r1, r2] } },
                    precondition: {
                        trackId: 't1',
                        version: 1,
                        before: { version: 1, data: { modAssignments: [r1] } },
                    },
                },
            },
            {
                skipMacroRecording: true,
                shouldExecute: expect.any(Function),
                shouldCommit: expect.any(Function),
            }
        );
    });

    it('commits captured snapshots via setDeviceState while preserving modAssignments and sibling keys', () => {
        const existingRow = row();
        const existingSnapshots = DEFAULT_PATCH.snapshots.map((snapshot, index) =>
            index === 0 ? { ...snapshot, paramValues: { mix: 0.25 } } : snapshot
        );
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    devices: [
                        {
                            id: DEVICE_ID,
                            type: 'bacteria',
                            deviceState: {
                                version: 1,
                                data: {
                                    modAssignments: [existingRow],
                                    exportMetadata: { label: 'Guitar' },
                                },
                            },
                        },
                    ],
                },
            ],
        } as unknown as typeof trackStore.value);

        // First sight records baseline without committing.
        setBacteriaUiLevel(DEVICE_ID, 1);
        expect(mocks.executeAppAction).not.toHaveBeenCalled();

        // Capture corner A: must commit snapshots while keeping modAssignments and exportMetadata.
        setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.25 });

        expect(mocks.executeAppAction).toHaveBeenCalledExactlyOnceWith(
            {
                type: 'setDeviceState',
                payload: {
                    deviceId: DEVICE_ID,
                    state: {
                        version: 1,
                        data: {
                            modAssignments: [existingRow],
                            exportMetadata: { label: 'Guitar' },
                            snapshots: existingSnapshots,
                        },
                    },
                    precondition: {
                        trackId: 't1',
                        version: 1,
                        before: {
                            version: 1,
                            data: {
                                modAssignments: [existingRow],
                                exportMetadata: { label: 'Guitar' },
                            },
                        },
                    },
                },
            },
            {
                skipMacroRecording: true,
                shouldExecute: expect.any(Function),
                shouldCommit: expect.any(Function),
            }
        );
    });

    it('preserves existing snapshots and sibling keys when modAssignments changes', () => {
        const existingSnapshots = DEFAULT_PATCH.snapshots.map((snapshot, index) =>
            index === 1 ? { ...snapshot, paramValues: { mix: 0.8 } } : snapshot
        );
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    devices: [
                        {
                            id: DEVICE_ID,
                            type: 'bacteria',
                            deviceState: {
                                version: 1,
                                data: {
                                    snapshots: existingSnapshots,
                                    exportMetadata: { label: 'Bass' },
                                },
                            },
                        },
                    ],
                },
            ],
        } as unknown as typeof trackStore.value);

        setBacteriaUiLevel(DEVICE_ID, 1);
        mocks.hydrateBacteriaModAssignmentsFromProject.mockReturnValue([]);

        const nextRows = [row({ sourceId: 'macro1', targetParam: 'mix' })];
        setBacteriaModAssignments(DEVICE_ID, nextRows);

        expect(mocks.executeAppAction).toHaveBeenCalledExactlyOnceWith(
            {
                type: 'setDeviceState',
                payload: {
                    deviceId: DEVICE_ID,
                    state: {
                        version: 1,
                        data: {
                            snapshots: existingSnapshots,
                            exportMetadata: { label: 'Bass' },
                            modAssignments: nextRows,
                        },
                    },
                    precondition: {
                        trackId: 't1',
                        version: 1,
                        before: {
                            version: 1,
                            data: {
                                snapshots: existingSnapshots,
                                exportMetadata: { label: 'Bass' },
                            },
                        },
                    },
                },
            },
            {
                skipMacroRecording: true,
                shouldExecute: expect.any(Function),
                shouldCommit: expect.any(Function),
            }
        );
    });

    it('skips redundant commits when new snapshots equal what the document already holds', () => {
        const documentedSnapshots = DEFAULT_PATCH.snapshots.map((snapshot, index) =>
            index === 0 ? { ...snapshot, paramValues: { mix: 0.45 } } : snapshot
        );
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    devices: [
                        {
                            id: DEVICE_ID,
                            type: 'bacteria',
                            deviceState: { version: 1, data: { snapshots: documentedSnapshots } },
                        },
                    ],
                },
            ],
        } as unknown as typeof trackStore.value);

        setBacteriaUiLevel(DEVICE_ID, 1);
        vi.clearAllMocks();

        // Distinct array/object reference with identical values to the document.
        setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.45 });

        expect(mocks.executeAppAction).not.toHaveBeenCalled();
    });

    it('does not commit snapshots on first sight of a device', () => {
        setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.6 });

        expect(mocks.executeAppAction).not.toHaveBeenCalled();
    });

    it('gates commit execution and commit validation with live currency guards', () => {
        const initialDeviceState = { version: 1, data: { exportMetadata: { label: 'Init' } } };
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    devices: [{ id: DEVICE_ID, type: 'bacteria', deviceState: initialDeviceState }],
                },
            ],
        } as unknown as typeof trackStore.value);

        setBacteriaUiLevel(DEVICE_ID, 1);
        setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.55 });

        const options = mocks.executeAppAction.mock.calls[0]?.[1] as CommitExecuteOptions | undefined;
        expect(options?.shouldExecute?.()).toBe(true);
        expect(options?.shouldCommit?.()).toBe(true);

        // Concurrent deviceState change before execute: shouldExecute aborts, while shouldCommit
        // remains true because executeAppAction writes deviceState before running shouldCommit.
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    devices: [{ id: DEVICE_ID, type: 'bacteria', deviceState: { version: 1, data: {} } }],
                },
            ],
        } as unknown as typeof trackStore.value);
        expect(options?.shouldExecute?.()).toBe(false);
        expect(options?.shouldCommit?.()).toBe(true);

        // Restore prior deviceState, then supersede snapshots in bacteriaStore.
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    devices: [{ id: DEVICE_ID, type: 'bacteria', deviceState: initialDeviceState }],
                },
            ],
        } as unknown as typeof trackStore.value);
        setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.88 });
        expect(options?.shouldExecute?.()).toBe(false);
        expect(options?.shouldCommit?.()).toBe(false);
    });

    it('rejects shouldExecute and shouldCommit on project root switch, modAssignments supersession, or device removal', async () => {
        const initialDeviceState = { version: 1, data: {} };
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    devices: [{ id: DEVICE_ID, type: 'bacteria', deviceState: initialDeviceState }],
                },
            ],
        } as unknown as typeof trackStore.value);

        setBacteriaUiLevel(DEVICE_ID, 1);
        mocks.hydrateBacteriaModAssignmentsFromProject.mockReturnValue([]);
        setBacteriaModAssignments(DEVICE_ID, [row()]);

        const options = mocks.executeAppAction.mock.calls[0]?.[1] as CommitExecuteOptions | undefined;
        expect(options?.shouldExecute?.()).toBe(true);
        expect(options?.shouldCommit?.()).toBe(true);

        // Project root switch invalidates both guards.
        mocks.captureProjectRootIdentity.mockReturnValue('root-2');
        expect(options?.shouldExecute?.()).toBe(false);
        expect(options?.shouldCommit?.()).toBe(false);

        mocks.captureProjectRootIdentity.mockReturnValue('root-1');
        expect(options?.shouldExecute?.()).toBe(true);
        expect(options?.shouldCommit?.()).toBe(true);

        // Newer modAssignments edit invalidates both guards.
        setBacteriaModAssignments(DEVICE_ID, [row({ amount: 0.9 })]);
        expect(options?.shouldExecute?.()).toBe(false);
        expect(options?.shouldCommit?.()).toBe(false);

        // Removing the device from trackStore invalidates both guards as well.
        await vi.waitFor(() => expect(mocks.executeAppAction).toHaveBeenCalledTimes(2));
        const secondOptions = mocks.executeAppAction.mock.calls[1]?.[1] as CommitExecuteOptions | undefined;
        expect(secondOptions?.shouldExecute?.()).toBe(true);
        expect(secondOptions?.shouldCommit?.()).toBe(true);

        trackStore.set({ tracks: [{ id: 't1', devices: [] }] } as unknown as typeof trackStore.value);
        expect(secondOptions?.shouldExecute?.()).toBe(false);
        expect(secondOptions?.shouldCommit?.()).toBe(false);
    });

    it('retries on skipped when deviceState changes concurrently and caps concurrent retries at 4', async () => {
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    devices: [
                        {
                            id: DEVICE_ID,
                            type: 'bacteria',
                            deviceState: { version: 1, data: { exportMetadata: { label: 'Init' } } },
                        },
                    ],
                },
            ],
        } as unknown as typeof trackStore.value);

        setBacteriaUiLevel(DEVICE_ID, 1);

        mocks.episodeExecute.mockImplementationOnce(async () => {
            trackStore.set({
                tracks: [
                    {
                        id: 't1',
                        devices: [
                            {
                                id: DEVICE_ID,
                                type: 'bacteria',
                                deviceState: { version: 1, data: { exportMetadata: { label: 'Updated' } } },
                            },
                        ],
                    },
                ],
            } as unknown as typeof trackStore.value);
            return 'skipped';
        });

        setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.42 });

        await vi.waitFor(() => expect(mocks.executeAppAction).toHaveBeenCalledOnce());
        expect(mocks.episodeExecute).toHaveBeenCalledTimes(2);
        expect(mocks.executeAppAction.mock.calls[0]?.[0]).toEqual({
            type: 'setDeviceState',
            payload: {
                deviceId: DEVICE_ID,
                state: {
                    version: 1,
                    data: {
                        exportMetadata: { label: 'Updated' },
                        snapshots: DEFAULT_PATCH.snapshots.map((snapshot, index) =>
                            index === 0 ? { ...snapshot, paramValues: { mix: 0.42 } } : snapshot
                        ),
                    },
                },
                precondition: {
                    trackId: 't1',
                    version: 1,
                    before: { version: 1, data: { exportMetadata: { label: 'Updated' } } },
                },
            },
        });

        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    devices: [
                        {
                            id: DEVICE_ID,
                            type: 'bacteria',
                            deviceState: {
                                version: 1,
                                data: {
                                    exportMetadata: { label: 'Updated' },
                                    snapshots: DEFAULT_PATCH.snapshots.map((snapshot, index) =>
                                        index === 0 ? { ...snapshot, paramValues: { mix: 0.42 } } : snapshot
                                    ),
                                },
                            },
                        },
                    ],
                },
            ],
        } as unknown as typeof trackStore.value);

        // Verify bounded retry budget (1 initial + 4 retries = 5 attempts total).
        vi.clearAllMocks();
        let attempt = 0;
        let writerActive = true;
        const reachedCap = Promise.withResolvers<void>();
        mocks.episodeExecute.mockImplementation(async (_key, action, options) => {
            attempt += 1;
            if (writerActive) {
                trackStore.set({
                    tracks: [
                        {
                            id: 't1',
                            devices: [
                                {
                                    id: DEVICE_ID,
                                    type: 'bacteria',
                                    deviceState: {
                                        version: 1,
                                        data: { exportMetadata: { label: `Pass-${attempt}` } },
                                    },
                                },
                            ],
                        },
                    ],
                } as unknown as typeof trackStore.value);
                if (attempt === 5) {
                    reachedCap.resolve();
                }
                return 'skipped';
            }
            await mocks.executeAppAction(action, options);
            return 'committed';
        });

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.77 });
            await reachedCap.promise;
            await setImmediate();
            expect(attempt).toBe(5);

            // The writer has stopped; the retained edit must commit after quiescence.
            writerActive = false;
            await vi.advanceTimersByTimeAsync(100);
            await setImmediate();
            expect(mocks.executeAppAction).toHaveBeenCalledWith(
                {
                    type: 'setDeviceState',
                    payload: {
                        deviceId: DEVICE_ID,
                        state: {
                            version: 1,
                            data: {
                                exportMetadata: { label: 'Pass-5' },
                                snapshots: DEFAULT_PATCH.snapshots.map((snapshot, index) =>
                                    index === 0 ? { ...snapshot, paramValues: { mix: 0.77 } } : snapshot
                                ),
                            },
                        },
                        precondition: {
                            trackId: 't1',
                            version: 1,
                            before: { version: 1, data: { exportMetadata: { label: 'Pass-5' } } },
                        },
                    },
                },
                {
                    skipMacroRecording: true,
                    shouldExecute: expect.any(Function),
                    shouldCommit: expect.any(Function),
                }
            );
        } finally {
            vi.useRealTimers();
        }
    });

    it('stops immediately without retrying when outcome is refused or the device was removed from trackStore', async () => {
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    devices: [
                        {
                            id: DEVICE_ID,
                            type: 'bacteria',
                            deviceState: { version: 1, data: { exportMetadata: { label: 'Init' } } },
                        },
                    ],
                },
            ],
        } as unknown as typeof trackStore.value);

        setBacteriaUiLevel(DEVICE_ID, 1);

        // Refused must stop immediately even if deviceState changed mid-flight.
        mocks.episodeExecute.mockImplementationOnce(async () => {
            trackStore.set({
                tracks: [
                    {
                        id: 't1',
                        devices: [
                            {
                                id: DEVICE_ID,
                                type: 'bacteria',
                                deviceState: { version: 1, data: { exportMetadata: { label: 'Changed' } } },
                            },
                        ],
                    },
                ],
            } as unknown as typeof trackStore.value);
            return 'refused';
        });

        setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.31 });
        await setImmediate();
        expect(mocks.episodeExecute).toHaveBeenCalledTimes(1);

        // Skipped after device removal from trackStore must stop immediately without retrying.
        vi.clearAllMocks();
        mocks.episodeExecute.mockImplementationOnce(async () => {
            trackStore.set({ tracks: [{ id: 't1', devices: [] }] } as unknown as typeof trackStore.value);
            return 'skipped';
        });

        setBacteriaSnapshotValues(DEVICE_ID, 0, { mix: 0.64 });
        await setImmediate();
        expect(mocks.episodeExecute).toHaveBeenCalledTimes(1);
    });
});
