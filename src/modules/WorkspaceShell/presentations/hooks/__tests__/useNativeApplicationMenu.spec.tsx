import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createStore } from '#/infra/store/createStore';
import { projectStore } from '#/modules/Project/stores';

import { useNativeApplicationMenu } from '../useNativeApplicationMenu';

import type { LoopSlot, LoopStationState } from '#/modules/SessionLauncher/stores';
import type { TransportState } from '#/modules/Transport/stores';

type NativeMenuIntent = Parameters<Parameters<SourdawDesktopBridge['nativeMenu']['listen']>[0]>[0];
type ProjectUseCases = typeof import('#/modules/Project/useCases');

const desktop = vi.hoisted(() => ({
    listener: undefined as ((intent: NativeMenuIntent) => void) | undefined,
    sessionListener: undefined as ((requestId: number) => void) | undefined,
    sessionCancelListener: undefined as ((requestId: number) => void) | undefined,
    projectState: vi.fn(async () => undefined),
    saveResult: vi.fn(async () => undefined),
    listenSessionQuiesce: vi.fn((listener: (requestId: number) => void) => {
        desktop.sessionListener = listener;
        return () => {
            desktop.sessionListener = undefined;
        };
    }),
    listenSessionQuiesceCancel: vi.fn((listener: (requestId: number) => void) => {
        desktop.sessionCancelListener = listener;
        return () => {
            desktop.sessionCancelListener = undefined;
        };
    }),
    sessionQuiesced: vi.fn(async () => undefined),
    sessionQuiesceStarted: vi.fn(async () => true),
}));
const projectState = vi.hoisted(() => ({
    available: true,
    reads: 0,
    afterRead: undefined as (() => void) | undefined,
    projectId: 'project' as string | undefined,
    name: 'Song',
    createdAt: 1,
    dirty: false,
    identityPersistencePending: false,
    loading: false,
}));
const crdt = vi.hoisted(() => ({
    captureProjectRevision: vi.fn(() => 'revision-1'),
    subscriber: undefined as (() => void) | undefined,
    subscribeToCrdtChanges: vi.fn((listener: () => void) => {
        crdt.subscriber = listener;
        return () => {
            crdt.subscriber = undefined;
        };
    }),
}));
const withdrawals = vi.hoisted(() => ({ count: 0 }));
const projectActions = vi.hoisted(() => ({
    saveProject: vi.fn(async () => true),
    saveProjectBeforeReplacement: vi.fn<ProjectUseCases['saveProjectBeforeReplacement']>(
        async () => 'save-closed-takes'
    ),
    quiesceProjectSession: vi.fn<ProjectUseCases['quiesceProjectSession']>(async () => 'success'),
    cancelProjectSessionQuiesce: vi.fn<ProjectUseCases['cancelProjectSessionQuiesce']>(async () => 'rejected'),
    discardProjectChanges: vi.fn(async () => true),
    newProject: vi.fn<ProjectUseCases['newProject']>(),
    importProjectFromPath: vi.fn<ProjectUseCases['importProjectFromPath']>(async () => true),
    pickAndImportProjectFile: vi.fn(async () => true),
    exportProjectFile: vi.fn(async () => undefined),
    getRecentProjects: vi.fn<ProjectUseCases['getRecentProjects']>(() => []),
    getProjectSnapshotKey: vi.fn((createdAt: number) => `sourdaw:project:${createdAt}`),
    isOpenProjectKey: vi.fn((key: string) => key === `sourdaw:project:${projectState.createdAt}`),
    loadRecentProject: vi.fn<ProjectUseCases['loadRecentProject']>(async () => 'committed'),
    offerBackupRecoveryForFailedOpen: vi.fn<ProjectUseCases['offerBackupRecoveryForFailedOpen']>(
        async () => 'unavailable'
    ),
    recentProjectChanges: { subscribe: vi.fn((_listener: () => void) => () => undefined) },
    // The registry's contract, kept behind spies: a withdrawal turns false every
    // check captured before it. Importing the real module from here would cross
    // the Project barrel and importing the barrel loads half the app.
    pendingProjectReplacements: {
        capture: vi.fn<ProjectUseCases['pendingProjectReplacements']['capture']>(() => {
            const captured = withdrawals.count;
            return () => withdrawals.count === captured;
        }),
        withdraw: vi.fn<ProjectUseCases['pendingProjectReplacements']['withdraw']>(() => {
            withdrawals.count += 1;
        }),
    },
}));

vi.mock('#/modules/Project/stores', () => ({
    projectLoadFailureStore: { value: null },
    projectStore: {
        get value() {
            projectState.reads += 1;
            if (!projectState.available) {
                return null;
            }
            const snapshot = {
                projectId: projectState.projectId,
                name: projectState.name,
                createdAt: projectState.createdAt,
                dirty: projectState.dirty,
                identityPersistencePending: projectState.identityPersistencePending,
                loading: projectState.loading,
            };
            projectState.afterRead?.();
            return snapshot;
        },
    },
}));
vi.mock('#/modules/Project/useCases', () => ({
    pendingProjectReplacements: projectActions.pendingProjectReplacements,
    cancelProjectSessionQuiesce: projectActions.cancelProjectSessionQuiesce,
    discardProjectChanges: projectActions.discardProjectChanges,
    exportProjectFile: projectActions.exportProjectFile,
    getProjectSnapshotKey: projectActions.getProjectSnapshotKey,
    getRecentProjects: projectActions.getRecentProjects,
    importProjectFromPath: projectActions.importProjectFromPath,
    isOpenProjectKey: projectActions.isOpenProjectKey,
    loadRecentProject: projectActions.loadRecentProject,
    newProject: projectActions.newProject,
    offerBackupRecoveryForFailedOpen: projectActions.offerBackupRecoveryForFailedOpen,
    pickAndImportProjectFile: projectActions.pickAndImportProjectFile,
    quiesceProjectSession: projectActions.quiesceProjectSession,
    recentProjectChanges: projectActions.recentProjectChanges,
    saveProject: projectActions.saveProject,
    saveProjectBeforeReplacement: projectActions.saveProjectBeforeReplacement,
}));
vi.mock('#/modules/CrdtDocument/useCases', () => ({
    captureProjectRevision: crdt.captureProjectRevision,
    subscribeToCrdtChanges: crdt.subscribeToCrdtChanges,
}));
const tracks = vi.hoisted(() => ({
    value: [
        {
            clips: [{ id: 'clip-a' }, { id: 'clip-b' }],
        },
    ],
}));
vi.mock('#/modules/Arrangement/stores', () => ({
    trackStore: {
        get value() {
            return { tracks: tracks.value };
        },
    },
}));
const arrangement = vi.hoisted(() => ({
    clearClipSelection: vi.fn(),
    selectAllClips: vi.fn(),
    zoomTimelineBy: vi.fn(),
}));
vi.mock('#/modules/Arrangement/useCases', () => ({
    clearClipSelection: arrangement.clearClipSelection,
    selectAllClips: arrangement.selectAllClips,
    zoomTimelineBy: arrangement.zoomTimelineBy,
}));
const workspace = vi.hoisted(() => ({
    checkForAppUpdate: vi.fn(async () => ({ status: 'up-to-date', currentVersion: '0.1.0' })),
    openAllProjectsDialog: vi.fn(),
    openDiagnosticReportDialog: vi.fn(),
    openExportDialog: vi.fn(),
    openPreferencesDialog: vi.fn(),
    importExternalMediaFile: vi.fn(async () => true),
    toggleInspector: vi.fn(),
    toggleMixer: vi.fn(),
    toggleSidebar: vi.fn(),
    toggleTrackList: vi.fn(),
    toggleVirtualKeyboard: vi.fn(),
    toggleAutomationPanel: vi.fn(),
    toggleChatPanel: vi.fn(),
    zoomToFit: vi.fn(),
    zoomToSelection: vi.fn(),
    nativeApplicationMenu: vi.fn(() => ({
        listen: (listener: (intent: NativeMenuIntent) => void) => {
            desktop.listener = listener;
            return () => {
                desktop.listener = undefined;
            };
        },
        projectState: desktop.projectState,
        saveResult: desktop.saveResult,
        listenSessionQuiesce: desktop.listenSessionQuiesce,
        listenSessionQuiesceCancel: desktop.listenSessionQuiesceCancel,
        sessionQuiesced: desktop.sessionQuiesced,
        sessionQuiesceStarted: desktop.sessionQuiesceStarted,
    })),
}));
vi.mock('../../../useCases/appUpdate/checkForAppUpdate', () => ({
    checkForAppUpdate: workspace.checkForAppUpdate,
}));
vi.mock('../../../useCases/dialogs/openAllProjectsDialog', () => ({
    openAllProjectsDialog: workspace.openAllProjectsDialog,
}));
vi.mock('../../../useCases/dialogs/openDiagnosticReportDialog', () => ({
    openDiagnosticReportDialog: workspace.openDiagnosticReportDialog,
}));
vi.mock('../../../useCases/dialogs/openExportDialog', () => ({ openExportDialog: workspace.openExportDialog }));
vi.mock('../../../useCases/dialogs/openPreferencesDialog', () => ({
    openPreferencesDialog: workspace.openPreferencesDialog,
}));
vi.mock('../../../useCases/importExternalMediaFile', () => ({
    importExternalMediaFile: workspace.importExternalMediaFile,
}));
vi.mock('../../../useCases/nativeApplicationMenu', () => ({
    nativeApplicationMenu: workspace.nativeApplicationMenu,
}));
vi.mock('../../../useCases/togglePanel/panelToggles/toggleAutomationPanel', () => ({
    toggleAutomationPanel: workspace.toggleAutomationPanel,
}));
vi.mock('../../../useCases/togglePanel/panelToggles/toggleChatPanel', () => ({
    toggleChatPanel: workspace.toggleChatPanel,
}));
vi.mock('../../../useCases/togglePanel/panelToggles/toggleInspector', () => ({
    toggleInspector: workspace.toggleInspector,
}));
vi.mock('../../../useCases/togglePanel/panelToggles/toggleMixer', () => ({ toggleMixer: workspace.toggleMixer }));
vi.mock('../../../useCases/togglePanel/panelToggles/toggleSidebar', () => ({ toggleSidebar: workspace.toggleSidebar }));
vi.mock('../../../useCases/togglePanel/panelToggles/toggleTrackList', () => ({
    toggleTrackList: workspace.toggleTrackList,
}));
vi.mock('../../../useCases/togglePanel/panelToggles/toggleVirtualKeyboard', () => ({
    toggleVirtualKeyboard: workspace.toggleVirtualKeyboard,
}));
vi.mock('../../../useCases/togglePanel/zoomOperations/zoomToFit', () => ({ zoomToFit: workspace.zoomToFit }));
vi.mock('../../../useCases/togglePanel/zoomOperations/zoomToSelection', () => ({
    zoomToSelection: workspace.zoomToSelection,
}));
const command = vi.hoisted(() => ({
    executeUserAppAction: vi.fn(async () => undefined),
    executeUserUndo: vi.fn(),
    executeUserRedo: vi.fn(),
}));
vi.mock('#/modules/Command/useCases', () => ({
    executeUserAppAction: command.executeUserAppAction,
    executeUserUndo: command.executeUserUndo,
    executeUserRedo: command.executeUserRedo,
}));
const commandInterface = vi.hoisted(() => ({
    dispatchCanvasEditorCommand: vi.fn(
        (target: Element | null, action: string) =>
            target instanceof HTMLElement &&
            target.closest('[data-canvas-editor]') !== null &&
            (action === 'edit:select-all' || action === 'edit:deselect-all')
    ),
}));
vi.mock('#/modules/CommandInterface/useCases', () => ({
    isNativeTextEditableTarget: (target: Element | null) =>
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable),
    dispatchCanvasEditorCommand: commandInterface.dispatchCanvasEditorCommand,
}));
const onboarding = vi.hoisted(() => ({ startOnboardingTour: vi.fn() }));
vi.mock('#/modules/Onboarding/useCases', () => ({
    startOnboardingTour: onboarding.startOnboardingTour,
}));
const recordingStores = vi.hoisted(
    (): {
        transportStore: ReturnType<typeof createStore<Pick<TransportState, 'isRecording'>>> | undefined;
        recordingStartStore: ReturnType<typeof createStore<boolean>> | undefined;
        loopStationStore: ReturnType<typeof createStore<Pick<LoopStationState, 'slots'>>> | undefined;
    } => ({
        transportStore: undefined,
        recordingStartStore: undefined,
        loopStationStore: undefined,
    })
);

function getRecordingStores() {
    if (!recordingStores.transportStore || !recordingStores.recordingStartStore || !recordingStores.loopStationStore) {
        throw new Error('Recording test stores were not initialized');
    }
    return {
        transportStore: recordingStores.transportStore,
        recordingStartStore: recordingStores.recordingStartStore,
        loopStationStore: recordingStores.loopStationStore,
    };
}

const createRecordingLoopSlot = (): LoopSlot => ({
    id: 'slot-1',
    trackId: 'track-1',
    row: 0,
    column: 0,
    state: 'recording',
    lengthBeats: 0,
    layers: [],
    loopCount: 0,
    volume: 1,
    quantize: true,
});

const emptyProductionBrief: Parameters<typeof useNativeApplicationMenu>[0]['productionBrief'] = {
    schemaVersion: 1,
    id: 'brief-1',
    revision: 0,
    vision: null,
    references: [],
    hardConstraints: [],
    preferences: [],
    sectionGoals: [],
    trackRoles: [],
    locks: [],
    decisions: [],
    unresolvedQuestions: [],
    sourceRunLinks: [],
    supersedesBriefId: null,
    supersededByBriefId: null,
    createdAt: 1,
    updatedAt: 1,
};
const transportActions = vi.hoisted(() => ({
    stopPlayback: vi.fn<() => Promise<void>>(async () => undefined),
}));
const notifications = vi.hoisted(() => ({
    notifyUser: vi.fn<(message: string, level?: 'info' | 'success' | 'warning' | 'error') => void>(),
}));
vi.mock('#/modules/Transport/stores', () => {
    const transportStore = createStore<Pick<TransportState, 'isRecording'>>({
        initialData: { isRecording: false },
    });
    const recordingStartStore = createStore<boolean>({ initialData: false });
    recordingStores.transportStore = transportStore;
    recordingStores.recordingStartStore = recordingStartStore;
    return {
        transportStore,
        recordingStartStore,
        readRecordingEngaged: () => transportStore.value?.isRecording === true || recordingStartStore.value === true,
    };
});
vi.mock('#/modules/Transport/useCases', () => ({
    stopPlayback: transportActions.stopPlayback,
}));
vi.mock('#/modules/SessionLauncher/stores', () => {
    const loopStationStore = createStore<Pick<LoopStationState, 'slots'>>({
        initialData: { slots: [] },
    });
    recordingStores.loopStationStore = loopStationStore;
    return {
        loopStationStore,
        readLoopStationRecordingEngaged: () =>
            loopStationStore.value?.slots.some(
                (slot) =>
                    slot.state === 'waiting' ||
                    slot.state === 'queuedRecord' ||
                    slot.state === 'recording' ||
                    slot.state === 'queuedFinish' ||
                    slot.state === 'finishing' ||
                    slot.state === 'overdubbing'
            ) ?? false,
    };
});
vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: notifications.notifyUser,
}));

describe('useNativeApplicationMenu', () => {
    beforeEach(() => {
        desktop.listener = undefined;
        desktop.sessionListener = undefined;
        desktop.sessionCancelListener = undefined;
        desktop.projectState.mockClear();
        desktop.saveResult.mockClear();
        desktop.listenSessionQuiesce.mockClear();
        desktop.listenSessionQuiesceCancel.mockClear();
        desktop.sessionQuiesced.mockClear();
        desktop.sessionQuiesceStarted.mockReset().mockResolvedValue(true);
        projectActions.quiesceProjectSession
            .mockReset()
            .mockImplementation(async (_requestId: number, begin?: () => Promise<boolean>) => {
                if (begin === undefined) {
                    return 'success' as const;
                }
                return (await begin()) ? ('success' as const) : ('rejected' as const);
            });
        projectState.dirty = false;
        projectState.available = true;
        projectState.reads = 0;
        projectState.afterRead = undefined;
        projectState.projectId = 'project';
        projectState.name = 'Song';
        projectState.createdAt = 1;
        projectState.identityPersistencePending = false;
        projectState.loading = false;
        crdt.captureProjectRevision.mockClear();
        crdt.captureProjectRevision.mockReturnValue('revision-1');
        crdt.subscriber = undefined;
        crdt.subscribeToCrdtChanges.mockClear();
        projectActions.saveProject.mockReset();
        projectActions.saveProject.mockResolvedValue(true);
        projectActions.saveProjectBeforeReplacement.mockReset();
        projectActions.saveProjectBeforeReplacement.mockResolvedValue('save-closed-takes');
        projectActions.discardProjectChanges.mockReset();
        projectActions.discardProjectChanges.mockResolvedValue(true);
        projectActions.importProjectFromPath.mockReset();
        projectActions.importProjectFromPath.mockResolvedValue(true);
        projectActions.pickAndImportProjectFile.mockReset();
        projectActions.pickAndImportProjectFile.mockResolvedValue(true);
        projectActions.cancelProjectSessionQuiesce.mockReset().mockResolvedValue('rejected');
        projectActions.newProject.mockClear();
        projectActions.getRecentProjects.mockReset().mockReturnValue([]);
        projectActions.loadRecentProject.mockClear();
        projectActions.pendingProjectReplacements.withdraw.mockClear();
        projectActions.recentProjectChanges.subscribe.mockClear();
        arrangement.zoomTimelineBy.mockClear();
        arrangement.clearClipSelection.mockClear();
        arrangement.selectAllClips.mockClear();
        command.executeUserAppAction.mockClear();
        command.executeUserUndo.mockClear();
        command.executeUserRedo.mockClear();
        commandInterface.dispatchCanvasEditorCommand.mockClear();
        onboarding.startOnboardingTour.mockClear();
        const stores = getRecordingStores();
        stores.transportStore.set({ isRecording: false });
        stores.recordingStartStore.set(false);
        stores.loopStationStore.set({ slots: [] });
        transportActions.stopPlayback.mockReset().mockResolvedValue(undefined);
        notifications.notifyUser.mockReset();
        for (const action of Object.values(workspace)) {
            action.mockClear();
        }
    });

    it('acknowledges one renderer-session quiesce request with the exact result and request id', async () => {
        projectActions.quiesceProjectSession.mockImplementationOnce(
            async (_requestId: number, begin?: () => Promise<boolean>) => {
                if (begin === undefined) {
                    return 'rejected';
                }
                await begin();
                return 'rejected';
            }
        );
        renderHook(() =>
            useNativeApplicationMenu({
                name: 'Song',
                projectId: 'project',
                createdAt: 1,
                dirty: false,
                identityPersistencePending: false,
                loading: false,
                updatedAt: 1,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        desktop.sessionListener?.(41);

        await vi.waitFor(() =>
            expect(desktop.sessionQuiesced).toHaveBeenCalledWith({ requestId: 41, outcome: 'rejected' })
        );
        expect(projectActions.quiesceProjectSession).toHaveBeenCalledTimes(1);
        expect(desktop.sessionQuiesceStarted).toHaveBeenCalledWith(41);
    });

    it('maps successful renderer retirement to the exact correlated success wire result', async () => {
        projectActions.quiesceProjectSession.mockResolvedValueOnce('success');
        renderHook(() =>
            useNativeApplicationMenu({
                name: 'Song',
                projectId: 'project',
                createdAt: 1,
                dirty: false,
                identityPersistencePending: false,
                loading: false,
                updatedAt: 1,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        desktop.sessionListener?.(44);

        await vi.waitFor(() =>
            expect(desktop.sessionQuiesced).toHaveBeenCalledWith({ requestId: 44, outcome: 'success' })
        );
    });

    it('returns a failed final quiesce reply when main rejects the destructive-start handshake', async () => {
        desktop.sessionQuiesceStarted.mockResolvedValueOnce(false);
        renderHook(() =>
            useNativeApplicationMenu({
                name: 'Song',
                projectId: 'project',
                createdAt: 1,
                dirty: false,
                identityPersistencePending: false,
                loading: false,
                updatedAt: 1,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        desktop.sessionListener?.(42);

        await vi.waitFor(() =>
            expect(desktop.sessionQuiesced).toHaveBeenCalledWith({ requestId: 42, outcome: 'rejected' })
        );
        expect(projectActions.quiesceProjectSession).toHaveBeenCalledWith(42, expect.any(Function));
    });

    it('forwards a correlated terminal result when renderer runtime repair fails', async () => {
        projectActions.quiesceProjectSession.mockResolvedValueOnce('terminal');
        renderHook(() =>
            useNativeApplicationMenu({
                name: 'Song',
                projectId: 'project',
                createdAt: 1,
                dirty: false,
                identityPersistencePending: false,
                loading: false,
                updatedAt: 1,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        desktop.sessionListener?.(43);

        await vi.waitFor(() =>
            expect(desktop.sessionQuiesced).toHaveBeenCalledWith({ requestId: 43, outcome: 'terminal' })
        );
    });

    it('routes a correlated renderer-session cancellation through the Project use case', async () => {
        renderHook(() =>
            useNativeApplicationMenu({
                name: 'Song',
                projectId: 'project',
                createdAt: 1,
                dirty: false,
                identityPersistencePending: false,
                loading: false,
                updatedAt: 1,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        desktop.sessionCancelListener?.(42);

        await vi.waitFor(() => expect(projectActions.cancelProjectSessionQuiesce).toHaveBeenCalledWith(42));
        expect(desktop.sessionQuiesced).toHaveBeenCalledWith({ requestId: 42, outcome: 'rejected' });
    });

    it('does not reopen a pending retirement on AppShell unmount', () => {
        const { unmount } = renderHook(() =>
            useNativeApplicationMenu({
                name: 'Song',
                projectId: 'project',
                createdAt: 1,
                dirty: false,
                identityPersistencePending: false,
                loading: false,
                updatedAt: 1,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        unmount();
    });

    it('republishes renderer readiness when Project hydration changes loading state', () => {
        const project = (loading: boolean) => ({
            name: 'Song',
            projectId: 'project',
            createdAt: 1,
            dirty: false,
            identityPersistencePending: false,
            loading,
            updatedAt: 1,
            keyRoot: 0,
            scaleName: 'chromatic',
            tuning: { name: 'Equal Temperament', frequencies: [] },
            panLawDb: -3 as const,
            productionBrief: {} as never,
            initialized: true,
        });
        projectState.loading = true;
        const { rerender } = renderHook(({ loading }) => useNativeApplicationMenu(project(loading)), {
            initialProps: { loading: true },
        });

        projectState.loading = false;
        rerender({ loading: false });

        expect(desktop.projectState).toHaveBeenNthCalledWith(1, expect.objectContaining({ rendererReady: false }));
        expect(desktop.projectState).toHaveBeenLastCalledWith(expect.objectContaining({ rendererReady: true }));
    });

    it('does not dispatch DAW edits while a native text field owns focus', async () => {
        projectState.dirty = true;
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: true,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        expect(desktop.projectState).toHaveBeenCalledWith({
            title: 'Song',
            dirty: true,
            durabilityPending: false,
            recording: false,
            projectKey: 'sourdaw:project:1',
            revision: 'revision-1',
            rendererReady: true,
            recentProjects: [],
        });
        const input = document.createElement('input');
        document.body.append(input);
        input.focus();
        desktop.listener?.({ action: 'edit:copy' });
        desktop.listener?.({ action: 'edit:undo' });
        desktop.listener?.({ action: 'edit:redo' });

        await Promise.resolve();
        expect(command.executeUserAppAction).not.toHaveBeenCalled();
        expect(command.executeUserUndo).not.toHaveBeenCalled();
        expect(command.executeUserRedo).not.toHaveBeenCalled();
        input.remove();
    });

    it.each(['listbox', 'dialog', 'alertdialog', 'menu'] as const)(
        'keeps every native Edit intent within a focused %s and its descendant',
        (role) => {
            const project = projectStore.value;
            if (project === null) {
                throw new Error('project required for native menu test');
            }
            renderHook(() => useNativeApplicationMenu(project));
            const surface = document.createElement('div');
            surface.setAttribute('role', role);
            surface.tabIndex = 0;
            const descendant = document.createElement('button');
            surface.append(descendant);
            document.body.append(surface);

            for (const target of [surface, descendant]) {
                target.focus();
                expect(document.activeElement).toBe(target);
                for (const action of [
                    'edit:undo',
                    'edit:redo',
                    'edit:cut',
                    'edit:copy',
                    'edit:paste',
                    'edit:select-all',
                    'edit:deselect-all',
                ] as const) {
                    desktop.listener?.({ action });
                }
                desktop.listener?.({ action: 'project:save' });
            }

            expect(command.executeUserAppAction).not.toHaveBeenCalled();
            expect(command.executeUserUndo).not.toHaveBeenCalled();
            expect(command.executeUserRedo).not.toHaveBeenCalled();
            expect(arrangement.selectAllClips).not.toHaveBeenCalled();
            expect(arrangement.clearClipSelection).not.toHaveBeenCalled();
            expect(projectActions.saveProject).toHaveBeenCalledTimes(2);
            expect(
                commandInterface.dispatchCanvasEditorCommand.mock.results.every((result) => result.value === false)
            ).toBe(true);
            surface.remove();
        }
    );

    it('keeps a canvas editor command local inside a dialog and blocks its unhandled Undo fallback', () => {
        const project = projectStore.value;
        if (project === null) {
            throw new Error('project required for native menu test');
        }
        renderHook(() => useNativeApplicationMenu(project));
        const dialog = document.createElement('div');
        dialog.setAttribute('role', 'dialog');
        const canvasEditor = document.createElement('div');
        canvasEditor.tabIndex = 0;
        canvasEditor.setAttribute('data-canvas-editor', '');
        dialog.append(canvasEditor);
        document.body.append(dialog);
        canvasEditor.focus();

        desktop.listener?.({ action: 'edit:select-all' });
        desktop.listener?.({ action: 'edit:deselect-all' });
        desktop.listener?.({ action: 'edit:undo' });

        expect(commandInterface.dispatchCanvasEditorCommand).toHaveBeenNthCalledWith(
            1,
            canvasEditor,
            'edit:select-all'
        );
        expect(commandInterface.dispatchCanvasEditorCommand).toHaveBeenNthCalledWith(
            2,
            canvasEditor,
            'edit:deselect-all'
        );
        expect(commandInterface.dispatchCanvasEditorCommand).toHaveBeenNthCalledWith(3, canvasEditor, 'edit:undo');
        expect(arrangement.selectAllClips).not.toHaveBeenCalled();
        expect(arrangement.clearClipSelection).not.toHaveBeenCalled();
        expect(command.executeUserUndo).not.toHaveBeenCalled();
        dialog.remove();
    });

    it('still routes every native Edit intent from ordinary focused DOM', () => {
        const project = projectStore.value;
        if (project === null) {
            throw new Error('project required for native menu test');
        }
        renderHook(() => useNativeApplicationMenu(project));
        const button = document.createElement('button');
        document.body.append(button);
        button.focus();
        expect(document.activeElement).toBe(button);

        for (const action of [
            'edit:undo',
            'edit:redo',
            'edit:cut',
            'edit:copy',
            'edit:paste',
            'edit:select-all',
            'edit:deselect-all',
        ] as const) {
            desktop.listener?.({ action });
        }

        expect(command.executeUserUndo).toHaveBeenCalledOnce();
        expect(command.executeUserRedo).toHaveBeenCalledOnce();
        expect(command.executeUserAppAction).toHaveBeenCalledTimes(3);
        expect(command.executeUserAppAction).toHaveBeenNthCalledWith(1, { type: 'cutClip' });
        expect(command.executeUserAppAction).toHaveBeenNthCalledWith(2, { type: 'copyClip' });
        expect(command.executeUserAppAction).toHaveBeenNthCalledWith(3, { type: 'pasteClip' });
        expect(arrangement.selectAllClips).toHaveBeenCalledOnce();
        expect(arrangement.clearClipSelection).toHaveBeenCalledOnce();
        button.remove();
    });

    it('publishes one atomic live project projection from a captured CRDT callback', () => {
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project-a',
                name: 'Captured Song',
                createdAt: 1,
                updatedAt: 1,
                dirty: false,
                identityPersistencePending: false,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );
        desktop.projectState.mockClear();
        projectState.reads = 0;

        projectState.projectId = 'project-b';
        projectState.name = 'Live Song';
        projectState.createdAt = 42;
        projectState.dirty = true;
        projectState.identityPersistencePending = true;
        projectState.loading = true;
        projectState.afterRead = () => {
            projectState.projectId = 'project-c';
            projectState.name = 'Torn Song';
            projectState.createdAt = 43;
            projectState.dirty = false;
            projectState.identityPersistencePending = false;
            projectState.loading = false;
        };
        crdt.captureProjectRevision.mockReturnValue('revision-2');
        crdt.subscriber?.();

        expect(projectState.reads).toBe(1);
        expect(desktop.projectState).toHaveBeenCalledTimes(1);
        expect(desktop.projectState).toHaveBeenCalledWith({
            title: 'Live Song',
            dirty: true,
            durabilityPending: true,
            recording: false,
            projectKey: 'sourdaw:project:42',
            revision: 'revision-2',
            rendererReady: false,
            recentProjects: [],
        });
    });

    it('publishes a fail-closed projection while the project store is unavailable', () => {
        projectState.available = false;

        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'captured-project',
                name: 'Captured Song',
                createdAt: 1,
                updatedAt: 1,
                dirty: false,
                identityPersistencePending: false,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        expect(desktop.projectState).toHaveBeenCalledTimes(1);
        expect(desktop.projectState).toHaveBeenNthCalledWith(1, {
            title: 'Sourdaw',
            dirty: true,
            durabilityPending: true,
            recording: false,
            projectKey: 'sourdaw:project:unavailable',
            revision: 'revision-1',
            rendererReady: false,
            recentProjects: [],
        });
    });

    it('still runs a non-edit native action while a native text input owns focus', async () => {
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 1,
                dirty: false,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );
        const input = document.createElement('input');
        document.body.append(input);
        input.focus();

        desktop.listener?.({ action: 'project:save' });

        await vi.waitFor(() => expect(projectActions.saveProject).toHaveBeenCalledOnce());
        expect(commandInterface.dispatchCanvasEditorCommand).not.toHaveBeenCalled();
        input.remove();
    });

    it('routes handled native selection commands to the focused canvas editor owned-command seam', async () => {
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: false,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );
        const pianoRoll = document.createElement('div');
        pianoRoll.tabIndex = 0;
        pianoRoll.setAttribute('data-canvas-editor', '');
        document.body.append(pianoRoll);
        pianoRoll.focus();

        desktop.listener?.({ action: 'edit:select-all' });
        desktop.listener?.({ action: 'edit:deselect-all' });

        await Promise.resolve();
        expect(commandInterface.dispatchCanvasEditorCommand).toHaveBeenNthCalledWith(1, pianoRoll, 'edit:select-all');
        expect(commandInterface.dispatchCanvasEditorCommand).toHaveBeenNthCalledWith(2, pianoRoll, 'edit:deselect-all');
        expect(command.executeUserAppAction).not.toHaveBeenCalled();
        expect(arrangement.selectAllClips).not.toHaveBeenCalled();
        pianoRoll.remove();
    });

    it('falls through canvas Undo to the DAW undo stack', async () => {
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: false,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );
        const pianoRoll = document.createElement('div');
        pianoRoll.tabIndex = 0;
        pianoRoll.setAttribute('data-canvas-editor', '');
        document.body.append(pianoRoll);
        pianoRoll.focus();

        desktop.listener?.({ action: 'edit:undo' });

        await Promise.resolve();
        expect(command.executeUserUndo).toHaveBeenCalledOnce();
        expect(command.executeUserAppAction).not.toHaveBeenCalled();
        expect(commandInterface.dispatchCanvasEditorCommand).toHaveBeenNthCalledWith(1, pianoRoll, 'edit:undo');
        pianoRoll.remove();
    });

    it.each(['edit:cut', 'edit:copy', 'edit:paste'] as const)(
        'does not reinterpret unsupported canvas %s as arrangement clip editing',
        async (action) => {
            renderHook(() =>
                useNativeApplicationMenu({
                    projectId: 'project',
                    name: 'Song',
                    createdAt: 1,
                    updatedAt: 2,
                    dirty: false,
                    loading: false,
                    keyRoot: 0,
                    scaleName: 'chromatic',
                    tuning: { name: 'Equal Temperament', frequencies: [] },
                    panLawDb: -3,
                    productionBrief: {} as never,
                    initialized: true,
                })
            );
            const pianoRoll = document.createElement('div');
            pianoRoll.tabIndex = 0;
            pianoRoll.setAttribute('data-canvas-editor', '');
            document.body.append(pianoRoll);
            pianoRoll.focus();

            desktop.listener?.({ action });

            await Promise.resolve();
            expect(commandInterface.dispatchCanvasEditorCommand).toHaveBeenCalledWith(pianoRoll, action);
            expect(command.executeUserAppAction).not.toHaveBeenCalled();
            pianoRoll.remove();
        }
    );

    it('keeps a legacy project close-authoritative with the same snapshot key after canonical identity migration', () => {
        projectState.projectId = undefined;
        const { rerender } = renderHook(
            ({ projectId }) =>
                useNativeApplicationMenu({
                    projectId,
                    name: 'Legacy Song',
                    createdAt: 1,
                    updatedAt: 2,
                    dirty: true,
                    loading: false,
                    keyRoot: 0,
                    scaleName: 'chromatic',
                    tuning: { name: 'Equal Temperament', frequencies: [] },
                    panLawDb: -3,
                    productionBrief: {} as never,
                    initialized: true,
                }),
            { initialProps: { projectId: undefined as string | undefined } }
        );

        expect(desktop.projectState).toHaveBeenLastCalledWith(
            expect.objectContaining({ projectKey: 'sourdaw:project:1', revision: 'revision-1' })
        );

        projectState.projectId = 'migrated-project';
        rerender({ projectId: 'migrated-project' });

        expect(desktop.projectState).toHaveBeenLastCalledWith(
            expect.objectContaining({ projectKey: 'sourdaw:project:1', revision: 'revision-1' })
        );
    });

    it('dispatches DAW clipboard editing through the typed action path when no text field owns focus', async () => {
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: false,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );
        desktop.listener?.({ action: 'edit:cut' });
        await vi.waitFor(() => expect(command.executeUserAppAction).toHaveBeenCalledWith({ type: 'cutClip' }));
    });

    it('routes timeline zoom through the Arrangement use case', async () => {
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: false,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        desktop.listener?.({ action: 'view:zoom-in' });
        desktop.listener?.({ action: 'view:zoom-out' });

        await vi.waitFor(() => expect(arrangement.zoomTimelineBy).toHaveBeenCalledWith(4));
        expect(arrangement.zoomTimelineBy).toHaveBeenCalledWith(-4);
    });

    it('does not report an ordinary File save as a close-save response', async () => {
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: false,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        desktop.listener?.({ action: 'project:save' });

        await vi.waitFor(() => expect(projectActions.saveProject).toHaveBeenCalledTimes(1));
        expect(desktop.saveResult).not.toHaveBeenCalled();
    });

    it('reports a correlated save as dirty when a concurrent edit remains live', async () => {
        projectState.dirty = true;
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: true,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        desktop.listener?.({
            action: 'project:save',
            requestId: 8,
            projectKey: 'sourdaw:project:1',
            revision: 'revision-1',
        });

        await vi.waitFor(() =>
            expect(desktop.saveResult).toHaveBeenCalledWith({
                requestId: 8,
                saved: true,
                dirty: true,
                projectKey: 'sourdaw:project:1',
                revision: 'revision-1',
            })
        );
    });

    it('rejects a correlated save when its expected renderer authority is stale', async () => {
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: true,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );
        crdt.captureProjectRevision.mockReturnValue('revision-2');

        desktop.listener?.({
            action: 'project:save',
            requestId: 8,
            projectKey: 'sourdaw:project:1',
            revision: 'revision-1',
        });

        await vi.waitFor(() =>
            expect(desktop.saveResult).toHaveBeenCalledWith({
                requestId: 8,
                saved: false,
                dirty: true,
                projectKey: 'sourdaw:project:1',
                revision: 'revision-2',
            })
        );
        expect(projectActions.saveProject).not.toHaveBeenCalled();
    });

    it('reports a clean correlated save only after project identity persistence is durable', async () => {
        projectState.identityPersistencePending = true;
        projectActions.saveProject.mockImplementation(async () => {
            projectState.identityPersistencePending = false;
            return true;
        });
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: false,
                identityPersistencePending: true,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        desktop.listener?.({
            action: 'project:save',
            requestId: 9,
            projectKey: 'sourdaw:project:1',
            revision: 'revision-1',
        });

        await vi.waitFor(() =>
            expect(desktop.saveResult).toHaveBeenCalledWith({
                requestId: 9,
                saved: true,
                dirty: false,
                projectKey: 'sourdaw:project:1',
                revision: 'revision-1',
            })
        );
    });

    it('reports the same stable project key after a close save migrates legacy canonical identity', async () => {
        projectState.projectId = undefined;
        projectActions.saveProject.mockImplementation(async () => {
            projectState.projectId = 'migrated-project';
            crdt.captureProjectRevision.mockReturnValue('revision-2');
            return true;
        });
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: undefined,
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: true,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        desktop.listener?.({
            action: 'project:save',
            requestId: 9,
            projectKey: 'sourdaw:project:1',
            revision: 'revision-1',
        });

        await vi.waitFor(() =>
            expect(desktop.saveResult).toHaveBeenCalledWith({
                requestId: 9,
                saved: true,
                dirty: false,
                projectKey: 'sourdaw:project:1',
                revision: 'revision-2',
            })
        );
    });

    it('returns a correlated clean result after discarding a close request', async () => {
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: true,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        desktop.listener?.({
            action: 'project:discard',
            requestId: 7,
            projectKey: 'sourdaw:project:1',
            revision: 'revision-1',
        });

        await vi.waitFor(() => expect(projectActions.discardProjectChanges).toHaveBeenCalledTimes(1));
        await vi.waitFor(() =>
            expect(desktop.saveResult).toHaveBeenCalledWith({
                requestId: 7,
                saved: true,
                dirty: false,
                projectKey: 'sourdaw:project:1',
                revision: 'revision-1',
            })
        );
    });

    it('rejects a discard request whose renderer revision has changed before it begins', async () => {
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: true,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );
        crdt.captureProjectRevision.mockReturnValue('revision-2');

        desktop.listener?.({
            action: 'project:discard',
            requestId: 7,
            projectKey: 'sourdaw:project:1',
            revision: 'revision-1',
        });

        await vi.waitFor(() =>
            expect(desktop.saveResult).toHaveBeenCalledWith({
                requestId: 7,
                saved: false,
                dirty: true,
                projectKey: 'sourdaw:project:1',
                revision: 'revision-2',
            })
        );
        expect(projectActions.discardProjectChanges).not.toHaveBeenCalled();
    });

    it.each([
        ['project:save', 'saveProject'],
        ['project:discard', 'discardProjectChanges'],
    ] as const)('rejects %s when a different project snapshot key is active', async (action, sideEffect) => {
        projectState.projectId = 'project-b';
        projectState.createdAt = 2;
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project-b',
                name: 'Song',
                createdAt: 2,
                updatedAt: 2,
                dirty: true,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        desktop.listener?.({ action, requestId: 7, projectKey: 'sourdaw:project:1', revision: 'revision-1' });

        await vi.waitFor(() =>
            expect(desktop.saveResult).toHaveBeenCalledWith({
                requestId: 7,
                saved: false,
                dirty: true,
                projectKey: 'sourdaw:project:2',
                revision: 'revision-1',
            })
        );
        expect(projectActions[sideEffect]).not.toHaveBeenCalled();
    });

    it('keeps a clean replacement close-blocking until its identity persistence finishes', async () => {
        projectState.identityPersistencePending = true;
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: false,
                identityPersistencePending: true,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        desktop.listener?.({
            action: 'project:discard',
            requestId: 7,
            projectKey: 'sourdaw:project:1',
            revision: 'revision-1',
        });

        await vi.waitFor(() =>
            expect(desktop.saveResult).toHaveBeenCalledWith({
                requestId: 7,
                saved: true,
                dirty: true,
                projectKey: 'sourdaw:project:1',
                revision: 'revision-1',
            })
        );
    });

    // Issue 3694: both transitions replace the open project, so Cancel after a
    // save that failed or resolved with the project still dirty must hold both
    // in place. The guard's dirty semantics are pinned in the guard's own
    // spec; this pins the hook routing through it.
    it('keeps New and Open Recent in place when the user cancels after the pre-switch save', async () => {
        projectActions.saveProjectBeforeReplacement.mockResolvedValue('stay');
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: false,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        desktop.listener?.({ action: 'project:new' });
        desktop.listener?.({ action: 'project:open-recent', recentKey: 'recent-project' });

        await vi.waitFor(() => expect(projectActions.saveProjectBeforeReplacement).toHaveBeenCalledTimes(2));
        await Promise.resolve();
        await Promise.resolve();
        expect(projectActions.newProject).not.toHaveBeenCalled();
        expect(projectActions.loadRecentProject).not.toHaveBeenCalled();
    });

    // The close flow keeps one check beyond the shared guard: an identity
    // transition still publishing (`newProject`/`replaceProjectData` set the
    // flag mid-transition; only a successful save's receipt clears it) means
    // a transition raced this save's tail, and stacking another is refused.
    it('keeps New and Open Recent in place while an identity transition is still publishing', async () => {
        projectState.identityPersistencePending = true;
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: false,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        desktop.listener?.({ action: 'project:new' });
        desktop.listener?.({ action: 'project:open-recent', recentKey: 'recent-project' });

        await vi.waitFor(() => expect(projectActions.saveProjectBeforeReplacement).toHaveBeenCalledTimes(2));
        await Promise.resolve();
        await Promise.resolve();
        expect(projectActions.newProject).not.toHaveBeenCalled();
        expect(projectActions.loadRecentProject).not.toHaveBeenCalled();
    });

    // A project that cannot be saved must not trap the user. Don't Save drops
    // it whatever its failed save left behind, an identity receipt that only a
    // successful save clears included.
    it("replaces the open project as a discard when the user chose Don't Save", async () => {
        projectActions.saveProjectBeforeReplacement.mockResolvedValue('discard');
        projectState.identityPersistencePending = true;
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: true,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        desktop.listener?.({ action: 'project:new' });
        desktop.listener?.({ action: 'project:open-recent', recentKey: 'recent-project' });

        await vi.waitFor(() => expect(projectActions.loadRecentProject).toHaveBeenCalledTimes(1));
        expect(projectActions.newProject).toHaveBeenCalledWith(
            undefined,
            expect.objectContaining({ outgoingProject: 'discard' })
        );
        expect(projectActions.loadRecentProject).toHaveBeenCalledWith(
            'recent-project',
            expect.objectContaining({ outgoingProject: 'discard' })
        );
    });

    it('creates a new project and opens the selected recent project after a clean save', async () => {
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: true,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        desktop.listener?.({ action: 'project:new' });
        desktop.listener?.({ action: 'project:open-recent', recentKey: 'recent-project' });

        await vi.waitFor(() => expect(projectActions.newProject).toHaveBeenCalledTimes(1));
        await vi.waitFor(() =>
            expect(projectActions.loadRecentProject).toHaveBeenCalledWith(
                'recent-project',
                expect.objectContaining({ outgoingProject: 'save-closed-takes' })
            )
        );
        expect(projectActions.newProject).toHaveBeenCalledWith(
            undefined,
            expect.objectContaining({ outgoingProject: 'save-closed-takes' })
        );
        expect(projectActions.saveProjectBeforeReplacement).toHaveBeenCalledTimes(2);
    });

    // Opening the open project would read its named save before a closing
    // take's own save lands and hydrate that stale read (#5536).
    it('leaves the session untouched when Open Recent names the open project', async () => {
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: true,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        desktop.listener?.({ action: 'project:open-recent', recentKey: 'sourdaw:project:1' });
        desktop.listener?.({ action: 'project:open-recent', recentKey: 'recent-project' });

        await vi.waitFor(() =>
            expect(projectActions.loadRecentProject).toHaveBeenCalledWith('recent-project', expect.anything())
        );
        expect(projectActions.loadRecentProject).not.toHaveBeenCalledWith('sourdaw:project:1', expect.anything());
        expect(projectActions.saveProjectBeforeReplacement).toHaveBeenCalledTimes(1);
    });

    // The store keeps the open project until a pending replacement activates, so
    // the open project's entry must withdraw that replacement, whichever route
    // started it.
    it('withdraws a pending Recent load when Open Recent names the open project', async () => {
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: false,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );
        desktop.listener?.({ action: 'project:open-recent', recentKey: 'sourdaw:project:1' });

        await vi.waitFor(() => expect(projectActions.pendingProjectReplacements.withdraw).toHaveBeenCalledTimes(1));
        expect(projectActions.loadRecentProject).not.toHaveBeenCalled();
    });

    it('passes targetRecentKey when opening a distinct saved project that shares createdAt (#8460)', async () => {
        projectActions.isOpenProjectKey.mockReturnValueOnce(false);
        projectActions.saveProjectBeforeReplacement.mockResolvedValueOnce('discard');

        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'blank-project-id',
                name: 'Untitled',
                createdAt: 1,
                updatedAt: 2,
                dirty: false,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        desktop.listener?.({ action: 'project:open-recent', recentKey: 'sourdaw:project:1' });

        await vi.waitFor(() =>
            expect(projectActions.loadRecentProject).toHaveBeenCalledWith(
                'sourdaw:project:1',
                expect.objectContaining({ outgoingProject: 'discard' })
            )
        );
        expect(projectActions.saveProjectBeforeReplacement).toHaveBeenCalledWith({
            targetRecentKey: 'sourdaw:project:1',
        });
        expect(projectActions.pendingProjectReplacements.withdraw).not.toHaveBeenCalled();
    });

    describe('when the open project is chosen while a native replacement is pending', () => {
        const openProject: Parameters<typeof useNativeApplicationMenu>[0] = {
            projectId: 'project',
            name: 'Song',
            createdAt: 1,
            updatedAt: 2,
            dirty: false,
            loading: false,
            keyRoot: 0,
            scaleName: 'chromatic',
            tuning: { name: 'Equal Temperament', frequencies: [] },
            panLawDb: -3,
            productionBrief: {} as never,
            initialized: true,
        };

        it("does not load the Recent project whose Don't Save choice lands after the withdrawal", async () => {
            const save = Promise.withResolvers<'discard'>();
            projectActions.saveProjectBeforeReplacement.mockImplementationOnce(() => save.promise);
            renderHook(() => useNativeApplicationMenu(openProject));

            desktop.listener?.({ action: 'project:open-recent', recentKey: 'recent-project' });
            await vi.waitFor(() => expect(projectActions.saveProjectBeforeReplacement).toHaveBeenCalledTimes(1));
            projectActions.pendingProjectReplacements.withdraw();
            save.resolve('discard');

            // A macrotask turn lets the route's continuation run to its end.
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(projectActions.loadRecentProject).not.toHaveBeenCalled();
        });

        it('hands the load a check that turns false when the withdrawal lands during its read', async () => {
            const read = Promise.withResolvers<'committed'>();
            projectActions.loadRecentProject.mockImplementationOnce(() => read.promise);
            renderHook(() => useNativeApplicationMenu(openProject));

            desktop.listener?.({ action: 'project:open-recent', recentKey: 'recent-project' });
            await vi.waitFor(() => expect(projectActions.loadRecentProject).toHaveBeenCalledTimes(1));
            const [, options] = projectActions.loadRecentProject.mock.calls[0] ?? [];
            expect(options?.shouldProceed?.()).toBe(true);
            projectActions.pendingProjectReplacements.withdraw();
            expect(options?.shouldProceed?.()).toBe(false);
            read.resolve('committed');
        });

        it('does not create the new project whose pre-save finishes after the withdrawal', async () => {
            const save = Promise.withResolvers<'save-closed-takes'>();
            projectActions.saveProjectBeforeReplacement.mockImplementationOnce(() => save.promise);
            renderHook(() => useNativeApplicationMenu(openProject));

            desktop.listener?.({ action: 'project:new' });
            await vi.waitFor(() => expect(projectActions.saveProjectBeforeReplacement).toHaveBeenCalledTimes(1));
            projectActions.pendingProjectReplacements.withdraw();
            save.resolve('save-closed-takes');

            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(projectActions.newProject).not.toHaveBeenCalled();
        });

        it('hands the new project a check that turns false when the withdrawal lands during its teardown', async () => {
            const creation = Promise.withResolvers<boolean>();
            projectActions.newProject.mockImplementationOnce(() => creation.promise);
            renderHook(() => useNativeApplicationMenu(openProject));

            desktop.listener?.({ action: 'project:new' });
            await vi.waitFor(() => expect(projectActions.newProject).toHaveBeenCalledTimes(1));
            const [, options] = projectActions.newProject.mock.calls[0] ?? [];
            expect(options?.shouldProceed?.()).toBe(true);
            projectActions.pendingProjectReplacements.withdraw();
            expect(options?.shouldProceed?.()).toBe(false);
            creation.resolve(false);
        });
    });

    it('opens a project chosen after a pending native replacement through the queue', async () => {
        let releaseSave: ((outgoingProject: 'save-closed-takes') => void) | undefined;
        projectActions.saveProjectBeforeReplacement.mockImplementationOnce(
            () =>
                new Promise<'save-closed-takes'>((resolve) => {
                    releaseSave = resolve;
                })
        );
        projectActions.loadRecentProject.mockImplementationOnce(async () => {
            projectState.createdAt = 2;
            return 'committed';
        });
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: false,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        desktop.listener?.({ action: 'project:open-recent', recentKey: 'recent-project' });
        desktop.listener?.({ action: 'project:open-recent', recentKey: 'sourdaw:project:1' });
        await vi.waitFor(() => expect(releaseSave).toBeDefined());
        releaseSave?.('save-closed-takes');

        await vi.waitFor(() => expect(projectActions.loadRecentProject).toHaveBeenCalledTimes(2));
        expect(projectActions.loadRecentProject.mock.calls.map(([key]) => key)).toEqual([
            'recent-project',
            'sourdaw:project:1',
        ]);
    });

    it('serializes native project transitions in menu delivery order', async () => {
        let releaseNewProject: (() => void) | undefined;
        projectActions.newProject.mockImplementation(
            () =>
                new Promise<boolean>((resolve) => {
                    releaseNewProject = () => resolve(true);
                })
        );
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: false,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        desktop.listener?.({ action: 'project:new' });
        desktop.listener?.({ action: 'project:open-recent', recentKey: 'recent-project' });

        await vi.waitFor(() => expect(projectActions.newProject).toHaveBeenCalledTimes(1));
        expect(projectActions.saveProjectBeforeReplacement).toHaveBeenCalledTimes(1);
        expect(projectActions.loadRecentProject).not.toHaveBeenCalled();

        releaseNewProject?.();

        await vi.waitFor(() =>
            expect(projectActions.loadRecentProject).toHaveBeenCalledWith('recent-project', expect.anything())
        );
        expect(projectActions.saveProjectBeforeReplacement).toHaveBeenCalledTimes(2);
    });

    it('preserves project transition order across hook rerenders and includes Import Project', async () => {
        const order: string[] = [];
        let releaseNewProject: (() => void) | undefined;
        projectActions.newProject.mockImplementation(
            () =>
                new Promise<boolean>((resolve) => {
                    order.push('new:start');
                    releaseNewProject = () => {
                        order.push('new:end');
                        resolve(true);
                    };
                })
        );
        projectActions.pickAndImportProjectFile.mockImplementation(async () => {
            order.push('import');
            return true;
        });
        const { rerender } = renderHook(
            ({ updatedAt }) =>
                useNativeApplicationMenu({
                    projectId: 'project',
                    name: 'Song',
                    createdAt: 1,
                    updatedAt,
                    dirty: false,
                    loading: false,
                    keyRoot: 0,
                    scaleName: 'chromatic',
                    tuning: { name: 'Equal Temperament', frequencies: [] },
                    panLawDb: -3,
                    productionBrief: {} as never,
                    initialized: true,
                }),
            { initialProps: { updatedAt: 2 } }
        );

        desktop.listener?.({ action: 'project:new' });
        await vi.waitFor(() => expect(projectActions.newProject).toHaveBeenCalledOnce());
        rerender({ updatedAt: 3 });
        desktop.listener?.({ action: 'project:import-project' });
        expect(projectActions.pickAndImportProjectFile).not.toHaveBeenCalled();

        releaseNewProject?.();

        await vi.waitFor(() => expect(projectActions.pickAndImportProjectFile).toHaveBeenCalledOnce());
        expect(order).toEqual(['new:start', 'new:end', 'import']);
    });

    it('routes every renderer-owned command family through its public action or use-case seam', async () => {
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: false,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: {} as never,
                initialized: true,
            })
        );

        desktop.listener?.({ action: 'edit:select-all' });
        desktop.listener?.({ action: 'edit:deselect-all' });
        desktop.listener?.({ action: 'project:import-audio' });
        desktop.listener?.({ action: 'project:import-midi' });
        desktop.listener?.({ action: 'project:import-project' });
        desktop.listener?.({ action: 'project:open-all' });
        desktop.listener?.({ action: 'project:export-audio' });
        desktop.listener?.({ action: 'project:export-file' });
        desktop.listener?.({ action: 'view:preferences' });
        desktop.listener?.({ action: 'view:toggle-sidebar' });
        desktop.listener?.({ action: 'view:toggle-mixer' });
        desktop.listener?.({ action: 'view:toggle-inspector' });
        desktop.listener?.({ action: 'view:toggle-track-list' });
        desktop.listener?.({ action: 'view:toggle-virtual-keyboard' });
        desktop.listener?.({ action: 'view:toggle-automation' });
        desktop.listener?.({ action: 'view:toggle-chat' });
        desktop.listener?.({ action: 'view:zoom-fit' });
        desktop.listener?.({ action: 'view:zoom-selection' });
        desktop.listener?.({ action: 'help:show-tour' });
        desktop.listener?.({ action: 'help:check-for-updates' });
        desktop.listener?.({ action: 'help:save-diagnostic-report' });

        await vi.waitFor(() => expect(command.executeUserAppAction).toHaveBeenCalledWith({ type: 'importMidiFile' }));
        expect(command.executeUserAppAction).toHaveBeenCalledWith({ type: 'importAudioFile' });
        const supplier = arrangement.selectAllClips.mock.calls[0]?.[0];
        expect(supplier).toBeTypeOf('function');
        expect(supplier?.()).toEqual(['clip-a', 'clip-b']);
        expect(arrangement.clearClipSelection).toHaveBeenCalledTimes(1);
        expect(projectActions.pickAndImportProjectFile).toHaveBeenCalledTimes(1);
        expect(projectActions.exportProjectFile).toHaveBeenCalledTimes(1);
        expect(workspace.openAllProjectsDialog).toHaveBeenCalledTimes(1);
        expect(workspace.openExportDialog).toHaveBeenCalledTimes(1);
        expect(workspace.openPreferencesDialog).toHaveBeenCalledTimes(1);
        expect(workspace.toggleSidebar).toHaveBeenCalledTimes(1);
        expect(workspace.toggleMixer).toHaveBeenCalledTimes(1);
        expect(workspace.toggleInspector).toHaveBeenCalledTimes(1);
        expect(workspace.toggleTrackList).toHaveBeenCalledTimes(1);
        expect(workspace.toggleVirtualKeyboard).toHaveBeenCalledTimes(1);
        expect(workspace.toggleAutomationPanel).toHaveBeenCalledTimes(1);
        expect(workspace.toggleChatPanel).toHaveBeenCalledTimes(1);
        expect(workspace.zoomToFit).toHaveBeenCalledTimes(1);
        expect(workspace.zoomToSelection).toHaveBeenCalledTimes(1);
        expect(onboarding.startOnboardingTour).toHaveBeenCalledTimes(1);
        expect(workspace.checkForAppUpdate).toHaveBeenCalledWith({ manual: true });
        expect(workspace.openDiagnosticReportDialog).toHaveBeenCalledTimes(1);
    });

    it('refreshes recent projects, replaces a rerendered listener, and detaches it on unmount', () => {
        let refreshRecentProjects: (() => void) | undefined;
        projectActions.recentProjectChanges.subscribe.mockImplementation((listener: () => void) => {
            refreshRecentProjects = listener;
            return () => {
                refreshRecentProjects = undefined;
            };
        });
        projectActions.getRecentProjects.mockReturnValue([{ key: 'recent-1', name: 'First', updatedAt: 1 }]);
        const { rerender, unmount } = renderHook(
            ({ updatedAt }) =>
                useNativeApplicationMenu({
                    projectId: 'project',
                    name: 'Song',
                    createdAt: 1,
                    updatedAt,
                    dirty: false,
                    loading: false,
                    keyRoot: 0,
                    scaleName: 'chromatic',
                    tuning: { name: 'Equal Temperament', frequencies: [] },
                    panLawDb: -3,
                    productionBrief: {} as never,
                    initialized: true,
                }),
            { initialProps: { updatedAt: 2 } }
        );

        rerender({ updatedAt: 3 });
        desktop.listener?.({ action: 'project:export-audio' });
        expect(workspace.openExportDialog).toHaveBeenCalledTimes(1);
        projectActions.getRecentProjects.mockReturnValue([{ key: 'recent-2', name: 'Second', updatedAt: 2 }]);
        refreshRecentProjects?.();
        expect(desktop.projectState).toHaveBeenLastCalledWith({
            title: 'Song',
            dirty: false,
            durabilityPending: false,
            recording: false,
            projectKey: 'sourdaw:project:1',
            revision: 'revision-1',
            rendererReady: true,
            recentProjects: [{ key: 'recent-2', name: 'Second' }],
        });

        unmount();
        expect(desktop.listener).toBeUndefined();
        expect(refreshRecentProjects).toBeUndefined();
    });

    it('publishes recording state transitions from transport, recording-start, and loop-station stores', () => {
        const stores = getRecordingStores();
        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: false,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: emptyProductionBrief,
                initialized: true,
            })
        );

        expect(desktop.projectState).toHaveBeenLastCalledWith(expect.objectContaining({ recording: false }));

        stores.transportStore.set({ isRecording: true });
        expect(desktop.projectState).toHaveBeenLastCalledWith(expect.objectContaining({ recording: true }));

        stores.transportStore.set({ isRecording: false });
        expect(desktop.projectState).toHaveBeenLastCalledWith(expect.objectContaining({ recording: false }));

        stores.recordingStartStore.set(true);
        expect(desktop.projectState).toHaveBeenLastCalledWith(expect.objectContaining({ recording: true }));

        stores.recordingStartStore.set(false);
        expect(desktop.projectState).toHaveBeenLastCalledWith(expect.objectContaining({ recording: false }));

        stores.loopStationStore.set({
            slots: [createRecordingLoopSlot()],
        });
        expect(desktop.projectState).toHaveBeenLastCalledWith(expect.objectContaining({ recording: true }));
    });

    it('stops an active recording before saving on a close-triggered project:save and reports post-commit revision', async () => {
        const stores = getRecordingStores();
        stores.transportStore.set({ isRecording: true });
        const callOrder: string[] = [];
        transportActions.stopPlayback.mockImplementationOnce(async () => {
            callOrder.push('stopPlayback');
            stores.transportStore.set({ isRecording: false });
            crdt.captureProjectRevision.mockReturnValue('revision-2');
        });
        projectActions.saveProject.mockImplementationOnce(async () => {
            callOrder.push('saveProject');
            return true;
        });

        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: false,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: emptyProductionBrief,
                initialized: true,
            })
        );

        desktop.listener?.({
            action: 'project:save',
            requestId: 12,
            projectKey: 'sourdaw:project:1',
            revision: 'revision-1',
        });

        await vi.waitFor(() =>
            expect(desktop.saveResult).toHaveBeenCalledWith({
                requestId: 12,
                saved: true,
                dirty: false,
                projectKey: 'sourdaw:project:1',
                revision: 'revision-2',
            })
        );
        expect(desktop.projectState).toHaveBeenLastCalledWith(
            expect.objectContaining({
                recording: false,
                projectKey: 'sourdaw:project:1',
                revision: 'revision-2',
            })
        );
        const lastProjectStateOrder = desktop.projectState.mock.invocationCallOrder.at(-1) ?? 0;
        const saveResultOrder = desktop.saveResult.mock.invocationCallOrder.at(-1) ?? 0;
        expect(lastProjectStateOrder).toBeLessThan(saveResultOrder);
        expect(callOrder).toEqual(['stopPlayback', 'saveProject']);
        expect(projectActions.saveProject).toHaveBeenCalledWith({ requestFolderSelection: true });
    });

    it('refuses close-save and keeps close blocked when stopPlayback fails or recording remains engaged', async () => {
        getRecordingStores().transportStore.set({ isRecording: true });
        transportActions.stopPlayback.mockRejectedValueOnce(new Error('stop failed'));

        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: false,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: emptyProductionBrief,
                initialized: true,
            })
        );

        desktop.listener?.({
            action: 'project:save',
            requestId: 13,
            projectKey: 'sourdaw:project:1',
            revision: 'revision-1',
        });

        await vi.waitFor(() =>
            expect(desktop.saveResult).toHaveBeenCalledWith({
                requestId: 13,
                saved: false,
                dirty: true,
                projectKey: 'sourdaw:project:1',
                revision: 'revision-1',
            })
        );
        expect(projectActions.saveProject).not.toHaveBeenCalled();

        desktop.saveResult.mockClear();
        transportActions.stopPlayback.mockResolvedValueOnce(undefined);

        desktop.listener?.({
            action: 'project:save',
            requestId: 14,
            projectKey: 'sourdaw:project:1',
            revision: 'revision-1',
        });

        await vi.waitFor(() =>
            expect(desktop.saveResult).toHaveBeenCalledWith({
                requestId: 14,
                saved: false,
                dirty: true,
                projectKey: 'sourdaw:project:1',
                revision: 'revision-1',
            })
        );
        expect(projectActions.saveProject).not.toHaveBeenCalled();
    });

    it('refuses close-save with warning when Loop Station recording is engaged', async () => {
        getRecordingStores().loopStationStore.set({
            slots: [createRecordingLoopSlot()],
        });

        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: false,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: emptyProductionBrief,
                initialized: true,
            })
        );

        desktop.listener?.({
            action: 'project:save',
            requestId: 15,
            projectKey: 'sourdaw:project:1',
            revision: 'revision-1',
        });

        await vi.waitFor(() =>
            expect(desktop.saveResult).toHaveBeenCalledWith({
                requestId: 15,
                saved: false,
                dirty: true,
                projectKey: 'sourdaw:project:1',
                revision: 'revision-1',
            })
        );
        expect(notifications.notifyUser).toHaveBeenCalledWith(
            'Stop Loop Station recording before saving and closing.',
            'warning'
        );
        expect(transportActions.stopPlayback).not.toHaveBeenCalled();
        expect(projectActions.saveProject).not.toHaveBeenCalled();
    });

    it('reports dirty: true on close-save if recording starts while saveProject is running', async () => {
        projectActions.saveProject.mockImplementationOnce(async () => {
            getRecordingStores().transportStore.set({ isRecording: true });
            return true;
        });

        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: true,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: emptyProductionBrief,
                initialized: true,
            })
        );

        desktop.listener?.({
            action: 'project:save',
            requestId: 16,
            projectKey: 'sourdaw:project:1',
            revision: 'revision-1',
        });

        await vi.waitFor(() =>
            expect(desktop.saveResult).toHaveBeenCalledWith({
                requestId: 16,
                saved: true,
                dirty: true,
                projectKey: 'sourdaw:project:1',
                revision: 'revision-1',
            })
        );
    });

    it('offers verified backup recovery when native Open Recent fails for a project with a projectId', async () => {
        projectActions.getRecentProjects.mockReturnValue([
            {
                key: 'sourdaw:project:99',
                name: 'Damaged Native Recent',
                updatedAt: 1000,
                projectId: '44444444-4444-4444-8444-444444444444',
            },
        ]);
        projectActions.loadRecentProject.mockResolvedValueOnce('failed');
        projectActions.offerBackupRecoveryForFailedOpen.mockResolvedValueOnce('recovered');

        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: false,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: emptyProductionBrief,
                initialized: true,
            })
        );

        desktop.listener?.({
            action: 'project:open-recent',
            recentKey: 'sourdaw:project:99',
        });

        await vi.waitFor(() =>
            expect(projectActions.offerBackupRecoveryForFailedOpen).toHaveBeenCalledWith({
                projectId: '44444444-4444-4444-8444-444444444444',
                projectName: 'Damaged Native Recent',
                shouldContinue: expect.any(Function),
            })
        );
        expect(notifications.notifyUser).toHaveBeenCalledWith(
            'Opened a backup copy of "Damaged Native Recent".',
            'info'
        );
    });

    it('skips backup recovery when native Open Recent returns newer-version', async () => {
        projectActions.offerBackupRecoveryForFailedOpen.mockClear();
        notifications.notifyUser.mockClear();
        projectActions.getRecentProjects.mockReturnValue([
            {
                key: 'sourdaw:project:100',
                name: 'Future Native Recent',
                updatedAt: 1000,
                projectId: '55555555-5555-4555-8555-555555555555',
            },
        ]);
        projectActions.loadRecentProject.mockResolvedValueOnce('newer-version');

        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: false,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: emptyProductionBrief,
                initialized: true,
            })
        );

        desktop.listener?.({
            action: 'project:open-recent',
            recentKey: 'sourdaw:project:100',
        });

        await vi.waitFor(() =>
            expect(projectActions.loadRecentProject).toHaveBeenCalledWith('sourdaw:project:100', expect.anything())
        );
        expect(projectActions.offerBackupRecoveryForFailedOpen).not.toHaveBeenCalled();
        expect(notifications.notifyUser).not.toHaveBeenCalled();
    });

    it('routes external project, audio, and MIDI open intents through serialized project transitions', async () => {
        let resolveFirstProject!: (value: boolean) => void;
        projectActions.importProjectFromPath.mockImplementationOnce(
            () =>
                new Promise<boolean>((resolve) => {
                    resolveFirstProject = resolve;
                })
        );

        renderHook(() =>
            useNativeApplicationMenu({
                projectId: 'project',
                name: 'Song',
                createdAt: 1,
                updatedAt: 2,
                dirty: false,
                loading: false,
                keyRoot: 0,
                scaleName: 'chromatic',
                tuning: { name: 'Equal Temperament', frequencies: [] },
                panLawDb: -3,
                productionBrief: emptyProductionBrief,
                initialized: true,
            })
        );

        desktop.listener?.({ action: 'project:open-file', filePath: '/projects/song.sourdaw' });
        desktop.listener?.({ action: 'project:open-audio-file', filePath: '/audio/kick.wav' });
        desktop.listener?.({ action: 'project:open-midi-file', filePath: '/midi/lead.mid' });

        await vi.waitFor(() =>
            expect(projectActions.importProjectFromPath).toHaveBeenCalledWith('/projects/song.sourdaw')
        );
        expect(workspace.importExternalMediaFile).not.toHaveBeenCalled();

        resolveFirstProject(true);

        await vi.waitFor(() => expect(workspace.importExternalMediaFile).toHaveBeenCalledTimes(2));
        expect(workspace.importExternalMediaFile).toHaveBeenNthCalledWith(1, 'audio', '/audio/kick.wav');
        expect(workspace.importExternalMediaFile).toHaveBeenNthCalledWith(2, 'midi', '/midi/lead.mid');
    });
});
