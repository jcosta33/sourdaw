import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    pickFiles: vi.fn<() => Promise<File[] | null>>(),
    notifyUser: vi.fn(),
    clearRuntimeCachedAudioBuffers: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    forgetProjectLatchedPedals: vi.fn(),
    importCachedAudioBuffers: vi.fn<
        () => Promise<{ cancel: () => void; publish: () => number; persist: () => Promise<boolean> } | null>
    >(() => Promise.resolve({ cancel: vi.fn(), publish: () => 0, persist: () => Promise.resolve(true) })),
    stopPlayback: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    unloadPluginsBeforeProjectSwitch: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    executeAppAction: vi.fn<typeof import('#/modules/Command/useCases').executeAppAction>(() => Promise.resolve()),
    loadCrdtProject: vi.fn<typeof import('#/modules/CrdtDocument/useCases').loadCrdtProject>(),
}));

const actualCrdtDocumentUseCases = vi.hoisted(() => ({
    loadCrdtProject: undefined as typeof import('#/modules/CrdtDocument/useCases').loadCrdtProject | undefined,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    cancelPendingAudioBufferImport: vi.fn(),
    clearRuntimeCachedAudioBuffers: mocks.clearRuntimeCachedAudioBuffers,
    ensureAudioEngineInitialized: vi.fn().mockResolvedValue(undefined),
    forgetProjectLatchedPedals: mocks.forgetProjectLatchedPedals,
    getAudioContext: vi.fn(() => ({})),
    importCachedAudioBuffers: mocks.importCachedAudioBuffers,
    resetAudioGraph: vi.fn(),
}));
vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    settleProjectSwitchPluginTeardown: vi.fn(),
    unloadPluginsBeforeProjectSwitch: mocks.unloadPluginsBeforeProjectSwitch,
}));
vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [] })),
    isTransportIdle: vi.fn(() => true),
    stopPlayback: mocks.stopPlayback,
    countSettledTakes: vi.fn(() => 0),
}));
vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>();
    actualCrdtDocumentUseCases.loadCrdtProject = actual.loadCrdtProject;
    return {
        ...actual,
        loadCrdtProject: mocks.loadCrdtProject,
    };
});
const actualCommandUseCases = vi.hoisted(() => ({
    executeAppAction: undefined as typeof import('#/modules/Command/useCases').executeAppAction | undefined,
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Command/useCases')>();
    actualCommandUseCases.executeAppAction = actual.executeAppAction;
    return {
        ...actual,
        clearUndoHistory: vi.fn(),
        executeAppAction: mocks.executeAppAction,
        reconcileSessionUndoForProject: vi.fn(),
        resetActionReplayAuthority: vi.fn(),
    };
});
vi.mock('../../../projectTemplates/templateDefinitions/helpers', () => ({
    templates: [
        {
            id: 'pop-song',
            name: 'Pop Song',
            executionBoundary: 'app-action',
            create: vi.fn(),
        },
    ],
}));
vi.mock('../../../fileDialog', () => ({ pickFiles: mocks.pickFiles }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillCommittedLoopSlotsPort } from '#/app/__tests__/fillCommittedLoopSlotsPort';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    sessionUndoWitnessStampPort,
} from '#/modules/CrdtDocument/useCases';
import { tempoProjectRevisionStore } from '#/modules/Transport/stores';

import { projectOriginalMediaPort } from '../../../../ports/projectOriginalMediaPort';
import references from '../../../../services/__tests__/fixtures/scalaParity.json';
import { defaultProjectStoreState, projectStore } from '../../../../stores/projectStore';
import { getProjectHandlers } from '../../../getProjectHandlers';
import { importSclFile } from '../../../importSclFile';
import { createFromTemplate } from '../../../projectTemplates/templateDefinitions/createFromTemplate';
import { captureProjectTransitionAuthority } from '../../captureProjectTransitionAuthority';
import { replaceProjectData } from '../../helpers/replaceProjectData';
import { runProjectLoadTransaction } from '../../helpers/runProjectLoadTransaction';
import { stopActiveAutoSave } from '../../helpers/stopActiveAutoSave';
import { loadProject } from '../../loadProject';
import { newProject } from '../../newProject';
import { type PreparedProjectDirectoryRead } from '../../projectDirectoryRead';
import { setProjectIdentityTransitionDependencies } from '../../projectIdentityTransitionDependencies';
import { initProjectDirtyTracking } from '../initProjectDirtyTracking';

fillCommittedLoopSlotsPort();

const reference = references.parsed.find((entry) => entry.id === 'mixed')!;

describe('overlapping failed newProject dirty tracking', () => {
    let stopDirtyTracking: (() => void) | undefined;

    beforeEach(async () => {
        vi.clearAllMocks();
        fillActionDispatchRegisteredPorts();
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        mocks.clearRuntimeCachedAudioBuffers.mockImplementation(() => Promise.resolve());
        mocks.forgetProjectLatchedPedals.mockImplementation(() => {});
        mocks.importCachedAudioBuffers.mockImplementation(() =>
            Promise.resolve({ cancel: vi.fn(), publish: () => 0, persist: () => Promise.resolve(true) })
        );
        mocks.stopPlayback.mockImplementation(() => Promise.resolve());
        mocks.unloadPluginsBeforeProjectSwitch.mockImplementation(() => Promise.resolve());
        mocks.executeAppAction.mockImplementation(
            (...args: Parameters<typeof import('#/modules/Command/useCases').executeAppAction>) => {
                const action = args[0];
                if (action.type === 'setProjectTuning' && actualCommandUseCases.executeAppAction) {
                    return actualCommandUseCases.executeAppAction(...args);
                }
                return Promise.resolve();
            }
        );
        mocks.loadCrdtProject.mockImplementation((input) => {
            if (!actualCrdtDocumentUseCases.loadCrdtProject) {
                throw new Error('Expected CrdtDocument useCases loadCrdtProject to be initialized');
            }
            return actualCrdtDocumentUseCases.loadCrdtProject(input);
        });
        projectOriginalMediaPort.configure({
            capture: vi.fn(),
            restore: vi.fn().mockResolvedValue(undefined),
            activate: vi.fn().mockResolvedValue(undefined),
        });
        configureAutomergeStoragePort(null);
        clearHandlerRegistry();
        registerHandlerMap(getProjectHandlers());
        sessionUndoWitnessStampPort.setProvider(() => {});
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
        stopActiveAutoSave();
        stopDirtyTracking?.();
        clearHandlerRegistry();
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        vi.unstubAllGlobals();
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

    it('restores retained flags and outgoing edit when directory loadProject aborts before claiming loading', async () => {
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
        expect(projectStore.value).toMatchObject({ loading: true, initialized: false, dirty: false });

        tempoProjectRevisionStore.set((tempoProjectRevisionStore.value ?? 0) + 1);
        expect(projectStore.value?.dirty).toBe(false);

        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: () => Promise.resolve(),
        });
        mocks.importCachedAudioBuffers.mockResolvedValueOnce(null);
        const directory: PreparedProjectDirectoryRead = {
            projectId: 'dir-project-1',
            projectName: 'Directory Project',
            createdAt: 1234,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map(),
            commitDocument: vi.fn(),
        };

        const loaded = loadProject({
            directory,
            transaction: runProjectLoadTransaction(),
            explicit: true,
        });
        await expect(loaded).resolves.toBe(false);

        olderShutdown.resolve();
        await expect(first).resolves.toBe(false);

        expect(projectStore.value).toMatchObject({
            name: 'Retained Project',
            loading: false,
            initialized: true,
            dirty: true,
        });
    });

    it('keeps loading intact while superseding createFromTemplate is active after directory load aborts', async () => {
        const commitEntered = Promise.withResolvers<void>();
        const commitGate = Promise.withResolvers<Awaited<ReturnType<PreparedProjectDirectoryRead['commitDocument']>>>();
        const directory: PreparedProjectDirectoryRead = {
            projectId: 'dir-project-2',
            projectName: 'Directory Project',
            createdAt: 2345,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map(),
            commitDocument: vi.fn(() => {
                commitEntered.resolve();
                return commitGate.promise;
            }),
        };

        const loading = loadProject({
            directory,
            transaction: runProjectLoadTransaction(),
            explicit: true,
        });
        await commitEntered.promise;
        expect(projectStore.value).toMatchObject({ loading: true, initialized: true, dirty: false });

        tempoProjectRevisionStore.set((tempoProjectRevisionStore.value ?? 0) + 1);
        expect(projectStore.value?.dirty).toBe(false);

        const templateLeaveEntered = Promise.withResolvers<void>();
        const templateLeaveGate = Promise.withResolvers<void>();
        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: () => {
                templateLeaveEntered.resolve();
                return templateLeaveGate.promise;
            },
        });

        let templateProceed = true;
        const templateCreated = createFromTemplate('pop-song', {
            shouldProceed: () => templateProceed,
        });
        await templateLeaveEntered.promise;

        try {
            commitGate.resolve({ status: 'transport-active' });
            await expect(loading).resolves.toBe(false);

            expect(projectStore.value).toMatchObject({
                name: 'Retained Project',
                loading: true,
                dirty: false,
            });
        } finally {
            templateProceed = false;
            templateLeaveGate.resolve();
        }
        await expect(templateCreated).resolves.toBe(false);

        expect(projectStore.value).toMatchObject({
            name: 'Retained Project',
            loading: false,
            initialized: true,
            dirty: true,
        });
    });

    it('does not let a stale aborted replacement overwrite a newly committed project', async () => {
        const clearEntered = Promise.withResolvers<void>();
        const clearGate = Promise.withResolvers<void>();
        mocks.clearRuntimeCachedAudioBuffers.mockImplementationOnce(() => {
            clearEntered.resolve();
            return clearGate.promise;
        });

        const first = newProject('First New');
        await clearEntered.promise;

        const secondEntered = Promise.withResolvers<void>();
        const secondShutdown = Promise.withResolvers<void>();
        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: () => {
                secondEntered.resolve();
                return secondShutdown.promise;
            },
        });

        let secondProceed = true;
        const second = newProject('Second New', {
            shouldProceed: () => secondProceed,
        });
        await secondEntered.promise;

        clearGate.resolve();
        await expect(first).resolves.toBe(true);
        expect(projectStore.value).toMatchObject({
            name: 'First New',
            loading: false,
            initialized: true,
        });

        secondProceed = false;
        secondShutdown.resolve();
        await expect(second).resolves.toBe(false);

        expect(projectStore.value).toMatchObject({
            name: 'First New',
            loading: false,
            initialized: true,
        });
    });

    it('does not restore retained outgoing flags or dirty state after non-directory loadCrdtProject commits authority', async () => {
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
        expect(projectStore.value).toMatchObject({ loading: true, initialized: false, dirty: false });

        tempoProjectRevisionStore.set((tempoProjectRevisionStore.value ?? 0) + 1);
        expect(projectStore.value?.dirty).toBe(false);

        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: () => Promise.resolve(),
        });
        let crdtLoadContinue = true;
        mocks.loadCrdtProject.mockImplementationOnce(async () => {
            crdtLoadContinue = false;
            return true;
        });

        const loaded = loadProject({
            explicit: true,
            transaction: runProjectLoadTransaction(),
            shouldContinue: () => crdtLoadContinue,
        });
        await expect(loaded).resolves.toBe(false);

        olderShutdown.resolve();
        await expect(first).resolves.toBe(false);

        await expect(createFromTemplate('pop-song', { shouldProceed: () => false })).resolves.toBe(false);

        expect(projectStore.value).toMatchObject({
            name: 'Retained Project',
            loading: true,
            initialized: false,
            dirty: false,
        });
    });

    it('does not let a pre-aborted replaceProjectData revoke an active overlapping transition', async () => {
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
        expect(projectStore.value).toMatchObject({ loading: true, initialized: false });

        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: () => Promise.resolve(),
        });
        const second = replaceProjectData({
            context: 'applyImportedProjectData',
            data: {
                version: 1,
                meta: {
                    name: 'Pre-Aborted Import',
                    createdAt: 1_700_000_000_000,
                    updatedAt: 1_700_000_100_000,
                    keyRoot: 5,
                    scaleName: 'minor',
                    tuning: { name: 'Equal Temperament', frequencies: [440] },
                },
                arrangement: {
                    tracks: [{ id: 'imported-track', name: 'Imported Track', kind: 'audio', clips: [] }],
                },
            },
            shouldProceed: () => false,
            transaction: runProjectLoadTransaction(),
        });

        await expect(second).resolves.toEqual({ status: 'aborted' });
        expect(projectStore.value).toMatchObject({
            name: 'Retained Project',
            loading: true,
            initialized: false,
        });

        olderShutdown.reject(new Error('older collab shutdown failed'));
        await expect(first).resolves.toBe(false);

        expect(projectStore.value).toMatchObject({
            name: 'Retained Project',
            loading: false,
            initialized: true,
        });
    });

    it('does not restore retained outgoing flags or dirty state after newProject commits authority and aborts before metadata rewrite', async () => {
        projectStore.set({
            ...projectStore.value!,
            projectId: undefined,
            dirty: false,
        });
        mocks.stopPlayback.mockImplementationOnce(() => {
            tempoProjectRevisionStore.set((tempoProjectRevisionStore.value ?? 0) + 1);
            return Promise.resolve();
        });
        mocks.forgetProjectLatchedPedals.mockImplementationOnce(() => {
            throw new Error('forget latched pedals failed');
        });

        await expect(newProject('Broken New')).resolves.toBe(false);

        await expect(createFromTemplate('pop-song', { shouldProceed: () => false })).resolves.toBe(false);

        expect(projectStore.value).toMatchObject({
            loading: true,
            dirty: false,
        });
    });

    it('does not restore retained outgoing flags or dirty state after createFromTemplate commits authority and aborts before metadata rewrite', async () => {
        projectStore.set({
            ...projectStore.value!,
            projectId: undefined,
            dirty: false,
        });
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
        expect(projectStore.value).toMatchObject({ loading: true, initialized: false, dirty: false });

        tempoProjectRevisionStore.set((tempoProjectRevisionStore.value ?? 0) + 1);
        expect(projectStore.value?.dirty).toBe(false);

        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: () => Promise.resolve(),
        });

        await expect(createFromTemplate('pop-song')).resolves.toBe(false);

        olderShutdown.resolve();
        await expect(first).resolves.toBe(false);

        await expect(createFromTemplate('pop-song', { shouldProceed: () => false })).resolves.toBe(false);

        expect(projectStore.value).toMatchObject({
            loading: true,
            dirty: false,
        });
    });

    it('does not restore retained outgoing flags or dirty state after switchToDirectoryDocument commits authority and fails before metadata rewrite', async () => {
        const finalize = vi.fn(() => Promise.resolve('finalized' as const));
        let keepGoing = true;
        const directory: PreparedProjectDirectoryRead = {
            projectId: 'dir-project-commit-authority',
            projectName: 'Directory Project',
            createdAt: 3456,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map(),
            commitDocument: vi.fn((input) => {
                tempoProjectRevisionStore.set((tempoProjectRevisionStore.value ?? 0) + 1);
                input?.onAuthorityReplaced?.();
                return Promise.resolve({ status: 'replaced' as const, finalize });
            }),
        };
        mocks.clearRuntimeCachedAudioBuffers.mockImplementationOnce(() => {
            keepGoing = false;
            return Promise.reject(new Error('clear buffers failed'));
        });

        await expect(
            loadProject({
                directory,
                transaction: runProjectLoadTransaction(),
                explicit: true,
                shouldContinue: () => keepGoing,
            })
        ).resolves.toBe(false);

        await expect(createFromTemplate('pop-song', { shouldProceed: () => false })).resolves.toBe(false);

        expect(projectStore.value).toMatchObject({
            loading: true,
            dirty: false,
        });
    });

    it('does not restore retained outgoing flags or dirty state when commitDocument throws after calling onAuthorityReplaced', async () => {
        let keepGoing = true;
        const directory: PreparedProjectDirectoryRead = {
            projectId: 'dir-project-post-authority-throw',
            projectName: 'Directory Project',
            createdAt: 4567,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map(),
            commitDocument: vi.fn((input) => {
                tempoProjectRevisionStore.set((tempoProjectRevisionStore.value ?? 0) + 1);
                input?.onAuthorityReplaced?.();
                keepGoing = false;
                return Promise.reject(new Error('commitDocument failed after authority switch'));
            }),
        };

        await expect(
            loadProject({
                directory,
                transaction: runProjectLoadTransaction(),
                explicit: true,
                shouldContinue: () => keepGoing,
            })
        ).resolves.toBe(false);

        await expect(createFromTemplate('pop-song', { shouldProceed: () => false })).resolves.toBe(false);

        expect(projectStore.value).toMatchObject({
            loading: true,
            dirty: false,
        });
    });
});
