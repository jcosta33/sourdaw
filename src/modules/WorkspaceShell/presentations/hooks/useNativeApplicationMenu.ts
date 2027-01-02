import { useEffect, useRef } from 'react';

import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { clearClipSelection, selectAllClips, zoomTimelineBy } from '#/modules/Arrangement/useCases';
import { executeUserAppAction, executeUserRedo, executeUserUndo } from '#/modules/Command/useCases';
import { dispatchCanvasEditorCommand, isNativeTextEditableTarget } from '#/modules/CommandInterface/useCases';
import { captureProjectRevision, subscribeToCrdtChanges } from '#/modules/CrdtDocument/useCases';
import { startOnboardingTour } from '#/modules/Onboarding/useCases';
import { projectLoadFailureStore, projectStore } from '#/modules/Project/stores';
import {
    exportProjectFile,
    discardProjectChanges,
    getRecentProjects,
    getProjectSnapshotKey,
    importProjectFromPath,
    isOpenProjectKey,
    pendingProjectReplacements,
    loadRecentProject,
    newProject,
    offerBackupRecoveryForFailedOpen,
    pickAndImportProjectFile,
    recentProjectChanges,
    saveProject,
    saveProjectBeforeReplacement,
    quiesceProjectSession,
    cancelProjectSessionQuiesce,
} from '#/modules/Project/useCases';
import { loopStationStore, readLoopStationRecordingEngaged } from '#/modules/SessionLauncher/stores';
import { readRecordingEngaged, recordingStartStore, transportStore } from '#/modules/Transport/stores';
import { stopPlayback } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { isDeviceEditorControlTarget } from '#/utils/UI/isDeviceEditorControlTarget';

import { checkForAppUpdate } from '../../useCases/appUpdate/checkForAppUpdate';
import { openAllProjectsDialog } from '../../useCases/dialogs/openAllProjectsDialog';
import { openDiagnosticReportDialog } from '../../useCases/dialogs/openDiagnosticReportDialog';
import { openExportDialog } from '../../useCases/dialogs/openExportDialog';
import { openPreferencesDialog } from '../../useCases/dialogs/openPreferencesDialog';
import { importExternalMediaFile } from '../../useCases/importExternalMediaFile';
import { nativeApplicationMenu } from '../../useCases/nativeApplicationMenu';
import { toggleAutomationPanel } from '../../useCases/togglePanel/panelToggles/toggleAutomationPanel';
import { toggleChatPanel } from '../../useCases/togglePanel/panelToggles/toggleChatPanel';
import { toggleInspector } from '../../useCases/togglePanel/panelToggles/toggleInspector';
import { toggleMixer } from '../../useCases/togglePanel/panelToggles/toggleMixer';
import { toggleSidebar } from '../../useCases/togglePanel/panelToggles/toggleSidebar';
import { toggleTrackList } from '../../useCases/togglePanel/panelToggles/toggleTrackList';
import { toggleVirtualKeyboard } from '../../useCases/togglePanel/panelToggles/toggleVirtualKeyboard';
import { zoomToFit } from '../../useCases/togglePanel/zoomOperations/zoomToFit';
import { zoomToSelection } from '../../useCases/togglePanel/zoomOperations/zoomToSelection';
import { getFocusedAppActiveElement } from '../helpers/detachedWindowRegistry';

import type { ProjectStoreState } from '#/modules/Project/stores';

type NativeMenu = NonNullable<ReturnType<typeof nativeApplicationMenu>>;
type NativeMenuIntent = Parameters<Parameters<NativeMenu['listen']>[0]>[0];
type CanvasEditorCommand = Parameters<typeof dispatchCanvasEditorCommand>[1];

const DOM_EDIT_OWNER_SELECTOR = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

const isCanvasEditorCommand = (action: NativeMenuIntent['action']): action is CanvasEditorCommand =>
    action.startsWith('edit:');

const allClipIds = (): string[] =>
    trackStore.value?.tracks.flatMap((track) => track.clips.map((clip) => clip.id)) ?? [];

type OutgoingProjectChoice = Awaited<ReturnType<typeof saveProjectBeforeReplacement>>;

const settleOutgoingProject = async (targetRecentKey?: string): Promise<OutgoingProjectChoice> => {
    // The shared guard asks whether to leave without saving after a failed
    // save or one that resolved with the project still dirty (issue #3694).
    // A clean save additionally stays while an identity transition is still
    // publishing: `newProject` and `replaceProjectData` set the flag
    // mid-transition and only a successful save's receipt clears it, so a
    // pending flag after a clean save means a transition raced this save's
    // tail. Don't Save drops the open project whatever its save left behind.
    const outgoingProject = await saveProjectBeforeReplacement(
        targetRecentKey !== undefined ? { targetRecentKey } : undefined
    );
    if (outgoingProject === 'save-closed-takes' && projectStore.value?.identityPersistencePending === true) {
        return 'stay';
    }
    return outgoingProject;
};

/** Created-at named keys stay stable while legacy projects migrate to canonical ids. */
const nativeProjectKey = (project: Pick<ProjectStoreState, 'createdAt'>): string =>
    getProjectSnapshotKey(project.createdAt);

const isRecordingActive = (): boolean => readRecordingEngaged() || readLoopStationRecordingEngaged();

const buildNativeMenuProjectState = (): Parameters<NativeMenu['projectState']>[0] => {
    const currentProject = projectStore.value;
    if (currentProject === null) {
        return {
            title: 'Sourdaw',
            dirty: true,
            durabilityPending: true,
            recording: false,
            projectKey: 'sourdaw:project:unavailable',
            revision: captureProjectRevision(),
            rendererReady: false,
            recentProjects: getRecentProjects().map(({ key, name }) => ({ key, name })),
        };
    }
    return {
        title: currentProject.name,
        dirty: currentProject.dirty,
        durabilityPending: currentProject.identityPersistencePending === true,
        recording: isRecordingActive(),
        projectKey: nativeProjectKey(currentProject),
        revision: captureProjectRevision(),
        rendererReady: currentProject.loading !== true,
        recentProjects: getRecentProjects().map(({ key, name }) => ({ key, name })),
    };
};

const reportCloseResult = async (
    requestId: number,
    saved: boolean,
    fallbackProjectKey: string,
    dirty = false
): Promise<void> => {
    const menu = nativeApplicationMenu();
    if (menu === undefined) {
        return;
    }
    if (saved) {
        await menu.projectState(buildNativeMenuProjectState());
    }
    const current = projectStore.value;
    await menu.saveResult({
        requestId,
        saved,
        dirty: dirty || current?.dirty === true || current?.identityPersistencePending === true || isRecordingActive(),
        projectKey: current === null ? fallbackProjectKey : nativeProjectKey(current),
        revision: captureProjectRevision(),
    });
};

const stopRecordingBeforeCloseSave = async (requestId: number, projectKey: string): Promise<boolean> => {
    if (readLoopStationRecordingEngaged()) {
        notifyUser('Stop Loop Station recording before saving and closing.', 'warning');
        await reportCloseResult(requestId, false, projectKey, true);
        return false;
    }
    if (readRecordingEngaged()) {
        try {
            await stopPlayback();
        } catch {
            notifyUser('Could not stop recording before saving and closing.', 'warning');
            await reportCloseResult(requestId, false, projectKey, true);
            return false;
        }
        if (readRecordingEngaged()) {
            notifyUser('Could not stop recording before saving and closing.', 'warning');
            await reportCloseResult(requestId, false, projectKey, true);
            return false;
        }
        if (readLoopStationRecordingEngaged()) {
            notifyUser('Stop Loop Station recording before saving and closing.', 'warning');
            await reportCloseResult(requestId, false, projectKey, true);
            return false;
        }
    }
    return true;
};

const matchesCloseAuthority = (intent: NativeMenuIntent): boolean => {
    const currentProject = projectStore.value;
    return (
        intent.projectKey !== undefined &&
        intent.revision !== undefined &&
        currentProject !== null &&
        nativeProjectKey(currentProject) === intent.projectKey &&
        captureProjectRevision() === intent.revision
    );
};

const handleSaveProjectMenuAction = async (intent: NativeMenuIntent): Promise<void> => {
    if (intent.requestId === undefined) {
        await saveProject({ requestFolderSelection: true });
        return;
    }
    if (!matchesCloseAuthority(intent)) {
        if (intent.projectKey !== undefined) {
            await reportCloseResult(intent.requestId, false, intent.projectKey, true);
        }
        return;
    }
    const { requestId, projectKey } = intent;
    if (projectKey === undefined) {
        return;
    }
    if (!(await stopRecordingBeforeCloseSave(requestId, projectKey))) {
        return;
    }
    const saved = await saveProject({ requestFolderSelection: true });
    await reportCloseResult(requestId, saved, projectKey);
};

function hasProjectLoadFailure(): boolean {
    return projectLoadFailureStore.value !== null;
}

async function recoverFailedNativeRecentOpen(recentKey: string, isStillChosen: () => boolean): Promise<void> {
    const entry = getRecentProjects().find((candidate) => candidate.key === recentKey);
    if (!entry?.projectId) {
        return;
    }
    const recovery = await offerBackupRecoveryForFailedOpen({
        projectId: entry.projectId,
        projectName: entry.name,
        shouldContinue: isStillChosen,
    });
    if (!isStillChosen() || hasProjectLoadFailure()) {
        return;
    }
    if (recovery === 'recovered') {
        notifyUser(`Opened a backup copy of "${entry.name}".`, 'info');
        return;
    }
    if (recovery === 'failed') {
        notifyUser(`Could not open "${entry.name}" — see logs for details.`, 'error');
    }
}

/** Choosing the open project withdraws a pending replacement; any other project opens after a clean save or Don't Save. */
const openRecentProject = async (recentKey: string): Promise<void> => {
    // Reopening the open project would hydrate a read taken before a closing take's save (#5536).
    if (isOpenProjectKey(recentKey)) {
        pendingProjectReplacements.withdraw();
        return;
    }
    const isStillChosen = pendingProjectReplacements.capture();
    const outgoingProject = await settleOutgoingProject(recentKey);
    if (outgoingProject === 'stay' || !isStillChosen()) {
        return;
    }
    const outcome = await loadRecentProject(recentKey, { outgoingProject, shouldProceed: isStillChosen });
    if (outcome === 'failed' && isStillChosen() && !hasProjectLoadFailure()) {
        await recoverFailedNativeRecentOpen(recentKey, isStillChosen);
    }
};

/** A new project starts after a clean save or Don't Save unless the open project is chosen meanwhile. */
const createNewProject = async (): Promise<void> => {
    const isStillChosen = pendingProjectReplacements.capture();
    const outgoingProject = await settleOutgoingProject();
    if (outgoingProject !== 'stay' && isStillChosen()) {
        await newProject(undefined, { outgoingProject, shouldProceed: isStillChosen });
    }
};

const SIMPLE_MENU_ACTIONS = {
    'project:open-all': openAllProjectsDialog,
    'project:export-audio': openExportDialog,
    'view:preferences': openPreferencesDialog,
    'view:toggle-sidebar': toggleSidebar,
    'view:toggle-mixer': toggleMixer,
    'view:toggle-inspector': toggleInspector,
    'view:toggle-track-list': toggleTrackList,
    'view:toggle-virtual-keyboard': toggleVirtualKeyboard,
    'view:toggle-automation': toggleAutomationPanel,
    'view:toggle-chat': toggleChatPanel,
    'view:zoom-fit': zoomToFit,
    'view:zoom-selection': zoomToSelection,
    'view:zoom-in': () => zoomTimelineBy(4),
    'view:zoom-out': () => zoomTimelineBy(-4),
    'edit:deselect-all': clearClipSelection,
    'help:show-tour': startOnboardingTour,
    'help:check-for-updates': () => {
        void checkForAppUpdate({ manual: true });
    },
    'help:save-diagnostic-report': openDiagnosticReportDialog,
} as const satisfies Partial<Record<NativeMenuIntent['action'], () => void>>;

type SimpleMenuAction = keyof typeof SIMPLE_MENU_ACTIONS;

const isSimpleMenuAction = (action: NativeMenuIntent['action']): action is SimpleMenuAction =>
    Object.hasOwn(SIMPLE_MENU_ACTIONS, action);

const PROJECT_IMPORT_MENU_ACTIONS = {
    'project:import-project': async () => {
        await pickAndImportProjectFile();
    },
    'project:import-audio': async () => {
        await executeUserAppAction({ type: 'importAudioFile' });
    },
    'project:import-midi': async () => {
        await executeUserAppAction({ type: 'importMidiFile' });
    },
    'project:open-file': async (intent: NativeMenuIntent) => {
        if (intent.filePath !== undefined) {
            await importProjectFromPath(intent.filePath);
        }
    },
    'project:open-audio-file': async (intent: NativeMenuIntent) => {
        if (intent.filePath !== undefined) {
            await importExternalMediaFile('audio', intent.filePath);
        }
    },
    'project:open-midi-file': async (intent: NativeMenuIntent) => {
        if (intent.filePath !== undefined) {
            await importExternalMediaFile('midi', intent.filePath);
        }
    },
} as const satisfies Partial<Record<NativeMenuIntent['action'], (intent: NativeMenuIntent) => Promise<void>>>;

type ProjectImportMenuAction = keyof typeof PROJECT_IMPORT_MENU_ACTIONS;

const isProjectImportMenuAction = (action: NativeMenuIntent['action']): action is ProjectImportMenuAction =>
    Object.hasOwn(PROJECT_IMPORT_MENU_ACTIONS, action);

const runMenuAction = async (intent: NativeMenuIntent): Promise<void> => {
    const { action } = intent;
    const activeElement = getFocusedAppActiveElement();
    const deviceHistory =
        (action === 'edit:undo' || action === 'edit:redo') && isDeviceEditorControlTarget(activeElement);
    if (isCanvasEditorCommand(action) && !deviceHistory) {
        if (isNativeTextEditableTarget(activeElement)) {
            return;
        }
        if (dispatchCanvasEditorCommand(activeElement, action)) {
            return;
        }
        if (activeElement !== null && activeElement.closest('[data-canvas-editor]') !== null) {
            // Canvas editors own their clipboard policy. Do not reinterpret an
            // unsupported note clipboard command as arrangement clip editing.
            if (action === 'edit:cut' || action === 'edit:copy' || action === 'edit:paste') {
                return;
            }
        }
        if (activeElement?.closest(DOM_EDIT_OWNER_SELECTOR)) {
            return;
        }
    }
    if (isSimpleMenuAction(action)) {
        SIMPLE_MENU_ACTIONS[action]();
        return;
    }
    if (isProjectImportMenuAction(action)) {
        await PROJECT_IMPORT_MENU_ACTIONS[action](intent);
        return;
    }
    switch (action) {
        case 'project:new':
            await createNewProject();
            return;
        case 'project:save':
            await handleSaveProjectMenuAction(intent);
            return;
        case 'project:discard': {
            const currentProject = projectStore.value;
            if (
                intent.projectKey === undefined ||
                intent.revision === undefined ||
                currentProject === null ||
                nativeProjectKey(currentProject) !== intent.projectKey ||
                captureProjectRevision() !== intent.revision
            ) {
                if (intent.requestId !== undefined && intent.projectKey !== undefined) {
                    await reportCloseResult(intent.requestId, false, intent.projectKey, true);
                }
                return;
            }
            const discarded = await discardProjectChanges();
            if (intent.requestId !== undefined) {
                await reportCloseResult(intent.requestId, discarded, intent.projectKey);
            }
            return;
        }
        case 'project:open-recent':
            if (intent.recentKey !== undefined) {
                await openRecentProject(intent.recentKey);
            }
            return;
        case 'project:export-file':
            await exportProjectFile();
            return;
        case 'edit:undo':
            void executeUserUndo();
            return;
        case 'edit:redo':
            void executeUserRedo();
            return;
        case 'edit:cut':
            await executeUserAppAction({ type: 'cutClip' });
            return;
        case 'edit:copy':
            await executeUserAppAction({ type: 'copyClip' });
            return;
        case 'edit:paste':
            await executeUserAppAction({ type: 'pasteClip' });
            return;
        case 'edit:select-all':
            selectAllClips(allClipIds);
            return;
        default:
            return;
    }
};

/** Binds macOS menu intents to existing renderer-owned product operations. */
export const useNativeApplicationMenu = (project: ProjectStoreState): void => {
    const projectTransition = useRef(Promise.resolve());

    useEffect(() => {
        const menu = nativeApplicationMenu();
        if (menu === undefined) {
            return undefined;
        }
        const publishProjectState = (): void => {
            void menu.projectState(buildNativeMenuProjectState());
        };
        publishProjectState();
        const unlisten = menu.listen((intent) => {
            if (
                intent.action === 'project:new' ||
                intent.action === 'project:open-recent' ||
                intent.action === 'project:import-project' ||
                intent.action === 'project:open-file' ||
                intent.action === 'project:open-audio-file' ||
                intent.action === 'project:open-midi-file'
            ) {
                projectTransition.current = projectTransition.current
                    .then(() => runMenuAction(intent))
                    .catch((error: unknown) => {
                        logger.error(new Error('Native menu transition failed', { cause: error }));
                    });
                return;
            }
            void runMenuAction(intent);
        });
        const unlistenSessionQuiesce = menu.listenSessionQuiesce((requestId) => {
            void quiesceProjectSession(requestId, () => menu.sessionQuiesceStarted(requestId)).then((outcome) =>
                menu.sessionQuiesced({ requestId, outcome })
            );
        });
        const unlistenSessionQuiesceCancel = menu.listenSessionQuiesceCancel((requestId) => {
            void cancelProjectSessionQuiesce(requestId).then((outcome) => menu.sessionQuiesced({ requestId, outcome }));
        });
        const unsubscribeRecentProjects = recentProjectChanges.subscribe(publishProjectState);
        const unsubscribeCrdt = subscribeToCrdtChanges(publishProjectState);
        const unsubscribeTransport = transportStore.subscribe(publishProjectState);
        const unsubscribeRecordingStart = recordingStartStore.subscribe(publishProjectState);
        const unsubscribeLoopStation = loopStationStore.subscribe(publishProjectState);
        return () => {
            unlisten();
            unlistenSessionQuiesce();
            unlistenSessionQuiesceCancel();
            unsubscribeRecentProjects();
            unsubscribeCrdt();
            unsubscribeTransport();
            unsubscribeRecordingStart();
            unsubscribeLoopStation();
        };
    }, [
        project.name,
        project.projectId,
        project.createdAt,
        project.dirty,
        project.identityPersistencePending,
        project.loading,
        project.updatedAt,
    ]);
};
