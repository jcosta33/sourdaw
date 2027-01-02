import { Suspense, lazy, useEffect, useLayoutEffect, useRef, useState, type ReactElement, type RefObject } from 'react';

import { Row, Stack } from '#/components/layout';
import { focusLandmarkIfUnfocused } from '#/components/ui/dialog';
import { ConfirmDialog } from '#/infra/dialogService/ConfirmDialog';
import { NotificationToast } from '#/infra/dialogService/NotificationToast';
import { PromptDialog } from '#/infra/dialogService/PromptDialog';
import {
    AiActionHistoryPanel,
    AiChangeToast,
    MixAnalysisPanel,
    VoiceCommandOverlay,
} from '#/modules/AiRuntime/presentations/views';
import { trackStore } from '#/modules/Arrangement/stores';
import { ExportDialog } from '#/modules/AudioRendering/presentations/views';
import { CommandPalette } from '#/modules/CommandInterface/presentations/views';
import { OnboardingTour } from '#/modules/Onboarding/presentations/views';
import { isOnboardingCompleted, startOnboardingTour } from '#/modules/Onboarding/useCases';
import { PreferencesDialog } from '#/modules/Preferences/presentations/views';
import { AllProjectsDialog } from '#/modules/Project/presentations/views';

import { type SafeStartPromptState } from '../../../models/SafeStartPrompt';
import { dismissAlphaNotice } from '../../../useCases/dismissAlphaNotice';
import { closeBranchManager } from '../../../useCases/togglePanel/panelToggles/closeBranchManager';
import { AlphaNoticeDialog } from '../../components/AlphaNoticeDialog';
import { DiagnosticReportDialog } from '../../components/DiagnosticReportDialog';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { ProjectLoadFailureOverlay } from '../../components/ProjectLoadFailureOverlay';
import { ProjectLoadingOverlay } from '../../components/ProjectLoadingOverlay';
import { SafeStartDialog } from '../../components/SafeStartDialog';
import { useAppEventHandlers } from '../../hooks/useAppEventHandlers';
import { useDiagnosticReportDialog } from '../../hooks/useDiagnosticReportDialog';
import { useProjectLoadFailureRecovery } from '../../hooks/useProjectLoadFailureRecovery';
import { type SafeStartChoiceHandlers } from '../../hooks/useSafeStartChoice';
import { LaunchScreen } from '../LaunchScreen';
import { ShortcutHelp } from '../ShortcutHelp';
import { UnlitTitleStrip } from '../Transport/UnlitTitleStrip';

import type { PreferencesSection } from '#/modules/Preferences/events';
import type { ProjectLoadFailureState } from '#/modules/Project/stores';

const CollaborationPanelLazy = lazy(() =>
    import('#/modules/Collaboration/presentations/views').then((m) => ({
        default: m.CollaborationPanel,
    }))
);

const BranchManagerDialogLazy = lazy(() =>
    import('#/modules/CrdtDocument/presentations/views').then((m) => ({
        default: m.BranchManagerDialog,
    }))
);

// Panel-shaped placeholder shown while a lazily-loaded panel chunk is still in
// flight. A blank `fallback={null}` left the screen empty for 1s+ on slow
// networks; this gives an animated, dialog-positioned skeleton so the user sees
// that something is loading rather than nothing.
const LazyPanelFallback = (): ReactElement => (
    <Row
        justify="center"
        className="fixed inset-0 z-40 bg-black/40"
        role="status"
        aria-live="polite"
        aria-busy="true"
        data-testid="lazy-panel-fallback"
    >
        <Stack gap={3} className="rounded-md bg-surface-raised p-4 shadow-lg">
            <div className="h-4 w-40 animate-pulse rounded bg-surface-base" />
            <div className="h-32 w-72 animate-pulse rounded bg-surface-base" />
            <div className="h-4 w-24 animate-pulse rounded bg-surface-base" />
        </Stack>
        <span className="sr-only">Loading…</span>
    </Row>
);

/**
 * The collaboration panel, mounted in the shell's middle row so the header cannot cover it. The wrapper lies
 * over the row and lets the pointer through, so neither the panel nor the error fallback takes a place in the
 * row's flex layout. A panel taller than the row scrolls, so its lowest controls stay reachable; the limit
 * names the panel's role so that the fallbacks keep their own size.
 */
export const ShellCollaborationPanel = ({ open }: { open: boolean }): ReactElement | null =>
    open ? <CollaborationPanelLayer /> : null;

/** The focused element, when its focus shows: a key put it there, so the key opened what is opening. */
const readKeyboardFocus = (): HTMLElement | null => {
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused.matches(':focus-visible')) {
        return focused;
    }
    return null;
};

type FocusPanelOnArrivalProps = {
    layerRef: RefObject<HTMLDivElement | null>;
    opener: HTMLElement | null;
};

// Beside the lazy panel inside its Suspense boundary, so this effect waits for the panel to be there.
const FocusPanelOnArrival = ({ layerRef, opener }: FocusPanelOnArrivalProps): null => {
    useEffect(() => {
        // Whoever has moved on while the panel loaded keeps their place.
        if (opener !== null && (document.activeElement === opener || document.activeElement === document.body)) {
            layerRef.current?.querySelector<HTMLElement>('[role="dialog"]')?.focus();
        }
    }, [layerRef, opener]);
    return null;
};

// The panel comes before the status bar in the page, so Tab from the key that opens it cannot reach it.
const CollaborationPanelLayer = (): ReactElement => {
    // Read as the panel opens: by the time the lazy panel arrives, focus may be elsewhere.
    const [opener] = useState(readKeyboardFocus);
    const layerRef = useRef<HTMLDivElement>(null);

    // A layout effect: its cleanup still finds focus inside the panel that is about to leave the page.
    useLayoutEffect(() => {
        const layer = layerRef.current;
        return () => {
            if (opener?.isConnected && layer?.contains(document.activeElement)) {
                opener.focus();
            }
        };
    }, [opener]);

    return (
        <div
            ref={layerRef}
            className="pointer-events-none absolute inset-0 *:pointer-events-auto [&>[role=dialog]]:max-h-[calc(100%-3rem)] [&>[role=dialog]]:overflow-y-auto"
            data-testid="shell-collaboration-layer"
        >
            <ErrorBoundary variant="inline">
                <Suspense fallback={<LazyPanelFallback />}>
                    <CollaborationPanelLazy />
                    <FocusPanelOnArrival layerRef={layerRef} opener={opener} />
                </Suspense>
            </ErrorBoundary>
        </div>
    );
};

type ShellDialogsInput = {
    branchManagerOpen: boolean;
    commandPaletteOpen: boolean;
    showAlphaNotice: boolean;
    isProjectLoading: boolean;
    showLaunch: boolean;
    onboardingActive: boolean;
    hasLoadFailure: boolean;
    hasSafeStartPrompt?: boolean;
};

export type ShellDialogs = {
    allProjectsOpen: boolean;
    diagnosticReportOpen: boolean;
    exportOpen: boolean;
    prefsOpen: boolean;
    prefsSection: PreferencesSection | undefined;
    cheatSheetOpen: boolean;
    anyDialogOpen: boolean;
    closeAllProjects: () => void;
    openDiagnosticReport: () => void;
    closeDiagnosticReport: () => void;
    closeExport: () => void;
    closePreferences: () => void;
    setCheatSheetOpen: (open: boolean) => void;
};

export const useShellDialogs = (input: ShellDialogsInput): ShellDialogs => {
    const [allProjectsOpen, setAllProjectsOpen] = useState(false);
    const [diagnosticReportOpen, setDiagnosticReportOpen] = useState(false);
    const [exportOpen, setExportOpen] = useState(false);
    const [prefsOpen, setPrefsOpen] = useState(false);
    const [prefsSection, setPrefsSection] = useState<PreferencesSection | undefined>(undefined);
    const [cheatSheetOpen, setCheatSheetOpen] = useState(false);

    // Keyboard shortcuts dispatch dialog.* events consumed here — the single
    // source of truth for flipping these dialogs open.
    useAppEventHandlers({
        onOpenAllProjects: () => {
            if (!input.showLaunch) {
                setAllProjectsOpen(true);
            }
        },
        onOpenDiagnosticReport: () => setDiagnosticReportOpen(true),
        onOpenExport: () => setExportOpen(true),
        onOpenPreferences: (request) => {
            setPrefsSection(request?.section);
            setPrefsOpen(true);
        },
    });

    // True whenever a modal dialog or overlay covers the app. UndoHistoryPanel and
    // CollaborationPanel are deliberately absent: they are non-modal utility panels.
    const anyDialogOpen = [
        allProjectsOpen && !input.showLaunch,
        diagnosticReportOpen,
        exportOpen,
        prefsOpen,
        input.showAlphaNotice,
        input.isProjectLoading,
        input.branchManagerOpen,
        input.commandPaletteOpen,
        cheatSheetOpen,
        input.showLaunch,
        input.onboardingActive,
        input.hasLoadFailure,
        input.hasSafeStartPrompt === true,
    ].some((open) => open);

    return {
        allProjectsOpen,
        diagnosticReportOpen,
        exportOpen,
        prefsOpen,
        prefsSection,
        cheatSheetOpen,
        anyDialogOpen,
        closeAllProjects: () => setAllProjectsOpen(false),
        openDiagnosticReport: () => setDiagnosticReportOpen(true),
        closeDiagnosticReport: () => setDiagnosticReportOpen(false),
        closeExport: () => setExportOpen(false),
        closePreferences: () => setPrefsOpen(false),
        setCheatSheetOpen,
    };
};

type AppShellDialogsProps = {
    dialogs: ShellDialogs;
    showAlphaNotice: boolean;
    showLaunch: boolean;
    launchExiting: boolean;
    branchManagerOpen: boolean;
    safeStartPrompt?: SafeStartPromptState | null;
    safeStartChoice?: SafeStartChoiceHandlers;
};

export const AppShellDialogs = ({
    dialogs,
    showAlphaNotice,
    showLaunch,
    launchExiting,
    branchManagerOpen,
    safeStartPrompt = null,
    safeStartChoice,
}: AppShellDialogsProps): ReactElement => {
    const diagnosticReport = useDiagnosticReportDialog(dialogs.diagnosticReportOpen);

    return (
        <>
            {branchManagerOpen ? (
                <ErrorBoundary
                    variant="dialog"
                    title="The branch window couldn't be shown."
                    description="Your project is not affected."
                    onClose={closeBranchManager}
                >
                    <Suspense fallback={<LazyPanelFallback />}>
                        <BranchManagerDialogLazy onClose={closeBranchManager} />
                    </Suspense>
                </ErrorBoundary>
            ) : null}

            <CommandPalette />
            <VoiceCommandOverlay />
            <AiChangeToast />
            <AiActionHistoryPanel />
            <MixAnalysisPanel />
            <ExportDialog open={dialogs.exportOpen} onClose={dialogs.closeExport} />
            <AllProjectsDialog open={dialogs.allProjectsOpen && !showLaunch} onClose={dialogs.closeAllProjects} />
            <PreferencesDialog
                open={dialogs.prefsOpen}
                requestedSection={dialogs.prefsSection}
                onClose={dialogs.closePreferences}
            />

            <AlphaNoticeDialog
                open={showAlphaNotice}
                onOpenChange={(open) => {
                    if (!open) {
                        dismissAlphaNotice();
                    }
                }}
            />

            {/* Launch screen overlay — shown for new users, fades out when project initializes */}
            {showLaunch ? <LaunchScreen exiting={launchExiting} /> : null}

            {safeStartPrompt && safeStartChoice ? (
                <SafeStartDialog
                    prompt={safeStartPrompt}
                    onOpenWithoutPlugins={safeStartChoice.onOpenWithoutPlugins}
                    onOpenWithoutCrashingPlugins={safeStartChoice.onOpenWithoutCrashingPlugins}
                    onOpenNormally={safeStartChoice.onOpenNormally}
                    onGoToStartScreen={safeStartChoice.onGoToStartScreen}
                    onSaveDiagnosticReport={dialogs.openDiagnosticReport}
                />
            ) : null}

            <DiagnosticReportDialog
                open={dialogs.diagnosticReportOpen}
                onClose={dialogs.closeDiagnosticReport}
                loading={diagnosticReport.loading}
                reportText={diagnosticReport.reportText}
                loadError={diagnosticReport.loadError}
                saving={diagnosticReport.saving}
                statusMessage={diagnosticReport.statusMessage}
                statusKind={diagnosticReport.statusKind}
                onSave={diagnosticReport.onSave}
                onCopy={diagnosticReport.onCopy}
            />
        </>
    );
};

type AppShellGlobalChannelsProps = {
    cheatSheetOnOpenChange: (open: boolean) => void;
    isProjectLoading: boolean;
    canRestoreFocusToWorkspace: boolean;
    onboardingActive: boolean;
    projectLoadFailure: ProjectLoadFailureState | null;
};

export const AppShellGlobalChannels = ({
    cheatSheetOnOpenChange,
    isProjectLoading,
    canRestoreFocusToWorkspace,
    onboardingActive,
    projectLoadFailure,
}: AppShellGlobalChannelsProps): ReactElement => {
    const wasProjectLoadingRef = useRef(isProjectLoading);
    const recovery = useProjectLoadFailureRecovery(projectLoadFailure);

    useEffect(() => {
        const wasProjectLoading = wasProjectLoadingRef.current;
        wasProjectLoadingRef.current = isProjectLoading;
        if (!wasProjectLoading || isProjectLoading || !canRestoreFocusToWorkspace) {
            return;
        }
        focusLandmarkIfUnfocused();
    }, [isProjectLoading, canRestoreFocusToWorkspace]);

    return (
        <>
            {/* Siblings of the shell root, not children, because the root goes
                `inert` below. These are the app's only channels for telling the
                user something and for asking them a question, and `inert`
                removes a subtree from the accessibility tree as well as the tab
                order — so inside it a `role="alert"` toast is neither announced
                nor reachable, and a pending `confirmUser` becomes unclickable
                with no way to answer it. */}
            <NotificationToast />
            <ConfirmDialog />
            <PromptDialog />

            <ShortcutHelp onOpenChange={cheatSheetOnOpenChange} disabled={isProjectLoading} />
            {onboardingActive ? <OnboardingTour /> : null}

            {/* Loading overlay for returning-user project load — sibling outside
                `inert` shell root, mounted before failure overlay so load failure
                keeps focus if both are ever present. */}
            {isProjectLoading ? <ProjectLoadingOverlay titleStrip={<UnlitTitleStrip />} /> : null}

            {projectLoadFailure ? (
                <ProjectLoadFailureOverlay
                    message={projectLoadFailure.message}
                    projectName={projectLoadFailure.projectName}
                    onReload={() => window.location.reload()}
                    titleStrip={<UnlitTitleStrip />}
                    recoveryBackup={recovery.recoveryBackup}
                    recoveringBackup={recovery.recoveringBackup}
                    recoveryError={recovery.recoveryError}
                    onRecoverFromBackup={recovery.onRecoverFromBackup}
                    canReconnectFolder={recovery.canReconnectFolder}
                    canOpenBrowserCopy={recovery.canOpenBrowserCopy}
                    reconnectingFolder={recovery.reconnectingFolder}
                    openingBrowserCopy={recovery.openingBrowserCopy}
                    onReconnectFolder={recovery.onReconnectFolder}
                    onOpenBrowserCopy={recovery.onOpenBrowserCopy}
                />
            ) : null}
        </>
    );
};

type OnboardingStartInput = {
    projectInitialized: boolean;
    alphaDismissed: boolean;
};

export const useOnboardingStart = ({ projectInitialized, alphaDismissed }: OnboardingStartInput): void => {
    useEffect(() => {
        if (!projectInitialized) {
            return undefined;
        }
        if (!alphaDismissed) {
            return undefined;
        }
        if (isOnboardingCompleted()) {
            return undefined;
        }
        const triggerIfReady = (): boolean => {
            const trackCount = trackStore.value?.tracks.length ?? 0;
            if (trackCount === 0) {
                return false;
            }
            startOnboardingTour();
            return true;
        };
        if (triggerIfReady()) {
            return undefined;
        }
        const unsubscribe = trackStore.subscribe(() => {
            if (isOnboardingCompleted()) {
                unsubscribe();
                return;
            }
            if (triggerIfReady()) {
                unsubscribe();
            }
        });
        return () => {
            unsubscribe();
        };
    }, [projectInitialized, alphaDismissed]);
};
