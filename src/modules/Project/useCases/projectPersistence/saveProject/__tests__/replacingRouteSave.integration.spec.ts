/**
 * Import Project File and Open Project Folder against the real write path
 * (#9049): real command dispatch, stores, save and Automerge repository over
 * in-memory IndexedDB. Audio, plugin hosting and pickers are doubled.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import {
    installNativePreparationWorker,
    settleNativePreparationWorkers,
} from '#/helpers/__tests__/nativePreparationWorker';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import {
    getArrangementHandlers,
    getAutomationParameterRange,
    getAutomationParameterUnavailableReason,
    setArrangementEventBus,
} from '#/modules/Arrangement/useCases';
import { getAutomationHandlers, setAutomationParameterRangeResolver } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import {
    captureUndoHistory,
    clearUndoHistory,
    executeAppAction,
    executeUserAppAction,
    redo,
    resetActionReplayAuthority,
    undo,
} from '#/modules/Command/useCases';
import { branchStore, MAIN_BRANCH_ID } from '#/modules/CrdtDocument/stores';
import {
    captureProjectIdentity,
    captureProjectRootIdentity,
    compactProject,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { getChordTrackHandlers, getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { getWorkspaceHandlers } from '#/modules/WorkspaceShell/useCases';
import { confirmUser } from '#/utils/Notification/confirmUser';

import { deriveDeterministicProjectId } from '../../../../models/ProjectData';
import { projectOriginalMediaPort } from '../../../../ports/projectOriginalMediaPort';
import { readNamedProjectJsonFromIndexedDb } from '../../../../repositories/project/readNamedProjectJsonFromIndexedDb';
import { writeNamedProjectJsonByKey } from '../../../../repositories/project/writeNamedProjectJsonByKey';
import { defaultProjectStoreState, projectStore } from '../../../../stores/projectStore';
import { getRecentProjects } from '../../../recentProjects/helpers';
import { buildProjectData } from '../../fileIO/buildProjectData';
import { pickAndImportProjectFile } from '../../fileIO/pickAndImportProjectFile';
import { getProjectSnapshotKey } from '../../getProjectSnapshotKey';
import { buildPortableSourdawFile } from '../../helpers/__tests__/buildPortableSourdawFile';
import { runProjectLoadTransaction } from '../../helpers/runProjectLoadTransaction';
import { stopActiveAutoSave } from '../../helpers/stopActiveAutoSave';
import { loadProject } from '../../loadProject';
import { newProject } from '../../newProject';
import { openProjectDirectoryFromPicker } from '../../openProjectDirectoryFromPicker';
import { setProjectIdentityTransitionDependencies } from '../../projectIdentityTransitionDependencies';
import { initProjectDirtyTracking } from '../initProjectDirtyTracking';
import { saveProject } from '../saveProject';

import { installMultiDatabaseIndexedDb } from './multiDatabaseIndexedDb';

const pickers = vi.hoisted(() => ({
    pickFiles: vi.fn<() => Promise<File[] | null>>(),
    pickDirectory: vi.fn<() => Promise<FileSystemDirectoryHandle>>(),
}));

vi.mock('../../../fileDialog', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../fileDialog')>()),
    pickFiles: pickers.pickFiles,
}));

vi.mock('../../../../repositories/project/projectDirectoryBinding', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../../repositories/project/projectDirectoryBinding')>();
    return {
        ...actual,
        projectDirectoryBinding: {
            ...actual.projectDirectoryBinding,
            beginProjectDirectorySelection: pickers.pickDirectory,
        },
    };
});

vi.mock('../../../../repositories/project/writeNamedProjectJsonByKey', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../../repositories/project/writeNamedProjectJsonByKey')>();
    return { writeNamedProjectJsonByKey: vi.fn(actual.writeNamedProjectJsonByKey) };
});

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    clearRuntimeCachedAudioBuffers: vi.fn(),
    ensureAudioEngineInitialized: vi.fn(() => Promise.resolve()),
    exportCachedAudioBuffers: vi.fn(() => Promise.resolve({})),
    getAudioContext: vi.fn(() => ({})),
    importCachedAudioBuffers: vi.fn(() => Promise.resolve({ persist: () => Promise.resolve(true), publish: () => 0 })),
    prepareCachedAudioBuffersFromIdb: vi.fn(() => Promise.resolve({ cancel: () => undefined, publish: () => 0 })),
    resetAudioGraph: vi.fn(),
    setMasterGainValue: vi.fn(),
}));

vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    unloadPlugin: vi.fn(() => Promise.resolve()),
    unloadPluginsBeforeProjectSwitch: vi.fn(() => Promise.resolve()),
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [] })),
    stopPlayback: vi.fn(() => Promise.resolve()),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: vi.fn() }));
vi.mock('../captureExternalPluginStates', () => ({
    captureExternalPluginStates: vi.fn(() => Promise.resolve({ rejectedPlugins: [] })),
}));

let stopDirtyTracking: () => void = () => {};
let stopProjectionBridge: () => void = () => {};

/** Lets every frame-deferred store write reach the document, as the running app would. */
async function settleFrames(): Promise<void> {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    flushAutomergeStorageWrites();
}

function markOff(): void {
    projectStore.set({ ...projectStore.value!, dirty: false });
}

async function seedProject(): Promise<void> {
    expect(await newProject('Song')).toBe(true);
    await executeAppAction({ type: 'addTrack', payload: { id: 'keys', name: 'Keys', kind: 'midi', select: false } });
    await executeAppAction({
        type: 'addClip',
        payload: { id: 'riff', trackId: 'keys', startBeat: 0, endBeat: 8, name: 'Riff', type: 'midi' },
    });
    await executeAppAction({
        type: 'addAutomationLane',
        payload: { trackId: 'keys', parameterId: 'gain', parameterName: 'Gain', laneId: 'gain-lane' },
    });
    await settleFrames();
    markOff();
}

async function addNote(): Promise<void> {
    await executeAppAction({
        type: 'addNotes',
        payload: { clipId: 'riff', notes: [{ pitch: 101, startBeat: 0, duration: 1 }] },
    });
}

const EDITS: ReadonlyArray<readonly [string, () => Promise<unknown>, string]> = [
    ['a MIDI note', addNote, '"pitch":101'],
    [
        'an automation point',
        () =>
            executeAppAction({
                type: 'addAutomationPoint',
                payload: { laneId: 'gain-lane', beat: 2, value: 0.4321 },
            }),
        '0.4321',
    ],
    ['a marker', () => executeAppAction({ type: 'addMarker', payload: { beat: 4, name: 'Bridge' } }), '"Bridge"'],
    [
        'a chord',
        () => executeAppAction({ type: 'addChordEvent', payload: { beat: 0, root: 0, quality: 'minor' } }),
        '"minor"',
    ],
    [
        'a meter change',
        () =>
            executeAppAction({
                type: 'addTimeSignatureChange',
                payload: { beat: 16, numerator: 7, denominator: 8 },
            }),
        '"numerator":7',
    ],
];

const ROUTES: ReadonlyArray<readonly [string, () => Promise<boolean>]> = [
    ['Import Project File', pickAndImportProjectFile],
    ['Open Project Folder', openProjectDirectoryFromPicker],
];

const chosenFolder = {
    kind: 'directory',
    name: deriveDeterministicProjectId('chosen project folder'),
    queryPermission: (): Promise<PermissionState> => Promise.resolve('denied'),
} as FileSystemDirectoryHandle;

// Read through the app's own storage: its connection outlives each test's fake database.
async function savedCopy(createdAt: number): Promise<string> {
    return (await readNamedProjectJsonFromIndexedDb(getProjectSnapshotKey(createdAt))) ?? '';
}

beforeEach(async () => {
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
    vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
    Container.clear();
    fillAudioEngineToken();
    localStorage.clear();
    installMultiDatabaseIndexedDb();
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('replacing route save');
    registerProjectSlotProjections();
    installNativePreparationWorker();
    registerCrdtStorageRuntime();
    registerProjectLifecycle();
    registerSupportingServicePorts();
    setAutomationParameterRangeResolver(getAutomationParameterRange, getAutomationParameterUnavailableReason);
    clearHandlerRegistry();
    registerHandlerMap(getArrangementHandlers());
    registerHandlerMap(getTransportHandlers());
    registerHandlerMap(getAutomationHandlers());
    registerHandlerMap(getMidiNoteTransformHandlers());
    registerHandlerMap(getChordTrackHandlers());
    registerHandlerMap({ saveProject: getWorkspaceHandlers().saveProject });
    clearUndoHistory();
    resetActionReplayAuthority();
    setArrangementEventBus({ emit: () => Promise.resolve() });
    projectOriginalMediaPort.configure({
        capture: () => Promise.resolve({ media: new Map(), unavailable: [] }),
        restore: async () => undefined,
        activate: async () => undefined,
    });
    setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
    projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
    stopProjectionBridge = setupProjectionBridge();
    stopDirtyTracking = initProjectDirtyTracking();
    vi.mocked(confirmUser).mockReset();
    vi.mocked(writeNamedProjectJsonByKey).mockReset();
    await seedProject();

    const built = await buildProjectData();
    if (!built) {
        throw new Error('expected a project snapshot');
    }
    const other = structuredClone(built.data);
    other.meta = {
        ...other.meta,
        projectId: deriveDeterministicProjectId('other'),
        name: 'Other',
        createdAt: 2_000_000_000_000,
    };
    pickers.pickFiles.mockResolvedValue([await buildPortableSourdawFile(other, { name: 'other.sourdaw' })]);
    // The folder route saves after a folder is chosen (#9167); this folder cannot be read,
    // so the pre-save runs without replacing the open project.
    pickers.pickDirectory.mockResolvedValue(chosenFolder);
});

afterEach(async () => {
    await settleNativePreparationWorkers();
    stopDirtyTracking();
    stopProjectionBridge();
    stopActiveAutoSave();
    clearUndoHistory();
    resetActionReplayAuthority();
    clearHandlerRegistry();
    Container.clear();
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe.each(ROUTES)('%s saves the open project first', (_route, open) => {
    it.each(EDITS)('keeps %s on a project whose mark is off', async (_kind, edit, saved) => {
        await edit();
        markOff();
        const { createdAt } = projectStore.value!;

        await open();

        expect(await savedCopy(createdAt)).toContain(saved);
        expect(confirmUser).not.toHaveBeenCalled();
    });

    it('keeps an edit newer than the last named save in a project reopened from browser storage', async () => {
        expect(await saveProject()).toBe(true);
        const { createdAt } = projectStore.value!;
        await addNote();
        await compactProject();
        stopActiveAutoSave();
        projectStore.set({ ...projectStore.value!, dirty: false, loading: true, initialized: false });
        await settleFrames();
        // A real reload has opened nothing yet; here the seed has, so the restore needs its own transaction.
        expect(await loadProject({ transaction: runProjectLoadTransaction() })).toBe(true);
        await settleFrames();
        expect(midiStore.value?.notesByClipId.riff).toHaveLength(1);
        expect(projectStore.value?.dirty).toBe(false);
        expect(await savedCopy(createdAt)).not.toContain('"pitch":101');

        await open();

        expect(await savedCopy(createdAt)).toContain('"pitch":101');
    });

    it('asks when the save fails, and Cancel keeps the project open and untouched', async () => {
        await addNote();
        markOff();
        vi.mocked(writeNamedProjectJsonByKey).mockRejectedValueOnce(new Error('disk full'));
        vi.mocked(confirmUser).mockResolvedValue(false);

        await expect(open()).resolves.toBe(false);

        expect(confirmUser).toHaveBeenCalledOnce();
        expect(projectStore.value?.name).toBe('Song');
        expect(midiStore.value?.notesByClipId.riff).toHaveLength(1);
    });

    it('writes no project from the start screen', async () => {
        localStorage.clear();
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: false });
        await settleFrames();

        await open();

        expect(await savedCopy(defaultProjectStoreState.createdAt)).toBe('');
        expect(getRecentProjects().map(({ name }) => name)).not.toContain(defaultProjectStoreState.name);
        expect(confirmUser).not.toHaveBeenCalled();
    });
});

describe('Import Project File after a failed pre-save', () => {
    it('preserves the outgoing project and working undo history when Cancel is chosen', async () => {
        await addNote();
        await settleFrames();
        const baselineNotes = structuredClone(midiStore.value!.notesByClipId.riff);
        expect(baselineNotes).toHaveLength(1);
        expect(baselineNotes?.[0]).toMatchObject({ pitch: 101 });

        await executeUserAppAction({
            type: 'addNotes',
            payload: {
                clipId: 'riff',
                notes: [{ id: 'outgoing-edit', pitch: 64, startBeat: 3, duration: 0.5 }],
            },
        });
        await settleFrames();
        const editedNotes = structuredClone(midiStore.value!.notesByClipId.riff);
        const { projectId, createdAt, name } = projectStore.value!;
        const projectIdentity = captureProjectIdentity();
        const rootIdentity = captureProjectRootIdentity();
        const branches = structuredClone(branchStore.value);
        const history = structuredClone(captureUndoHistory());
        expect(projectId).toBeTruthy();
        expect(branches?.activeBranchId).toBe(MAIN_BRANCH_ID);
        expect(editedNotes).toHaveLength(2);
        expect(editedNotes).toContainEqual(expect.objectContaining({ id: 'outgoing-edit', pitch: 64 }));
        expect(history.past.at(-1)).toMatchObject({
            label: 'Add 1 MIDI note',
            action: {
                type: 'addNotes',
                payload: { clipId: 'riff', notes: [expect.objectContaining({ id: 'outgoing-edit' })] },
            },
        });
        expect(history.future).toEqual([]);
        vi.mocked(writeNamedProjectJsonByKey).mockRejectedValueOnce(new Error('disk full'));
        vi.mocked(confirmUser).mockResolvedValue(false);

        await expect(pickAndImportProjectFile()).resolves.toBe(false);

        expect(writeNamedProjectJsonByKey).toHaveBeenCalledOnce();
        expect(writeNamedProjectJsonByKey).toHaveBeenCalledWith(
            getProjectSnapshotKey(createdAt),
            expect.stringContaining('"outgoing-edit"'),
            null
        );
        expect(confirmUser).toHaveBeenCalledExactlyOnceWith({
            title: 'Leave “Song” without saving?',
            fate: { removes: { what: 'Your unsaved changes' }, undo: 'Not possible' },
            confirmLabel: 'Don’t save',
            cancelLabel: 'Cancel',
            variant: 'danger',
        });
        expect(projectStore.value).toMatchObject({ projectId, createdAt, name });
        expect(captureProjectIdentity()).toBe(projectIdentity);
        expect(captureProjectRootIdentity()).toBe(rootIdentity);
        expect(branchStore.value).toEqual(branches);
        expect(captureUndoHistory()).toEqual(history);
        expect(midiStore.value!.notesByClipId.riff).toEqual(editedNotes);

        expect(await undo()).toEqual({ headConsumed: true });
        await settleFrames();

        expect(midiStore.value!.notesByClipId.riff).toEqual(baselineNotes);
        expect(captureUndoHistory().past).toEqual(history.past.slice(0, -1));
        expect(captureUndoHistory().future).toEqual([history.past.at(-1)]);

        await redo();
        await settleFrames();

        expect(midiStore.value!.notesByClipId.riff).toEqual(editedNotes);
        expect(captureUndoHistory().past).toEqual(history.past);
        expect(captureUndoHistory().future).toEqual([]);
    });
});

describe("Don't Save after a failed pre-save", () => {
    it('replaces the project with the imported one', async () => {
        vi.mocked(writeNamedProjectJsonByKey).mockRejectedValueOnce(new Error('disk full'));
        vi.mocked(confirmUser).mockResolvedValue(true);

        await expect(pickAndImportProjectFile()).resolves.toBe(true);

        expect(confirmUser).toHaveBeenCalledOnce();
        expect(projectStore.value?.name).toBe('Other');
    });
});
