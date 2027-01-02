import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createTrack } from '#/modules/Arrangement/useCases';

import {
    commitProjectAuthority,
    committedProject,
} from '../../../projectPersistence/helpers/committedProjectAuthority';
import {
    projectLoadEpoch,
    runProjectLoadTransaction,
} from '../../../projectPersistence/helpers/runProjectLoadTransaction';
import { finalizeTemplate } from '../finalizeTemplate';

const mocks = vi.hoisted(() => ({
    addSidechainRoute: vi.fn(),
    ensureTrackStrips: vi.fn(),
    setTrackState: vi.fn(),
    syncArrangement: vi.fn(),
    waitForDevices: vi.fn(),
    notifyUser: vi.fn(),
    cancelPendingAudioBufferImport: vi.fn(),
    leaveCollaborationSession: vi.fn(),
    whenProjectIdentityTransitionDependenciesConfigured: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    setTrackState: mocks.setTrackState,
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        readSoloWithheldPadIndexes: actual.readSoloWithheldPadIndexes,
        initializeRetiredCrumbsFromSnapshot: vi.fn(),
        engineParameterAdmissionRegistry: actual.engineParameterAdmissionRegistry,
        setTrackVcaMultiplier: vi.fn(),
        isNativeProgrammeOutputOwned: () => false,
        requestNativeLiveClipMove: vi.fn(),
        resolveStoredControllerHosting: actual.resolveStoredControllerHosting,
        engineSampleRateOf: vi.fn((): number | null => null),
        acceptsSidechainInput: actual.acceptsSidechainInput,
        getSidechainTargetCapability: actual.getSidechainTargetCapability,
        findPadOutputHost: actual.findPadOutputHost,
        hasPadOutputHost: actual.hasPadOutputHost,
        hostsPadOutputs: actual.hostsPadOutputs,
        findMidiTransformDevice: actual.findMidiTransformDevice,
        isMidiTransformDevice: actual.isMidiTransformDevice,
        commitPitchEdit: vi.fn(),
        captureOfflineRenderSessionSource: vi.fn(() => {
            throw new Error('Unexpected selection render capture in this fixture');
        }),
        describeSubgraphPrintInput: vi.fn(),
        readLiveOfflineRenderProjectModels: vi.fn(),
        readLiveOfflineRenderSessionModels: vi.fn(),
        selectSubgraphPrintInput: vi.fn(),
        subgraphPrintInputsMatch: vi.fn(() => true),
        subscribeSubgraphPrintInputStores: vi.fn(() => () => undefined),
        isBuiltinSynthDevice: actual.isBuiltinSynthDevice,
        isBypassedNoteReceiver: actual.isBypassedNoteReceiver,
        isDrumDevice: actual.isDrumDevice,
        resolveDrumKitBy: actual.resolveDrumKitBy,
        resolveDrumKitOutputGain: actual.resolveDrumKitOutputGain,
        resolveDrumKitVoice: actual.resolveDrumKitVoice,
        resolveLiveNoteControls: actual.resolveLiveNoteControls,
        resolveNoteReceivingInstrument: actual.resolveNoteReceivingInstrument,
        openCachedAudioBufferHold: vi.fn(() => {
            throw new Error('Unexpected audio buffer residency hold in this fixture');
        }),
        captureOfflineRenderProjectSource: vi.fn(() => {
            throw new Error('Unexpected selection render capture in this fixture');
        }),
        captureOfflineRenderRuntimeInput: vi.fn(() => {
            throw new Error('Unexpected selection render capture in this fixture');
        }),
        builtinSynthVoice: { read: vi.fn() },
        rearmCommittedTrackInputMonitoring: vi.fn(async () => undefined),
        reconcileAutoInputMonitoring: vi.fn(),
        stopTrackInputMonitoring: vi.fn(),
        startFaustNote: vi.fn(),
        takesCarriedNativeNotes: vi.fn(() => false),
        writeNativeBuiltinParameters: vi.fn(),
        mirrorDeviceChainDelta: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
        projectsToDifferentNativeBank: vi.fn(() => false),
        nativeLiveGraphSessionSplice: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
        discardDecodedAudioFile: vi.fn(),
        waitForDevices: mocks.waitForDevices,
        addMidiFxToStrip: vi.fn(),
        analyzePitchForClip: vi.fn(),
        applyNoteExpression: vi.fn(),
        applyRuntimeGraphDelta: vi.fn(),
        AudioEngineToken: {},
        readAudioEngine: vi.fn(),
        cacheAudioBuffer: vi.fn(),
        cancelPendingAudioBufferImport: mocks.cancelPendingAudioBufferImport,
        clearReportedLatency: vi.fn(),
        createRuntimeGraphTopologyFingerprint: vi.fn(),
        decodeAudioFile: vi.fn(),
        garbageCollectCachedAudioBuffersByAge: vi.fn(),
        garbageCollectCachedAudioBuffersBySize: vi.fn(),
        garbageCollectFreezeAudioBuffers: vi.fn(),
        getAudioContext: vi.fn(),
        getCachedAudioBuffer: vi.fn(),
        restoreUnpinnedAudioBuffersFromIdb: vi.fn(),
        holdAudioBufferForSession: vi.fn(),
        getCompensationDelay: vi.fn(),
        getMixLatencySeconds: vi.fn(),
        getDefaultBendRangeSemitones: vi.fn(),
        getDeviceChainTailSeconds: vi.fn(),
        getFrozenTrackPrintedLatency: vi.fn(() => 0),
        getFactoryDrumKitByIndex: vi.fn(),
        getRuntimeGraphRevision: vi.fn(),
        getTrackStrip: vi.fn(),
        initializeTrackStripFromSnapshot: vi.fn(),
        matchesRuntimeDeviceChainTopology: vi.fn(),
        removeBusStrip: vi.fn(),
        removeMidiFxFromStrip: vi.fn(),
        removeTrackStrip: vi.fn(),
        deactivateTrackStrip: vi.fn(),
        renderTrackSubgraphOffline: vi.fn(),
        reportLatency: vi.fn(),
        resolveToasterPadBinding: vi.fn(),
        setTrackGain: vi.fn(),
        setTrackMute: vi.fn(),
        setTrackOutput: vi.fn(),
        setTrackPan: vi.fn(),
        setTrackSoloGate: vi.fn(),
        startInputMonitoring: vi.fn(),
        stopInputMonitoring: vi.fn(),
        updateDeviceBypass: vi.fn(),
        updateDeviceParam: vi.fn(),
        updateMidiFxBypass: vi.fn(),
        updateMidiFxParam: vi.fn(),
        isDeviceCarriedByNativeSession: () => false,
        sendNativeLiveMidiChannel: () => Promise.resolve(true),
        releaseNativeLiveHolds: () => Promise.resolve(),
        discardNativeLiveHoldReleases: () => Promise.resolve(),
        sendNativeLiveMidiControl: () => Promise.resolve(true),
        sendNativeLiveMidiNote: () => Promise.resolve(true),
    };
});
vi.mock('#/modules/Routing/useCases', () => ({
    addSidechainRoute: mocks.addSidechainRoute,
    addSidechainRouteSnapshot: vi.fn(),
    readSidechainRouteSnapshot: vi.fn(),
    ensureBusStrip: vi.fn(),
    getAllSidechainRoutes: vi.fn(),
    getSidechainRoutesForTrack: vi.fn(),
    hydrateSidechainRoutes: vi.fn(),
    removeSend: vi.fn(),
    removeSidechainRoute: vi.fn(),
    removeSidechainRouteSnapshot: vi.fn(),
    restoreSidechainRoutes: vi.fn(),
    setBusGain: vi.fn(),
    setSend: vi.fn(),
    wireSidechainRoutes: vi.fn(),
}));
vi.mock('#/modules/Transport/useCases', () => ({ ensureTrackStrips: mocks.ensureTrackStrips }));
vi.mock('../../../demoProjects/demoUtils/syncArrangement', () => ({ syncArrangement: mocks.syncArrangement }));
vi.mock('../../../projectPersistence/readProjectIdentityTransitionDependencies', () => ({
    readProjectIdentityTransitionDependencies: () => ({ leaveCollaborationSession: mocks.leaveCollaborationSession }),
}));
vi.mock('../../../projectPersistence/whenProjectIdentityTransitionDependenciesConfigured', () => ({
    whenProjectIdentityTransitionDependenciesConfigured: mocks.whenProjectIdentityTransitionDependenciesConfigured,
}));

describe('finalizeTemplate', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('commits sidechain truth before asking for device readiness', async () => {
        const readiness = Promise.withResolvers<{ status: 'ready'; devices: [] }>();
        mocks.waitForDevices.mockReturnValue(readiness.promise);
        const trigger = createTrack({ id: 'trigger', name: 'Trigger', kind: 'audio' });
        const target = createTrack({ id: 'target', name: 'Target', kind: 'audio' });

        const completion = finalizeTemplate({
            tracks: [trigger, target],
            sidechainRoutes: [{ trigger, target, deviceId: 'compressor' }],
        });

        expect(mocks.addSidechainRoute).toHaveBeenCalledWith('trigger', 'target', 'compressor', 'sc-comp-threshold');
        readiness.resolve({ status: 'ready', devices: [] });
        await completion;

        expect(mocks.setTrackState).toHaveBeenCalledOnce();
        expect(mocks.addSidechainRoute).toHaveBeenCalledOnce();
        expect(mocks.ensureTrackStrips).toHaveBeenCalledOnce();
        expect(mocks.waitForDevices).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).not.toHaveBeenCalled();

        const trackPublicationOrder = mocks.setTrackState.mock.invocationCallOrder[0];
        const sidechainTruthOrder = mocks.addSidechainRoute.mock.invocationCallOrder[0];
        const stripConstructionOrder = mocks.ensureTrackStrips.mock.invocationCallOrder[0];
        const readinessOrder = mocks.waitForDevices.mock.invocationCallOrder[0];
        if (
            trackPublicationOrder === undefined ||
            sidechainTruthOrder === undefined ||
            stripConstructionOrder === undefined ||
            readinessOrder === undefined
        ) {
            throw new Error('expected template publication and runtime readiness calls');
        }
        expect(sidechainTruthOrder).toBeGreaterThan(trackPublicationOrder);
        expect(stripConstructionOrder).toBeGreaterThan(sidechainTruthOrder);
        expect(readinessOrder).toBeGreaterThan(stripConstructionOrder);
    });

    it('resolves the template while device readiness is still in flight', async () => {
        const readiness = Promise.withResolvers<{
            status: 'failed';
            devices: [{ deviceId: string; status: 'failed'; stage: 'content' }];
        }>();
        mocks.waitForDevices.mockReturnValue(readiness.promise);

        await expect(finalizeTemplate({ tracks: [] })).resolves.toBeUndefined();

        expect(mocks.ensureTrackStrips).toHaveBeenCalledOnce();
        expect(mocks.waitForDevices).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).not.toHaveBeenCalled();

        readiness.resolve({
            status: 'failed',
            devices: [{ deviceId: 'levain-1', status: 'failed', stage: 'content' }],
        });
        await vi.waitFor(() =>
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                expect.stringContaining('Could not load 1 device.'),
                'warning'
            )
        );
    });

    it('keeps committed template truth and reports failed devices without throwing', async () => {
        mocks.whenProjectIdentityTransitionDependenciesConfigured.mockResolvedValue(undefined);
        const currentProject = runProjectLoadTransaction();
        await expect(currentProject.prepare()).resolves.toBe(true);
        expect(currentProject.activate()).toBe(true);
        mocks.waitForDevices.mockResolvedValue({
            status: 'failed',
            devices: [{ deviceId: 'levain-1', status: 'failed', stage: 'content' }],
        });
        const track = createTrack({ id: 'track-1', name: 'Samples', kind: 'midi' });

        await expect(finalizeTemplate({ tracks: [track] })).resolves.toBeUndefined();

        expect(mocks.setTrackState).toHaveBeenCalledOnce();
        expect(mocks.ensureTrackStrips).toHaveBeenCalledOnce();
        await vi.waitFor(() =>
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                expect.stringContaining('Could not load 1 device.'),
                'warning'
            )
        );
    });

    it('does not report an obsolete cancelled cohort over the current project', async () => {
        mocks.waitForDevices.mockResolvedValue({
            status: 'cancelled',
            devices: [{ deviceId: 'levain-1', status: 'cancelled', stage: null }],
        });

        await finalizeTemplate({ tracks: [] });

        expect(mocks.setTrackState).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('does not warn for a failed template cohort after a newer project supersedes it', async () => {
        mocks.whenProjectIdentityTransitionDependenciesConfigured.mockResolvedValue(undefined);
        const readiness = Promise.withResolvers<{
            status: 'failed';
            devices: [{ deviceId: string; status: 'failed'; stage: 'content' }];
        }>();
        mocks.waitForDevices.mockReturnValue(readiness.promise);

        const templateA = runProjectLoadTransaction();
        await expect(templateA.prepare()).resolves.toBe(true);
        expect(templateA.activate()).toBe(true);
        const releaseTemplateA = await projectLoadEpoch.acquireRuntimeTransition();
        const completionA = finalizeTemplate({ tracks: [] });
        const failedReadiness: {
            status: 'failed';
            devices: [{ deviceId: string; status: 'failed'; stage: 'content' }];
        } = {
            status: 'failed',
            devices: [{ deviceId: 'levain-a', status: 'failed', stage: 'content' }],
        };
        let releaseProjectB: Promise<() => void> | null = null;
        try {
            await vi.waitFor(() => expect(mocks.waitForDevices).toHaveBeenCalledOnce());

            const projectB = runProjectLoadTransaction();
            await expect(projectB.prepare()).resolves.toBe(true);
            expect(projectB.activate()).toBe(true);
            let projectBEnteredRuntimeTransition = false;
            releaseProjectB = projectLoadEpoch.acquireRuntimeTransition().then((release) => {
                projectBEnteredRuntimeTransition = true;
                return release;
            });

            expect(templateA.isCurrent()).toBe(false);
            expect(projectB.isCurrent()).toBe(true);
            // Project B reaches the authority switch, so the template's cohort
            // now belongs to a project the user has left.
            commitProjectAuthority();

            // The readiness report is detached from template finalization, so
            // observe the callback reading the committed generation before
            // asserting it stayed silent; `await completionA` no longer waits
            // for it.
            const committed = vi.spyOn(committedProject, 'generation', 'get');
            try {
                readiness.resolve(failedReadiness);
                await vi.waitFor(() => expect(committed).toHaveBeenCalled());

                expect(projectBEnteredRuntimeTransition).toBe(false);
                expect(mocks.notifyUser).not.toHaveBeenCalled();
            } finally {
                committed.mockRestore();
            }
        } finally {
            readiness.resolve(failedReadiness);
            releaseTemplateA();
            if (releaseProjectB) {
                (await releaseProjectB)();
            }
            await completionA;
        }
    });
});
