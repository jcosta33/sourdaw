import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import {
    engineParameterAdmissionRegistry,
    type initializeTrackStripFromSnapshot,
} from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, isAppActionCommittedError } from '#/modules/Command/useCases';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { type DeviceSnapshot } from '../../../models/DeviceSnapshot';
import {
    type applyDeviceChainRuntimeDelta,
    type ApplyDeviceChainRuntimeDeltaResult,
    type DeviceChainRuntimeDeltaDischarged,
    type DeviceChainRuntimeDeltaSuperseded,
} from '../../../useCases/device/applyDeviceChainRuntimeDelta';
import { handleLoadPreset, handleRestorePresetDeviceChain } from '../handleLoadPreset';

const mocks = vi.hoisted(() => ({
    applyDeviceChainRuntimeDelta: vi.fn<typeof applyDeviceChainRuntimeDelta>(),
    captureProjectRevision: vi.fn(() => 'project-1'),
    deactivateTrackStrip: vi.fn(),
    findPresetById: vi.fn(),
    getTrackStrip: vi.fn<() => unknown>(() => ({})),
    hasLiveProjectHostTrack: vi.fn(() => true),
    getTrackStoreState: vi.fn(),
    initializeTrackStripFromSnapshot: vi.fn<typeof initializeTrackStripFromSnapshot>(),
    matchesMaterializedPresetDevices: vi.fn(() => true),
    updateDeviceParam: vi.fn(),
    updateTrack: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        createRuntimeGraphTopologyFingerprint: (node: unknown) => JSON.stringify(node),
        deactivateTrackStrip: mocks.deactivateTrackStrip,
        getRuntimeGraphRevision: vi.fn(() => 4),
        getTrackStrip: mocks.getTrackStrip,
        initializeTrackStripFromSnapshot: mocks.initializeTrackStripFromSnapshot,
        resolveToasterPadBinding: vi.fn(() => undefined),
        updateDeviceParam: mocks.updateDeviceParam,
    };
});

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>();
    return {
        ...actual,
        captureProjectRevision: mocks.captureProjectRevision,
        captureProjectRootIdentity: actual.captureProjectRootIdentity,
        getCrdtDoc: actual.getCrdtDoc,
        // Read by the shared registered-port fill.
        captureProjectMutationAuthorization: actual.captureProjectMutationAuthorization,
        agentProjectInspectionPort: actual.agentProjectInspectionPort,
        sessionUndoWitnessStampPort: actual.sessionUndoWitnessStampPort,
    };
});

vi.mock('../../../useCases/device/applyDeviceChainRuntimeDelta', () => ({
    applyDeviceChainRuntimeDelta: mocks.applyDeviceChainRuntimeDelta,
}));

vi.mock('../../../useCases/device/hasLiveProjectHostTrack', () => ({
    hasLiveProjectHostTrack: mocks.hasLiveProjectHostTrack,
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

vi.mock('../../../useCases/preset/findPresetById', () => ({
    findPresetById: mocks.findPresetById,
}));

vi.mock('../../../useCases/preset/matchesMaterializedPresetDevices', () => ({
    matchesMaterializedPresetDevices: mocks.matchesMaterializedPresetDevices,
}));

vi.mock('../../../useCases/updateTrack', () => ({
    updateTrack: mocks.updateTrack,
}));

type LoadPresetAction = Extract<AppAction, { type: 'loadPreset' }>;
type PresetChainAction = Extract<AppAction, { type: 'loadPreset' | 'restorePresetDeviceChain' }>;

function isPresetChainAction(candidate: AppAction): candidate is PresetChainAction {
    return candidate.type === 'loadPreset' || candidate.type === 'restorePresetDeviceChain';
}

/**
 * What the delta reports once its host track left project truth mid-commit.
 * Typed against the production variant so a fixture cannot describe an outcome
 * the union does not carry.
 */
const supersededPresetDelta: DeviceChainRuntimeDeltaSuperseded = {
    acceptance: 'superseded',
    application: 'not-applied',
    reason: 'Track track-1 left project truth before its replace-device-chain delta was submitted',
};

const dischargedPresetDelta: DeviceChainRuntimeDeltaDischarged = {
    acceptance: 'superseded',
    application: 'discharged',
    reason: 'Live runtime already matches the authoritative final device chain for track track-1',
};

const oldDevice: DeviceSnapshot = {
    id: 'old-device',
    name: 'Old',
    type: 'builtin-synth',
    bypassed: false,
    parameterValues: {},
};
const newDevice: DeviceSnapshot = {
    id: 'preset-device-1',
    name: 'Poly',
    type: 'builtin-synth',
    bypassed: false,
    parameterValues: { cutoff: 0.6 },
};

function action(overrides: Partial<LoadPresetAction['payload']> = {}): LoadPresetAction {
    return {
        type: 'loadPreset' as const,
        payload: {
            presetId: 'preset-1',
            trackId: 'track-1',
            expectedBefore: {
                id: 'track-1',
                kind: 'midi' as const,
                devices: [{ id: 'old-device', type: 'builtin-synth', parameterIds: [] }],
            },
            expectedProjectRevision: 'project-1',
            expectedFrozen: false,
            devices: [newDevice],
            ...overrides,
        },
    };
}

function validate(actionToValidate: LoadPresetAction, context?: HandlerValidationContext): boolean {
    const handlerValidate = handleLoadPreset.validate;
    if (!handlerValidate) {
        throw new Error('loadPreset handler is missing authoritative validation');
    }
    return handlerValidate(actionToValidate, context ?? { actions: [actionToValidate], actionIndex: 0 });
}

function testFermenterAdmission(
    device: Parameters<typeof engineParameterAdmissionRegistry.resolve>[0]
): Readonly<Record<string, number>> {
    return {
        eqLowFreq: 100,
        eqHighFreq: 8000,
        delayTime: 375,
        macro0: 0.5,
        ampRelease: device.deviceState === undefined ? 0.3 : 5,
        ...device.parameterValues,
    };
}

engineParameterAdmissionRegistry.configure({ fermenter: testFermenterAdmission });

describe('handleLoadPreset', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        vi.clearAllMocks();
        configureAutomergeStoragePort(null);
        clearHandlerRegistry();
        clearUndoHistory();
        mocks.captureProjectRevision.mockReturnValue('project-1');
        mocks.getTrackStrip.mockReturnValue({});
        mocks.hasLiveProjectHostTrack.mockReturnValue(true);
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [oldDevice] }],
        });
        mocks.findPresetById.mockReturnValue({ id: 'preset-1', name: 'Glass Pad' });
        mocks.applyDeviceChainRuntimeDelta.mockReturnValue({
            acceptance: 'accepted',
            application: 'applied',
            correlation: { appRevision: 4, projectRevision: 'project-2' },
            runtimeRevision: 5,
        });
        mocks.initializeTrackStripFromSnapshot.mockReturnValue({
            acceptance: 'accepted',
            application: 'applied',
            correlation: { appRevision: 4, projectRevision: 'project-2' },
            runtimeRevision: 5,
        });
    });

    it('writes the catalog-owned project chain before applying its runtime delta and parameters', async () => {
        mocks.getTrackStoreState
            .mockReturnValueOnce({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [oldDevice] }] })
            .mockReturnValueOnce({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [oldDevice] }] })
            .mockReturnValue({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [newDevice] }] });
        const result = await handleLoadPreset.execute(action());

        expect(result).toMatchObject({ status: 'written' });
        expect(mocks.updateTrack).toHaveBeenCalledOnce();
        expect(mocks.applyDeviceChainRuntimeDelta).not.toHaveBeenCalled();
        if (!result || result.status !== 'written') {
            throw new Error('Preset load did not produce a project write');
        }

        const afterCommit = result.afterCommit;
        if (!afterCommit) {
            throw new Error('Preset load did not schedule a post-commit runtime effect');
        }
        await afterCommit();

        expect(mocks.applyDeviceChainRuntimeDelta).toHaveBeenCalledWith({
            before: expect.objectContaining({ id: 'track-1', devices: [oldDevice] }),
            after: expect.objectContaining({ id: 'track-1', devices: [newDevice] }),
            operation: 'replace-device-chain',
        });
        expect(mocks.updateDeviceParam).toHaveBeenCalledWith('track-1', 'preset-device-1', 'cutoff', 0.6);
        expect(mocks.applyDeviceChainRuntimeDelta.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.updateDeviceParam.mock.invocationCallOrder[0]!
        );
    });

    it('replays a sparse Fermenter preset from the panel defaults', async () => {
        const fermenterDevice: DeviceSnapshot = {
            id: 'fermenter-device',
            name: 'Fermenter',
            type: 'fermenter',
            bypassed: false,
            parameterValues: {},
        };
        mocks.getTrackStoreState
            .mockReturnValueOnce({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [oldDevice] }] })
            .mockReturnValueOnce({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [oldDevice] }] })
            .mockReturnValue({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [fermenterDevice] }] });

        const result = await handleLoadPreset.execute(action({ devices: [fermenterDevice] }));
        if (!result || result.status !== 'written' || !result.afterCommit) {
            throw new Error('Preset load did not schedule a post-commit runtime effect');
        }
        await result.afterCommit();

        const replayed = new Map<string, number>();
        for (const call of mocks.updateDeviceParam.mock.calls) {
            expect(call[0]).toBe('track-1');
            expect(call[1]).toBe('fermenter-device');
            replayed.set(call[2], call[3]);
        }
        expect(replayed.get('eqLowFreq')).toBe(100);
        expect(replayed.get('eqHighFreq')).toBe(8000);
        expect(replayed.get('delayTime')).toBe(375);
        expect(replayed.get('ampRelease')).toBe(0.3);
        expect(replayed.get('macro0')).toBe(0.5);
    });

    it('replays a Fermenter snapshot and stored override from the whole device', async () => {
        const fermenterDevice: DeviceSnapshot = {
            id: 'fermenter-device',
            name: 'Fermenter',
            type: 'fermenter',
            bypassed: false,
            parameterValues: { eqLowFreq: 240 },
            deviceState: { version: 1, data: { patch: { version: 1 } } },
        };
        mocks.getTrackStoreState
            .mockReturnValueOnce({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [oldDevice] }] })
            .mockReturnValueOnce({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [oldDevice] }] })
            .mockReturnValue({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [fermenterDevice] }] });

        const result = await handleLoadPreset.execute(action({ devices: [fermenterDevice] }));
        if (!result || result.status !== 'written' || !result.afterCommit) {
            throw new Error('Preset load did not schedule a post-commit runtime effect');
        }
        await result.afterCommit();

        const replayed = new Map<string, number>();
        for (const call of mocks.updateDeviceParam.mock.calls) {
            expect(call[0]).toBe('track-1');
            expect(call[1]).toBe('fermenter-device');
            replayed.set(call[2], call[3]);
        }
        expect(replayed.get('ampRelease')).toBe(5);
        expect(replayed.get('eqLowFreq')).toBe(240);
        expect(replayed.get('eqHighFreq')).toBe(8000);
    });

    it('surfaces a rejected post-commit runtime receipt and does not apply parameters', async () => {
        mocks.applyDeviceChainRuntimeDelta.mockReturnValue({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'runtime revision stale',
        });
        const result = await handleLoadPreset.execute(action());
        if (!result || result.status !== 'written') {
            throw new Error('Preset load did not produce a project write');
        }

        const afterCommit = result.afterCommit;
        if (!afterCommit) {
            throw new Error('Preset load did not schedule a post-commit runtime effect');
        }
        await expect(Promise.resolve().then(() => afterCommit())).rejects.toThrow(/requires retry/);
        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
    });

    it('surfaces a needs-reconcile receipt and does not apply parameters', async () => {
        mocks.applyDeviceChainRuntimeDelta.mockReturnValue({
            acceptance: 'accepted',
            application: 'needs-reconcile',
            compensation: 'failed',
            correlation: { appRevision: 4, projectRevision: 'project-2' },
            runtimeRevision: 5,
            reason: 'graph rebuild failed',
        });
        const result = await handleLoadPreset.execute(action());
        if (!result || result.status !== 'written') {
            throw new Error('Preset load did not produce a project write');
        }

        const afterCommit = result.afterCommit;
        if (!afterCommit) {
            throw new Error('Preset load did not schedule a post-commit runtime effect');
        }
        await expect(Promise.resolve().then(() => afterCommit())).rejects.toThrow(/requires repair/);
        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
    });

    it('initializes a missing live strip from the committed replacement snapshot before applying parameters', async () => {
        mocks.getTrackStrip.mockReturnValue(undefined);
        mocks.getTrackStoreState
            .mockReturnValueOnce({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [oldDevice] }] })
            .mockReturnValueOnce({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [oldDevice] }] })
            .mockReturnValue({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [newDevice] }] });
        const result = await handleLoadPreset.execute(action());
        if (!result || result.status !== 'written') {
            throw new Error('Preset load did not produce a project write');
        }
        const afterCommit = result.afterCommit;
        if (!afterCommit) {
            throw new Error('Preset load did not schedule a post-commit runtime effect');
        }

        await afterCommit();

        expect(mocks.applyDeviceChainRuntimeDelta).not.toHaveBeenCalled();
        expect(mocks.initializeTrackStripFromSnapshot).toHaveBeenCalledWith(
            expect.objectContaining({
                command: 'initialize-track-strip',
                nodes: [
                    expect.objectContaining({
                        id: 'track-1',
                        devices: [],
                    }),
                ],
            })
        );
        expect(mocks.initializeTrackStripFromSnapshot.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.updateDeviceParam.mock.invocationCallOrder[0]!
        );
    });

    it('initializes a missing live strip directly from the authoritative final same-track chain', async () => {
        const presetAction = action();
        const finalDevice: DeviceSnapshot = {
            id: 'final-device-1',
            name: 'Final',
            type: 'builtin-compressor',
            bypassed: false,
            parameterValues: { threshold: -12 },
        };
        const laterDeviceMutation: AppAction = {
            type: 'restorePresetDeviceChain',
            payload: {
                trackId: 'track-1',
                expectedBefore: {
                    id: 'track-1',
                    kind: 'midi',
                    devices: [{ id: 'preset-device-1', type: 'builtin-synth', parameterIds: ['cutoff'] }],
                },
                expectedFrozen: false,
                replacementDevices: [finalDevice],
            },
        };
        mocks.getTrackStrip.mockReturnValue(undefined);
        mocks.getTrackStoreState
            .mockReturnValueOnce({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [oldDevice] }] })
            .mockReturnValueOnce({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [oldDevice] }] })
            .mockReturnValue({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [finalDevice] }] });
        const result = await handleLoadPreset.execute(presetAction, {
            actions: [presetAction, laterDeviceMutation],
            actionIndex: 0,
        });
        if (!result || result.status !== 'written' || !result.afterCommit) {
            throw new Error('Preset load did not schedule a post-commit runtime effect');
        }

        await result.afterCommit();

        expect(mocks.initializeTrackStripFromSnapshot).toHaveBeenCalledWith(
            expect.objectContaining({
                nodes: [
                    expect.objectContaining({
                        id: 'track-1',
                        devices: [
                            {
                                id: 'final-device-1',
                                type: 'builtin-compressor',
                                parameterIds: [
                                    'comp-attack',
                                    'comp-auto-makeup',
                                    'comp-knee',
                                    'comp-makeup',
                                    'comp-ratio',
                                    'comp-release',
                                    'comp-threshold',
                                ],
                            },
                        ],
                    }),
                ],
            })
        );
        expect(mocks.updateDeviceParam).toHaveBeenCalledWith('track-1', 'final-device-1', 'threshold', -12);
        expect(mocks.updateDeviceParam).not.toHaveBeenCalledWith('track-1', 'preset-device-1', 'cutoff', 0.6);
    });

    it('uses the authoritative final same-track chain for parameters on an existing live strip', async () => {
        const presetAction = action();
        const finalDevice: DeviceSnapshot = {
            id: 'final-device-1',
            name: 'Final',
            type: 'builtin-compressor',
            bypassed: false,
            parameterValues: { threshold: -12 },
        };
        const laterDeviceMutation: AppAction = {
            type: 'restorePresetDeviceChain',
            payload: {
                trackId: 'track-1',
                expectedBefore: {
                    id: 'track-1',
                    kind: 'midi',
                    devices: [{ id: 'preset-device-1', type: 'builtin-synth', parameterIds: ['cutoff'] }],
                },
                expectedFrozen: false,
                replacementDevices: [finalDevice],
            },
        };
        mocks.getTrackStoreState
            .mockReturnValueOnce({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [oldDevice] }] })
            .mockReturnValueOnce({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [oldDevice] }] })
            .mockReturnValue({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [finalDevice] }] });
        const result = await handleLoadPreset.execute(presetAction, {
            actions: [presetAction, laterDeviceMutation],
            actionIndex: 0,
        });
        if (!result || result.status !== 'written' || !result.afterCommit) {
            throw new Error('Preset load did not schedule a post-commit runtime effect');
        }

        await result.afterCommit();

        expect(mocks.applyDeviceChainRuntimeDelta).toHaveBeenCalledWith({
            before: expect.objectContaining({ id: 'track-1', devices: [oldDevice] }),
            after: expect.objectContaining({ id: 'track-1', devices: [newDevice] }),
            operation: 'replace-device-chain',
            batchContext: { actions: [presetAction, laterDeviceMutation], actionIndex: 0 },
        });
        expect(mocks.updateDeviceParam).toHaveBeenCalledWith('track-1', 'final-device-1', 'threshold', -12);
        expect(mocks.updateDeviceParam).not.toHaveBeenCalledWith('track-1', 'preset-device-1', 'cutoff', 0.6);
    });

    it('initializes a newly created Toaster folder from its committed after-state, not its empty before-state', async () => {
        mocks.getTrackStrip.mockReturnValue(undefined);
        const toasterDevice: DeviceSnapshot = {
            id: 'toaster-device',
            name: 'Toaster',
            type: 'toaster',
            bypassed: false,
            parameterValues: { masterGain: 1.2 },
        };
        mocks.getTrackStoreState
            .mockReturnValueOnce({ tracks: [{ id: 'toaster-folder', kind: 'folder', frozen: false, devices: [] }] })
            .mockReturnValueOnce({ tracks: [{ id: 'toaster-folder', kind: 'folder', frozen: false, devices: [] }] })
            .mockReturnValue({
                tracks: [{ id: 'toaster-folder', kind: 'folder', frozen: false, devices: [toasterDevice] }],
            });
        const toasterAction = action({
            trackId: 'toaster-folder',
            expectedProjectRevision: undefined,
            expectedBefore: { id: 'toaster-folder', kind: 'folder', devices: [] },
            devices: [toasterDevice],
        });

        const result = await handleLoadPreset.execute(toasterAction);
        if (!result || result.status !== 'written' || !result.afterCommit) {
            throw new Error('Toaster preset load did not schedule its post-commit runtime effect');
        }
        await result.afterCommit();

        expect(mocks.initializeTrackStripFromSnapshot).toHaveBeenCalledWith(
            expect.objectContaining({
                nodes: [
                    expect.objectContaining({
                        id: 'toaster-folder',
                        kind: 'folder',
                        devices: [
                            {
                                id: 'toaster-device',
                                type: 'toaster',
                                parameterIds: ['delayMix', 'masterGain', 'reverbMix', 'swing'],
                            },
                        ],
                    }),
                ],
            })
        );
        expect(mocks.updateDeviceParam).toHaveBeenCalledWith('toaster-folder', 'toaster-device', 'masterGain', 1.2);
    });

    describe('restoring a Toaster folder to an empty chain', () => {
        const toasterDevice: DeviceSnapshot = {
            id: 'toaster-device',
            name: 'Toaster',
            type: 'toaster',
            bypassed: false,
            parameterValues: { masterGain: 1.2 },
        };
        const restore = {
            type: 'restorePresetDeviceChain' as const,
            payload: {
                trackId: 'toaster-folder',
                expectedBefore: {
                    id: 'toaster-folder',
                    kind: 'folder' as const,
                    devices: [{ id: 'toaster-device', type: 'toaster', parameterIds: ['masterGain'] }],
                },
                expectedFrozen: false,
                replacementDevices: [],
            },
        };

        async function commitRestore(committedTracks: unknown[]): Promise<void> {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 'toaster-folder', kind: 'folder', frozen: false, devices: [toasterDevice] }],
            });
            const result = await handleRestorePresetDeviceChain.execute(restore, {
                actions: [restore],
                actionIndex: 0,
            });
            if (!result || result.status !== 'written' || !result.afterCommit) {
                throw new Error('The restore did not schedule its post-commit runtime effect');
            }
            mocks.getTrackStoreState.mockReturnValue({ tracks: committedTracks });
            await result.afterCommit();
        }

        it('tears down the live Toaster strip the folder no longer needs', async () => {
            await commitRestore([{ id: 'toaster-folder', kind: 'folder', frozen: false, devices: [] }]);

            expect(mocks.deactivateTrackStrip).toHaveBeenCalledExactlyOnceWith('toaster-folder');
            expect(mocks.applyDeviceChainRuntimeDelta).not.toHaveBeenCalled();
            expect(mocks.initializeTrackStripFromSnapshot).not.toHaveBeenCalled();
            expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
        });

        it('leaves the strip to the action that removed the folder in the same commit', async () => {
            mocks.hasLiveProjectHostTrack.mockReturnValue(false);

            await commitRestore([]);

            expect(mocks.deactivateTrackStrip).not.toHaveBeenCalled();
        });

        it('composes its live strip straight to the chain a later load in the same commit makes live again', async () => {
            const nextToasterDevice: DeviceSnapshot = {
                id: 'toaster-device-2',
                name: 'Toaster',
                type: 'toaster',
                bypassed: false,
                parameterValues: { masterGain: 0.7 },
            };
            const load = action({
                trackId: 'toaster-folder',
                expectedProjectRevision: undefined,
                expectedBefore: { id: 'toaster-folder', kind: 'folder', devices: [] },
                devices: [nextToasterDevice],
            });
            const actions = [restore, load];
            const folder = (devices: DeviceSnapshot[]) => ({
                tracks: [{ id: 'toaster-folder', kind: 'folder', frozen: false, devices }],
            });
            const deviceIds = (track: { devices: readonly { id: string }[] }) =>
                track.devices.map((device) => device.id).join(',');
            // Models the engine contract the real delta enforces: `before` must
            // match the live strip, and a step with a later same-track chain
            // mutation in its batch composes straight to final project truth.
            let liveChain = 'toaster-device';
            mocks.applyDeviceChainRuntimeDelta.mockImplementation(({ before, after, batchContext }) => {
                const committed = { id: 'toaster-folder', devices: [nextToasterDevice] };
                const laterChainTrackIds = (batchContext?.actions ?? [])
                    .slice((batchContext?.actionIndex ?? 0) + 1)
                    .filter(isPresetChainAction)
                    .map((later) => later.payload.trackId);
                const composes = deviceIds(after) !== deviceIds(committed) && laterChainTrackIds.includes(after.id);
                const target = deviceIds(after) === deviceIds(committed) || composes ? committed : undefined;
                if (target && deviceIds(target) === liveChain) {
                    return dischargedPresetDelta;
                }
                if (!target || deviceIds(before) !== liveChain) {
                    return {
                        acceptance: 'rejected',
                        application: 'not-applied',
                        reason: 'Live source strip does not match the compiled device-chain delta',
                    };
                }
                liveChain = deviceIds(target);
                return {
                    acceptance: 'accepted',
                    application: 'applied',
                    correlation: { appRevision: 4, projectRevision: 'project-2' },
                    runtimeRevision: 5,
                };
            });

            mocks.getTrackStoreState.mockReturnValue(folder([toasterDevice]));
            const restored = await handleRestorePresetDeviceChain.execute(restore, { actions, actionIndex: 0 });
            mocks.getTrackStoreState.mockReturnValue(folder([]));
            const loaded = await handleLoadPreset.execute(load, { actions, actionIndex: 1 });
            if (
                restored?.status !== 'written' ||
                !restored.afterCommit ||
                loaded?.status !== 'written' ||
                !loaded.afterCommit
            ) {
                throw new Error('The batch did not schedule both post-commit runtime effects');
            }
            mocks.getTrackStoreState.mockReturnValue(folder([nextToasterDevice]));

            await expect(Promise.resolve().then(() => restored.afterCommit?.())).resolves.toBeUndefined();
            await expect(Promise.resolve().then(() => loaded.afterCommit?.())).resolves.toBeUndefined();

            expect(mocks.applyDeviceChainRuntimeDelta.mock.results.map((result) => result.value)).toEqual([
                expect.objectContaining({ acceptance: 'accepted', application: 'applied' }),
                dischargedPresetDelta,
            ]);
            expect(liveChain).toBe('toaster-device-2');
            expect(mocks.deactivateTrackStrip).not.toHaveBeenCalled();
            expect(mocks.updateDeviceParam.mock.calls).toEqual([
                ['toaster-folder', 'toaster-device-2', 'masterGain', 0.7],
            ]);
        });

        it('has nothing to tear down when the folder has no live strip', async () => {
            mocks.getTrackStrip.mockReturnValue(undefined);

            await commitRestore([{ id: 'toaster-folder', kind: 'folder', frozen: false, devices: [] }]);

            expect(mocks.deactivateTrackStrip).not.toHaveBeenCalled();
        });

        it('reports a failed strip teardown as needing repair', async () => {
            mocks.deactivateTrackStrip.mockImplementationOnce(() => {
                throw new Error('engine closed');
            });

            await expect(
                commitRestore([{ id: 'toaster-folder', kind: 'folder', frozen: false, devices: [] }])
            ).rejects.toThrow(/Runtime strip removal failed for track toaster-folder: Error: engine closed/);
        });
    });

    it('rejects a stale collaborator revision before the project write or runtime effect', async () => {
        mocks.captureProjectRevision.mockReturnValue('project-2');

        expect(validate(action())).toBe(false);
        await expect(Promise.resolve(handleLoadPreset.execute(action()))).resolves.toEqual({ status: 'conflict' });
        expect(mocks.updateTrack).not.toHaveBeenCalled();
        expect(mocks.applyDeviceChainRuntimeDelta).not.toHaveBeenCalled();
    });

    it('rejects a malformed duplicate device snapshot before the project write', async () => {
        const malformed = action({ devices: [newDevice, { ...newDevice }] });

        expect(validate(malformed)).toBe(false);
        await expect(Promise.resolve(handleLoadPreset.execute(malformed))).resolves.toEqual({ status: 'conflict' });
        expect(mocks.updateTrack).not.toHaveBeenCalled();
    });

    it('validates the load action against an earlier addTrack in the same guarded batch', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });
        const planned = action({
            trackId: 'preset-track-1',
            expectedProjectRevision: undefined,
            expectedBefore: {
                id: 'preset-track-1',
                kind: 'midi',
                devices: [{ id: 'preset-initial-device-1', type: 'builtin-synth', parameterIds: [] }],
            },
        });
        const add = {
            type: 'addTrack' as const,
            payload: {
                id: 'preset-track-1',
                initialAlternativeId: 'preset-alternative-1',
                initialDeviceId: 'preset-initial-device-1',
                name: 'Glass Pad',
                kind: 'midi' as const,
            },
        };

        expect(validate(planned, { actions: [add, planned], actionIndex: 1 })).toBe(true);
    });

    it.each([2, 3, 2.00000001])(
        'guards preset inverse topology using the Bacteria construction revision %s',
        (revision) => {
            const device: DeviceSnapshot = {
                id: 'bacteria',
                name: 'Bacteria',
                type: 'bacteria',
                bypassed: false,
                parameterValues: { mix: 0.5, linearCrossoverRevision: revision },
            };
            const result = handleLoadPreset.describe(action({ devices: [device] }));
            expect(result.inverseAction).toMatchObject({
                type: 'restorePresetDeviceChain',
                payload: {
                    expectedBefore: {
                        devices: [
                            {
                                id: 'bacteria',
                                type: 'bacteria',
                                parameterIds: revision === 2 ? ['linearCrossoverRevision', 'mix'] : ['mix'],
                            },
                        ],
                    },
                },
            });
            expect(device.parameterValues.linearCrossoverRevision).toBe(revision);
        }
    );

    it('captures an exact guarded inverse for undo/redo rather than reloading the mutable catalog', () => {
        const description = handleLoadPreset.describe(action());

        expect(description.inverseAction).toMatchObject({
            type: 'restorePresetDeviceChain',
            payload: {
                trackId: 'track-1',
                expectedBefore: {
                    id: 'track-1',
                    kind: 'midi',
                    devices: [{ id: 'preset-device-1', type: 'builtin-synth', parameterIds: ['cutoff'] }],
                },
                replacementDevices: [oldDevice],
            },
        });
    });

    it('captures the inverse of a load onto a track an earlier addTrack in the same batch creates', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });
        const planned = action({
            trackId: 'preset-track-1',
            expectedProjectRevision: undefined,
            expectedBefore: {
                id: 'preset-track-1',
                kind: 'midi',
                devices: [{ id: 'preset-initial-device-1', type: 'builtin-synth', parameterIds: [] }],
            },
        });
        const add = {
            type: 'addTrack' as const,
            payload: {
                id: 'preset-track-1',
                initialAlternativeId: 'preset-alternative-1',
                initialDeviceId: 'preset-initial-device-1',
                name: 'Glass Pad',
                kind: 'midi' as const,
            },
        };

        const description = handleLoadPreset.describe(planned, { actions: [add, planned], actionIndex: 1 });

        expect(description.inverseAction).toMatchObject({
            type: 'restorePresetDeviceChain',
            payload: {
                trackId: 'preset-track-1',
                expectedBefore: {
                    id: 'preset-track-1',
                    devices: [{ id: 'preset-device-1', type: 'builtin-synth', parameterIds: ['cutoff'] }],
                },
                replacementDevices: [{ id: 'preset-initial-device-1', type: 'builtin-synth' }],
            },
        });
    });

    it('refuses a preset load with no devices but restores an empty prior chain', async () => {
        const empty = action({ devices: [] });

        expect(validate(empty)).toBe(false);
        await expect(Promise.resolve(handleLoadPreset.execute(empty))).resolves.toEqual({ status: 'conflict' });
        expect(mocks.updateTrack).not.toHaveBeenCalled();

        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'toaster-folder', kind: 'folder', frozen: false, devices: [newDevice] }],
        });
        const restore = {
            type: 'restorePresetDeviceChain' as const,
            payload: {
                trackId: 'toaster-folder',
                expectedBefore: {
                    id: 'toaster-folder',
                    kind: 'folder' as const,
                    devices: [{ id: 'preset-device-1', type: 'builtin-synth', parameterIds: ['cutoff'] }],
                },
                expectedFrozen: false,
                replacementDevices: [],
            },
        };

        const writtenChains: DeviceSnapshot[][] = [];
        mocks.updateTrack.mockImplementation(
            (_id: string, update: (track: { devices: readonly DeviceSnapshot[] }) => { devices: DeviceSnapshot[] }) => {
                writtenChains.push(update({ devices: [newDevice] }).devices);
            }
        );

        expect(handleRestorePresetDeviceChain.validate?.(restore, { actions: [restore], actionIndex: 0 })).toBe(true);
        await expect(
            Promise.resolve(handleRestorePresetDeviceChain.execute(restore, { actions: [restore], actionIndex: 0 }))
        ).resolves.toMatchObject({ status: 'written' });
        expect(writtenChains).toEqual([[]]);
    });

    const runtimeFailureCases: ReadonlyArray<
        readonly [label: string, runtimeResult: ApplyDeviceChainRuntimeDeltaResult, remediation: string]
    > = [
        ['rejected', { acceptance: 'rejected', application: 'not-applied', reason: 'runtime revision stale' }, 'retry'],
        [
            'needs-reconcile',
            {
                acceptance: 'accepted',
                application: 'needs-reconcile',
                compensation: 'failed',
                correlation: { appRevision: 4, projectRevision: 'project-2' },
                runtimeRevision: 5,
                reason: 'partial graph replacement',
            },
            'repair',
        ],
    ];

    it.each(runtimeFailureCases)(
        'does not return clean Command success after a %s runtime receipt',
        async (_label, runtimeResult, remediation) => {
            mocks.applyDeviceChainRuntimeDelta.mockReturnValue(runtimeResult);
            registerHandlerMap({ loadPreset: handleLoadPreset });

            const committedError = await executeAppAction(action()).then(
                () => {
                    throw new Error('Expected committed preset runtime failure');
                },
                (error: unknown) => error
            );

            expect(isAppActionCommittedError(committedError)).toBe(true);
            expect(committedError).toMatchObject({
                cause: expect.any(AggregateError),
            });
            expect(undoStore.value?.past).toHaveLength(1);
            expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
            expect(committedError).toMatchObject({
                message: 'Action committed but post-commit processing failed: loadPreset',
            });
            if (!(committedError instanceof Error) || !(committedError.cause instanceof AggregateError)) {
                throw new TypeError('Expected the Command receipt to preserve the post-commit failure');
            }
            for (const runtimeFailure of committedError.cause.errors) {
                expect(runtimeFailure).toMatchObject({
                    name: 'RuntimePresetDeltaPostCommitError',
                    outcome: runtimeResult,
                    remediation,
                });
            }
        }
    );

    it('returns clean Command success when the same commit superseded the replacement delta', async () => {
        // The host track left project truth later in this commit, so the chain
        // this preset would install is gone with it.
        mocks.applyDeviceChainRuntimeDelta.mockReturnValue(supersededPresetDelta);
        registerHandlerMap({ loadPreset: handleLoadPreset });

        await expect(executeAppAction(action())).resolves.toBeUndefined();

        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
    });

    it('does not write parameters from a discharged intermediate replacement after a later same-track mutation', async () => {
        const finalDevice: DeviceSnapshot = {
            id: 'final-device-1',
            name: 'Final',
            type: 'builtin-compressor',
            bypassed: false,
            parameterValues: { threshold: -12 },
        };
        mocks.getTrackStoreState
            .mockReturnValueOnce({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [oldDevice] }] })
            .mockReturnValueOnce({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [oldDevice] }] })
            .mockReturnValue({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [finalDevice] }] });
        mocks.applyDeviceChainRuntimeDelta.mockReturnValue(dischargedPresetDelta);
        const result = await handleLoadPreset.execute(action());
        if (!result || result.status !== 'written' || !result.afterCommit) {
            throw new Error('Preset load did not schedule a post-commit runtime effect');
        }

        await result.afterCommit();

        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
    });

    it('writes parameters when a discharged replacement remains authoritative', async () => {
        mocks.getTrackStoreState
            .mockReturnValueOnce({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [oldDevice] }] })
            .mockReturnValueOnce({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [oldDevice] }] })
            .mockReturnValue({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [newDevice] }] });
        mocks.applyDeviceChainRuntimeDelta.mockReturnValue(dischargedPresetDelta);
        const result = await handleLoadPreset.execute(action());
        if (!result || result.status !== 'written' || !result.afterCommit) {
            throw new Error('Preset load did not schedule a post-commit runtime effect');
        }

        await result.afterCommit();

        expect(mocks.updateDeviceParam).toHaveBeenCalledWith('track-1', 'preset-device-1', 'cutoff', 0.6);
    });

    it('does not initialize a strip for a track the same commit removed', async () => {
        // The no-live-strip branch never consults project truth, so without its
        // own guard it happily builds a strip for a track that no longer
        // exists — an orphan nothing owns or tears down.
        mocks.getTrackStrip.mockReturnValue(undefined);
        mocks.hasLiveProjectHostTrack.mockReturnValue(false);
        registerHandlerMap({ loadPreset: handleLoadPreset });

        await expect(executeAppAction(action())).resolves.toBeUndefined();

        expect(mocks.initializeTrackStripFromSnapshot).not.toHaveBeenCalled();
        expect(mocks.applyDeviceChainRuntimeDelta).not.toHaveBeenCalled();
        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
    });

    it('returns clean Command success only after the runtime replacement applies and parameters follow', async () => {
        mocks.getTrackStoreState
            .mockReturnValueOnce({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [oldDevice] }] })
            .mockReturnValueOnce({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [oldDevice] }] })
            .mockReturnValueOnce({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [oldDevice] }] })
            .mockReturnValue({ tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [newDevice] }] });
        registerHandlerMap({ loadPreset: handleLoadPreset });

        await expect(executeAppAction(action())).resolves.toBeUndefined();

        expect(undoStore.value?.past).toHaveLength(1);
        expect(mocks.updateDeviceParam).toHaveBeenCalledWith('track-1', 'preset-device-1', 'cutoff', 0.6);
    });
    it('restores the full instrument identity through the guarded inverse and initializes only Web Audio nodes', async () => {
        const description = handleLoadPreset.describe(action());
        const inverse = description.inverseAction;
        if (inverse?.type !== 'restorePresetDeviceChain') {
            throw new Error('Missing guarded preset inverse');
        }
        expect(inverse.payload.expectedBefore.devices).toEqual([
            { id: newDevice.id, type: newDevice.type, parameterIds: ['cutoff'] },
        ]);
        mocks.getTrackStrip.mockReturnValue(undefined);
        mocks.hasLiveProjectHostTrack.mockReturnValue(true);
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [newDevice] }],
        });
        expect(handleRestorePresetDeviceChain.validate?.(inverse, { actions: [inverse], actionIndex: 0 })).toBe(true);
        mocks.updateTrack.mockImplementation(
            (_id: string, update: (track: { devices: readonly DeviceSnapshot[] }) => { devices: DeviceSnapshot[] }) => {
                expect(update({ devices: [newDevice] }).devices).toEqual([oldDevice]);
            }
        );
        const result = await handleRestorePresetDeviceChain.execute(inverse);
        if (!result || result.status !== 'written' || !result.afterCommit) {
            throw new Error('Missing inverse runtime effect');
        }
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'track-1', kind: 'midi', frozen: false, devices: [oldDevice] }],
        });
        await result.afterCommit();
        expect(mocks.initializeTrackStripFromSnapshot).toHaveBeenCalledWith(
            expect.objectContaining({ nodes: [{ id: 'track-1', kind: 'midi', devices: [] }] })
        );
        expect(mocks.applyDeviceChainRuntimeDelta).not.toHaveBeenCalled();
        expect(mocks.updateTrack).toHaveBeenCalledOnce();
    });

    it('declares conflict reporting and structural divergence guards for loadPreset and restorePresetDeviceChain', () => {
        expect(handleLoadPreset.canReportConflict).toBe(true);
        expect(handleRestorePresetDeviceChain.canReportConflict).toBe(true);
        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });

        const validLoad = action();
        expect(handleLoadPreset.canReapplyAfterDivergence?.(validLoad)).toBe(true);
        expect(handleLoadPreset.canReapplyAfterDivergence?.(action({ devices: [] }))).toBe(false);
        expect(handleLoadPreset.canReapplyAfterDivergence?.(action({ presetId: '   ' }))).toBe(false);
        expect(
            handleLoadPreset.canReapplyAfterDivergence?.(
                action({
                    expectedBefore: {
                        id: 'track-1',
                        kind: 'midi',
                        devices: [{ id: 'old-device', type: 'builtin-synth', parameterIds: [''] }],
                    },
                })
            )
        ).toBe(false);
        expect(
            handleLoadPreset.canReapplyAfterDivergence?.(
                action({ expectedBefore: { ...validLoad.payload.expectedBefore, id: 'other-track' } })
            )
        ).toBe(false);
        expect(handleLoadPreset.canReapplyAfterDivergence?.(action({ devices: [newDevice, newDevice] }))).toBe(false);
        expect(
            handleLoadPreset.canReapplyAfterDivergence?.(
                action({
                    expectedBefore: {
                        id: 'track-1',
                        kind: 'midi',
                        devices: [{ id: 'old-device', type: 'builtin-synth', parameterIds: ['dup', 'dup'] }],
                    },
                })
            )
        ).toBe(false);

        const emptyRestore = {
            type: 'restorePresetDeviceChain' as const,
            payload: {
                trackId: 'toaster-folder',
                expectedBefore: {
                    id: 'toaster-folder',
                    kind: 'folder' as const,
                    devices: [{ id: 'toaster-device', type: 'toaster', parameterIds: ['masterGain'] }],
                },
                expectedFrozen: false,
                replacementDevices: [],
            },
        };
        expect(handleRestorePresetDeviceChain.canReapplyAfterDivergence?.(emptyRestore)).toBe(true);
        expect(
            handleRestorePresetDeviceChain.canReapplyAfterDivergence?.({
                ...emptyRestore,
                payload: {
                    ...emptyRestore.payload,
                    expectedBefore: { ...emptyRestore.payload.expectedBefore, id: 'wrong' },
                },
            })
        ).toBe(false);
        expect(
            handleRestorePresetDeviceChain.canReapplyAfterDivergence?.({
                ...emptyRestore,
                payload: {
                    ...emptyRestore.payload,
                    replacementDevices: [{ ...newDevice, name: '   ' }],
                },
            })
        ).toBe(false);
        expect(
            handleRestorePresetDeviceChain.canReapplyAfterDivergence?.({
                ...emptyRestore,
                payload: {
                    ...emptyRestore.payload,
                    replacementDevices: [newDevice, newDevice],
                },
            })
        ).toBe(false);
        expect(
            handleRestorePresetDeviceChain.canReapplyAfterDivergence?.({
                ...emptyRestore,
                payload: {
                    ...emptyRestore.payload,
                    expectedBefore: {
                        id: 'toaster-folder',
                        kind: 'folder',
                        devices: [{ id: 'toaster-device', type: 'toaster', parameterIds: ['a', 'a'] }],
                    },
                },
            })
        ).toBe(false);
    });
});
