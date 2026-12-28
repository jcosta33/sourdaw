import { describe, it, expect, vi, beforeEach } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { engineParameterAdmissionRegistry } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, isAppActionCommittedError } from '#/modules/Command/useCases';

import {
    type DeviceChainRuntimeDeltaDischarged,
    type DeviceChainRuntimeDeltaSuperseded,
} from '../../../useCases/device/applyDeviceChainRuntimeDelta';
import { setDeviceStateFactories } from '../../../useCases/device/deviceCreationState';
import { handleAddDevice } from '../handleAddDevice';

import type { AppAction } from '#/utils/handlerContract';

const mocks = vi.hoisted(() => ({
    writeDeviceToProject: vi.fn(),
    applyDeviceChainRuntimeDelta: vi.fn(() => ({ acceptance: 'accepted', application: 'applied' })),
    updateDeviceParam: vi.fn(),
    getTrackStoreState: vi.fn(),
    projectTrackToLiveStrip: vi.fn(),
}));

vi.mock('../../../useCases/device/addDevice', () => ({
    writeDeviceToProject: mocks.writeDeviceToProject,
}));

vi.mock('../../../useCases/device/applyDeviceChainRuntimeDelta', () => ({
    applyDeviceChainRuntimeDelta: mocks.applyDeviceChainRuntimeDelta,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: mocks.updateDeviceParam,
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

vi.mock('../../../useCases/projectTrackToLiveStrip', () => ({
    projectTrackToLiveStrip: mocks.projectTrackToLiveStrip,
}));

/**
 * What the delta reports once its host track left project truth mid-commit.
 * Typed against the production variant so a fixture cannot describe an outcome
 * the union does not carry.
 */
const supersededAddDelta: DeviceChainRuntimeDeltaSuperseded = {
    acceptance: 'superseded',
    application: 'not-applied',
    reason: 'Track t1 left project truth before its add-device delta was submitted',
};

const dischargedAddDelta: DeviceChainRuntimeDeltaDischarged = {
    acceptance: 'superseded',
    application: 'discharged',
    reason: 'Live runtime already matches the authoritative final device chain for track t1',
};

function testFermenterAdmission(
    device: Parameters<typeof engineParameterAdmissionRegistry.resolve>[0]
): Readonly<Record<string, number>> {
    return {
        eqLowFreq: 100,
        eqHighFreq: 8000,
        delayTime: 375,
        ampRelease: 0.3,
        macro0: 0.5,
        ...(device.deviceState === undefined ? {} : { ampRelease: 5 }),
        ...device.parameterValues,
    };
}

engineParameterAdmissionRegistry.configure({ fermenter: testFermenterAdmission });

describe('handleAddDevice', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        setDeviceStateFactories({});
        vi.clearAllMocks();
        configureAutomergeStoragePort(null);
        clearHandlerRegistry();
        clearUndoHistory();
    });

    it('finalizes the bare chain from the actual post-add chain at execute', () => {
        // The store as it stands after the add — including any chain mutations
        // earlier batch actions made — is what undo's validation compares
        // against, so that is what the inverse must carry.
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', devices: [{ id: 'device-existing' }] }],
        });
        const action = { type: 'addDevice', payload: { trackId: 't1', deviceType: 'builtin-eq' } };
        const desc = handleAddDevice.describe(action as never);
        mocks.writeDeviceToProject.mockReturnValue({ id: 'device-new', parameterValues: {} });

        const result = handleAddDevice.execute(action as never);

        expect(result).toMatchObject({ status: 'written' });
        const inverse = desc?.inverseAction;
        if (!inverse || inverse.type !== 'removeDevice') {
            throw new Error('Expected a removeDevice inverse');
        }
        // Finalized from the store chain, not from the describe-time
        // reserved id — proving the placeholder was filled at execute.
        expect(inverse.payload.expectedDeviceIds).toEqual(['device-existing']);
    });

    it('executes the internal project writer with the provided payload', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', kind: 'audio', devices: [] }] });
        mocks.writeDeviceToProject.mockReturnValue({ id: 'device-1', parameterValues: {} });
        const result = handleAddDevice.execute({
            type: 'addDevice',
            payload: { trackId: 't1', deviceType: 'EQ' },
        });

        expect(mocks.writeDeviceToProject).toHaveBeenCalledWith(
            't1',
            'EQ',
            undefined,
            expect.stringMatching(/^device-/),
            undefined,
            undefined,
            undefined
        );
        expect(result).toMatchObject({ status: 'written' });
    });

    it.each(['toaster', 'Toaster'])('records creation state and replays the recorded state for %s', (deviceType) => {
        const initialState = { version: 1, data: { kit: { pads: [{ engineParams: { resonator_tuning: 1 } }] } } };
        const olderState = { version: 1, data: { kit: { pads: [{ tune: -5 }] } } };
        setDeviceStateFactories({ toaster: () => initialState });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', kind: 'audio', devices: [] }] });
        mocks.writeDeviceToProject.mockReturnValue({ id: 'device-1', parameterValues: {} });
        const action: Extract<AppAction, { type: 'addDevice' }> = {
            type: 'addDevice',
            payload: { trackId: 't1', deviceId: 'device-1', deviceType, initialDeviceState: olderState },
        };

        expect(handleAddDevice.execute(action)).toMatchObject({ status: 'conflict' });
        handleAddDevice.materializeCommandArguments?.(action);
        expect(action.payload.initialDeviceState).toEqual(initialState);
        expect(handleAddDevice.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(true);
        expect(handleAddDevice.execute(action)).toMatchObject({ status: 'written' });
        expect(mocks.writeDeviceToProject.mock.lastCall?.at(-1)).toEqual(initialState);

        const calibrationOnlyState = { version: 1, data: { kit: { voiceCalibration: 'balanced' } } };
        const shapingOnlyState = { version: 1, data: { kit: { percussionShaping: true } } };
        for (const initialDeviceState of [undefined, olderState, calibrationOnlyState, shapingOnlyState]) {
            const recorded = { ...action, payload: { ...action.payload, initialDeviceState } };
            const replay = {
                actions: [recorded],
                actionIndex: 0,
                undoEntryId: 'prior-add',
                replaysRecordedHistory: true,
            };
            handleAddDevice.materializeCommandArguments?.(recorded, replay);
            expect(handleAddDevice.validate?.(recorded, replay)).toBe(true);
            expect(handleAddDevice.execute(recorded, replay)).toMatchObject({ status: 'written' });
            expect(mocks.writeDeviceToProject.mock.lastCall?.at(-1)).toEqual(initialDeviceState);
        }
    });

    it('captures Bacteria revision only for fresh additions and retains recorded absence', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', kind: 'audio', devices: [] }] });
        mocks.writeDeviceToProject.mockReturnValue({ id: 'device-1', parameterValues: {} });
        const action: Extract<AppAction, { type: 'addDevice' }> = {
            type: 'addDevice',
            payload: { trackId: 't1', deviceType: 'bacteria', deviceId: 'device-1' },
        };
        const legacy = structuredClone(action);
        handleAddDevice.materializeCommandArguments?.(action);
        expect(action.payload.initialBacteriaLinearCrossoverRevision).toBe(2);
        expect(handleAddDevice.execute(action)).toMatchObject({ status: 'written' });
        expect(mocks.writeDeviceToProject.mock.lastCall?.[5]).toEqual({ linearCrossoverRevision: 2 });

        for (const context of [
            { actions: [legacy], actionIndex: 0, undoEntryId: 'prior' },
            { actions: [legacy], actionIndex: 0, hasCommandEnvelope: true },
            { actions: [legacy], actionIndex: 0, replaysRecordedAction: true },
        ]) {
            const recorded = structuredClone(legacy);
            handleAddDevice.materializeCommandArguments?.(recorded, context);
            expect(recorded).toEqual(legacy);
            expect(handleAddDevice.execute(recorded)).toMatchObject({ status: 'written' });
            expect(mocks.writeDeviceToProject.mock.lastCall?.[5]).toEqual({});
        }
    });

    it('refuses a malformed or foreign captured Bacteria revision', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', kind: 'audio', devices: [] }] });
        for (const wire of [
            '{"type":"addDevice","payload":{"trackId":"t1","deviceType":"bacteria","initialBacteriaLinearCrossoverRevision":3}}',
            '{"type":"addDevice","payload":{"trackId":"t1","deviceType":"builtin-eq","initialBacteriaLinearCrossoverRevision":2}}',
        ]) {
            const action: AppAction = JSON.parse(wire);
            if (action.type !== 'addDevice') {
                throw new Error('Expected an addDevice action');
            }
            expect(handleAddDevice.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(false);
            expect(handleAddDevice.execute(action)).toEqual({ status: 'conflict' });
        }
        expect(mocks.writeDeviceToProject).not.toHaveBeenCalled();
    });

    it('returns no-write when the project writer rejects the target track', () => {
        mocks.writeDeviceToProject.mockReturnValue(null);
        const result = handleAddDevice.execute({
            type: 'addDevice',
            payload: { trackId: 'vca-1', deviceType: 'EQ' },
        });

        expect(result).toEqual({ status: 'no-write' });
    });

    it('provides a description reflecting the device type', () => {
        const desc = handleAddDevice.describe({
            type: 'addDevice',
            payload: { trackId: 't1', deviceType: 'EQ' },
        });
        expect(desc.label).toBe('Add EQ');
    });

    it('reserves an identity and describes an exact removal inverse', () => {
        const action = { type: 'addDevice', payload: { trackId: 't1', deviceType: 'builtin-eq' } } as const;

        const desc = handleAddDevice.describe(action);

        expect(desc.inverseAction).toEqual({
            type: 'removeDevice',
            payload: {
                deviceId: expect.stringMatching(/^device-/),
                // A bare add has no pre-declared chain: describe embeds an
                // empty placeholder so the compensation is guarded for atomic
                // batches, and execute finalizes it from the actual post-add
                // chain (shared by reference with the inverse payload).
                expectedTrackId: 't1',
                expectedDeviceIds: [],
            },
        });
    });

    it('is undoable', () => {
        expect(handleAddDevice.undoable).toBe(true);
    });

    it('defers the compiled runtime delta until the project commit succeeds', async () => {
        const action = {
            type: 'addDevice',
            payload: { trackId: 't1', deviceType: 'builtin-compressor', deviceId: 'device-1' },
        } as const;
        const committedDevice = {
            id: 'device-1',
            type: 'builtin-compressor',
            parameterValues: { threshold: -12 },
        };
        mocks.getTrackStoreState
            .mockReturnValueOnce({ tracks: [{ id: 't1', kind: 'audio', devices: [] }] })
            .mockReturnValue({ tracks: [{ id: 't1', kind: 'audio', devices: [committedDevice] }] });
        mocks.writeDeviceToProject.mockReturnValue(committedDevice);

        const result = handleAddDevice.execute(action);
        if (!result || result instanceof Promise || result.status !== 'written' || !result.afterCommit) {
            throw new Error('Expected a deferred runtime effect');
        }

        expect(mocks.applyDeviceChainRuntimeDelta).not.toHaveBeenCalled();
        expect(result.postCommitEffect).toEqual({ kind: 'runtime-graph', remediation: 'repair' });
        await result.afterCommit();
        expect(mocks.applyDeviceChainRuntimeDelta).toHaveBeenCalledWith(
            expect.objectContaining({ operation: 'add-device' })
        );
        expect(mocks.updateDeviceParam).toHaveBeenCalledWith('t1', 'device-1', 'threshold', -12);
        expect(handleAddDevice.requiresAbortCompensation).toBe(false);
    });

    it('replays the current project device after a later parameter write in the same batch', async () => {
        const committedDevice = {
            id: 'device-1',
            type: 'fermenter',
            parameterValues: {},
        };
        const currentDevice = {
            ...committedDevice,
            parameterValues: { ampRelease: 1.2 },
        };
        mocks.getTrackStoreState
            .mockReturnValueOnce({ tracks: [{ id: 't1', kind: 'audio', devices: [] }] })
            .mockReturnValue({ tracks: [{ id: 't1', kind: 'audio', devices: [currentDevice] }] });
        mocks.writeDeviceToProject.mockReturnValue(committedDevice);

        const result = handleAddDevice.execute({
            type: 'addDevice',
            payload: { trackId: 't1', deviceType: 'fermenter', deviceId: 'device-1' },
        });
        if (!result || result instanceof Promise || result.status !== 'written' || !result.afterCommit) {
            throw new Error('Expected a deferred runtime effect');
        }
        await result.afterCommit();

        const replayed = new Map<string, number>();
        for (const call of mocks.updateDeviceParam.mock.calls) {
            replayed.set(call[2], call[3]);
        }
        expect(replayed.get('ampRelease')).toBe(1.2);
        expect(replayed.get('eqLowFreq')).toBe(100);
    });

    it('replays a deferred sparse Fermenter from the panel defaults', async () => {
        const committedDevice = {
            id: 'device-1',
            type: 'fermenter',
            parameterValues: {},
        };
        mocks.getTrackStoreState
            .mockReturnValueOnce({ tracks: [{ id: 't1', kind: 'audio', devices: [] }] })
            .mockReturnValue({ tracks: [{ id: 't1', kind: 'audio', devices: [committedDevice] }] });
        mocks.writeDeviceToProject.mockReturnValue(committedDevice);

        const result = handleAddDevice.execute({
            type: 'addDevice',
            payload: { trackId: 't1', deviceType: 'fermenter', deviceId: 'device-1' },
        });
        if (!result || result instanceof Promise || result.status !== 'written' || !result.afterCommit) {
            throw new Error('Expected a deferred runtime effect');
        }
        await result.afterCommit();

        const replayed = new Map<string, number>();
        for (const call of mocks.updateDeviceParam.mock.calls) {
            replayed.set(call[2], call[3]);
        }
        expect(replayed.get('eqLowFreq')).toBe(100);
        expect(replayed.get('eqHighFreq')).toBe(8000);
        expect(replayed.get('macro0')).toBe(0.5);
    });

    it('replays a Fermenter snapshot and stored override from the whole device', async () => {
        const committedDevice = {
            id: 'device-1',
            type: 'fermenter',
            parameterValues: { eqLowFreq: 240 },
            deviceState: { version: 1, data: { patch: { version: 1 } } },
        };
        mocks.getTrackStoreState
            .mockReturnValueOnce({ tracks: [{ id: 't1', kind: 'audio', devices: [] }] })
            .mockReturnValue({ tracks: [{ id: 't1', kind: 'audio', devices: [committedDevice] }] });
        mocks.writeDeviceToProject.mockReturnValue(committedDevice);

        const result = handleAddDevice.execute({
            type: 'addDevice',
            payload: { trackId: 't1', deviceType: 'fermenter', deviceId: 'device-1' },
        });
        if (!result || result instanceof Promise || result.status !== 'written' || !result.afterCommit) {
            throw new Error('Expected a deferred runtime effect');
        }
        await result.afterCommit();

        const replayed = new Map<string, number>();
        for (const call of mocks.updateDeviceParam.mock.calls) {
            replayed.set(call[2], call[3]);
        }
        expect(replayed.get('ampRelease')).toBe(5);
        expect(replayed.get('eqLowFreq')).toBe(240);
        expect(replayed.get('eqHighFreq')).toBe(8000);
    });

    it('commits a normal folder device without a live-strip runtime delta', async () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 'folder-1', kind: 'folder', devices: [] }] });
        mocks.writeDeviceToProject.mockReturnValue({
            id: 'device-1',
            type: 'builtin-compressor',
            parameterValues: { threshold: -12 },
        });
        registerHandlerMap({ addDevice: handleAddDevice });

        await expect(
            executeAppAction({
                type: 'addDevice',
                payload: { trackId: 'folder-1', deviceType: 'builtin-compressor', deviceId: 'device-1' },
            })
        ).resolves.toBeUndefined();

        expect(undoStore.value?.past).toHaveLength(1);
        expect(mocks.applyDeviceChainRuntimeDelta).not.toHaveBeenCalled();
        expect(mocks.projectTrackToLiveStrip).not.toHaveBeenCalled();
        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
    });

    it('initializes a folder toaster strip and its eligible children after the project commit', async () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                { id: 'folder-1', kind: 'folder', devices: [] },
                { id: 'child-1', kind: 'audio', parentId: 'folder-1', devices: [] },
            ],
        });
        mocks.writeDeviceToProject.mockReturnValue({
            id: 'toaster-1',
            type: 'toaster',
            parameterValues: { masterGain: 1.2 },
        });
        mocks.projectTrackToLiveStrip.mockReturnValue({
            acceptance: 'accepted',
            application: 'applied',
            correlation: { appRevision: 1, projectRevision: 'project-1' },
            runtimeRevision: 2,
        });
        registerHandlerMap({ addDevice: handleAddDevice });

        await expect(
            executeAppAction({
                type: 'addDevice',
                payload: { trackId: 'folder-1', deviceType: 'toaster', deviceId: 'toaster-1' },
            })
        ).resolves.toBeUndefined();

        expect(undoStore.value?.past).toHaveLength(1);
        expect(mocks.applyDeviceChainRuntimeDelta).not.toHaveBeenCalled();
        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
        expect(mocks.projectTrackToLiveStrip).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({ trackId: 'folder-1', activateDormantExternalPlugins: true })
        );
        expect(mocks.projectTrackToLiveStrip).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({ trackId: 'child-1', activateDormantExternalPlugins: true })
        );
    });

    it('records a durable runtime recovery when a promoted child external plugin cannot activate', async () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                { id: 'folder-1', kind: 'folder', devices: [] },
                { id: 'child-1', kind: 'audio', parentId: 'folder-1', devices: [] },
            ],
        });
        mocks.writeDeviceToProject.mockReturnValue({
            id: 'toaster-1',
            type: 'toaster',
            parameterValues: {},
        });
        mocks.projectTrackToLiveStrip.mockImplementation(
            (input: { onExternalPluginActivation?: (activation: Promise<unknown>) => void; trackId: string }) => {
                if (input.trackId === 'child-1') {
                    input.onExternalPluginActivation?.(
                        Promise.resolve({
                            status: 'failed',
                            stage: 'attach',
                            reason: 'native engine unavailable',
                        })
                    );
                }
                return {
                    acceptance: 'accepted',
                    application: 'applied',
                    correlation: { appRevision: 1, projectRevision: 'project-1' },
                    runtimeRevision: 2,
                };
            }
        );
        registerHandlerMap({ addDevice: handleAddDevice });

        const committedError = await executeAppAction({
            type: 'addDevice',
            payload: { trackId: 'folder-1', deviceType: 'toaster', deviceId: 'toaster-1' },
        }).then(
            () => {
                throw new Error('Expected a durable post-commit runtime recovery');
            },
            (error: unknown) => error
        );

        expect(isAppActionCommittedError(committedError)).toBe(true);
        if (!isAppActionCommittedError(committedError) || !(committedError.cause instanceof AggregateError)) {
            throw new Error('Expected the failed child activation to remain in the committed recovery boundary');
        }
        const activationFailures = committedError.cause.errors.flatMap((error) =>
            error instanceof AggregateError ? error.errors : [error]
        );
        expect(
            activationFailures.some(
                (failure) =>
                    failure instanceof Error &&
                    failure.name === 'RuntimeExternalPluginActivationPostCommitError' &&
                    (failure as Error & { pendingEffect?: unknown }).pendingEffect !== undefined
            )
        ).toBe(true);
        const activationFailure = activationFailures.find(
            (failure) => failure instanceof Error && failure.name === 'RuntimeExternalPluginActivationPostCommitError'
        ) as (Error & { pendingEffect: unknown }) | undefined;
        expect(activationFailure?.pendingEffect).toEqual(
            expect.objectContaining({
                kind: 'runtime-graph',
                remediation: 'repair',
                state: 'pending',
            })
        );
        expect(undoStore.value?.past).toHaveLength(1);
    });

    it.each([
        [
            'a rejected folder-strip initialization',
            { acceptance: 'rejected', application: 'not-applied', reason: 'runtime revision is stale' },
            'retry',
            0,
            1,
        ],
        [
            'a folder-strip initialization that needs reconciliation',
            {
                acceptance: 'accepted',
                application: 'needs-reconcile',
                compensation: 'failed',
                correlation: { appRevision: 3, projectRevision: 'project-3' },
                reason: 'child strip failed after partial publication',
                runtimeRevision: 4,
            },
            'repair',
            0,
            1,
        ],
        [
            'a rejected child-strip initialization',
            { acceptance: 'rejected', application: 'not-applied', reason: 'runtime revision is stale' },
            'retry',
            1,
            2,
        ],
        [
            'a child-strip initialization that needs reconciliation',
            {
                acceptance: 'accepted',
                application: 'needs-reconcile',
                compensation: 'failed',
                correlation: { appRevision: 3, projectRevision: 'project-3' },
                reason: 'child strip failed after partial publication',
                runtimeRevision: 4,
            },
            'repair',
            1,
            2,
        ],
    ])(
        'does not report clean command success after %s',
        async (_label, initializationResult, remediation, appliedInitializations, expectedProjectionCalls) => {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [
                    { id: 'folder-1', kind: 'folder', devices: [] },
                    { id: 'child-1', kind: 'audio', parentId: 'folder-1', devices: [] },
                ],
            });
            mocks.writeDeviceToProject.mockReturnValue({
                id: 'toaster-1',
                type: 'toaster',
                parameterValues: {},
            });
            for (let index = 0; index < appliedInitializations; index += 1) {
                mocks.projectTrackToLiveStrip.mockReturnValueOnce({
                    acceptance: 'accepted',
                    application: 'applied',
                    correlation: { appRevision: 1, projectRevision: 'project-1' },
                    runtimeRevision: 2,
                });
            }
            mocks.projectTrackToLiveStrip.mockReturnValueOnce(initializationResult);
            registerHandlerMap({ addDevice: handleAddDevice });

            const committedError = await executeAppAction({
                type: 'addDevice',
                payload: { trackId: 'folder-1', deviceType: 'toaster', deviceId: 'toaster-1' },
            }).then(
                () => {
                    throw new Error('Expected committed runtime initialization failure');
                },
                (error: unknown) => error
            );

            expect(isAppActionCommittedError(committedError)).toBe(true);
            if (
                !(committedError instanceof Error) ||
                !isAppActionCommittedError(committedError) ||
                !(committedError.cause instanceof AggregateError)
            ) {
                throw new Error('Expected the Command post-commit receipt to retain the initialization failure');
            }
            expect(committedError.cause.errors).toHaveLength(2);
            for (const runtimeFailure of committedError.cause.errors) {
                expect(runtimeFailure).toMatchObject({
                    name: 'RuntimeTrackStripInitializationPostCommitError',
                    outcome: initializationResult,
                    remediation,
                });
            }

            expect(undoStore.value?.past).toHaveLength(1);
            expect(mocks.projectTrackToLiveStrip).toHaveBeenCalledTimes(expectedProjectionCalls);
        }
    );

    it.each([
        [
            'runtime rejection before any live effect',
            { acceptance: 'rejected', application: 'not-applied', reason: 'runtime revision is stale' },
            'retry',
        ],
        [
            'runtime reconciliation requirement after a partial live effect',
            {
                acceptance: 'accepted',
                application: 'needs-reconcile',
                compensation: 'failed',
                correlation: { appRevision: 3, projectRevision: 'project-3' },
                reason: 'device rebuild left live graph unhealthy',
                runtimeRevision: 4,
            },
            'repair',
        ],
    ])('does not report clean command success after %s', async (_label, runtimeResult, remediation) => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', kind: 'audio', devices: [] }] });
        mocks.writeDeviceToProject.mockReturnValue({ id: 'device-1', parameterValues: {} });
        mocks.applyDeviceChainRuntimeDelta.mockReturnValue(runtimeResult);
        registerHandlerMap({ addDevice: handleAddDevice });

        const committedError = await executeAppAction({
            type: 'addDevice',
            payload: { trackId: 't1', deviceType: 'builtin-compressor', deviceId: 'device-1' },
        }).then(
            () => {
                throw new Error('Expected committed runtime failure');
            },
            (error: unknown) => error
        );

        expect(isAppActionCommittedError(committedError)).toBe(true);
        if (
            !(committedError instanceof Error) ||
            !isAppActionCommittedError(committedError) ||
            !(committedError.cause instanceof AggregateError)
        ) {
            throw new Error('Expected the Command post-commit receipt to retain the runtime failure');
        }
        expect(committedError.cause.errors).toHaveLength(2);
        for (const runtimeFailure of committedError.cause.errors) {
            expect(runtimeFailure).toMatchObject({
                name: 'RuntimeDeviceDeltaPostCommitError',
                outcome: runtimeResult,
                remediation,
            });
        }

        expect(undoStore.value?.past).toHaveLength(1);
        expect(mocks.applyDeviceChainRuntimeDelta).toHaveBeenCalledOnce();
        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
    });

    it('reports clean command success when the same commit superseded the delta', async () => {
        // A later action in the same commit removed the host track, so the
        // chain delta is void and the parameter writes below it would target a
        // device on a track that no longer exists. Demanding manual repair for
        // it wedges any batch that adds a device and then drops its track.
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', kind: 'audio', devices: [] }] });
        mocks.writeDeviceToProject.mockReturnValue({ id: 'device-1', parameterValues: { threshold: -12 } });
        mocks.applyDeviceChainRuntimeDelta.mockReturnValue(supersededAddDelta);
        registerHandlerMap({ addDevice: handleAddDevice });

        await expect(
            executeAppAction({
                type: 'addDevice',
                payload: { trackId: 't1', deviceType: 'builtin-compressor', deviceId: 'device-1' },
            })
        ).resolves.toBeUndefined();

        expect(mocks.applyDeviceChainRuntimeDelta).toHaveBeenCalledOnce();
        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
    });

    it('finishes parameter initialization when a grouped topology step was already discharged', async () => {
        const committedDevice = {
            id: 'device-1',
            type: 'builtin-compressor',
            parameterValues: { threshold: -12 },
        };
        mocks.getTrackStoreState
            .mockReturnValueOnce({ tracks: [{ id: 't1', kind: 'audio', devices: [] }] })
            .mockReturnValue({ tracks: [{ id: 't1', kind: 'audio', devices: [committedDevice] }] });
        mocks.writeDeviceToProject.mockReturnValue(committedDevice);
        mocks.applyDeviceChainRuntimeDelta.mockReturnValue(dischargedAddDelta);
        registerHandlerMap({ addDevice: handleAddDevice });

        await expect(
            executeAppAction({
                type: 'addDevice',
                payload: { trackId: 't1', deviceType: 'builtin-compressor', deviceId: 'device-1' },
            })
        ).resolves.toBeUndefined();

        expect(mocks.applyDeviceChainRuntimeDelta).toHaveBeenCalledOnce();
        expect(mocks.getTrackStoreState).toHaveBeenCalledTimes(4);
        expect(mocks.updateDeviceParam).toHaveBeenCalledWith('t1', 'device-1', 'threshold', -12);
    });

    it('skips parameter initialization when a discharged add was later removed from the authoritative track', async () => {
        const committedDevice = {
            id: 'device-1',
            type: 'builtin-compressor',
            parameterValues: { threshold: -12 },
        };
        mocks.getTrackStoreState
            .mockReturnValueOnce({ tracks: [{ id: 't1', kind: 'audio', devices: [] }] })
            .mockReturnValue({ tracks: [{ id: 't1', kind: 'audio', devices: [] }] });
        mocks.writeDeviceToProject.mockReturnValue(committedDevice);
        mocks.applyDeviceChainRuntimeDelta.mockReturnValue(dischargedAddDelta);
        registerHandlerMap({ addDevice: handleAddDevice });

        await expect(
            executeAppAction({
                type: 'addDevice',
                payload: { trackId: 't1', deviceType: 'builtin-compressor', deviceId: 'device-1' },
            })
        ).resolves.toBeUndefined();

        expect(mocks.applyDeviceChainRuntimeDelta).toHaveBeenCalledOnce();
        expect(mocks.getTrackStoreState).toHaveBeenCalledTimes(4);
        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
    });

    it('skips parameter initialization when a discharged add was replaced with a different runtime identity', async () => {
        const committedDevice = {
            id: 'device-1',
            type: 'external-plugin',
            parameterValues: { mix: 0.2 },
            externalPluginId: 'plugin-1',
            externalInstanceId: 'instance-1',
        };
        mocks.getTrackStoreState
            .mockReturnValueOnce({ tracks: [{ id: 't1', kind: 'audio', devices: [] }] })
            .mockReturnValue({
                tracks: [
                    {
                        id: 't1',
                        kind: 'audio',
                        devices: [{ ...committedDevice, externalInstanceId: 'instance-2' }],
                    },
                ],
            });
        mocks.writeDeviceToProject.mockReturnValue(committedDevice);
        mocks.applyDeviceChainRuntimeDelta.mockReturnValue(dischargedAddDelta);
        registerHandlerMap({ addDevice: handleAddDevice });

        await expect(
            executeAppAction({
                type: 'addDevice',
                payload: { trackId: 't1', deviceType: 'external-plugin', deviceId: 'device-1' },
            })
        ).resolves.toBeUndefined();

        expect(mocks.applyDeviceChainRuntimeDelta).toHaveBeenCalledOnce();
        expect(mocks.getTrackStoreState).toHaveBeenCalledTimes(4);
        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
    });

    it('reports clean command success only after an applied runtime delta', async () => {
        const committedDevice = {
            id: 'device-1',
            type: 'builtin-compressor',
            parameterValues: { threshold: -12 },
        };
        mocks.getTrackStoreState
            .mockReturnValueOnce({ tracks: [{ id: 't1', kind: 'audio', devices: [] }] })
            .mockReturnValue({ tracks: [{ id: 't1', kind: 'audio', devices: [committedDevice] }] });
        mocks.writeDeviceToProject.mockReturnValue(committedDevice);
        mocks.applyDeviceChainRuntimeDelta.mockReturnValue({ acceptance: 'accepted', application: 'applied' });
        registerHandlerMap({ addDevice: handleAddDevice });

        await expect(
            executeAppAction({
                type: 'addDevice',
                payload: { trackId: 't1', deviceType: 'builtin-compressor', deviceId: 'device-1' },
            })
        ).resolves.toBeUndefined();

        expect(undoStore.value?.past).toHaveLength(1);
        expect(mocks.applyDeviceChainRuntimeDelta).toHaveBeenCalledOnce();
        expect(mocks.getTrackStoreState).toHaveBeenCalledTimes(4);
        expect(mocks.updateDeviceParam).toHaveBeenCalledWith('t1', 'device-1', 'threshold', -12);
    });

    it('guards redoAction with track chain and freeze state so diverged redo conflicts', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', kind: 'audio', frozen: false, devices: [{ id: 'd-existing' }] }],
        });
        const action = {
            type: 'addDevice',
            payload: { trackId: 't1', deviceType: 'builtin-eq', deviceId: 'd-new' },
        } as const;

        const desc = handleAddDevice.describe(action);

        expect(desc.redoAction).toEqual({
            type: 'addDevice',
            payload: {
                trackId: 't1',
                deviceType: 'builtin-eq',
                deviceId: 'd-new',
                expectedDeviceIds: ['d-existing'],
                expectedFrozen: false,
            },
        });
        if (desc.redoAction?.type !== 'addDevice') {
            throw new Error('Expected guarded addDevice redoAction');
        }

        // Collaborator freezes the track or alters the device chain before redo
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', kind: 'audio', frozen: true, devices: [{ id: 'd-existing' }] }],
        });
        expect(handleAddDevice.execute(desc.redoAction)).toEqual({ status: 'conflict' });

        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    kind: 'audio',
                    frozen: false,
                    devices: [{ id: 'd-existing' }, { id: 'd-collab' }],
                },
            ],
        });
        expect(handleAddDevice.execute(desc.redoAction)).toEqual({ status: 'conflict' });

        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });
        expect(handleAddDevice.execute(desc.redoAction)).toEqual({ status: 'conflict' });
        expect(mocks.writeDeviceToProject).not.toHaveBeenCalled();
    });

    it('guards inverseAction with expectedFrozen and returns conflict when guarded writeDeviceToProject returns null', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', kind: 'audio', frozen: false, devices: [{ id: 'd-existing' }] }],
        });

        const desc = handleAddDevice.describe({
            type: 'addDevice',
            payload: { trackId: 't1', deviceType: 'builtin-eq', deviceId: 'd-new' },
        });

        expect(desc.inverseAction).toEqual({
            type: 'removeDevice',
            payload: {
                deviceId: 'd-new',
                expectedTrackId: 't1',
                expectedDeviceIds: [],
                expectedFrozen: false,
            },
        });

        // Guarded addDevice (expectedDeviceIds / expectedFrozen / afterDeviceId) whose writer returns null
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', kind: 'vca', frozen: false, devices: [{ id: 'd-existing' }] }],
        });
        mocks.writeDeviceToProject.mockReturnValue(null);

        expect(
            handleAddDevice.execute({
                type: 'addDevice',
                payload: {
                    trackId: 't1',
                    deviceType: 'builtin-eq',
                    deviceId: 'd-new',
                    expectedDeviceIds: ['d-existing'],
                    expectedFrozen: false,
                },
            })
        ).toEqual({ status: 'conflict' });

        expect(
            handleAddDevice.execute({
                type: 'addDevice',
                payload: {
                    trackId: 't1',
                    deviceType: 'builtin-eq',
                    deviceId: 'd-new',
                    afterDeviceId: 'd-existing',
                },
            })
        ).toEqual({ status: 'conflict' });
    });

    it('rejects unguarded pre-PR addDevice session entries and accepts guarded ones', () => {
        expect(handleAddDevice.validateSessionEntry).toBeDefined();

        // Pre-PR unguarded persisted entry: no expectedDeviceIds / expectedFrozen / redoAction
        expect(
            handleAddDevice.validateSessionEntry?.({
                action: {
                    type: 'addDevice',
                    payload: { trackId: 't1', deviceType: 'builtin-eq', deviceId: 'd-new' },
                },
                inverseAction: {
                    type: 'removeDevice',
                    payload: { deviceId: 'd-new' },
                },
            })
        ).toBe(false);

        // Guarded entry produced by describe() + execute()
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', kind: 'audio', frozen: false, devices: [{ id: 'd-existing' }] }],
        });
        const action: Extract<AppAction, { type: 'addDevice' }> = {
            type: 'addDevice',
            payload: { trackId: 't1', deviceType: 'builtin-eq', deviceId: 'd-new' },
        };
        const desc = handleAddDevice.describe(action);
        mocks.writeDeviceToProject.mockReturnValue({
            id: 'd-new',
            type: 'builtin-eq',
            name: 'EQ',
            bypassed: false,
            parameterValues: {},
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    kind: 'audio',
                    frozen: false,
                    devices: [{ id: 'd-existing' }, { id: 'd-new' }],
                },
            ],
        });
        expect(handleAddDevice.execute(action)).toMatchObject({ status: 'written' });

        expect(
            handleAddDevice.validateSessionEntry?.({
                action,
                inverseAction: desc.inverseAction ?? null,
                redoAction: desc.redoAction,
            })
        ).toBe(true);

        // Mismatched expectedFrozen between inverse and redo
        if (desc.redoAction?.type !== 'addDevice') {
            throw new Error('Expected guarded addDevice redoAction');
        }
        expect(
            handleAddDevice.validateSessionEntry?.({
                action,
                inverseAction: desc.inverseAction ?? null,
                redoAction: {
                    ...desc.redoAction,
                    payload: { ...desc.redoAction.payload, expectedFrozen: true },
                },
            })
        ).toBe(false);
    });

    it('rejects tampered freeze guards and device chains in recorded addDevice session entries', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', kind: 'audio', frozen: false, devices: [{ id: 'd-existing' }] }],
        });
        const action: Extract<AppAction, { type: 'addDevice' }> = {
            type: 'addDevice',
            payload: { trackId: 't1', deviceType: 'builtin-eq', deviceId: 'd-new' },
        };
        const desc = handleAddDevice.describe(action);
        const inverseAction = desc.inverseAction;
        const redoAction = desc.redoAction;
        if (inverseAction?.type !== 'removeDevice' || redoAction?.type !== 'addDevice') {
            throw new Error('Expected a guarded addDevice record');
        }
        mocks.writeDeviceToProject.mockReturnValue({
            id: 'd-new',
            type: 'builtin-eq',
            name: 'EQ',
            bypassed: false,
            parameterValues: {},
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    kind: 'audio',
                    frozen: false,
                    devices: [{ id: 'd-existing' }, { id: 'd-new' }],
                },
            ],
        });
        expect(handleAddDevice.execute(action)).toMatchObject({ status: 'written' });

        const validEntry = {
            action,
            inverseAction,
            redoAction,
        };
        expect(handleAddDevice.validateSessionEntry?.(validEntry)).toBe(true);

        const withoutInverseFrozen = structuredClone(validEntry);
        delete withoutInverseFrozen.inverseAction.payload.expectedFrozen;
        expect(handleAddDevice.validateSessionEntry?.(withoutInverseFrozen)).toBe(false);

        const withoutRedoFrozen = structuredClone(validEntry);
        delete withoutRedoFrozen.redoAction.payload.expectedFrozen;
        expect(handleAddDevice.validateSessionEntry?.(withoutRedoFrozen)).toBe(false);

        const withoutBothFrozen = structuredClone(validEntry);
        delete withoutBothFrozen.inverseAction.payload.expectedFrozen;
        delete withoutBothFrozen.redoAction.payload.expectedFrozen;
        expect(handleAddDevice.validateSessionEntry?.(withoutBothFrozen)).toBe(false);

        const differentRedoChain = structuredClone(validEntry);
        differentRedoChain.redoAction.payload.expectedDeviceIds = ['d-other'];
        expect(handleAddDevice.validateSessionEntry?.(differentRedoChain)).toBe(false);

        const differentInverseChain = structuredClone(validEntry);
        differentInverseChain.inverseAction.payload.expectedDeviceIds = ['d-other', 'd-new'];
        expect(handleAddDevice.validateSessionEntry?.(differentInverseChain)).toBe(false);

        const inverseMissingAdded = structuredClone(validEntry);
        inverseMissingAdded.inverseAction.payload.expectedDeviceIds = ['d-existing'];
        expect(handleAddDevice.validateSessionEntry?.(inverseMissingAdded)).toBe(false);

        const inverseDuplicatedAdded = structuredClone(validEntry);
        inverseDuplicatedAdded.inverseAction.payload.expectedDeviceIds = ['d-existing', 'd-new', 'd-new'];
        expect(handleAddDevice.validateSessionEntry?.(inverseDuplicatedAdded)).toBe(false);

        const redoAlreadyHasAdded = structuredClone(validEntry);
        redoAlreadyHasAdded.redoAction.payload.expectedDeviceIds = ['d-existing', 'd-new'];
        expect(handleAddDevice.validateSessionEntry?.(redoAlreadyHasAdded)).toBe(false);

        const forwardChainMismatch = structuredClone(validEntry);
        forwardChainMismatch.action.payload.expectedDeviceIds = ['d-existing', 'd-extra'];
        expect(handleAddDevice.validateSessionEntry?.(forwardChainMismatch)).toBe(false);

        const forwardFrozenMismatch = structuredClone(validEntry);
        forwardFrozenMismatch.action.payload.expectedFrozen = true;
        expect(handleAddDevice.validateSessionEntry?.(forwardFrozenMismatch)).toBe(false);

        const guardedForward = structuredClone(validEntry);
        guardedForward.action.payload.expectedDeviceIds = ['d-existing'];
        guardedForward.action.payload.expectedFrozen = false;
        expect(handleAddDevice.validateSessionEntry?.(guardedForward)).toBe(true);

        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', kind: 'audio', frozen: false, devices: [{ id: 'd-existing' }] }],
        });
        expect(handleAddDevice.execute(redoAction)).toMatchObject({ status: 'written' });
    });
});
