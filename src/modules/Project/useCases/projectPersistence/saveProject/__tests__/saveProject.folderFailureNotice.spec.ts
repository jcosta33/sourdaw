import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { type NotificationAction } from '#/utils/Notification/notificationEventBus';
import { isRecord } from '#/utils/structuralEquality';

import { CURRENT_PROJECT_VERSION, type ProjectData } from '../../../../models/ProjectData';
import { RECENT_PROJECT_BRANCHES_FORMAT_VERSION } from '../../../../models/RecentProjectBranches';
import { projectLoadFailureStore } from '../../../../stores/projectLoadFailureStore';
import { savedProjectWitness } from '../../helpers/savedProjectWitness';
import { folderSaveFailureNotice } from '../folderSaveFailureNotice';
import { ProjectSnapshotSupersededError } from '../ProjectSnapshotSupersededError';
import { saveProject } from '../saveProject';

import type { ensureCachedAudioBuffersDurable } from '#/modules/AudioEngine/useCases';
import type { branchStore } from '#/modules/CrdtDocument/stores';
import type { inspectCurrentAgentProjectRepairState } from '#/modules/CrdtDocument/useCases';
import type { ProjectStoreState } from '../../../../stores/projectStore';
import type { BuiltProjectData } from '../../fileIO/buildProjectData';
import type { ExportProjectFileOutcome } from '../../fileIO/exportProjectFile';

type BranchStoreState = NonNullable<typeof branchStore.value>;
type ProjectRepairState = Exclude<ReturnType<typeof inspectCurrentAgentProjectRepairState>, null>;

const PROJECT_ID = '11111111-2222-4333-8444-555555555555';

const mocks = vi.hoisted(() => {
    const repairState: { value: ProjectRepairState | null } = { value: null };

    return {
        projectStoreValue: { value: null as ProjectStoreState | null },
        projectStoreSet: vi.fn<(value: ProjectStoreState) => void>(),
        persistCrdtProject: vi.fn<() => Promise<void>>(),
        captureProjectIdentity: vi.fn<() => string>(),
        captureProjectRevision: vi.fn<() => string>(),
        addToRecentProjects: vi.fn<(name: string, key: string, projectId?: string) => void>(),
        loggerWarn: vi.fn<(...args: unknown[]) => void>(),
        notifyUser:
            vi.fn<
                (
                    message: string,
                    level?: 'info' | 'success' | 'warning' | 'error',
                    action?: NotificationAction,
                    secondaryActions?: readonly NotificationAction[]
                ) => void
            >(),
        buildProjectData: vi.fn<() => Promise<BuiltProjectData | null>>(),
        flushAutomergeStorageWrites: vi.fn<() => void>(),
        migrateActiveProjectIdentity: vi.fn(() => Promise.resolve(false)),
        repairState,
        actionHistory: { value: null },
        branchStoreValue: null as BranchStoreState | null,
        writeNamedProjectJsonByKey: vi.fn<(key: string, json: string, branchBundle?: unknown) => Promise<void>>(),
        readNamedProjectJson: vi.fn<(key: string) => Promise<string | null>>(),
        ensureCachedAudioBuffersDurable: vi.fn<typeof ensureCachedAudioBuffersDurable>(() =>
            Promise.resolve({ status: 'durable', isCurrent: () => true, release: vi.fn() })
        ),
        exportProjectFile: vi.fn<() => Promise<ExportProjectFileOutcome>>(() => Promise.resolve('written')),
        beginProjectDirectorySelection: vi.fn<() => Promise<FileSystemDirectoryHandle>>(),
        bindProjectDirectoryRoot: vi.fn<() => Promise<void>>(),
        cachedProjectDirectoryRoot: vi.fn<(projectId: string) => FileSystemDirectoryHandle | null>(),
        loadProjectDirectoryRoot: vi.fn<(projectId: string) => Promise<FileSystemDirectoryHandle | null>>(),
        openProjectDirectory: vi.fn<() => Promise<FileSystemDirectoryHandle>>(),
        projectDirectoryWrite: vi.fn<(input: { isCurrent: () => boolean }) => Promise<void>>(),
    };
});

vi.mock('#/modules/AudioEngine/useCases', () => ({
    ensureCachedAudioBuffersDurable: mocks.ensureCachedAudioBuffersDurable,
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    isExternalPluginDeviceType: (deviceType: string) => deviceType === 'external-plugin',
}));

vi.mock('#/modules/Transport/useCases', () => ({
    countSettledTakes: () => 0,
}));

vi.mock('../../migrateActiveProjectIdentity', () => ({
    migrateActiveProjectIdentity: mocks.migrateActiveProjectIdentity,
}));

vi.mock('#/infra/store/storage/createAutomergeStorage', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/infra/store/storage/createAutomergeStorage')>()),
    flushAutomergeStorageWrites: mocks.flushAutomergeStorageWrites,
}));

vi.mock('../../../../stores/projectStore', () => ({
    projectStore: {
        get value() {
            return mocks.projectStoreValue.value;
        },
        set: (next: ProjectStoreState) => {
            mocks.projectStoreValue.value = next;
            mocks.projectStoreSet(next);
        },
    },
}));

vi.mock('../../../../ports/projectOriginalMediaPort', () => ({
    projectOriginalMediaPort: {
        capture: vi.fn(() => Promise.resolve({ media: new Map(), unavailable: [] })),
    },
}));

vi.mock('../collectProjectDirectoryPcm', () => ({
    collectProjectDirectoryPcm: vi.fn(() => Promise.resolve(new Map())),
}));

vi.mock('../captureExternalPluginStates', () => ({
    captureExternalPluginStates: vi.fn(() => Promise.resolve({ rejectedPlugins: [] })),
}));

vi.mock('../buildPreparedProjectSaveData', () => ({
    buildPreparedProjectSaveData: async () => {
        const project = mocks.projectStoreValue.value;
        if (project) {
            mocks.projectStoreSet({ ...project, updatedAt: Date.now(), dirty: true });
        }
        const built = await mocks.buildProjectData();
        if (!built) {
            throw new Error('Project snapshot could not be built');
        }
        return { built, settledTakesAtSnapshot: 0 };
    },
}));

vi.mock('../../helpers/clearStaleJoinIdentity', () => ({
    staleJoinIdentityCleanup: {
        retry: vi.fn(() => Promise.resolve(true)),
    },
}));

vi.mock('../../fileIO/exportProjectFile', () => ({
    exportProjectFile: mocks.exportProjectFile,
}));

vi.mock('#/modules/CrdtDocument/useCases', () => ({
    captureDurableDocumentWitness: vi.fn(() => 'clean-witness'),
    captureProjectIdentity: mocks.captureProjectIdentity,
    durableDocumentMatchesLiveIgnoringSaveWrites: vi.fn(() => true),
    exportSdawFile: vi.fn(() => new Blob([new Uint8Array([1, 2, 3])])),
    captureProjectMutationAuthorization: vi.fn(() => () => true),
    captureProjectRevision: mocks.captureProjectRevision,
    persistCrdtProject: mocks.persistCrdtProject,
}));

vi.mock('#/modules/CrdtDocument/stores', () => ({
    agentProjectRepairStateStore: mocks.repairState,
    actionHistoryStore: mocks.actionHistory,
    branchStore: {
        get value() {
            return mocks.branchStoreValue;
        },
    },
    captureProjectIdentity: vi.fn(() => 'project-identity'),
    captureProjectRootIdentity: vi.fn(() => 'project-root-identity'),
}));

vi.mock('../../../../repositories/project/writeNamedProjectJsonByKey', () => ({
    writeNamedProjectJsonByKey: mocks.writeNamedProjectJsonByKey,
}));

vi.mock('../../../../repositories/project/readNamedProjectJson', () => ({
    readNamedProjectJson: mocks.readNamedProjectJson,
}));

vi.mock('../../../../repositories/project/projectDirectoryBinding', () => ({
    projectDirectoryBinding: {
        beginProjectDirectorySelection: mocks.beginProjectDirectorySelection,
        bindProjectDirectoryRoot: mocks.bindProjectDirectoryRoot,
        cachedProjectDirectoryRoot: mocks.cachedProjectDirectoryRoot,
        loadProjectDirectoryRoot: mocks.loadProjectDirectoryRoot,
        openProjectDirectory: mocks.openProjectDirectory,
    },
}));

vi.mock('../../../../repositories/project/projectDirectory', () => ({
    projectDirectory: {
        write: mocks.projectDirectoryWrite,
    },
}));

vi.mock('../../../recentProjects/addToRecentProjects', () => ({
    addToRecentProjects: mocks.addToRecentProjects,
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { warn: mocks.loggerWarn },
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));

function makeProject(projectId = PROJECT_ID): ProjectStoreState {
    return {
        name: 'My Song',
        projectId,
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        dirty: true,
        loading: false,
    } as unknown as ProjectStoreState;
}

function makeProjectData(): ProjectData {
    return {
        version: CURRENT_PROJECT_VERSION,
        meta: {
            projectId: PROJECT_ID,
            name: 'My Song',
            createdAt: 1700000000000,
            updatedAt: 1700000000000,
            keyRoot: 0,
            scaleName: 'major',
            tuning: { name: '12-TET', frequencies: [] },
        },
        transport: {
            tempo: 120,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            loopStart: 0,
            loopEnd: 4,
            isLooping: false,
            metronomeEnabled: false,
            metronomeVolume: 0.8,
            punchInEnabled: false,
            punchInBeat: 0,
            punchOutBeat: 4,
            countInEnabled: false,
            countInBars: 1,
            preRollEnabled: false,
            preRollBars: 0,
            masterGain: 1,
        },
        arrangement: { tracks: [] },
        automation: { lanes: [] },
        midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
        mixer: { master: { gain: 0.8, pan: 0 }, buses: [] },
        markers: [],
        history: { checkpoints: [] },
    };
}

function makeDirectoryHandle(name: string): FileSystemDirectoryHandle {
    return {
        kind: 'directory',
        name,
        getDirectoryHandle: vi.fn(),
        queryPermission: vi.fn(),
    } as unknown as FileSystemDirectoryHandle;
}

type NotifyCall = [
    message: string,
    level?: 'info' | 'success' | 'warning' | 'error',
    action?: NotificationAction,
    secondaryActions?: readonly NotificationAction[],
];

function readNotifyCall(index: number): NotifyCall {
    const call = mocks.notifyUser.mock.calls[index];
    if (!call) {
        throw new Error(`Expected notifyUser call at index ${index}`);
    }
    return call;
}

describe('saveProject folder save failure notices', () => {
    let recordCleanWitnessSpy: ReturnType<typeof vi.spyOn<typeof savedProjectWitness, 'recordCleanProjectWitness'>>;

    function expectBrowserCopyWrittenWhileDirty(): void {
        expect(mocks.writeNamedProjectJsonByKey).toHaveBeenCalledOnce();
        expect(mocks.writeNamedProjectJsonByKey).toHaveBeenCalledWith(
            'sourdaw:project:1700000000000',
            expect.any(String),
            null
        );
        const writtenJson = mocks.writeNamedProjectJsonByKey.mock.calls[0]?.[1];
        if (typeof writtenJson !== 'string') {
            throw new Error('Expected writeNamedProjectJsonByKey to be called with serialized JSON');
        }
        const parsed: unknown = JSON.parse(writtenJson);
        if (!isRecord(parsed) || !isRecord(parsed.meta)) {
            throw new Error('Expected serialized project JSON to contain a meta record');
        }
        expect(parsed.meta.projectId).toBe(PROJECT_ID);
        expect(parsed.meta.name).toBe('My Song');
        expect(mocks.addToRecentProjects).toHaveBeenCalledOnce();
        expect(mocks.addToRecentProjects).toHaveBeenCalledWith('My Song', 'sourdaw:project:1700000000000', PROJECT_ID);
        expect(mocks.projectStoreSet).toHaveBeenLastCalledWith(
            expect.objectContaining({ dirty: true, identityPersistencePending: false })
        );
        expect(mocks.projectStoreValue.value?.dirty).toBe(true);
        expect(recordCleanWitnessSpy).not.toHaveBeenCalled();
    }

    beforeEach(() => {
        vi.clearAllMocks();
        recordCleanWitnessSpy = vi
            .spyOn(savedProjectWitness, 'recordCleanProjectWitness')
            .mockResolvedValue(undefined);
        folderSaveFailureNotice.clear();
        const lockManager = createControlledLockManager();
        vi.stubGlobal('navigator', { ...navigator, locks: lockManager.locks });
        Object.defineProperty(window, 'showDirectoryPicker', {
            configurable: true,
            value: mocks.beginProjectDirectorySelection,
        });

        mocks.projectStoreValue.value = makeProject();
        mocks.persistCrdtProject.mockResolvedValue(undefined);
        mocks.captureProjectIdentity.mockReturnValue('project-identity');
        mocks.captureProjectRevision.mockReturnValue('saved-revision');
        mocks.buildProjectData.mockResolvedValue({
            data: makeProjectData(),
            missingBufferCount: 0,
            requiredAudioBufferIds: [],
            snapshotRevision: 'saved-revision',
        });
        mocks.flushAutomergeStorageWrites.mockImplementation(() => undefined);
        mocks.migrateActiveProjectIdentity.mockResolvedValue(false);
        mocks.repairState.value = null;
        mocks.actionHistory.value = null;
        mocks.branchStoreValue = null;
        mocks.writeNamedProjectJsonByKey.mockResolvedValue(undefined);
        mocks.readNamedProjectJson.mockResolvedValue(null);
        mocks.exportProjectFile.mockResolvedValue('written');
        mocks.beginProjectDirectorySelection.mockRejectedValue(new DOMException('Aborted', 'AbortError'));
        mocks.cachedProjectDirectoryRoot.mockReturnValue(null);
        mocks.loadProjectDirectoryRoot.mockResolvedValue(null);
        mocks.openProjectDirectory.mockResolvedValue(makeDirectoryHandle(PROJECT_ID));
        mocks.projectDirectoryWrite.mockResolvedValue(undefined);
        mocks.bindProjectDirectoryRoot.mockResolvedValue(undefined);
        projectLoadFailureStore.set(null);
    });

    afterEach(() => {
        recordCleanWitnessSpy.mockRestore();
        Reflect.deleteProperty(window, 'showDirectoryPicker');
        vi.unstubAllGlobals();
    });

    it('resolves true, clears dirty, and does not notify when no folder is chosen or bound', async () => {
        mocks.loadProjectDirectoryRoot.mockResolvedValue(null);

        await expect(saveProject()).resolves.toBe(true);

        expect(mocks.projectStoreSet).toHaveBeenLastCalledWith(
            expect.objectContaining({ dirty: false, identityPersistencePending: false })
        );
        expect(recordCleanWitnessSpy).toHaveBeenCalledOnce();
        expect(recordCleanWitnessSpy).toHaveBeenCalledWith(PROJECT_ID, 'clean-witness');
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('keeps dirty and offers Choose folder and Download copy when the folder link is unreadable', async () => {
        mocks.loadProjectDirectoryRoot.mockRejectedValueOnce(new Error('Project directory binding is invalid'));

        await expect(saveProject()).resolves.toBe(false);

        expect(mocks.writeNamedProjectJsonByKey).toHaveBeenCalledOnce();
        expect(mocks.addToRecentProjects).toHaveBeenCalledOnce();
        expect(mocks.projectStoreSet).toHaveBeenLastCalledWith(
            expect.objectContaining({ dirty: true, identityPersistencePending: false })
        );
        expect(recordCleanWitnessSpy).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        const [message, level, primary, secondary] = readNotifyCall(0);
        expect(message).toBe('Saved in the browser. The project folder could not be reached.');
        expect(level).toBe('warning');
        expect(primary?.label).toBe('Choose folder');
        expect(secondary?.map((action) => action.label)).toEqual(['Download copy']);

        const recoveredRoot = makeDirectoryHandle('Recovered Folder');
        mocks.beginProjectDirectorySelection.mockResolvedValueOnce(recoveredRoot);
        await expect(primary?.execute()).resolves.toBe(true);
        expect(mocks.beginProjectDirectorySelection).toHaveBeenCalledOnce();
        expect(mocks.projectDirectoryWrite).toHaveBeenCalledOnce();
        expect(mocks.projectStoreSet).toHaveBeenLastCalledWith(expect.objectContaining({ dirty: false }));
        expect(recordCleanWitnessSpy).toHaveBeenCalledOnce();
        expect(recordCleanWitnessSpy).toHaveBeenCalledWith(PROJECT_ID, 'clean-witness');

        mocks.exportProjectFile.mockResolvedValueOnce('written');
        await expect(secondary?.[0]?.execute()).resolves.toBe(true);
        mocks.exportProjectFile.mockResolvedValueOnce('cancelled');
        await expect(secondary?.[0]?.execute()).resolves.toBe(false);
        expect(mocks.exportProjectFile).toHaveBeenCalledTimes(2);
    });

    it('reports permission withdrawal naming the folder while writing the named browser copy', async () => {
        mocks.loadProjectDirectoryRoot.mockResolvedValue(makeDirectoryHandle('Studio Mixes'));
        mocks.openProjectDirectory.mockRejectedValueOnce(new DOMException('Permission denied', 'NotAllowedError'));

        await expect(saveProject()).resolves.toBe(false);

        expectBrowserCopyWrittenWhileDirty();
        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        const [message, level, primary, secondary] = readNotifyCall(0);
        expect(message).toBe(
            'Could not save to folder "Studio Mixes" — permission was withdrawn. Your changes are still unsaved for this folder.'
        );
        expect(level).toBe('error');
        expect(primary?.label).toBe('Try again');
        expect(secondary?.map((action) => action.label)).toEqual(['Choose another folder', 'Download copy']);
    });

    it('classifies openProjectDirectory permission unavailable errors as permission-denied while writing the named browser copy', async () => {
        mocks.loadProjectDirectoryRoot.mockResolvedValue(makeDirectoryHandle('Client Tracks'));
        mocks.openProjectDirectory.mockRejectedValueOnce(new Error('Project folder permission is unavailable'));

        await expect(saveProject()).resolves.toBe(false);

        expectBrowserCopyWrittenWhileDirty();
        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        const [message, level, primary, secondary] = readNotifyCall(0);
        expect(message).toBe(
            'Could not save to folder "Client Tracks" — permission was withdrawn. Your changes are still unsaved for this folder.'
        );
        expect(level).toBe('error');
        expect(primary?.label).toBe('Try again');
        expect(secondary?.map((action) => action.label)).toEqual(['Choose another folder', 'Download copy']);
    });

    it('reports disconnected drive errors naming the folder while writing the named browser copy', async () => {
        mocks.loadProjectDirectoryRoot.mockResolvedValue(makeDirectoryHandle('External SSD'));
        mocks.projectDirectoryWrite.mockRejectedValueOnce(new DOMException('Entry not found', 'NotFoundError'));

        await expect(saveProject()).resolves.toBe(false);

        expectBrowserCopyWrittenWhileDirty();
        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        const [message, level, primary, secondary] = readNotifyCall(0);
        expect(message).toBe(
            'Could not save to folder "External SSD" — the drive or folder is not connected. Your changes are still unsaved for this folder.'
        );
        expect(level).toBe('error');
        expect(primary?.label).toBe('Try again');
        expect(secondary?.map((action) => action.label)).toEqual(['Choose another folder', 'Download copy']);
    });

    it('reports disk-full errors naming the folder while writing the named browser copy', async () => {
        mocks.loadProjectDirectoryRoot.mockResolvedValue(makeDirectoryHandle('Backup Drive'));
        mocks.projectDirectoryWrite.mockRejectedValueOnce(new DOMException('Quota exceeded', 'QuotaExceededError'));

        await expect(saveProject()).resolves.toBe(false);

        expectBrowserCopyWrittenWhileDirty();
        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        const [message, level, primary, secondary] = readNotifyCall(0);
        expect(message).toBe(
            'Could not save to folder "Backup Drive" — the drive is full. Your changes are still unsaved for this folder.'
        );
        expect(level).toBe('error');
        expect(primary?.label).toBe('Try again');
        expect(secondary?.map((action) => action.label)).toEqual(['Choose another folder', 'Download copy']);
    });

    it('persists multi-branch companion bundle in the named browser copy when folder write fails', async () => {
        const forkedBranchState: BranchStoreState = {
            branches: [
                {
                    branchId: 'main',
                    name: 'Main',
                    rootDocId: 'root',
                    sourceBranchId: null,
                    createdAt: 1700000000000,
                    createdFromHeads: [],
                    note: '',
                },
                {
                    branchId: 'dub',
                    name: 'Dub',
                    rootDocId: 'branch_dub',
                    sourceBranchId: 'main',
                    createdAt: 1700000001000,
                    createdFromHeads: ['head-1'],
                    note: '',
                },
            ],
            activeBranchId: 'dub',
        };
        mocks.branchStoreValue = forkedBranchState;
        mocks.loadProjectDirectoryRoot.mockResolvedValue(makeDirectoryHandle('External SSD'));
        mocks.projectDirectoryWrite.mockRejectedValueOnce(new DOMException('Entry not found', 'NotFoundError'));

        await expect(saveProject()).resolves.toBe(false);

        expect(mocks.writeNamedProjectJsonByKey).toHaveBeenCalledOnce();
        expect(mocks.writeNamedProjectJsonByKey).toHaveBeenCalledWith(
            'sourdaw:project:1700000000000',
            expect.any(String),
            {
                formatVersion: RECENT_PROJECT_BRANCHES_FORMAT_VERSION,
                projectId: PROJECT_ID,
                updatedAt: expect.any(Number),
                sdaw: new Uint8Array([1, 2, 3]),
                branchState: forkedBranchState,
            }
        );
        expect(mocks.addToRecentProjects).toHaveBeenCalledOnce();
        expect(mocks.addToRecentProjects).toHaveBeenCalledWith('My Song', 'sourdaw:project:1700000000000', PROJECT_ID);
        expect(mocks.projectStoreValue.value?.dirty).toBe(true);
        expect(recordCleanWitnessSpy).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledOnce();
    });

    it('reports double failure honestly without saving recent or clean witness when both folder and browser copy writes fail', async () => {
        const folderError = new DOMException('Entry not found', 'NotFoundError');
        const browserError = new DOMException('Quota exceeded', 'QuotaExceededError');
        mocks.loadProjectDirectoryRoot.mockResolvedValue(makeDirectoryHandle('External SSD'));
        mocks.projectDirectoryWrite.mockRejectedValueOnce(folderError);
        mocks.writeNamedProjectJsonByKey.mockRejectedValueOnce(browserError);

        await expect(saveProject()).resolves.toBe(false);

        expect(mocks.projectStoreSet).not.toHaveBeenCalledWith(expect.objectContaining({ dirty: false }));
        expect(mocks.projectStoreValue.value?.dirty).toBe(true);
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
        expect(recordCleanWitnessSpy).not.toHaveBeenCalled();
        expect(mocks.loggerWarn).toHaveBeenCalledWith('[saveProject] Project folder persistence failed:', folderError);
        expect(mocks.loggerWarn).toHaveBeenCalledWith(
            '[saveProject] Named browser copy persistence failed:',
            browserError
        );
        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        const [message, level, primary, secondary] = readNotifyCall(0);
        expect(message).toBe(
            'Could not save to folder "External SSD" — the drive or folder is not connected — and the browser copy could not be saved either. Your changes are still unsaved.'
        );
        expect(message).not.toContain('Saved in the browser');
        expect(level).toBe('error');
        expect(primary?.label).toBe('Try again');
        expect(secondary?.map((action) => action.label)).toEqual(['Choose another folder', 'Download copy']);
    });

    it('formats unknown folder error with browser copy failure without claiming a browser save', async () => {
        const folderError = new Error('disk error');
        const browserError = new DOMException('Quota exceeded', 'QuotaExceededError');
        mocks.loadProjectDirectoryRoot.mockResolvedValue(makeDirectoryHandle('External SSD'));
        mocks.projectDirectoryWrite.mockRejectedValueOnce(folderError);
        mocks.writeNamedProjectJsonByKey.mockRejectedValueOnce(browserError);

        await expect(saveProject()).resolves.toBe(false);

        expect(mocks.projectStoreSet).not.toHaveBeenCalledWith(expect.objectContaining({ dirty: false }));
        expect(mocks.projectStoreValue.value?.dirty).toBe(true);
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
        expect(recordCleanWitnessSpy).not.toHaveBeenCalled();
        expect(mocks.loggerWarn).toHaveBeenCalledWith('[saveProject] Project folder persistence failed:', folderError);
        expect(mocks.loggerWarn).toHaveBeenCalledWith(
            '[saveProject] Named browser copy persistence failed:',
            browserError
        );
        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        const [message, level, primary, secondary] = readNotifyCall(0);
        expect(message).toBe(
            'Could not save to folder "External SSD", and the browser copy could not be saved either. Your changes are still unsaved.'
        );
        expect(message).not.toContain('Saved in the browser');
        expect(level).toBe('error');
        expect(primary?.label).toBe('Try again');
        expect(secondary?.map((action) => action.label)).toEqual(['Choose another folder', 'Download copy']);
    });

    it('does not deduplicate a double failure away after a preceding folder-only failure with the same folder and reason', async () => {
        mocks.loadProjectDirectoryRoot.mockResolvedValue(makeDirectoryHandle('External SSD'));
        mocks.projectDirectoryWrite.mockRejectedValue(new DOMException('Entry not found', 'NotFoundError'));

        await expect(saveProject()).resolves.toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledTimes(1);

        mocks.writeNamedProjectJsonByKey.mockRejectedValue(new DOMException('Quota exceeded', 'QuotaExceededError'));
        await expect(saveProject()).resolves.toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledTimes(2);

        await expect(saveProject()).resolves.toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledTimes(3);
    });

    it('suppresses the double-failure notice when an outgoing save stops continuing or project identity switches mid-save', async () => {
        let shouldContinue = true;
        const outgoingGate = Promise.withResolvers<void>();
        mocks.loadProjectDirectoryRoot.mockResolvedValue(makeDirectoryHandle('External SSD'));
        mocks.projectDirectoryWrite.mockRejectedValueOnce(new DOMException('Entry not found', 'NotFoundError'));
        mocks.writeNamedProjectJsonByKey.mockImplementationOnce(async () => {
            await outgoingGate.promise;
            throw new DOMException('Quota exceeded', 'QuotaExceededError');
        });

        const outgoingSave = saveProject({ outgoingProject: { shouldContinue: () => shouldContinue } });
        await vi.waitFor(() => expect(mocks.writeNamedProjectJsonByKey).toHaveBeenCalledOnce());

        shouldContinue = false;
        outgoingGate.resolve();

        await expect(outgoingSave).resolves.toBe(false);
        expect(mocks.notifyUser).not.toHaveBeenCalled();

        const switchGate = Promise.withResolvers<void>();
        mocks.captureProjectIdentity.mockReturnValue('session-before-switch');
        mocks.projectDirectoryWrite.mockRejectedValueOnce(new DOMException('Entry not found', 'NotFoundError'));
        mocks.writeNamedProjectJsonByKey.mockImplementationOnce(async () => {
            await switchGate.promise;
            throw new DOMException('Quota exceeded', 'QuotaExceededError');
        });

        const nonOutgoingSave = saveProject();
        await vi.waitFor(() => expect(mocks.writeNamedProjectJsonByKey).toHaveBeenCalledTimes(2));

        mocks.captureProjectIdentity.mockReturnValue('session-after-switch');
        switchGate.resolve();

        await expect(nonOutgoingSave).resolves.toBe(false);
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('deduplicates identical background autosave failures, notifies on explicit save or change, and resets on success', async () => {
        const firstRoot = makeDirectoryHandle('External SSD');
        mocks.loadProjectDirectoryRoot.mockResolvedValue(firstRoot);
        mocks.projectDirectoryWrite.mockRejectedValue(new DOMException('Entry not found', 'NotFoundError'));

        await expect(saveProject()).resolves.toBe(false);
        await expect(saveProject()).resolves.toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledTimes(1);

        // Changing reason notifies again.
        mocks.projectDirectoryWrite.mockRejectedValue(new DOMException('Quota exceeded', 'QuotaExceededError'));
        await expect(saveProject()).resolves.toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledTimes(2);

        // Changing folder name notifies again.
        mocks.loadProjectDirectoryRoot.mockResolvedValue(makeDirectoryHandle('Second Drive'));
        await expect(saveProject()).resolves.toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledTimes(3);

        // Explicit Save always notifies even with the same folder and reason.
        await expect(saveProject({ requestFolderSelection: true })).resolves.toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledTimes(4);

        // A successful save resets deduplication.
        mocks.projectDirectoryWrite.mockResolvedValueOnce(undefined);
        await expect(saveProject()).resolves.toBe(true);

        mocks.projectDirectoryWrite.mockRejectedValue(new DOMException('Quota exceeded', 'QuotaExceededError'));
        await expect(saveProject()).resolves.toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledTimes(5);
    });

    it('suppresses the folder failure notice when an outgoing save is no longer continuing', async () => {
        let shouldContinue = true;
        const gate = Promise.withResolvers<void>();
        mocks.loadProjectDirectoryRoot.mockResolvedValue(makeDirectoryHandle('External SSD'));
        mocks.projectDirectoryWrite.mockImplementationOnce(async () => {
            await gate.promise;
            throw new DOMException('Entry not found', 'NotFoundError');
        });

        const saving = saveProject({ outgoingProject: { shouldContinue: () => shouldContinue } });
        await vi.waitFor(() => expect(mocks.projectDirectoryWrite).toHaveBeenCalledOnce());

        shouldContinue = false;
        gate.resolve();

        await expect(saving).resolves.toBe(false);
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('Choose another folder forces the directory picker even when a root is cached, and isValid tracks open project state', async () => {
        const cachedRoot = makeDirectoryHandle('Broken Drive');
        const replacementRoot = makeDirectoryHandle('Replacement Drive');
        mocks.cachedProjectDirectoryRoot.mockReturnValue(cachedRoot);
        mocks.loadProjectDirectoryRoot.mockResolvedValue(cachedRoot);
        mocks.projectDirectoryWrite.mockRejectedValueOnce(new DOMException('Entry not found', 'NotFoundError'));

        await expect(saveProject()).resolves.toBe(false);

        const [, , , secondary] = readNotifyCall(0);
        const chooseAnother = secondary?.[0];
        if (!chooseAnother) {
            throw new Error('Expected Choose another folder secondary action');
        }

        expect(chooseAnother.isValid()).toBe(true);

        // Closed / switched project invalidates the action.
        mocks.projectStoreValue.value = makeProject('other-project-id');
        expect(chooseAnother.isValid()).toBe(false);

        // A load failure also invalidates the action.
        mocks.projectStoreValue.value = makeProject(PROJECT_ID);
        projectLoadFailureStore.set({ message: 'load failed', projectName: 'My Song' });
        expect(chooseAnother.isValid()).toBe(false);

        projectLoadFailureStore.set(null);
        expect(chooseAnother.isValid()).toBe(true);

        mocks.beginProjectDirectorySelection.mockResolvedValueOnce(replacementRoot);
        await expect(chooseAnother.execute()).resolves.toBe(true);
        expect(mocks.beginProjectDirectorySelection).toHaveBeenCalledOnce();
        expect(mocks.bindProjectDirectoryRoot).toHaveBeenCalledWith(
            PROJECT_ID,
            replacementRoot,
            'sourdaw:project:1700000000000'
        );
    });

    it('Try again retries saving to the cached folder without reopening the picker and Download copy exports a copy', async () => {
        const cachedRoot = makeDirectoryHandle('Mixes');
        mocks.cachedProjectDirectoryRoot.mockReturnValue(cachedRoot);
        mocks.loadProjectDirectoryRoot.mockResolvedValue(cachedRoot);
        mocks.openProjectDirectory.mockRejectedValueOnce(new DOMException('Permission denied', 'NotAllowedError'));

        await expect(saveProject()).resolves.toBe(false);

        const [, , primary, secondary] = readNotifyCall(0);
        if (!primary || !secondary?.[1]) {
            throw new Error('Expected Try again and Download copy actions');
        }

        await expect(primary.execute()).resolves.toBe(true);
        expect(mocks.beginProjectDirectorySelection).not.toHaveBeenCalled();
        expect(mocks.openProjectDirectory).toHaveBeenCalledTimes(2);
        expect(mocks.projectDirectoryWrite).toHaveBeenCalledOnce();

        mocks.exportProjectFile.mockResolvedValueOnce('written');
        await expect(secondary[1].execute()).resolves.toBe(true);
        mocks.exportProjectFile.mockResolvedValueOnce('refused');
        await expect(secondary[1].execute()).resolves.toBe(false);
        expect(mocks.exportProjectFile).toHaveBeenCalledTimes(2);
    });

    it('keeps ProjectSnapshotSupersededError during projectDirectory.write quiet on background autosave', async () => {
        let revision = 'saved-revision';
        mocks.captureProjectRevision.mockImplementation(() => revision);
        mocks.loadProjectDirectoryRoot.mockResolvedValue(makeDirectoryHandle('Studio Mixes'));
        mocks.projectDirectoryWrite.mockImplementationOnce(async ({ isCurrent }) => {
            revision = 'newer-revision';
            isCurrent();
        });

        await expect(saveProject()).resolves.toBe(false);

        expect(mocks.writeNamedProjectJsonByKey).not.toHaveBeenCalled();
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
        expect(recordCleanWitnessSpy).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('deduplicates repeated bookmark-unreadable background autosave warnings', async () => {
        mocks.loadProjectDirectoryRoot.mockRejectedValue(new Error('Project directory binding is invalid'));

        await expect(saveProject()).resolves.toBe(false);
        await expect(saveProject()).resolves.toBe(false);

        expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
    });

    it('unwraps AggregateError for ProjectSnapshotSupersededError and Error.cause for disk-full classification', async () => {
        mocks.loadProjectDirectoryRoot.mockResolvedValue(makeDirectoryHandle('Studio Mixes'));
        mocks.projectDirectoryWrite.mockRejectedValueOnce(
            new AggregateError([new ProjectSnapshotSupersededError()], 'folder write aborted')
        );

        await expect(saveProject()).resolves.toBe(false);
        expect(mocks.writeNamedProjectJsonByKey).not.toHaveBeenCalled();
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
        expect(recordCleanWitnessSpy).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();

        mocks.projectDirectoryWrite.mockRejectedValueOnce(
            new Error('wrapper', { cause: new DOMException('Quota', 'QuotaExceededError') })
        );

        await expect(saveProject()).resolves.toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        const [message] = readNotifyCall(0);
        expect(message).toBe(
            'Could not save to folder "Studio Mixes" — the drive is full. Your changes are still unsaved for this folder.'
        );
    });

    it('refuses stale save without writing browser copy when revision moves during projectDirectory.write before a folder write error', async () => {
        let revision = 'saved-revision';
        mocks.captureProjectRevision.mockImplementation(() => revision);
        mocks.loadProjectDirectoryRoot.mockResolvedValue(makeDirectoryHandle('External SSD'));
        mocks.projectDirectoryWrite.mockImplementationOnce(async () => {
            revision = 'newer-revision';
            throw new DOMException('Entry not found', 'NotFoundError');
        });

        await expect(saveProject()).resolves.toBe(false);

        expect(mocks.writeNamedProjectJsonByKey).not.toHaveBeenCalled();
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
        expect(recordCleanWitnessSpy).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
        expect(mocks.projectStoreValue.value?.dirty).toBe(true);
    });

    it('refuses stale save without registering recent entry or notifying when revision moves during browser copy write after folder write failure', async () => {
        let revision = 'saved-revision';
        mocks.captureProjectRevision.mockImplementation(() => revision);
        mocks.loadProjectDirectoryRoot.mockResolvedValue(makeDirectoryHandle('External SSD'));
        mocks.projectDirectoryWrite.mockRejectedValueOnce(new DOMException('Entry not found', 'NotFoundError'));
        mocks.writeNamedProjectJsonByKey.mockImplementationOnce(async () => {
            revision = 'newer-revision';
        });

        await expect(saveProject()).resolves.toBe(false);

        expect(mocks.writeNamedProjectJsonByKey).toHaveBeenCalledOnce();
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
        expect(recordCleanWitnessSpy).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
        expect(mocks.projectStoreValue.value?.dirty).toBe(true);
    });

    it('resets deduplication when captureProjectIdentity changes across close and reopen of the same projectId', async () => {
        mocks.loadProjectDirectoryRoot.mockResolvedValue(makeDirectoryHandle('External SSD'));
        mocks.projectDirectoryWrite.mockRejectedValue(new DOMException('Entry not found', 'NotFoundError'));

        mocks.captureProjectIdentity.mockReturnValue('session-identity-1');
        await expect(saveProject()).resolves.toBe(false);
        await expect(saveProject()).resolves.toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledTimes(1);

        mocks.captureProjectIdentity.mockReturnValue('session-identity-2');
        await expect(saveProject()).resolves.toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledTimes(2);
    });

    it('suppresses folder failure notices for a non-outgoing save when the project switches mid-openProjectDirectory', async () => {
        const gate = Promise.withResolvers<void>();
        mocks.captureProjectIdentity.mockReturnValue('session-before-switch');
        mocks.loadProjectDirectoryRoot.mockResolvedValue(makeDirectoryHandle('External SSD'));
        mocks.openProjectDirectory.mockImplementationOnce(async () => {
            await gate.promise;
            throw new DOMException('Permission denied', 'NotAllowedError');
        });

        const saving = saveProject();
        await vi.waitFor(() => expect(mocks.openProjectDirectory).toHaveBeenCalledOnce());

        mocks.captureProjectIdentity.mockReturnValue('session-after-switch');
        gate.resolve();

        await expect(saving).resolves.toBe(false);
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('cancelling the picker on Choose another folder with no bound folder returns false without writing named browser copy', async () => {
        const cachedRoot = makeDirectoryHandle('Broken Drive');
        mocks.cachedProjectDirectoryRoot.mockReturnValue(cachedRoot);
        mocks.loadProjectDirectoryRoot.mockResolvedValueOnce(cachedRoot);
        mocks.projectDirectoryWrite.mockRejectedValueOnce(new DOMException('Entry not found', 'NotFoundError'));

        await expect(saveProject()).resolves.toBe(false);
        expect(mocks.writeNamedProjectJsonByKey).toHaveBeenCalledOnce();

        const [, , , secondary] = readNotifyCall(0);
        const chooseAnother = secondary?.[0];
        if (!chooseAnother) {
            throw new Error('Expected Choose another folder secondary action');
        }

        // Now no folder is bound, and the user cancels the picker.
        mocks.writeNamedProjectJsonByKey.mockClear();
        mocks.loadProjectDirectoryRoot.mockResolvedValueOnce(null);
        mocks.beginProjectDirectorySelection.mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'));

        await expect(chooseAnother.execute()).resolves.toBe(false);
        expect(mocks.writeNamedProjectJsonByKey).not.toHaveBeenCalled();
        expect(mocks.projectStoreValue.value?.dirty).toBe(true);
    });
});
