import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    pickFiles: vi.fn<() => Promise<File[] | null>>(),
    notifyUser: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    cancelPendingAudioBufferImport: vi.fn(),
    clearRuntimeCachedAudioBuffers: vi.fn().mockResolvedValue(undefined),
    ensureAudioEngineInitialized: vi.fn().mockResolvedValue(undefined),
    forgetProjectLatchedPedals: vi.fn(),
    resetAudioGraph: vi.fn(),
}));
vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    settleProjectSwitchPluginTeardown: vi.fn(),
    unloadPluginsBeforeProjectSwitch: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [] })),
    isTransportIdle: vi.fn(() => true),
    stopPlayback: vi.fn().mockResolvedValue(undefined),
    countSettledTakes: vi.fn(() => 0),
}));
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    clearUndoHistory: vi.fn(),
    reconcileSessionUndoForProject: vi.fn(),
    resetActionReplayAuthority: vi.fn(),
}));
vi.mock('../../../fileDialog', () => ({ pickFiles: mocks.pickFiles }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));

import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { tempoProjectRevisionStore } from '#/modules/Transport/stores';

import references from '../../../../services/__tests__/fixtures/scalaParity.json';
import { defaultProjectStoreState, projectStore } from '../../../../stores/projectStore';
import { importSclFile } from '../../../importSclFile';
import { captureProjectTransitionAuthority } from '../../captureProjectTransitionAuthority';
import { runProjectLoadTransaction } from '../../helpers/runProjectLoadTransaction';
import { newProject } from '../../newProject';
import { setProjectIdentityTransitionDependencies } from '../../projectIdentityTransitionDependencies';
import { initProjectDirtyTracking } from '../initProjectDirtyTracking';

const reference = references.parsed.find((entry) => entry.id === 'mixed')!;

describe('overlapping failed newProject dirty tracking', () => {
    let stopDirtyTracking: (() => void) | undefined;

    beforeEach(async () => {
        vi.clearAllMocks();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Overlapping newProject dirty tracking');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            name: 'Retained Project',
            loading: false,
            initialized: true,
            dirty: false,
        });
        flushAutomergeStorageWrites();
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        const initialTx = runProjectLoadTransaction();
        await expect(initialTx.prepare()).resolves.toBe(true);
        expect(initialTx.activate()).toBe(true);
        stopDirtyTracking = initProjectDirtyTracking();
        mocks.pickFiles.mockResolvedValue([new File([reference.content], 'valid.scl')]);
    });

    afterEach(() => {
        stopDirtyTracking?.();
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        vi.restoreAllMocks();
    });

    it('restores retained flags and keeps importSclFile and tempo dirty tracking alive when newer fails first', async () => {
        const olderEntered = Promise.withResolvers<void>();
        const olderShutdown = Promise.withResolvers<void>();
        const staleEdit = captureProjectTransitionAuthority();

        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: () => {
                olderEntered.resolve();
                return olderShutdown.promise;
            },
        });
        const first = newProject('First New');
        await olderEntered.promise;
        expect(projectStore.value).toMatchObject({ loading: true, initialized: false });

        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: () => Promise.reject(new Error('second collab shutdown failed')),
        });
        const second = newProject('Second New');
        await expect(second).resolves.toBe(false);

        olderShutdown.resolve();
        await expect(first).resolves.toBe(false);

        expect(staleEdit.isCurrent()).toBe(false);
        expect(projectStore.value).toMatchObject({
            name: 'Retained Project',
            loading: false,
            initialized: true,
            dirty: false,
        });

        await importSclFile();
        flushAutomergeStorageWrites();
        expect(projectStore.value).toMatchObject({
            loading: false,
            initialized: true,
            dirty: true,
        });
        expect(projectStore.value?.tuning.name).toBe(reference.name);

        projectStore.set({ ...projectStore.value!, dirty: false });
        tempoProjectRevisionStore.set((tempoProjectRevisionStore.value ?? 0) + 1);
        expect(projectStore.value).toMatchObject({
            loading: false,
            initialized: true,
            dirty: true,
        });
    });

    it('waits until the newer owner fails before restoring retained flags when older settles superseded first', async () => {
        const olderEntered = Promise.withResolvers<void>();
        const olderShutdown = Promise.withResolvers<void>();
        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: () => {
                olderEntered.resolve();
                return olderShutdown.promise;
            },
        });
        const first = newProject('First New');
        await olderEntered.promise;

        const newerEntered = Promise.withResolvers<void>();
        const newerShutdown = Promise.withResolvers<void>();
        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: () => {
                newerEntered.resolve();
                return newerShutdown.promise;
            },
        });
        const second = newProject('Second New');
        await newerEntered.promise;

        olderShutdown.resolve();
        await expect(first).resolves.toBe(false);
        expect(projectStore.value).toMatchObject({ loading: true, initialized: false });

        newerShutdown.reject(new Error('newer collab shutdown failed'));
        await expect(second).resolves.toBe(false);

        expect(projectStore.value).toMatchObject({
            name: 'Retained Project',
            loading: false,
            initialized: true,
            dirty: false,
        });

        tempoProjectRevisionStore.set((tempoProjectRevisionStore.value ?? 0) + 1);
        expect(projectStore.value?.dirty).toBe(true);
    });
});
