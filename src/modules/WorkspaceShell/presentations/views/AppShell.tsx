import { type ReactElement, type ReactNode, type RefObject, useRef, useState } from 'react';

import { Row, Stack } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { aiStore } from '#/modules/AiGeneration/stores';
import { clipSelectionStore, defaultClipSelectionState } from '#/modules/Arrangement/stores';
import { useGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';
import { MixerDockActions, MixerPanel } from '#/modules/MixerConsole/presentations/views';
import { defaultOnboardingState, onboardingStore } from '#/modules/Onboarding/stores';
import { preferencesStore } from '#/modules/Preferences/stores';
import { defaultPreferences } from '#/modules/Preferences/useCases';
import { exportProjectFile, repairProjectData, unlockProjectScopedBrief } from '#/modules/Project/useCases';
import { ClipView, useArrangementMinimumHeight } from '#/modules/TimelineEditor/presentations/views';
import { MIN_ARRANGE_COLUMN_WIDTH } from '#/utils/Layout/allocateMainFirstWidths';
import { cn } from '#/utils/Styles/cn';
import { SURFACE_FOCUS_CLASS_NAME } from '#/utils/UI/focusOutline';

import { alphaNoticeStore } from '../../stores/alphaNoticeStore';
import { safeStartPromptStore } from '../../stores/safeStartStore';
import { AutoSaveFailureBanner } from '../components/AutoSaveFailureBanner';
import { EngineFallbackNotice } from '../components/EngineFallbackNotice';
import { ProjectMutationRefusedBanner } from '../components/ProjectMutationRefusedBanner';
import { useActiveDevicePanel } from '../hooks/useActiveDevicePanel';
import { useAppInitialization } from '../hooks/useAppInitialization';
import { useAppUpdateCheck } from '../hooks/useAppUpdateCheck';
import { useAutoSaveHealth } from '../hooks/useAutoSaveHealth';
import { useBottomDockResize } from '../hooks/useBottomDockResize';
import { useEngineFallbackNotice } from '../hooks/useEngineFallbackNotice';
import { useNativeApplicationMenu } from '../hooks/useNativeApplicationMenu';
import { useProjectLoadFailure } from '../hooks/useProjectLoadFailure';
import { useProjectMutationRefusal } from '../hooks/useProjectMutationRefusal';
import { useProjectState } from '../hooks/useProjectState';
import { useSafeStartChoice } from '../hooks/useSafeStartChoice';
import { useShellTrackFacts } from '../hooks/useShellTrackFacts';
import { useWorkspaceState } from '../hooks/useWorkspaceState';

import {
    AppShellDialogs,
    AppShellGlobalChannels,
    ShellCollaborationPanel,
    useOnboardingStart,
    useShellDialogs,
} from './appShell/AppShellDialogs';
import { BottomDock, VirtualKeyboardDock, useBottomDockTabs } from './appShell/BottomDock';
import { DetachedPanelWindow } from './appShell/DetachedPanelWindow';
import { ActiveDeviceEditor } from './appShell/deviceEditors';
import { ShellSidePanels } from './appShell/ShellSidePanels';
import { useLaunchOverlay } from './appShell/useLaunchOverlay';
import { useShellViewportWidth } from './appShell/useShellViewportWidth';
import { StatusBar } from './StatusBar';
import { TransportBar } from './TransportBar';

import type { DetachedPanelId } from '../../models/DetachedPanel';

type AppShellProps = {
    children: ReactNode;
};

function useDetachedPanelsState(hasActiveDevicePanel: boolean) {
    const [detachedPanels, setDetachedPanels] = useState<ReadonlySet<DetachedPanelId>>(() => new Set());
    const [prevHasPanel, setPrevHasPanel] = useState(hasActiveDevicePanel);

    if (hasActiveDevicePanel !== prevHasPanel) {
        setPrevHasPanel(hasActiveDevicePanel);
        if (!hasActiveDevicePanel && detachedPanels.has('device')) {
            const next = new Set(detachedPanels);
            next.delete('device');
            setDetachedPanels(next);
        }
    }

    function detachPanel(panelId: DetachedPanelId): void {
        setDetachedPanels((current) => {
            if (current.has(panelId)) {
                return current;
            }
            const next = new Set(current);
            next.add(panelId);
            return next;
        });
    }

    function redockPanel(panelId: DetachedPanelId): void {
        setDetachedPanels((current) => {
            if (!current.has(panelId)) {
                return current;
            }
            const next = new Set(current);
            next.delete(panelId);
            return next;
        });
    }

    return { detachedPanels, detachPanel, redockPanel };
}

/**
 * The shell proper. `MobileGate` sits *above* this component, in the root route, so on
 * a sub-768px viewport AppShell never mounts and none of the effects below run: no
 * engine init, no project load, no MIDI start, no synth/effect registration and no
 * autosave interval, on a platform the app declares unsupported. Do not reintroduce
 * the gate inside this component — hooks cannot be conditional, so a gate here mounts
 * everything anyway and only swaps the rendered output.
 */
const useShellState = (selectedClipId: string | null) => {
    const workspaceState = useWorkspaceState();
    const arrangementMinimumHeight = useArrangementMinimumHeight();
    const project = useProjectState();
    const projectLoadFailure = useProjectLoadFailure();
    const projectMutationRefusal = useProjectMutationRefusal();
    const autoSaveHealth = useAutoSaveHealth();
    const engineFallback = useEngineFallbackNotice();
    const prefs = useStore(preferencesStore, defaultPreferences);
    const trackFacts = useShellTrackFacts(selectedClipId);
    const aiPanelOpen = useStoreSelector(aiStore, (state) => state?.isPanelOpen ?? false);
    const alphaDismissed = useStore(alphaNoticeStore);
    const safeStartPrompt = useStore(safeStartPromptStore, null);
    const safeStartChoice = useSafeStartChoice(safeStartPrompt);
    const showProjectLoading = project.loading && safeStartPrompt === null;
    const showAlphaNotice = project.initialized && !alphaDismissed;
    const onboarding = useStore(onboardingStore, defaultOnboardingState);
    const { activePanel, closeActivePanel } = useActiveDevicePanel();
    const { detachedPanels, detachPanel, redockPanel } = useDetachedPanelsState(activePanel !== null);

    useAppInitialization();
    useAppUpdateCheck();
    useGlobalKeyboardShortcuts();
    useNativeApplicationMenu(project);

    const launch = useLaunchOverlay(project, safeStartPrompt !== null);
    const viewportWidth = useShellViewportWidth();
    const bottomTabs = useBottomDockTabs({
        selectedClipId,
        ...trackFacts,
        mixerOpen: workspaceState.mixerOpen,
    });
    const dialogs = useShellDialogs({
        branchManagerOpen: workspaceState.branchManagerOpen,
        commandPaletteOpen: workspaceState.commandPaletteOpen,
        showAlphaNotice,
        isProjectLoading: showProjectLoading,
        showLaunch: launch.showLaunch,
        onboardingActive: onboarding.active,
        hasLoadFailure: projectLoadFailure !== null,
        hasSafeStartPrompt: safeStartPrompt !== null,
    });
    useOnboardingStart({ projectInitialized: project.initialized, alphaDismissed });

    return {
        workspaceState,
        arrangementMinimumHeight,
        project,
        safeStartPrompt,
        safeStartChoice,
        showProjectLoading,
        projectLoadFailure,
        projectMutationRefusal,
        autoSaveHealth,
        engineFallback,
        prefs,
        aiPanelOpen,
        showAlphaNotice,
        onboarding,
        activePanel,
        closeActivePanel,
        detachedPanels,
        detachPanel,
        redockPanel,
        launch,
        viewportWidth,
        bottomTabs,
        dialogs,
    };
};

type ShellState = ReturnType<typeof useShellState>;

type ShellCenterColumnProps = {
    shell: ShellState;
    bottomDock: ReturnType<typeof useBottomDockResize>;
    centerColumnRef: RefObject<HTMLDivElement | null>;
    bottomDockSeparatorRef: RefObject<HTMLDivElement | null>;
    keyboardSeparatorRef: RefObject<HTMLDivElement | null>;
    children: ReactNode;
};

const ShellCenterColumn = ({
    shell,
    bottomDock,
    centerColumnRef,
    bottomDockSeparatorRef,
    keyboardSeparatorRef,
    children,
}: ShellCenterColumnProps): ReactElement => (
    <Stack
        ref={centerColumnRef}
        grow
        className="min-w-0 overflow-x-hidden overflow-y-auto"
        style={{ minWidth: MIN_ARRANGE_COLUMN_WIDTH }}
    >
        {/* Main arrangement area */}
        <main
            id="main-content"
            tabIndex={-1}
            data-focus-landmark=""
            className={cn('contain-content flex-1 min-h-0 overflow-hidden', SURFACE_FOCUS_CLASS_NAME)}
            style={{ minHeight: shell.arrangementMinimumHeight }}
        >
            {children}
        </main>

        <BottomDock
            workspaceState={shell.workspaceState}
            bottomTabs={shell.bottomTabs}
            bottomDock={bottomDock}
            separatorRef={bottomDockSeparatorRef}
            detachedPanels={shell.detachedPanels}
            onDetachPanel={shell.detachPanel}
            onRedockPanel={shell.redockPanel}
        />
        <VirtualKeyboardDock workspaceState={shell.workspaceState} separatorRef={keyboardSeparatorRef} />
    </Stack>
);

type AppShellFrameProps = {
    shell: ShellState;
    bottomDock: ReturnType<typeof useBottomDockResize>;
    centerColumnRef: RefObject<HTMLDivElement | null>;
    bottomDockSeparatorRef: RefObject<HTMLDivElement | null>;
    keyboardSeparatorRef: RefObject<HTMLDivElement | null>;
    children: ReactNode;
};

const isShellInert = (shell: ShellState): boolean =>
    shell.showProjectLoading ||
    shell.projectLoadFailure !== null ||
    shell.dialogs.cheatSheetOpen ||
    shell.onboarding.active;

function DetachedDockWindows({
    detachedPanels,
    onRedock,
}: {
    detachedPanels: ReadonlySet<DetachedPanelId>;
    onRedock: (panelId: DetachedPanelId) => void;
}): ReactElement {
    return (
        <>
            {detachedPanels.has('mixer') ? (
                <DetachedPanelWindow
                    panelId="mixer"
                    title="Sourdaw — Mixer"
                    headerActions={<MixerDockActions />}
                    onRedock={() => onRedock('mixer')}
                >
                    <MixerPanel style={{ height: '100%' }} />
                </DetachedPanelWindow>
            ) : null}
            {detachedPanels.has('editor') ? (
                <DetachedPanelWindow
                    panelId="editor"
                    title="Sourdaw — Editor"
                    onRedock={() => onRedock('editor')}
                >
                    <ClipView />
                </DetachedPanelWindow>
            ) : null}
        </>
    );
}

/**
 * The plates and the gaps between them: a margin round the window, and the same gap between the bars,
 * the notices and the middle row. It stands apart from the shell root so that the skip link and the
 * dialogs keep the whole window, and no closed dialog takes a gap of its own.
 */
const ShellPlates = ({
    shell,
    bottomDock,
    centerColumnRef,
    bottomDockSeparatorRef,
    keyboardSeparatorRef,
    children,
}: AppShellFrameProps): ReactElement => {
    const sidePanels = {
        workspaceState: shell.workspaceState,
        placements: shell.prefs,
        aiPanelOpen: shell.aiPanelOpen,
        viewportWidth: shell.viewportWidth,
    };
    return (
        <Stack grow className="min-h-0 gap-[6px] p-[6px]" data-testid="app-shell-plates">
            <TransportBar onReviewRun={shell.bottomTabs.reviewAgentRun} />

            {/* Non-modal on purpose: it explains a refusal, and every route out
                of one lives in the workspace it sits above. It is deliberately
                absent from `anyDialogOpen` and from the `inert` set. */}
            {shell.project.initialized && shell.projectMutationRefusal !== null ? (
                <ProjectMutationRefusedBanner
                    refusal={shell.projectMutationRefusal}
                    onRepair={repairProjectData}
                    onUnlock={unlockProjectScopedBrief}
                />
            ) : null}

            {shell.project.initialized &&
            !shell.project.loading &&
            shell.projectLoadFailure === null &&
            shell.autoSaveHealth.status === 'failing' ? (
                <AutoSaveFailureBanner health={shell.autoSaveHealth} onExportProjectFile={exportProjectFile} />
            ) : null}

            {/* Whole-engine failure, not a per-device problem: mounted once at
                the shell and non-modal like the refusal banner. */}
            {shell.engineFallback.showNotice ? (
                <EngineFallbackNotice onDismiss={shell.engineFallback.dismissNotice} />
            ) : null}

            <Row align="stretch" grow className="relative overflow-hidden">
                <ShellSidePanels side="left" {...sidePanels} />
                <ShellCenterColumn
                    shell={shell}
                    bottomDock={bottomDock}
                    centerColumnRef={centerColumnRef}
                    bottomDockSeparatorRef={bottomDockSeparatorRef}
                    keyboardSeparatorRef={keyboardSeparatorRef}
                >
                    {children}
                </ShellCenterColumn>
                <ShellSidePanels side="right" {...sidePanels} />
                <ActiveDeviceEditor
                    panel={shell.activePanel}
                    onClose={shell.closeActivePanel}
                    detached={shell.detachedPanels.has('device')}
                    onDetach={() => shell.detachPanel('device')}
                    onRedock={() => shell.redockPanel('device')}
                />
                <DetachedDockWindows detachedPanels={shell.detachedPanels} onRedock={shell.redockPanel} />
                <ShellCollaborationPanel open={shell.workspaceState.collaborationPanelOpen} />
            </Row>

            <StatusBar />
        </Stack>
    );
};

const AppShellFrame = (props: AppShellFrameProps): ReactElement => {
    const { shell } = props;
    const shellInert = isShellInert(shell);
    return (
        <>
            <Stack className="h-full w-full overflow-hidden bg-surface-app" data-testid="app-shell" inert={shellInert}>
                {/* Skip-link is removed from the DOM while a modal dialog is open:
                    a focused skip-link targeting #main-content would otherwise
                    scroll focus behind the modal, escaping its focus trap. */}
                {shell.dialogs.anyDialogOpen ? null : (
                    <a
                        href="#main-content"
                        className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:bg-primary focus:px-4 focus:py-2 focus:text-primary-foreground"
                    >
                        Skip to content
                    </a>
                )}
                <ShellPlates {...props} />
                <AppShellDialogs
                    dialogs={shell.dialogs}
                    showAlphaNotice={shell.showAlphaNotice}
                    showLaunch={shell.launch.showLaunch}
                    launchExiting={shell.launch.launchExiting}
                    branchManagerOpen={shell.workspaceState.branchManagerOpen}
                    safeStartPrompt={shell.safeStartPrompt}
                    safeStartChoice={shell.safeStartChoice}
                />
            </Stack>

            <AppShellGlobalChannels
                cheatSheetOnOpenChange={shell.dialogs.setCheatSheetOpen}
                isProjectLoading={shell.showProjectLoading}
                canRestoreFocusToWorkspace={!shellInert && !shell.dialogs.anyDialogOpen}
                onboardingActive={shell.onboarding.active}
                projectLoadFailure={shell.projectLoadFailure}
            />
        </>
    );
};

export const AppShell = ({ children }: AppShellProps): ReactElement => {
    const selectedClipId = useStore(clipSelectionStore, defaultClipSelectionState).selectedClipId;
    const shell = useShellState(selectedClipId);
    const centerColumnRef = useRef<HTMLDivElement>(null);
    const bottomDockSeparatorRef = useRef<HTMLDivElement>(null);
    const keyboardSeparatorRef = useRef<HTMLDivElement>(null);
    const bottomDock = useBottomDockResize(
        shell.bottomTabs.activeBottomTab,
        shell.workspaceState,
        shell.arrangementMinimumHeight,
        {
            columnRef: centerColumnRef,
            mixerSeparatorRef: bottomDockSeparatorRef,
            keyboardSeparatorRef,
        }
    );
    return (
        <AppShellFrame
            shell={shell}
            bottomDock={bottomDock}
            centerColumnRef={centerColumnRef}
            bottomDockSeparatorRef={bottomDockSeparatorRef}
            keyboardSeparatorRef={keyboardSeparatorRef}
        >
            {children}
        </AppShellFrame>
    );
};
