import { describe, it, expect, vi, beforeEach } from 'vitest';

import { addTrack, projectTrackToLiveStrip } from '#/modules/Arrangement/useCases';
import { clearUndoHistory, reconcileSessionUndoForProject } from '#/modules/Command/useCases';
import { captureDurableDocumentWitness, compactProject, resetCrdtProject } from '#/modules/CrdtDocument/useCases';
import { ensureTrackStrips, stopPlayback } from '#/modules/Transport/useCases';

import { defaultProjectStoreState, projectStore } from '../../../stores/projectStore';
import { resetModuleStoresToDefault } from '../helpers/resetModuleStoresToDefault';
import { newProject } from '../newProject';

/**
 * The deployment context of issue #2207: an Electron shell whose native addon
 * never loaded. The preload still published `window.sourdaw`, so
 * `isDesktopRuntime()` is true, and the main process answers every command with
 * "<command> rejected: the native host is not available". The renderer must
 * treat that like the web platform — activation completes, the workspace
 * mounts — not like a hard failure that bounces the launch screen home.
 *
 * `#/modules/PluginHost/useCases` is deliberately NOT mocked here: project
 * activation awaits its whole-runtime `unloadPluginsBeforeProjectSwitch`, the call whose
 * rejection used to fail activation. Everything else newProject touches is
 * mocked exactly as `newProject.spec.ts` mocks it.
 */
const pluginHostMocks = vi.hoisted(() => ({
    unloadPluginsBeforeProjectSwitch: vi.fn(() => Promise.resolve()),
}));

vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    unloadPluginsBeforeProjectSwitch: pluginHostMocks.unloadPluginsBeforeProjectSwitch,
}));

vi.mock('#/modules/Transport/useCases', () => ({
    ensureTrackStrips: vi.fn(),
    isTransportIdle: () => true,
    stopPlayback: vi.fn(),
    countSettledTakes: () => 0,
}));

vi.mock('../saveProject/saveProject', () => ({ saveProject: vi.fn() }));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    cancelPendingAudioBufferImport: vi.fn(),
    clearRuntimeCachedAudioBuffers: vi.fn(),
    ensureAudioEngineInitialized: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    forgetProjectLatchedPedals: vi.fn(),
    resetAudioGraph: vi.fn(),
}));

vi.mock('#/modules/CrdtDocument/useCases', () => ({
    getBranchesLostOnReplacement: () => ({ lost: [] }),
    captureDurableDocumentWitness: vi.fn(),
    captureProjectRootIdentity: vi.fn(() => 'hostless-root'),
    captureProjectRevision: vi.fn(),
    compactProject: vi.fn().mockResolvedValue(undefined),
    createCrdtDoc: vi.fn(),
    createCrdtProject: vi.fn().mockResolvedValue(undefined),
    DOC_BRANCHES: '__branches__',
    DOC_PREFIX_ROOT: 'root',
    getCrdtDoc: vi.fn(),
    getCrdtDocIds: vi.fn(),
    hasCrdtDoc: vi.fn(),
    mutateCrdtDoc: vi.fn(),
    persistCrdtProject: vi.fn(),
    beginBranchSession: vi.fn(),
    projectActionHistoryToStore: vi.fn(),
    removeCrdtDoc: vi.fn(),
    projectBranchSession: vi.fn(),
    replaceCrdtDoc: vi.fn(),
    resetCrdtProject: vi.fn((_name: string, onAuthorityReplaced?: () => void) => {
        onAuthorityReplaced?.();
        return Promise.resolve({ status: 'replaced', finalize: () => Promise.resolve('finalized') });
    }),
    endBranchSession: vi.fn(),
    runCrdtPersistenceBarrier: vi.fn(),
    sanitizeIncomingCrdtDocument: vi.fn(),
    readDocumentOrigins: vi.fn(() => []),
    setupProjectionBridge: vi.fn(),
    startCrdtAutoSave: vi.fn().mockReturnValue(() => {}),
    subscribeToCrdtChanges: vi.fn(),
    waitForCrdtDocumentTransition: vi.fn(),
}));

vi.mock('../helpers/resetModuleStoresToDefault', () => ({
    resetModuleStoresToDefault: vi.fn(),
}));

vi.mock('../helpers/runProjectLoadTransaction', async () => {
    const actual = await vi.importActual<typeof import('../helpers/runProjectLoadTransaction')>(
        '../helpers/runProjectLoadTransaction'
    );
    return {
        projectLoadEpoch: actual.projectLoadEpoch,
        runProjectLoadTransaction: vi.fn((): ReturnType<typeof actual.runProjectLoadTransaction> => {
            const controller = new AbortController();
            let prepared = false;
            let activated = false;
            let abandoned = false;
            return {
                prepare: async () => {
                    if (abandoned) {
                        return false;
                    }
                    prepared = true;
                    return true;
                },
                activate: () => {
                    if (!prepared || abandoned) {
                        return false;
                    }
                    activated = true;
                    return true;
                },
                abandon: () => {
                    if (activated || abandoned) {
                        return;
                    }
                    abandoned = true;
                    controller.abort();
                },
                canActivate: () => !abandoned,
                isCurrent: () => activated,
                signal: controller.signal,
            };
        }),
    };
});

vi.mock('#/modules/Arrangement/useCases', () => ({
    addTrack: vi.fn(),
    getPluginById: vi.fn(),
    projectTrackToLiveStrip: vi.fn(),
    rearmInputMonitoring: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', () => ({
    clearUndoHistory: vi.fn(),
    reconcileSessionUndoForProject: vi.fn(),
    executeUserAppAction: vi.fn(),
    resetActionReplayAuthority: vi.fn(),
}));

vi.mock('../../../repositories/project/removeProjectJson', () => ({
    removeProjectJson: vi.fn(),
}));

describe('newProject with the native host absent', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            name: 'Existing Project',
            loading: false,
            initialized: true,
        });
    });

    it('completes activation and publishes a workspace-ready project', async () => {
        vi.mocked(addTrack, { partial: true }).mockReturnValueOnce({
            id: 'master',
            kind: 'master',
            outputId: 'hw_out',
        });
        vi.mocked(projectTrackToLiveStrip).mockReturnValueOnce({
            acceptance: 'accepted',
            application: 'applied',
            correlation: { appRevision: 1, projectRevision: 'hostless-root' },
            runtimeRevision: 2,
        });

        await expect(newProject('Hostless Project')).resolves.toBe(true);

        // Activation really drove the native teardown into the rejecting bridge.
        expect(pluginHostMocks.unloadPluginsBeforeProjectSwitch).toHaveBeenCalled();
        expect(resetCrdtProject).toHaveBeenCalledWith('Hostless Project', expect.any(Function), expect.any(Function));

        // `initialized: true` with `loading: false` is what AppShell's ready
        // latch reads to mount the workspace over the launch screen.
        expect(projectStore.value).toMatchObject({
            name: 'Hostless Project',
            initialized: true,
            loading: false,
        });
        expect(compactProject).toHaveBeenCalledOnce();
        expect(clearUndoHistory).toHaveBeenCalledOnce();
        expect(reconcileSessionUndoForProject).toHaveBeenCalledExactlyOnceWith({
            projectId: projectStore.value?.projectId,
            captureWitness: captureDurableDocumentWitness,
        });
        expect(stopPlayback).toHaveBeenCalledOnce();
        expect(projectTrackToLiveStrip).toHaveBeenCalledExactlyOnceWith({ trackId: 'master' });
        expect(ensureTrackStrips).not.toHaveBeenCalled();
        expect(resetModuleStoresToDefault).toHaveBeenCalledWith({ createNewMidiProbabilitySeed: true });
    });
});
